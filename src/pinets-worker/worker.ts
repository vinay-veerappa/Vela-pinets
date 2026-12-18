import {
    preparePineWithLibraries,
    indicatorFor,
    runPineStatic,
    openLiveStream,
    createSecondarySeriesCache,
    toKlines,
    type IndicatorCache,
    type PineLibraryImport,
    type PineLibraryResolver,
    type PineToken,
    type LiveStreamHandle,
} from '../pinets/runtime';
import { snapshotFromCtx } from '../pinets/contextSnapshot';
import { isSeriesRefusal, refusalError, refusalFields, rememberRefusals } from '../pinets/refusals';
import type { OHLCV } from '@luxalgo/vela/plugin';
import type { InputValue } from '@luxalgo/vela/plugin';
import type { PreparedScript, ExecutionMarket, VisibleBarRange, FetchSeries } from '@luxalgo/vela/plugin';
import type { FootprintBar, FootprintSource } from '../pinets/footprints';
import type { MainToWorker, WorkerToMain } from './protocol';

/**
 * The worker entry: runs the shared PineTS `runtime` off the main thread. Built as
 * a self-contained IIFE bundle (`vela.pinets-worker.global.js`) and spawned by
 * `PineWorkerEngine`. Two session kinds:
 * - **static**: each `execute`/`update`/`setVisibleRange`/`notifyBars` triggers a
 *   fresh full run and posts the neutral model back;
 * - **live**: ONE persistent `pine.stream(...)` context polls a worker-local bar
 *   array that `bars` messages keep current — a tick sends one bar across and
 *   PineTS re-executes only the forming bar (true incremental streaming).
 */

/** Minimal worker-global surface (avoids needing the "webworker" tsconfig lib). */
interface WorkerScope {
    postMessage(message: unknown): void;
    addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
}
const ctx = self as unknown as WorkerScope;
const post = (msg: WorkerToMain): void => ctx.postMessage(msg);

interface Session {
    id: number;
    mode: 'static' | 'live';
    prepared: PreparedScript;
    market: ExecutionMarket;
    bars: OHLCV[];
    inputs: Record<string, InputValue>;
    props: Record<string, InputValue>;
    visibleRange?: VisibleBarRange;
    cache: IndicatorCache;
    stopped: boolean;
    /** Raw context of the most recent evaluation (static run or streamed tick). */
    lastCtx: unknown;
    /**
     * The chart's history backfill is still in progress (policy A): hold every run —
     * merging state changes meanwhile — until history completes. For a STATIC session
     * the first `notifyBars` releases it (the main thread posts one only for
     * `'complete'`/ticks, never for backfill chunks), and skipped runs still ack with
     * `done` so the main thread's pending-run bookkeeping balances. For a LIVE session
     * the `restart: true` bars message (the 'complete' snapshot) starts the stream.
     */
    deferred: boolean;
    /** Serializes a STATIC session's runs FIFO — see {@link enqueueRun}. */
    chain: Promise<void>;
    /** LIVE only: the persistent stream handle; null until started (deferred) and after stop. */
    stream: LiveStreamHandle | null;
    /** The main thread's footprint source, proxied — undefined when the engine has none. */
    footprints: FootprintSource | undefined;
    /** The proxied gateway, per session: a series the source refused is never asked for again. */
    fetchSeries: FetchSeries;
    /** Progressive Stage 1 tail size (0 = disabled, single full pass). */
    tailBars: number;
    /** True once a full-history static run has completed (prevents repeated Stage 1 previews on pan/tick). */
    hasCompletedFullRun: boolean;
    /** Monotonic generation counter to cancel stale Stage 1 previews or pending Stage 2 timers. */
    gen: number;
    /** Deferred Stage 2 full-history stream timer (live sessions only). */
    stage2Timer: ReturnType<typeof setTimeout> | null;
    /** Active run/stream AbortController — aborted immediately on stop/update/restart. */
    abort: AbortController | null;
    /** STATIC only: incrementally maintained klines cache avoiding full-history toKlines per tick. */
    klines: Array<Record<string, number>> | null;
    /** STATIC only: idle release timer for `lastCtx` (drops 45–140 MB raw contexts once idle). */
    lastCtxTimer: ReturnType<typeof setTimeout> | null;
}

