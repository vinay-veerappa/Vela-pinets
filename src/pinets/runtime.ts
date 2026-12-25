import { PineTS, Indicator, MapImportResolver, resolveImports } from 'pinets';
import type {
    PreparedScript,
    ExecutionMarket,
    VisibleBarRange,
    FetchSeries,
    EngineAlert,
    EngineWarning,
} from '@luxalgo/vela/plugin';
import type { OHLCV } from '@luxalgo/vela/plugin';
import type { InputValue, InputSchema } from '@luxalgo/vela/plugin';
import type { IndicatorModel } from '@luxalgo/vela/plugin';
import { normalizeContext, declarationExecuted } from './normalizeContext';
import { toScene } from './toScene';
import { UNTITLED_TITLE } from './PineRun';
import { mapInputs } from './inputsMeta';
import { mapProps, applyProps } from './propsMeta';
import { ensurePineTablePatch } from './tablePatch';
import { ensurePineMarkerPatch } from './markerPatch';
import { barsEnd, chartTickerOf, inferExtendedSession, isChartSeries, seriesEnd, syminfoForSymbol, tfMinutesFor, toKlines, type PineKline } from './klines';
import { footprintSurface, type FootprintSource, type FootprintSurface } from './footprints';
import { LiveModelPatcher, type ModelDelta } from './livePatch';

export { toKlines, seriesEnd, chartTickerOf, isChartSeries, syminfoForSymbol, type PineKline } from './klines';

/**
 * The transport-agnostic PineTS runtime: parse a script, run it once over bars,
 * and map the PineTS context to the neutral model. Shared by the in-process
 * `PineEngine` and the worker-backed `PineWorkerEngine` — neither the bars source
 * nor `fetchSeries` care whether they're in-process or across a worker boundary,
 * so the same code runs in both. This (with the `pinets/` mapper) is the only PineTS
 * coupling; everything above it is neutral.
 */

/** One static run's neutral result. */
export interface PineRunResult {
    /**
     * The neutral model — or null when the run never executed the script body (zero
     * bars: empty initial load, unresolved symbol). Such a run carries no declaration,
     * so mapping it would fabricate default metadata (`title: "Indicator"`,
     * `overlay: false`) that contradicts the static scan and would strand the
     * indicator's pane routing in the host. Callers emit NOTHING for a null model and
     * let the session re-run when bars arrive.
     */
    model: IndicatorModel | null;
    alerts: EngineAlert[];
    warnings: EngineWarning[];
    reactsToViewport: boolean;
    /** The raw run context — engines derive read-only snapshots from it (never exposed live). */
    ctx: unknown;
}

/** A reusable PineTS Indicator instance, recreated only when the input-set changes. */
export interface IndicatorCache {
    lastKey?: string;
    lastInd?: InstanceType<typeof Indicator>;
}

/** The serializable identity of a prepared script (safe to cross a worker boundary). */
export interface PineToken {
    source: string;
    instanceId: string;
    /**
     * The declaration's `overlay` when the AST scan resolved it to a literal (named or
     * positional); absent for a computed/variable value. Carried on the token so
     * {@link pineCtxToModel} can pin every computed model's pane routing to the
     * DECLARATION — the runtime context is a lossy source for it (see there).
     */
    declaredOverlay?: boolean;
    /**
     * The sources of the libraries the script imports (and theirs), keyed by import path
     * (`user/library/version`), resolved once at prepare. Plain strings, so they cross the
     * worker boundary with the token; every run links them from here and never asks the
     * resolver again. Absent when the script imports nothing or the engine has no resolver.
     */
    libraries?: Record<string, string>;
}

/** A library import as the resolver receives it (the shape PineTS passes). */
export interface PineLibraryImport {
    /** `user/library/version`, as written in the import statement. */
    path: string;
    user: string;
    /** The library's name: the title of its `library()` declaration. */
    name: string;
    version: number;
    /** Path of the library holding the import; undefined for the script itself. */
    importer?: string;
}

/**
 * Where the libraries of `import <user>/<library>/<version>` statements come from: a
 * function returning a library's Pine source, or null for a library it does not know.
 * Any PineTS import resolver (an object with `resolve(path, info)`) works as well.
 */
export type PineLibraryResolver =
    | ((path: string, info: PineLibraryImport) => string | null | undefined | Promise<string | null | undefined>)
    | { resolve(path: string, info: PineLibraryImport): Promise<string | null> };

const IMPORT_STATEMENT = /^[ \t]*import[ \t]+[^\s/]+\/[^\s/]+\/\d+/m;

/**
 * Fetch the sources of the libraries `source` imports, and theirs, through `resolver`.
 * Undefined when there is nothing to link. Throws, naming the import, when the resolver
 * does not know a library the script itself imports.
 */
export async function resolveLibraries(source: string, resolver: PineLibraryResolver | undefined): Promise<Record<string, string> | undefined> {
    if (!resolver || !IMPORT_STATEMENT.test(source)) return undefined;
    const fn = typeof resolver === 'function' ? resolver : (path: string, info: PineLibraryImport) => resolver.resolve(path, info);
    const libraries = await resolveImports(source, fn);
    return Object.keys(libraries).length > 0 ? libraries : undefined;
}