const STATIC_LAST_CTX_TTL_MS = 30_000;
const TICK_TF_RE = /^\d*\s*[tT]$/;

function clearLastCtxTimer(s: Session): void {
    if (s.lastCtxTimer !== null) {
        clearTimeout(s.lastCtxTimer);
        s.lastCtxTimer = null;
    }
}

function scheduleLastCtxRelease(s: Session): void {
    clearLastCtxTimer(s);
    if (s.mode !== 'static' || s.lastCtx === null) return;
    s.lastCtxTimer = setTimeout(() => {
        s.lastCtxTimer = null;
        if (!s.stopped && s.mode === 'static') s.lastCtx = null;
    }, STATIC_LAST_CTX_TTL_MS);
}

function getOrBuildStaticKlines(s: Session): Array<Record<string, number>> {
    if (s.klines && s.klines.length === s.bars.length) return s.klines;
    const session = (s.market as { session?: unknown }).session;
    s.klines = toKlines(s.bars, s.market.timeframe, s.market.symbolInfo, Date.now(), session);
    return s.klines;
}

function applyStaticTailDelta(s: Session, tailBars: OHLCV[]): void {
    const prevLen = s.bars.length;
    for (const b of tailBars) applyWorkerBar(s, b);
    if (!s.klines || s.klines.length !== prevLen || tailBars.length === 0 || TICK_TF_RE.test((s.market.timeframe ?? '').trim())) {
        s.klines = null;
        return;
    }
    const session = (s.market as { session?: unknown }).session;
    const tailKlines = toKlines(tailBars, s.market.timeframe, s.market.symbolInfo, Date.now(), session);
    for (const k of tailKlines) {
        const last = s.klines[s.klines.length - 1];
        if (last && k.openTime === last.openTime) s.klines[s.klines.length - 1] = k;
        else if (!last || (k.openTime ?? 0) > (last.openTime ?? 0)) s.klines.push(k);
    }
    if (s.klines.length !== s.bars.length) s.klines = null;
}

const sharedSecCache = createSecondarySeriesCache();
const REQUEST_SECURITY_RE = /\brequest\.security(?:_lower_tf)?\b/;

function abortSessionWork(s: Session): void {
    if (s.abort) {
        s.abort.abort();
        s.abort = null;
    }
}

function nextAbortSignal(s: Session): AbortSignal {
    abortSessionWork(s);
    const ctrl = new AbortController();
    s.abort = ctrl;
    return ctrl.signal;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
    if (signal?.aborted) return true;
    const code = (err as { code?: unknown } | null)?.code;
    return code === 'CANCELLED';
}

function effectiveCalcBarsCount(s: Session): number {
    const raw = s.props.calc_bars_count ?? s.prepared.props?.find((p) => p.key === 'calc_bars_count')?.defval;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
}

/** True when two-stage tail-first execution should run a fast preview before full history. */
function shouldUseProgressiveTail(s: Session): boolean {
    if (s.hasCompletedFullRun) return false;
    if (s.tailBars <= 0 || s.bars.length <= s.tailBars * 2) return false;
    // Scripts using request.security / request.security_lower_tf would fetch and
    // execute all secondary contexts twice under Stage 1 + Stage 2 — run once on full depth.
    if (REQUEST_SECURITY_RE.test((s.prepared.token as PineToken).source)) return false;
    const calcBars = effectiveCalcBarsCount(s);
    if (calcBars > 0 && calcBars <= s.tailBars) return false;
    return true;
}

function clearStage2Timer(s: Session): void {
    if (s.stage2Timer !== null) {
        clearTimeout(s.stage2Timer);
        s.stage2Timer = null;
    }
}

/** A session's `error` message — a source's refusal keeps its fields, so the main thread rebuilds the same error. */
function errorMessage(sessionId: number, err: unknown): WorkerToMain {
    const message = err instanceof Error ? err.message : String(err);
    return { kind: 'error', sessionId, message, ...(isSeriesRefusal(err) ? { refusal: refusalFields(err) } : {}) };
}

const sessions = new Map<number, Session>();
const pendingFetch = new Map<number, { resolve: (bars: OHLCV[]) => void; reject: (err: Error) => void }>();
const pendingFootprints = new Map<number, { resolve: (bars: FootprintBar[]) => void; reject: (err: Error) => void }>();
const pendingImports = new Map<number, { resolve: (source: string | null) => void; reject: (err: Error) => void }>();
let fetchReqId = 0;

/**
 * Worker-side `fetchSeries`: the cache + network live on the main thread, so a
 * secondary fetch (request.security) round-trips there as a request/response pair.
 * PineTS awaits the provider's getMarketData, so awaiting this round-trip is fine.
 */
const fetchSeriesFor =
    (sessionId: number): FetchSeries =>
    (symbol, timeframe, range) =>
        new Promise<OHLCV[]>((resolve, reject) => {
            const reqId = ++fetchReqId;
            pendingFetch.set(reqId, { resolve, reject });
            post({ kind: 'fetchSeries', reqId, sessionId, symbol, timeframe, range });
        });

/**
 * Worker-side footprint source of one session: the same request/response pattern as
 * `fetchSeries`, answered by the engine's `footprints` option on the main thread.
 * PineTS awaits `getFootprintData` too, so the round-trip is transparent to the
 * script. Each ask names its session: the main thread listens to the source for it.
 */
const fetchFootprintsFor =
    (sessionId: number): FootprintSource =>
    (symbol, timeframe, range) =>
        new Promise<FootprintBar[]>((resolve, reject) => {
            const reqId = ++fetchReqId;
            pendingFootprints.set(reqId, { resolve, reject });
            post({ kind: 'fetchFootprints', reqId, sessionId, symbol, timeframe, range });
        });

/**
 * Worker-side import resolver: the engine's resolver is a main-thread function, so each
 * library a script imports round-trips there, like `fetchSeries`.
 */
const resolveImport: PineLibraryResolver = (path: string, info: PineLibraryImport) =>
    new Promise<string | null>((resolve, reject) => {
        const reqId = ++fetchReqId;
        pendingImports.set(reqId, { resolve, reject });
        const { user, name, version, importer } = info;
        post({ kind: 'resolveImport', reqId, path, info: { path, user, name, version, ...(importer ? { importer } : {}) } });
    });

/**
 * Enqueue a STATIC run on the worker-wide FIFO. Every session already shares this worker's
 * single thread, so letting several static runs execute interleaved bought no parallelism —
 * each one's wall-clock deadline (15 s, armed when its run begins) simply ticked while the
 * other sessions held the CPU. A cold tab with a pack of heavy indicators could stretch a
 * 2-second script past 15 s and report "Script execution deadline exceeded" for no reason.
 * One at a time, each run gets the whole thread and its own fresh deadline; the last-posted
 * model for a session is still the one that lands last (runs superseded while queued are
 * skipped by their generation, instead of executing stale bars). `runSession` never rejects
 * (it posts `error` instead), so the chain can't wedge.
 */
let staticChain: Promise<void> = Promise.resolve();
function enqueueRun(s: Session, gen: number = s.gen): void {
    // Each posted run is owed exactly one `done`/`error` ack by the main thread's
    // pending-run count, so a run skipped because it was superseded still acks.
    const skip = () => {
        if (!s.stopped) post({ kind: 'done', sessionId: s.id });
    };
    if (s.stopped) return;
    if (s.gen !== gen) {
        skip();
        return;
    }
    staticChain = staticChain
        .then(() => {
            if (s.stopped) return;
            if (s.gen !== gen) {
                skip();
                return;
            }
            return runSession(s);
        })
        .catch(() => {});
}

/** Reconcile one delta bar into a live session's local array (the applyBar pattern). */
function applyWorkerBar(s: Session, bar: OHLCV): void {
    const last = s.bars[s.bars.length - 1];
    if (last && bar.time === last.time) s.bars[s.bars.length - 1] = bar;
    else if (!last || bar.time > last.time) s.bars.push(bar);
    // older than the tip → stale duplicate from a tail overlap, drop
}