const linkers = new WeakMap<Record<string, string>, InstanceType<typeof MapImportResolver>>();

/**
 * The PineTS resolver serving a token's libraries. One per libraries object: an Indicator
 * re-links (re-transpiles) when it runs with a resolver serving other sources, so every
 * run of a session must see the same one.
 */
function linkerFor(libraries: Record<string, string>): InstanceType<typeof MapImportResolver> {
    let linker = linkers.get(libraries);
    if (!linker) {
        linker = new MapImportResolver({ libraries });
        linkers.set(libraries, linker);
    }
    return linker;
}

/**
 * Which scripts publish a declaration-props schema (the settings dialog's
 * "Properties" tab): every script, only `strategy()` scripts, or none.
 * Presentation-only — hidden props keep their source/spec values at run time,
 * and programmatic `setProps` overrides still apply.
 */
export type PropsVisibility = 'all' | 'strategy' | 'none';

/**
 * What the engines' `props` option accepts: a visibility mode, or an explicit
 * WHITELIST of prop keys — only those entries are published, in the LIST's
 * order, so the host controls both the subset and the layout of the Properties
 * tab. A script owning none of the whitelisted keys (e.g. an `indicator()`
 * under a strategy-only list) publishes no schema and gets no tab at all.
 */
export type PropsFilter = PropsVisibility | readonly string[];

/** The props schema `prepare` publishes under a filter (see {@link PropsFilter}). */
function propsFor(scanned: InstanceType<typeof Indicator>, defaultProps: Record<string, InputValue> | undefined, filter: PropsFilter): InputSchema[] {
    if (filter === 'none') return [];
    if (filter === 'strategy' && scanned.getDeclarationType() !== 'strategy') return [];
    const all = mapProps(scanned, defaultProps);
    if (typeof filter === 'string') return all;
    const byKey = new Map(all.map((p) => [p.key, p]));
    return filter.map((key) => byKey.get(key)).filter((p): p is InputSchema => p !== undefined);
}

/** Parse a Pine source: inputs + declaration-props schemas + metadata + viewport-dependence.
 *  No market data. `defaultProps` = the engine's configured prop defaults, folded into the
 *  props schema's effective `defval`s (beneath source-declared values); `propsVisibility`
 *  gates which scripts publish the schema — and which entries (default: every script,
 *  every mutable prop). */
export function preparePine(source: string, instanceId: string, defaultProps?: Record<string, InputValue>, propsVisibility: PropsFilter = 'all'): PreparedScript {
    return prepareScanned(Indicator.from(source), source, instanceId, defaultProps, propsVisibility, undefined);
}

/**
 * {@link preparePine} for a script that may import libraries: they are fetched through
 * `resolver` first, so inputs declared with an imported enum scan with their options, and
 * carried on the token for the runs. Rejects when the script imports a library the
 * resolver does not know.
 */
export async function preparePineWithLibraries(
    source: string,
    instanceId: string,
    defaultProps: Record<string, InputValue> | undefined,
    propsVisibility: PropsFilter = 'all',
    resolver: PineLibraryResolver | undefined,
): Promise<PreparedScript> {
    const libraries = await resolveLibraries(source, resolver);
    if (!libraries) return preparePine(source, instanceId, defaultProps, propsVisibility);
    const scanned = Indicator.from(source);
    await scanned.resolveImports(linkerFor(libraries));
    return prepareScanned(scanned, source, instanceId, defaultProps, propsVisibility, libraries);
}