/** Open the persistent full-history live stream over `s.bars`. */
function openFullLiveStream(s: Session): void {
    s.stream?.stop();
    s.stream = null;
    s.lastCtx = null;
    if (s.stopped || s.bars.length === 0) return;
    const signal = nextAbortSignal(s);
    s.stream = openLiveStream({
        token: s.prepared.token as PineToken,
        cache: s.cache,
        prepared: s.prepared,
        inputs: s.inputs,
        props: s.props,
        bars: () => s.bars,
        market: () => s.market,
        fetchSeries: s.fetchSeries,
        footprints: s.footprints,
        visibleRange: s.visibleRange,
        secCache: sharedSecCache,
        signal,
        eventDriven: true,
        onModel: (model) => {
            s.hasCompletedFullRun = true;
            if (!s.stopped) post({ kind: 'model', sessionId: s.id, model });
        },
        onDelta: (delta) => {
            if (!s.stopped) post({ kind: 'modelDelta', sessionId: s.id, delta });
        },
        onAlert: (alert) => {
            if (!s.stopped) post({ kind: 'alert', sessionId: s.id, alert });
        },
        onWarning: (warning) => {
            if (!s.stopped) post({ kind: 'warning', sessionId: s.id, warning });
        },
        onError: (e) => {
            if (!s.stopped && !isAbortError(e, signal)) post(errorMessage(s.id, e));
        },
    });
}

/**
 * Stage 1 (fast tail preview) → Stage 2 (full-history live stream):
 * Computes the last `s.tailBars` bars first and posts a tail-anchored model (`anchorTime`)
 * so the chart paints immediately, then yields briefly and promotes to the full-history
 * incremental stream. Any `stop`, `update`, or `restart` bumps `s.gen` and cancels cleanly.
 */
async function runLiveTailThenFull(s: Session, gen: number): Promise<void> {
    const signal = nextAbortSignal(s);
    try {
        const token = s.prepared.token as PineToken;
        const tail = s.bars.slice(-s.tailBars);
        const outcome = await runPineStatic({
            ind: indicatorFor(s.cache, token.source, s.inputs, s.props, s.prepared.inputs),
            bars: tail,
            market: s.market,
            visibleRange: s.visibleRange,
            prepared: s.prepared,
            instanceId: token.instanceId,
            inputs: s.inputs,
            props: s.props,
            fetchSeries: s.fetchSeries,
            footprints: s.footprints,
            secCache: sharedSecCache,
            signal,
        });
        if (s.stopped || s.gen !== gen) return;
        s.lastCtx = outcome.ctx;
        if (outcome.model) post({ kind: 'model', sessionId: s.id, model: outcome.model });
        // Yield briefly so the main thread paints Stage 1 and merges any incoming tick deltas
        // into `s.bars` before Stage 2 opens the full-history stream.
        s.stage2Timer = setTimeout(() => {
            s.stage2Timer = null;
            if (!s.stopped && s.gen === gen) openFullLiveStream(s);
        }, 50);
    } catch (err) {
        if (!s.stopped && s.gen === gen && !isAbortError(err, signal)) post(errorMessage(s.id, err));
    }
}

/**
 * (Re)start a live session's persistent stream over its CURRENT local array. For large
 * histories (`bars.length > tailBars * 2`), paints a fast Stage 1 tail preview first and
 * promotes to the full-history live stream in the background.
 */
function startStream(s: Session): void {
    clearStage2Timer(s);
    abortSessionWork(s);
    s.stream?.stop();
    s.stream = null;
    const gen = ++s.gen;
    if (s.stopped || s.bars.length === 0) return;
    if (shouldUseProgressiveTail(s)) {
        void runLiveTailThenFull(s, gen);
        return;
    }
    openFullLiveStream(s);
}

async function runSession(s: Session): Promise<void> {
    if (s.stopped) return;
    const gen = s.gen;
    const signal = nextAbortSignal(s);
    try {
        const token = s.prepared.token as PineToken;
        if (shouldUseProgressiveTail(s)) {
            const tail = s.bars.slice(-s.tailBars);
            const preview = await runPineStatic({
                ind: indicatorFor(s.cache, token.source, s.inputs, s.props, s.prepared.inputs),
                bars: tail,
                market: s.market,
                visibleRange: s.visibleRange,
                prepared: s.prepared,
                instanceId: token.instanceId,
                inputs: s.inputs,
                props: s.props,
                fetchSeries: s.fetchSeries,
                footprints: s.footprints,
                secCache: sharedSecCache,
                signal,
            });
            if (s.stopped) return;
            if (s.gen === gen && preview.model) {
                s.lastCtx = preview.ctx;
                post({ kind: 'model', sessionId: s.id, model: preview.model });
            }
            // Yield a turn so stop/update messages can preempt Stage 2.
            await new Promise<void>((r) => setTimeout(r, 0));
            if (s.stopped) return;
            if (s.gen !== gen) {
                post({ kind: 'done', sessionId: s.id });
                return;
            }
        }
        const outcome = await runPineStatic({
            ind: indicatorFor(s.cache, token.source, s.inputs, s.props, s.prepared.inputs),
            bars: s.bars,
            market: s.market,
            visibleRange: s.visibleRange,
            prepared: s.prepared,
            instanceId: token.instanceId,
            inputs: s.inputs,
            props: s.props,
            fetchSeries: s.fetchSeries,
            footprints: s.footprints,
            secCache: sharedSecCache,
            signal,
            precomputedKlines: getOrBuildStaticKlines(s),
        });
        if (s.stopped) return;
        if (s.gen !== gen) {
            post({ kind: 'done', sessionId: s.id });
            return;
        }
        post({ kind: 'reactsToViewport', sessionId: s.id, value: outcome.reactsToViewport });
        for (const a of outcome.alerts) post({ kind: 'alert', sessionId: s.id, alert: a });
        for (const w of outcome.warnings) post({ kind: 'warning', sessionId: s.id, warning: w });
        s.lastCtx = outcome.ctx;
        scheduleLastCtxRelease(s);
        if (outcome.model) s.hasCompletedFullRun = true;
        // A null model = the run never executed (zero bars): post no model, but still
        // ack with 'done' so the main thread's pending-run bookkeeping balances.
        if (outcome.model) post({ kind: 'model', sessionId: s.id, model: outcome.model });
        post({ kind: 'done', sessionId: s.id });
    } catch (err) {
        if (s.stopped) return;
        if (s.gen !== gen || isAbortError(err, signal)) {
            post({ kind: 'done', sessionId: s.id });
            return;
        }
        post(errorMessage(s.id, err));
    }
}