function prepareScanned(
    scanned: InstanceType<typeof Indicator>,
    source: string,
    instanceId: string,
    defaultProps: Record<string, InputValue> | undefined,
    propsVisibility: PropsFilter,
    libraries: Record<string, string> | undefined,
): PreparedScript {
    const inputs = mapInputs(scanned.getInputsMeta());
    const props = propsFor(scanned, defaultProps, propsVisibility);
    // The declared overlay comes from the same AST scan that feeds the props schema:
    // `scanned.prop` lays the declaration call's resolved args over the spec defaults,
    // handling named AND positional forms and never matching comments, string literals,
    // or a plot's `force_overlay` — the raw-source regex this replaces mis-routed all of
    // those (`indicator("I", "i", true)` mounted its placeholder in a sub pane, then
    // jumped to the price pane when the first computed model landed). A non-boolean scan
    // means the script passes a variable the scanner can't resolve — keep the literal
    // regex as the placeholder guess (word-bounded: a `my_overlay = true` assignment must
    // not match), and leave `declaredOverlay` unset so the computed model keeps the
    // runtime's own answer.
    const scannedOverlay = scanned.prop.overlay;
    const declaredOverlay = typeof scannedOverlay === 'boolean' ? scannedOverlay : undefined;
    const overlay = declaredOverlay ?? /(?<![\w.$])overlay\s*[:=]\s*true/.test(source);
    // strategy() declares exactly like indicator() — without the alternative, every
    // strategy script showed a placeholder "Indicator" legend title until its first run.
    // The title argument comes in two shapes — positional (`indicator("X")`) and named
    // (`indicator(title = "X")`) — and the string itself may hold the OTHER quote or
    // escapes; missing any of these left the generic "Indicator" on the loading legend
    // for the script's whole first compute. Anchored to a line start so a commented-out
    // declaration above the real one can never win.
    const declared = /^\s*(?:indicator|strategy)\s*\(\s*(?:title\s*=\s*)?(["'])((?:\\.|(?!\1).)*)\1/m.exec(source)?.[2];
    const title = declared === undefined ? 'Indicator' : declared.replace(/\\(.)/g, '$1').trim() || UNTITLED_TITLE;
    // Statically detect viewport dependence so the orchestrator can route:
    // viewport-dependent scripts keep the (debounced) full-run path; others stream.
    const reactsToViewport = /chart\.(left|right)_visible_bar(_time)?\b/.test(source);
    const token: PineToken = { source, instanceId, ...(declaredOverlay !== undefined ? { declaredOverlay } : {}), ...(libraries ? { libraries } : {}) };
    return { language: 'pine', inputs, ...(props.length > 0 ? { props } : {}), meta: { title, overlay }, reactsToViewport, token };
}

/**
 * Normalize saved TradingView namespace-prefixed option strings (e.g.
 * `"line.style_dashed"` → `"style_dashed"`, `"size.small"` → `"small"`)
 * against the prepared input schema's `options` list so imported/persisted
 * workspace inputs don't fail PineTS's strict option whitelist.
 */
export function normalizeInputOverrides(inputs: Record<string, InputValue>, schemas?: readonly InputSchema[]): Record<string, InputValue> {
    if (!schemas || schemas.length === 0) return inputs;
    let byKey: Map<string, readonly string[]> | null = null;
    let out: Record<string, InputValue> | null = null;
    for (const [k, val] of Object.entries(inputs)) {
        if (typeof val !== 'string') continue;
        const dot = val.lastIndexOf('.');
        if (dot <= 0 || dot >= val.length - 1) continue;
        if (!byKey) {
            byKey = new Map();
            for (const s of schemas) {
                if (s.options && s.options.length > 0) byKey.set(s.key, s.options);
            }
        }
        const opts = byKey.get(k);
        if (!opts || opts.includes(val)) continue;
        const bare = val.slice(dot + 1);
        if (opts.includes(bare)) {
            if (!out) out = { ...inputs };
            out[k] = bare;
        }
    }
    return out ?? inputs;
}

const GLOBAL_INDICATOR_CACHE = new Map<string, InstanceType<typeof Indicator>>();
const MAX_GLOBAL_INDICATOR_CACHE = 64;

/**
 * A fresh Indicator per (input, prop)-set: PineTS bakes input overrides at construction
 * and prop overrides via `.prop` writes, so reuse the last instance when both bags are
 * unchanged (live ticks / re-runs) to avoid re-transpiling on every poke.
 */
export function indicatorFor(
    cache: IndicatorCache,
    source: string,
    inputs: Record<string, InputValue>,
    props: Record<string, InputValue> = {},
    inputSchemas?: readonly InputSchema[],
): InstanceType<typeof Indicator> {
    const effectiveInputs = normalizeInputOverrides(inputs, inputSchemas);
    const key = JSON.stringify([effectiveInputs, props]);
    const globalKey = `${source}\0${key}`;
    if (cache.lastKey === key && cache.lastInd) {
        return cache.lastInd;
    }
    const cached = GLOBAL_INDICATOR_CACHE.get(globalKey);
    if (cached) {
        // refresh LRU order
        GLOBAL_INDICATOR_CACHE.delete(globalKey);
        GLOBAL_INDICATOR_CACHE.set(globalKey, cached);
        cache.lastInd = cached;
        cache.lastKey = key;
        return cached;
    }
    const ind = new Indicator(source, effectiveInputs);
    applyProps(ind, props);
    if (GLOBAL_INDICATOR_CACHE.size >= MAX_GLOBAL_INDICATOR_CACHE) {
        const oldestKey = GLOBAL_INDICATOR_CACHE.keys().next().value;
        if (oldestKey !== undefined) GLOBAL_INDICATOR_CACHE.delete(oldestKey);
    }
    GLOBAL_INDICATOR_CACHE.set(globalKey, ind);
    cache.lastInd = ind;
    cache.lastKey = key;
    return ind;
}

const HOST_PINE_BUDGET_OPTS = {
    maxLoops: 5_000_000,
    maxFunctionCalls: 5_000_000,
    maxBars: 500_000,
    maxWorkUnits: 500_000_000,
    maxMemoryBytes: 256 * 1024 * 1024,
    maxProviderRawBars: 1_000_000,
    maxProviderCalls: 1_000_000,
} as const;

const STATIC_PINE_DEADLINE_MS = 15_000;

/** Shared secondary-series cache reusable across all sessions inside one worker. */
export interface SecondarySeriesCache {
    tail: Map<string, {
        lastFetchMs: number;
        lastSig: string;
        rev: number;
        lastTail: PineKline[];
        inflight?: Promise<PineKline[]>;
    }>;
    init: Map<string, { fetchedAt: number; promise: Promise<PineKline[]> }>;
}

const MAX_SEC_INIT_CACHE_ENTRIES = 32;

export function pruneSecInitCache(
    cache: Map<string, { fetchedAt: number; promise: Promise<PineKline[]> }>,
    now: number,
): void {
    if (cache.size < 8) return;
    for (const [k, entry] of cache) {
        if (now - entry.fetchedAt >= SECONDARY_CALENDAR_TAIL_TTL_MS) cache.delete(k);
    }
    while (cache.size >= MAX_SEC_INIT_CACHE_ENTRIES) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey === undefined) break;
        cache.delete(oldestKey);
    }
}

export function createSecondarySeriesCache(): SecondarySeriesCache {
    return { tail: new Map(), init: new Map() };
}

/**
 * `calc_bars_count` (the declaration property, overridable from the indicator's Properties) caps
 * how many trailing chart bars a script executes over — the same "maximum bars to calculate on"
 * budget TradingView's declaration exposes. 0 / unset / non-finite = the full loaded history.
 * Heavy scripts (200+ bar EMA warmups still settle within ~1000 bars; session levels need ~24 h)
 * can drop from a 6000-bar 1m budget to ~1600 bars and finish a cold load in a fraction of the time.
 */
export function calcBarsLimit(props: Record<string, InputValue> | undefined, prepared: PreparedScript): number {
    let raw: unknown = props?.calc_bars_count;
    if (raw === undefined && prepared.props) raw = prepared.props.find((p) => p.key === 'calc_bars_count')?.defval;
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

/** Run a prepared script once over `bars`, returning the neutral model + alerts/warnings. */
export async function runPineStatic(opts: {
    ind: InstanceType<typeof Indicator>;
    bars: OHLCV[];
    market: ExecutionMarket;
    visibleRange: VisibleBarRange | undefined;
    prepared: PreparedScript;
    instanceId: string;
    inputs: Record<string, InputValue>;
    props?: Record<string, InputValue>;
    fetchSeries: FetchSeries | undefined;
    /** Host order-flow source behind `request.footprint()`; absent ≡ the call answers `na`. */
    footprints?: FootprintSource;
    /** Optional worker-level shared secondary cache to coalesce MTF/LTF fetches across sessions. */
    secCache?: SecondarySeriesCache;
    /** Optional abort signal to cancel an in-flight static run immediately on stop/supersede. */
    signal?: AbortSignal;
    /** Optional pre-converted klines array (when the worker incrementally maintains klines across static ticks). */
    precomputedKlines?: PineKline[];
}): Promise<PineRunResult> {
    const { ind, bars: allBars, market, visibleRange, prepared, instanceId, inputs, props, fetchSeries, footprints, secCache, signal, precomputedKlines } = opts;
    ensurePineTablePatch();
    ensurePineMarkerPatch();
    // Honor the script's calc_bars_count cap: run over only the trailing N bars (anchorTime below
    // points at this slice's first bar, which is how the host already aligns tail-anchored models).
    const barLimit = calcBarsLimit(props, prepared);
    const cut = barLimit > 0 && allBars.length > barLimit ? allBars.length - barLimit : 0;
    const bars = cut > 0 ? allBars.slice(cut) : allBars;
    const rawKlines = precomputedKlines ?? toKlines(bars, market.timeframe, market.symbolInfo, Date.now(), marketSession(market));
    const klines = cut > 0 && rawKlines.length === allBars.length ? rawKlines.slice(cut) : rawKlines;
    const initCache = secCache?.init;
    const source = {
        getMarketData: (sym?: string, tf?: string, limit?: number, sDate?: number, eDate?: number) => {
            if (isChartSeries(sym, tf, market)) return Promise.resolve(klines);
            const session = marketSession(market);
            const initKey = `${sym ?? ''}|${tf ?? ''}|${String(session ?? '')}|${limit ?? ''}|${sDate ?? ''}|${eDate ?? ''}`;
            const now = Date.now();
            const ttl = isCalendarTimeframe(tf) ? SECONDARY_CALENDAR_TAIL_TTL_MS : secondaryIntradayTailTtlMs(tf);
            const cached = initCache?.get(initKey);
            if (cached && now - cached.fetchedAt < ttl) {
                return cached.promise;
            }
            const promise = secondaryKlines(fetchSeries, sym, tf, limit, sDate, eDate, syminfoForSymbol(market, sym), session)
                .catch((err) => {
                    initCache?.delete(initKey);
                    throw err;
                });
            if (initCache) {
                pruneSecInitCache(initCache, now);
                initCache.set(initKey, { fetchedAt: now, promise });
            }
            return promise;
        },
        getSymbolInfo: async (sym?: string) => syminfoForSymbol(market, sym),
        ...footprintSurface(footprints, () => market.symbol, () => market.timeframe, () => seriesEnd(klines, market.timeframe)),
    };
    const pine = new PineTS(source as never, chartTickerOf(market), market.timeframe, klines.length, undefined, undefined, {
        ...HOST_PINE_BUDGET_OPTS,
        deadline: Date.now() + STATIC_PINE_DEADLINE_MS,
        ...(signal ? { signal } : {}),
    });
    const libraries = (prepared.token as PineToken).libraries;
    if (libraries) pine.setImportResolver(linkerFor(libraries));
    await pine.ready();
    // Feed the chart viewport so `chart.left/right_visible_bar_time` resolve to the
    // visible window; a no-op for scripts that don't reference those built-ins.
    if (visibleRange) pine.setVisibleRange(visibleRange.left, visibleRange.right);
    const ctx = (await pine.run(ind)) as PineCtx;
    const reactsToViewport = typeof pine.usesVisibleRange === 'function' ? pine.usesVisibleRange() : false;

    return {
        model: declarationExecuted(ctx) ? pineCtxToModel(ctx, instanceId, prepared, inputs, props ?? {}, bars[0]?.time) : null,
        alerts: (ctx.alerts ?? []).map(mapAlert),
        warnings: (ctx.warnings ?? []).map(mapWarning),
        reactsToViewport,
        ctx, // raw run context — engines derive read-only snapshots from it (never exposed live)
    };
}

/**
 * Map a PineTS run/stream context to the neutral indicator model. `anchorTime` is the
 * time of the FIRST bar this run executed over — index-aligned renderers align the
 * model's dense arrays and `bar_index` drawings to the chart through it (offset 0 when
 * the run spanned the whole chart, the norm).
 */
export function pineCtxToModel(ctx: unknown, instanceId: string, prepared: PreparedScript, inputs: Record<string, InputValue>, props: Record<string, InputValue>, anchorTime?: number): IndicatorModel {
    const { model } = toScene(normalizeContext(ctx), instanceId);
    // Pane routing must follow the DECLARATION. Vela re-routes an indicator's pane when
    // the first computed model's `overlay` disagrees with the prepared meta, and the
    // runtime context is a lossy source for that flag — the strategy runtime drops
    // positional declaration args, so `strategy("S", "s", true)` executes with
    // `config.overlay: false` and would tear the placeholder off the price pane. The
    // statically scanned declaration is the truth; a host's prop override
    // (`setProps({ overlay })`, mutable per the Pine spec) is the one legitimate
    // runtime divergence and stays on top of it.
    const overlay = typeof props.overlay === 'boolean' ? props.overlay : (prepared.token as PineToken).declaredOverlay;
    if (overlay !== undefined) {
        model.overlay = overlay;
        model.paneHint = overlay ? 'price' : 'new';
    }
    model.inputs = prepared.inputs;
    model.inputValues = { ...defaultsOf(prepared.inputs), ...normalizeInputOverrides(inputs, prepared.inputs) };
    if (prepared.props) {
        model.props = prepared.props;
        model.propValues = { ...defaultsOf(prepared.props), ...props };
    }
    if (anchorTime != null) model.anchorTime = anchorTime;
    return model;
}

/** The trading session the request names (`market.session`: 'regular' | 'extended' | 'all');
 *  undefined when absent (older hosts, sessionless charts) — callers then fall back
 *  to the syminfo/bars inference. */
function marketSession(market: ExecutionMarket): 'regular' | 'extended' | 'all' | undefined {
    const s = (market as { session?: unknown }).session;
    return s === 'regular' || s === 'extended' || s === 'all' ? s : undefined;
}

/** Klines for a secondary (non-chart) series via Vela's cache-backed gateway. */
export async function secondaryKlines(
    fetchSeries: FetchSeries | undefined,
    sym: string | undefined,
    tf: string | undefined,
    limit?: number,
    sDate?: number,
    eDate?: number,
    syminfo?: Record<string, unknown>,
    session?: unknown,
): Promise<PineKline[]> {
    if (!fetchSeries || !sym || !tf) return [];
    const range: Record<string, unknown> = { from: sDate, to: eDate, limit };
    if (session === 'regular' || session === 'extended' || session === 'all') {
        range.session = session;
    }
    const bars = await fetchSeries(sym, tf, range as never);
    return toKlines(bars, tf, syminfo, Date.now(), session);
}

/** The streaming provider a live PineTS session polls (see {@link makeLiveProvider}). */
export interface LiveProvider extends FootprintSurface {
    markDirty(): void;
    getMarketData(ticker: string, tf: string, limit?: number, sDate?: number, eDate?: number): Promise<unknown[]>;
    getSymbolInfo(ticker?: string): Promise<Record<string, unknown>>;
}

/**
 * A provider adapter that serves the chart's OWN live bars to a streaming PineTS
 * instance (no extra network). Dedupes so the stream only re-executes when the
 * bars actually change (or when `markDirty()` forces it, e.g. on a visible-range
 * change). Mirrors `IProvider.getMarketData(ticker, tf, limit, sDate, eDate)`:
 * `sDate == null` = the stream's initial full-history load; non-null = a live
 * poll for the tail, where an EMPTY result means "no change — skip execution".
 * Shared by the in-process live engine and the worker's streaming session (the
 * only difference is how `getBars` is backed: a closure vs a message-fed array).
 * `footprints` (optional) becomes the provider's `getFootprintData` surface — the
 * stream re-reads the forming bar's footprint whenever its OHLCV signature moves.
 */
/** Calendar/HTF settlement timeframes whose bars do not change on intraday quote ticks. */
function isCalendarTimeframe(tf: string | undefined): boolean {
    if (!tf) return false;
    return /^\d*[DWM]$/i.test(tf.trim());
}

/** Secondary `request.security()` tail refresh TTLs inside a live streaming session. */
const SECONDARY_CALENDAR_TAIL_TTL_MS = 300_000;
const SECONDARY_INIT_COALESCE_TTL_MS = 10_000;

function secondaryIntradayTailTtlMs(tf: string | undefined): number {
    const mins = tfMinutesFor(tf);
    if (mins == null || mins <= 1) return 10_000;
    if (mins <= 5) return 15_000;
    if (mins <= 15) return 30_000;
    return 60_000;
}

export function makeLiveProvider(
    getBars: () => OHLCV[],
    getMarket: () => ExecutionMarket,
    fetchSeries: FetchSeries | undefined,
    footprints?: FootprintSource,
    secCache?: SecondarySeriesCache,
): LiveProvider {
    let lastKey = '';
    let dirty = false;
    let inferredExtended: boolean | undefined;
    // Per-worker (when shared) or per-session secondary cache/throttle: prevents
    // `PineTS.updateTail()` from re-fetching unchanged Daily/Weekly/Monthly settlement
    // bars or hammering intraday HTF/LTF histories across multiple indicators.
    const secTailState = secCache?.tail ?? new Map<string, {
        lastFetchMs: number;
        lastSig: string;
        rev: number;
        lastTail: PineKline[];
        inflight?: Promise<PineKline[]>;
    }>();
    const secTailDeliveredRev = new Map<string, number>();
    const secInitCache = secCache?.init ?? new Map<string, { fetchedAt: number; promise: Promise<PineKline[]> }>();
    const effectiveSession = (bars: OHLCV[], tailBars: OHLCV[] | null, market: ExecutionMarket): 'regular' | 'extended' | 'all' | undefined => {
        const declared = marketSession(market);
        if (declared !== undefined) return declared;
        if (bars.length === 0) return undefined;
        if (inferredExtended === undefined) inferredExtended = inferExtendedSession(bars, market.symbolInfo);
        else if (!inferredExtended && tailBars) inferredExtended = inferExtendedSession(tailBars, market.symbolInfo);
        return inferredExtended ? 'extended' : 'regular';
    };
    return {
        ...footprintSurface(footprints, () => getMarket().symbol, () => getMarket().timeframe, () => {
            const market = getMarket();
            const bars = getBars();
            return barsEnd(bars, market.timeframe, market.symbolInfo, effectiveSession(bars, null, market));
        }),
        markDirty: () => {
            dirty = true;
        },
        getMarketData: async (ticker, tf, limit, sDate, eDate) => {
            // Secondary series (request.security HTF/LTF/cross-symbol) → cache-backed gateway.
            const market = getMarket();
            if (!isChartSeries(ticker, tf, market)) {
                const session = marketSession(market);
                const secKey = `${ticker ?? ''}|${tf ?? ''}|${String(session ?? '')}`;
                const now = Date.now();
                // Live tail poll from PineTS._updateMarketData(): sDate set, eDate & limit omitted.
                const isTailPoll = sDate != null && eDate == null && limit == null;
                if (isTailPoll) {
                    const ttl = isCalendarTimeframe(tf) ? SECONDARY_CALENDAR_TAIL_TTL_MS : secondaryIntradayTailTtlMs(tf);
                    let st = secTailState.get(secKey);
                    if (!st) {
                        st = { lastFetchMs: 0, lastSig: '', rev: 0, lastTail: [] };
                        secTailState.set(secKey, st);
                    }
                    const filterFrom = (rows: PineKline[]) =>
                        rows.length === 0 ? rows : rows.filter((k) => k.openTime >= sDate);
                    if (st.inflight) {
                        return st.inflight.then((rows) => {
                            secTailDeliveredRev.set(secKey, st!.rev);
                            return filterFrom(rows);
                        });
                    }
                    if (st.lastFetchMs > 0 && now - st.lastFetchMs < ttl) {
                        const seenRev = secTailDeliveredRev.get(secKey) ?? 0;
                        if (st.rev > seenRev && st.lastTail.length > 0) {
                            secTailDeliveredRev.set(secKey, st.rev);
                            return filterFrom(st.lastTail);
                        }
                        return [];
                    }
                    const run = (async () => {
                        try {
                            const klines = await secondaryKlines(fetchSeries, ticker, tf, limit, sDate, eDate, syminfoForSymbol(market, ticker), session);
                            st!.lastFetchMs = Date.now();
                            if (klines.length === 0) return [];
                            const tailOnly = filterFrom(klines);
                            const last = tailOnly[tailOnly.length - 1];
                            if (!last) return [];
                            const sig = `${tailOnly.length}|${last.openTime}|${last.open}|${last.high}|${last.low}|${last.close}|${last.volume ?? 0}`;
                            if (sig === st!.lastSig) {
                                secTailDeliveredRev.set(secKey, st!.rev);
                                return [];
                            }
                            st!.lastSig = sig;
                            st!.rev += 1;
                            st!.lastTail = tailOnly;
                            secTailDeliveredRev.set(secKey, st!.rev);
                            return tailOnly;
                        } finally {
                            st!.inflight = undefined;
                        }
                    })();
                    st.inflight = run;
                    return run;
                }
                // Initial/historical secondary load: coalesce identical (symbol, tf, range) asks
                // when one script has multiple `request.security()` calls on the same HTF series.
                const initKey = `${secKey}|${limit ?? ''}|${sDate ?? ''}|${eDate ?? ''}`;
                const cachedInit = secInitCache.get(initKey);
                if (cachedInit && now - cachedInit.fetchedAt < SECONDARY_INIT_COALESCE_TTL_MS) {
                    return cachedInit.promise;
                }
                const initPromise = secondaryKlines(fetchSeries, ticker, tf, limit, sDate, eDate, syminfoForSymbol(market, ticker), session)
                    .then((klines) => {
                        // Seed tail state so a calendar HTF series doesn't immediately re-poll 1s later.
                        const last = klines[klines.length - 1];
                        const sig = last ? `1|${last.openTime}|${last.open}|${last.high}|${last.low}|${last.close}|${last.volume ?? 0}` : '';
                        const prev = secTailState.get(secKey);
                        const nextRev = prev?.rev ?? 0;
                        secTailState.set(secKey, { lastFetchMs: Date.now(), lastSig: sig, rev: nextRev, lastTail: [] });
                        secTailDeliveredRev.set(secKey, nextRev);
                        return klines;
                    })
                    .catch((err) => {
                        secInitCache.delete(initKey);
                        throw err;
                    });
                pruneSecInitCache(secInitCache, now);
                secInitCache.set(initKey, { fetchedAt: now, promise: initPromise });
                return initPromise;
            }
            const bars = getBars();
            // Initial load (no sDate): full history.
            if (sDate == null) {
                return toKlines(bars, market.timeframe, market.symbolInfo, Date.now(), effectiveSession(bars, null, market));
            }
            // Streaming update: check tail signature directly before converting any bars to klines.
            const last = bars[bars.length - 1];
            const hasTail = last != null && last.time >= sDate;
            const sig = hasTail ? `${bars.length}|${last.time}|${last.open}|${last.high}|${last.low}|${last.close}|${last.volume ?? 0}` : '';
            if (!dirty && sig === lastKey) return []; // unchanged → no re-execution
            dirty = false;
            lastKey = sig;
            if (!hasTail) return [];
            let start = bars.length - 1;
            while (start > 0 && bars[start - 1]!.time >= sDate) start -= 1;
            const tailBars = bars.slice(start);
            return toKlines(tailBars, market.timeframe, market.symbolInfo, Date.now(), effectiveSession(bars, tailBars, market));
        },
        getSymbolInfo: async (ticker) => syminfoForSymbol(getMarket(), ticker),
    };
}

/** A running live stream (see {@link openLiveStream}). */
export interface LiveStreamHandle {
    stop(): void;
    /** Wake an event-driven stream immediately when a live bar delta arrives. */
    wake(): void;
    setVisibleRange(left: number, right: number): void;
    /** Force the next poll through the provider's dedupe (e.g. after a viewport change). */
    markDirty(): void;
    /** The most recent raw run context (null before the first streamed evaluation). */
    lastCtx(): unknown;
}

/**
 * Open ONE persistent streaming PineTS session over the caller's bars: PineTS polls the
 * {@link makeLiveProvider} adapter (its dedupe makes quiet polls free) and re-executes only
 * the forming/new bars per tick; each emission maps to a neutral model stamped with the
 * stream's anchor (its first bar — the history is frozen at open, so a deepened chart needs
 * a REOPEN, not a poke). Shared by the in-process live engine and the worker's live
 * sessions — the transport differs, the session logic doesn't.
 */
export function openLiveStream(opts: {
    token: PineToken;
    cache: IndicatorCache;
    prepared: PreparedScript;
    inputs: Record<string, InputValue>;
    props?: Record<string, InputValue>;
    bars: () => OHLCV[];
    market: () => ExecutionMarket;
    fetchSeries?: FetchSeries;
    /** Host order-flow source behind `request.footprint()`; absent ≡ the call answers `na`. */
    footprints?: FootprintSource;
    visibleRange?: VisibleBarRange;
    /** Optional worker-level shared secondary cache to coalesce MTF/LTF fetches across sessions. */
    secCache?: SecondarySeriesCache;
    /** Optional abort signal propagated into PineTS ExecutionBudget. */
    signal?: AbortSignal;
    /** When true, sleep longer between idle polls and rely on `handle.wake()` when bars arrive. */
    eventDriven?: boolean;
    onModel(model: IndicatorModel): void;
    /** Optional incremental delta receiver: when supplied, steady-state live ticks send
     *  compact tail deltas instead of full IndicatorModels (and suppress no-op ticks). */
    onDelta?(delta: ModelDelta): void;
    onAlert?(alert: EngineAlert): void;
    onWarning?(warning: EngineWarning): void;
    onError?(error: Error): void;
}): LiveStreamHandle {
    // `calc_bars_count` cap: the live stream (like the static run) executes over only the
    // trailing N chart bars. The view is recomputed on every poll so new/updated bars still land,
    // while the initial drain — the expensive part — stays bounded to N bars.
    const barLimit = calcBarsLimit(opts.props, opts.prepared);
    const barsView = (): OHLCV[] => {
        const all = opts.bars();
        return barLimit > 0 && all.length > barLimit ? all.slice(-barLimit) : all;
    };
    const bars = barsView();
    ensurePineTablePatch();
    ensurePineMarkerPatch();    
    const ind = indicatorFor(opts.cache, opts.token.source, opts.inputs, opts.props ?? {}, opts.prepared.inputs);
    const anchorTime = bars[0]?.time;
    // pageSize = full length: the initial drain must emit ONE complete model (a smaller
    // page would mount a partial one); ≥1 so an empty array can't zero the page size.
    const initialLen = Math.max(1, bars.length);
    const provider = makeLiveProvider(barsView, opts.market, opts.fetchSeries, opts.footprints, opts.secCache);
    const pine = new PineTS(provider as never, chartTickerOf(opts.market()), opts.market().timeframe, initialLen, undefined, undefined, {
        ...HOST_PINE_BUDGET_OPTS,
        ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (opts.token.libraries) pine.setImportResolver(linkerFor(opts.token.libraries));
    if (opts.visibleRange) pine.setVisibleRange(opts.visibleRange.left, opts.visibleRange.right);
    const evt = pine.stream(ind, {
        live: true,
        interval: opts.eventDriven ? 60_000 : 1000,
        minTickDelayMs: opts.eventDriven ? 0 : 1000,
        pageSize: initialLen,
    }) as {
        on(e: string, cb: (arg: unknown) => void): void;
        stop(): void;
        wake?(): void;
    };
    let stopped = false;
    let lastCtx: unknown = null;
    // Worker-mode delta streams never read `lastModel` inside the worker — skip retaining
    // a duplicate full IndicatorModel and slicing O(N) series arrays on every tick.
    const patcher = new LiveModelPatcher({ retainModel: !opts.onDelta });
    const buildFull = (c: unknown): IndicatorModel =>
        pineCtxToModel(c, opts.token.instanceId, opts.prepared, opts.inputs, opts.props ?? {}, anchorTime);
    evt.on('data', (ctx) => {
        if (stopped) return;
        lastCtx = ctx;
        // A tick that never executed the script body (a stream opened over zero bars)
        // carries no declaration — emit nothing rather than a fabricated default model
        // (same rule as runPineStatic's null model).
        if (!declarationExecuted(ctx)) return;
        try {
            if (opts.onDelta) {
                const outcome = patcher.process(ctx, opts.token.instanceId, buildFull);
                if (outcome.kind === 'full') opts.onModel(outcome.model);
                else if (outcome.kind === 'delta') opts.onDelta(outcome.delta);
            } else {
                const model = patcher.processAsModel(ctx, opts.token.instanceId, buildFull);
                if (model) opts.onModel(model);
            }
        } catch (err) {
            opts.onError?.(err instanceof Error ? err : new Error(String(err)));
        }
    });
    evt.on('alert', (a) => opts.onAlert?.(mapAlert(a as never)));
    evt.on('warning', (w) => opts.onWarning?.(mapWarning(w as never)));
    evt.on('error', (e) => opts.onError?.(e instanceof Error ? e : new Error(String(e))));
    return {
        stop: () => {
            stopped = true;
            evt.stop();
        },
        wake: () => {
            if (!stopped) evt.wake?.();
        },
        setVisibleRange: (left, right) => {
            pine.setVisibleRange(left, right);
            provider.markDirty();
            if (!stopped) evt.wake?.();
        },
        markDirty: () => {
            provider.markDirty();
            if (!stopped) evt.wake?.();
        },
        lastCtx: () => lastCtx,
    };
}

interface PineCtx {
    alerts?: RawAlert[];
    warnings?: RawWarning[];
}
interface RawAlert {
    id?: unknown;
    message?: unknown;
    title?: string;
    time?: unknown;
    bar_index?: unknown;
    freq?: string;
}
interface RawWarning {
    message?: unknown;
    method?: string;
    bar?: unknown;
}

function defaultsOf(inputs: PreparedScript['inputs']): Record<string, InputValue> {
    const out: Record<string, InputValue> = {};
    for (const input of inputs) out[input.key] = input.defval;
    return out;
}

export function mapAlert(a: RawAlert): EngineAlert {
    return {
        id: String(a.id ?? ''),
        message: String(a.message ?? ''),
        title: a.title,
        time: Number(a.time ?? 0),
        barIndex: Number(a.bar_index ?? 0),
        freq: a.freq,
    };
}

export function mapWarning(w: RawWarning): EngineWarning {
    return { message: String(w.message ?? ''), method: w.method, bar: Number(w.bar ?? 0) };
}