ctx.addEventListener('message', (event) => {
    const msg = event.data as MainToWorker;
    switch (msg.kind) {
        case 'prepare':
            preparePineWithLibraries(msg.source, msg.instanceId, msg.defaultProps, msg.propsVisibility, msg.importResolver ? resolveImport : undefined).then(
                (prepared) => post({ kind: 'prepared', reqId: msg.reqId, prepared }),
                (err: unknown) => post({ kind: 'prepared', reqId: msg.reqId, error: err instanceof Error ? err.message : String(err) }),
            );
            return;
        case 'execute': {
            const s: Session = {
                id: msg.sessionId,
                mode: msg.mode ?? 'static',
                prepared: msg.prepared,
                market: msg.market,
                bars: msg.bars,
                inputs: msg.inputs,
                props: msg.props ?? {},
                visibleRange: msg.visibleRange,
                cache: {},
                stopped: false,
                deferred: msg.historyState === 'backfill',
                chain: Promise.resolve(),
                stream: null,
                lastCtx: null,
                footprints: msg.footprints ? fetchFootprintsFor(msg.sessionId) : undefined,
                fetchSeries: rememberRefusals(fetchSeriesFor(msg.sessionId)),
                tailBars: msg.progressiveTailBars ?? 0,
                hasCompletedFullRun: false,
                gen: 0,
                stage2Timer: null,
                abort: null,
                klines: null,
                lastCtxTimer: null,
            };
            sessions.set(s.id, s);
            if (s.mode === 'live') {
                if (!s.deferred) startStream(s); // deferred streams start on the 'complete' restart snapshot
                return; // live sessions never ack — the main thread doesn't count their runs
            }
            if (s.deferred) post({ kind: 'done', sessionId: s.id }); // held run, acked
            else enqueueRun(s);
            return;
        }
        case 'update': {
            const s = sessions.get(msg.sessionId);
            if (!s) return;
            s.inputs = { ...s.inputs, ...msg.inputs };
            if (msg.props) s.props = { ...s.props, ...msg.props };
            if (s.mode === 'live') {
                if (!s.deferred) startStream(s); // re-stream with the merged inputs/props baked in
                return;
            }
            if (s.deferred) post({ kind: 'done', sessionId: s.id }); // merged; the deferred first run picks it up
            else {
                s.gen += 1;
                abortSessionWork(s);
                enqueueRun(s);
            }
            return;
        }
        case 'setVisibleRange': {
            const s = sessions.get(msg.sessionId);
            if (!s) return;
            s.visibleRange = msg.range;
            if (s.mode === 'live') {
                // Defensive — live mode excludes viewport-dependent scripts, but honor it.
                s.stream?.setVisibleRange(msg.range.left, msg.range.right);
                return;
            }
            if (s.deferred) post({ kind: 'done', sessionId: s.id }); // merged; the deferred first run picks it up
            else {
                s.gen += 1;
                abortSessionWork(s);
                enqueueRun(s);
            }
            return;
        }
        case 'notifyBars': {
            const s = sessions.get(msg.sessionId);
            if (!s || s.mode === 'live') return; // live bars travel via 'bars' deltas, never full snapshots
            if (msg.delta) {
                applyStaticTailDelta(s, msg.bars);
            } else {
                s.bars = msg.bars;
                s.klines = null;
            }
            s.deferred = false; // only 'complete'/tick notifications reach the worker — run now
            s.gen += 1;
            abortSessionWork(s);
            enqueueRun(s);
            return;
        }
        case 'bars': {
            const s = sessions.get(msg.sessionId);
            if (!s || s.mode !== 'live') return;
            if (msg.restart) {
                // Full snapshot: history completed (or a restart) — stream over the whole depth.
                s.bars = msg.bars;
                s.deferred = false;
                startStream(s);
                return;
            }
            // Tail delta: merge into worker-local array and wake event-driven stream immediately.
            for (const b of msg.bars) applyWorkerBar(s, b);
            s.stream?.wake();
            return;
        }
        case 'getContext': {
            const s = sessions.get(msg.sessionId);
            const ctx = s ? (s.mode === 'live' ? (s.stream?.lastCtx() ?? null) : s.lastCtx) : null;
            const phase = !s || s.stopped ? 'idle' : s.mode === 'live' ? 'streaming' : 'idle';
            post({ kind: 'contextResult', reqId: msg.reqId, snapshot: ctx == null ? null : snapshotFromCtx(ctx, phase, msg.select) });
            return;
        }
        case 'stop': {
            const s = sessions.get(msg.sessionId);
            if (s) {
                s.stopped = true;
                s.gen += 1;
                clearStage2Timer(s);
                clearLastCtxTimer(s);
                abortSessionWork(s);
                s.stream?.stop(); // null-safe: a deferred live session never started
                s.stream = null;
                s.lastCtx = null;
                s.klines = null;
            }
            sessions.delete(msg.sessionId);
            return;
        }
        case 'fetchSeriesResult': {
            const p = pendingFetch.get(msg.reqId);
            if (!p) return;
            pendingFetch.delete(msg.reqId);
            if (msg.error) p.reject(msg.refusal ? refusalError(msg.error, msg.refusal) : new Error(msg.error));
            else p.resolve(msg.bars ?? []);
            return;
        }
        case 'fetchFootprintsResult': {
            const p = pendingFootprints.get(msg.reqId);
            if (!p) return;
            pendingFootprints.delete(msg.reqId);
            if (msg.error) p.reject(new Error(msg.error));
            else p.resolve(msg.bars ?? []);
            return;
        }
        case 'resolveImportResult': {
            const p = pendingImports.get(msg.reqId);
            if (!p) return;
            pendingImports.delete(msg.reqId);
            if (msg.error) p.reject(new Error(msg.error));
            else p.resolve(msg.source ?? null);
            return;
        }
    }
});
