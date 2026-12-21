import type {
    ScriptingEngine,
    EngineCapabilities,
    PreparedScript,
    ExecutionRequest,
    ExecutionHandlers,
    ExecutionSession,
    EngineContextSnapshot,
} from '@luxalgo/vela/plugin';
import type { OHLCV } from '@luxalgo/vela/plugin';
import type { BarRange } from '@luxalgo/vela/plugin';
import type { InputValue } from '@luxalgo/vela/plugin';
import type { MainToWorker, WorkerToMain, WorkerLike } from './protocol';
import { calcBarsLimit, type PineLibraryImport, type PineLibraryResolver, type PropsFilter } from '../pinets/runtime';
import { watchFootprints, type FootprintRange, type FootprintSource, type FootprintWatch } from '../pinets/footprints';
import { isSeriesRefusal, refusalError, refusalFields } from '../pinets/refusals';
import { applyModelDelta } from '../pinets/livePatch';
import type { IndicatorModel } from '@luxalgo/vela/plugin';
import workerCode from 'inline-worker:./worker.ts';

export interface PineWorkerOptions {
    /**
     * Override the worker source. By default the worker is inlined into the bundle
     * and spawned from a Blob URL (no separate file, no URL to configure); set this
     * to load a hosted worker file instead — e.g. under a CSP that blocks `blob:`.
     */
    workerUrl?: string;
    /** Worker factory — tests inject a fake; defaults to the inlined Blob worker. */
    createWorker?: () => WorkerLike;
    /**
     * Host-level defaults for declaration props (`initial_capital`, `precision`, …),
     * applied BENEATH source-declared values: a script that declares the prop keeps
     * its own value; a script that omits it gets the host's default instead of the
     * Pine spec one. Folded into the props schema's `defval`s at prepare, so the
     * settings dialog opens on them and "Reset defaults" restores them.
     */
    defaultProps?: Record<string, InputValue>;
    /**
     * Which scripts publish the declaration-props schema (drives whether the
     * settings dialog shows a "Properties" tab): `'all'` (default) every script,
     * `'strategy'` only `strategy()` scripts, `'none'` no script — or an explicit
     * WHITELIST of prop keys, published in the list's order (a script owning none
     * of the listed keys gets no tab). Presentation-only: hidden props keep their
     * source/spec values, and `setProps` still applies.
     */
    props?: PropsFilter;
    /**
     * Per-bar volume footprints for Pine's `request.footprint()`. Vela owns bars, not
     * order flow, so a host with a footprint-capable data source supplies this; the
     * worker exposes it to PineTS as its provider's optional `getFootprintData`
     * surface and round-trips each call here (the source runs on the main thread,
     * like `fetchSeries`). Absent ≡ `request.footprint()` answers `na` on every bar.
     */
    footprints?: FootprintSource;
    /**
     * Where the libraries of `import <user>/<library>/<version>` statements come from.
     * Runs on the main thread: the worker asks it at prepare for each library a script
     * imports (and theirs); a script importing a library it does not know fails to
     * prepare, naming the import. Absent ≡ a script with an `import` fails to run.
     */
    importResolver?: PineLibraryResolver;
    /**
     * Maximum number of execution Web Workers in the pool (default: 2–4 based on
     * hardwareConcurrency). `prepare()` always runs on its own dedicated worker so
     * adding a new indicator never queues behind a heavy executing script.
     */
    poolSize?: number;
    /**
     * Two-stage progressive tail size for large histories (`bars.length > tail * 2`).
     * Defaults to `1500` bars so heavy 10k–20k bar charts paint a tail-anchored preview
     * in <500ms while full history finishes in the background. Set to `0` to disable.
     */
    progressiveTailBars?: number;
    /**
     * Minimum interval (ms) between live tick bar flushes to workers while the browser tab
     * is hidden (`document.hidden === true`). Defaults to `15000` (15 s); flushed immediately
     * when the tab becomes visible again. Set to `0` to disable hidden-tab throttling.
     */
    hiddenBarThrottleMs?: number;
    /**
     * Minimum cooldown (ms) between static-mode tick re-runs (`notifyBars()` without
     * `'complete'`). Trailing-edge coalesced so viewport-dependent static scripts cannot
     * monopolize worker CPU at 100% under 1 Hz live ticks. Defaults to `0` (disabled).
     */
    staticBarThrottleMs?: number;
    /**
     * Minimum interval (ms) between intra-bar live-mode tick flushes (`notifyBars()`
     * when the forming bar's timestamp is unchanged). Leading+trailing coalesced so
     * high-frequency quote streams (15–25 Hz) do not re-execute live Pine scripts on
     * every tick. New bars / bar closes and `'complete'` restarts always flush
     * immediately (0 ms). Defaults to `0` (disabled).
     */
    liveBarThrottleMs?: number;
    /** Override visibility check (tests inject a fake; defaults to `document.hidden`). */
    isDocumentHidden?: () => boolean;
}

const DEFAULT_PROGRESSIVE_TAIL_BARS = 1500;
const DEFAULT_HIDDEN_BAR_THROTTLE_MS = 15_000;

function defaultPoolSize(): number {
    const cores = typeof globalThis !== 'undefined' && typeof (globalThis as { navigator?: { hardwareConcurrency?: number } }).navigator?.hardwareConcurrency === 'number'
        ? (globalThis as { navigator: { hardwareConcurrency: number } }).navigator.hardwareConcurrency
        : 4;
    return Math.min(4, Math.max(2, Math.floor(cores / 2)));
}

/**
 * Spawn the worker. Default: a Blob URL of the build-time-inlined worker source.
 * Pass `workerUrl` to load a hosted file instead.
 */
function spawnWorker(workerUrl?: string): WorkerLike {
    if (workerUrl) return new Worker(workerUrl);
    const url = URL.createObjectURL(new Blob([workerCode], { type: 'application/javascript' }));
    const worker = new Worker(url) as unknown as WorkerLike;
    URL.revokeObjectURL(url); // the Worker keeps the blob alive after construction
    return worker;
}

interface ExecWorkerSlot {
    worker: WorkerLike;
    sessions: Set<number>;
    liveSessions: number;
    staticSessions: number;
}

interface SessionEntry {
    worker: WorkerLike;
    slot: ExecWorkerSlot;
    handlers: ExecutionHandlers;
    req: ExecutionRequest;
    /** Session kind — LIVE sessions hold a persistent in-worker stream and bypass the run bookkeeping. */
    mode: 'static' | 'live';
    /** True while history backfill was still running at execute time (awaiting 'complete'). */
    deferred: boolean;
    /** Worker runs in flight for this session (STATIC only: execute/update/setVisibleRange/notifyBars each trigger one). */
    pendingRuns: number;
    /** Bars changed while a run was in flight — re-run once (with a fresh snapshot) when it lands. STATIC only. */
    dirtyBars: boolean;
    /** LIVE only: oldest bar time already shipped — avoids redundant full restarts when 'complete' prepended nothing. */
    firstSentTime: number;
    /** LIVE only: newest bar time already shipped — a tick sends just the bars at/after it. */
    lastSentTime: number;
    /** Cached full model on the main thread for applying incremental `modelDelta` patches. */
    lastModel: IndicatorModel | null;
    /** True when tick notifications arrived while the tab was hidden and are awaiting flush. */
    hiddenDirty: boolean;
    /** Timestamp (ms) of the last tick flush sent while the tab was hidden. */
    lastHiddenFlushMs: number;
    /** STATIC only: timestamp (ms) when the last static run finished (drives `staticBarThrottleMs`). */
    lastStaticFinishMs: number;
    /** STATIC only: trailing-edge cooldown timer waiting to flush `dirtyBars`. */
    staticThrottleTimer: ReturnType<typeof setTimeout> | null;
    /** LIVE only: timestamp (ms) of the last live tail flush (drives `liveBarThrottleMs`). */
    lastLiveFlushMs: number;
    /** LIVE only: intra-bar tick arrived during the throttle window and awaits trailing flush. */
    liveDirty: boolean;
    /** LIVE only: trailing-edge timer waiting to flush `liveDirty`. */
    liveThrottleTimer: ReturnType<typeof setTimeout> | null;
    /** Optional `calc_bars_count` trailing window cap — avoids cloning/restarting on older prepends. */
    calcBarsLimit: number;
    /** The session's link to the engine's footprint source: a change there re-runs the session. */
    footprints?: FootprintWatch;
}

/**
 * A worker-backed PineTS engine: identical Pine semantics to `PineEngine`, but the
 * transpile + execution run on Web Workers, keeping the main thread responsive.
 * Implements the same `ScriptingEngine` port, so the orchestrator never learns a
 * worker exists. Secondary fetches (request.security) round-trip back to the main
 * thread, where the cache + network live.
 *
 * Uses a dedicated `prepare` worker (so adding a new indicator creates its pane
 * immediately instead of queuing behind heavy executing scripts) plus a small
 * least-loaded execution worker pool (so one heavy indicator never freezes sibling
 * indicators on the same chart).
 */
export class PineWorkerEngine implements ScriptingEngine {
    readonly language = 'pine';
    readonly capabilities: EngineCapabilities = { streaming: true, visibleRange: true, inputs: true, props: true };

    private prepWorker: WorkerLike | null = null;
    private readonly execWorkers: ExecWorkerSlot[] = [];
    private readonly attachedWorkers = new WeakSet<WorkerLike>();
    private readonly spawn: () => WorkerLike;
    private readonly poolSize: number;
    private readonly progressiveTailBars: number;
    private readonly hiddenBarThrottleMs: number;
    private readonly staticBarThrottleMs: number;
    private readonly liveBarThrottleMs: number;
    private readonly isDocumentHidden: () => boolean;
    private readonly onVisibilityChange: (() => void) | null;
    private readonly defaultProps: Record<string, InputValue> | undefined;
    private readonly propsVisibility: PropsFilter | undefined;
    private readonly footprints: FootprintSource | undefined;
    private readonly importResolver: PineLibraryResolver | undefined;
    private readonly prepares = new Map<number, { resolve: (p: PreparedScript) => void; reject: (e: Error) => void }>();
    private readonly sessions = new Map<number, SessionEntry>();
    private reqId = 0;
    private readonly contextWaits = new Map<number, { sessionId: number; resolve: (snap: EngineContextSnapshot | null) => void }>();
    private sessionId = 0;

    constructor(opts: PineWorkerOptions = {}) {
        this.spawn = opts.createWorker ?? ((): WorkerLike => spawnWorker(opts.workerUrl));
        this.poolSize = Math.max(1, Math.floor(opts.poolSize ?? defaultPoolSize()));
        this.progressiveTailBars = opts.progressiveTailBars === undefined ? DEFAULT_PROGRESSIVE_TAIL_BARS : Math.max(0, Math.floor(opts.progressiveTailBars));
        this.hiddenBarThrottleMs = opts.hiddenBarThrottleMs === undefined ? DEFAULT_HIDDEN_BAR_THROTTLE_MS : Math.max(0, Math.floor(opts.hiddenBarThrottleMs));
        this.staticBarThrottleMs = opts.staticBarThrottleMs === undefined ? 0 : Math.max(0, Math.floor(opts.staticBarThrottleMs));
        this.liveBarThrottleMs = opts.liveBarThrottleMs === undefined ? 0 : Math.max(0, Math.floor(opts.liveBarThrottleMs));
        this.isDocumentHidden =
            opts.isDocumentHidden ??
            (() => typeof document !== 'undefined' && document.hidden === true);
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
            this.onVisibilityChange = () => {
                if (!this.isDocumentHidden()) this.flushHiddenSessions();
            };
            document.addEventListener('visibilitychange', this.onVisibilityChange);
        } else {
            this.onVisibilityChange = null;
        }
        this.defaultProps = opts.defaultProps;
        this.propsVisibility = opts.props;
        this.footprints = opts.footprints;
        this.importResolver = opts.importResolver;
    }

    prepare(source: string, instanceId: string): Promise<PreparedScript> {
        const reqId = ++this.reqId;
        return new Promise<PreparedScript>((resolve, reject) => {
            this.prepares.set(reqId, { resolve, reject });
            this.postTo(this.prepareWorker(), {
                kind: 'prepare',
                reqId,
                source,
                instanceId,
                ...(this.defaultProps ? { defaultProps: this.defaultProps } : {}),
                ...(this.propsVisibility ? { propsVisibility: this.propsVisibility } : {}),
                ...(this.importResolver ? { importResolver: true as const } : {}),
            });
        });
    }

    execute(req: ExecutionRequest, handlers: ExecutionHandlers): ExecutionSession {
        const sessionId = ++this.sessionId;
        const mode: 'static' | 'live' = req.mode === 'live' ? 'live' : 'static';
        const barLimit = calcBarsLimit(req.props, req.prepared);
        const allBars = this.barsOf(req);
        const bars = barLimit > 0 && allBars.length > barLimit ? allBars.slice(-barLimit) : allBars;
        const slot = this.acquireExecSlot(sessionId, mode);
        const entry: SessionEntry = {
            worker: slot.worker,
            slot,
            handlers,
            req,
            mode,
            deferred: req.historyState === 'backfill',
            pendingRuns: 0,
            dirtyBars: false,
            firstSentTime: bars[0]?.time ?? 0,
            lastSentTime: bars[bars.length - 1]?.time ?? 0,
            lastModel: null,
            hiddenDirty: false,
            lastHiddenFlushMs: 0,
            lastStaticFinishMs: 0,
            staticThrottleTimer: null,
            lastLiveFlushMs: 0,
            liveDirty: false,
            liveThrottleTimer: null,
            calcBarsLimit: barLimit,
        };
        // More footprint history re-runs the session the way a completed backfill does: a
        // fresh full snapshot, coalesced behind a static run in flight, a restarted stream.
        if (this.footprints) entry.footprints = watchFootprints(this.footprints, () => this.notifyBars(sessionId, 'complete', true));
        if (mode === 'live') entry.footprints?.runStarted(true);
        this.sessions.set(sessionId, entry);
        const msg: MainToWorker = {
            kind: 'execute',
            sessionId,
            prepared: req.prepared,
            market: req.market,
            bars,
            inputs: { ...(req.inputs ?? {}) },
            ...(req.props ? { props: { ...req.props } } : {}),
            visibleRange: req.visibleRange,
            mode,
            historyState: req.historyState,
            ...(this.footprints ? { footprints: true as const } : {}),
            ...(this.progressiveTailBars > 0 ? { progressiveTailBars: this.progressiveTailBars } : {}),
        };
        // Live messages never enter the pending-run bookkeeping — the stream acks nothing.
        if (mode === 'live') this.postTo(entry.worker, msg);
        else this.postRun(entry, msg);
        return {
            getContext: (select) =>
                new Promise<EngineContextSnapshot | null>((resolve) => {
                    const reqId = ++this.reqId;
                    this.contextWaits.set(reqId, { sessionId, resolve });
                    this.postTo(entry.worker, { kind: 'getContext', sessionId, reqId, select });
                }),
            stop: () => {
                this.clearStaticThrottle(entry);
                this.clearLiveThrottle(entry);
                this.postTo(entry.worker, { kind: 'stop', sessionId });
                entry.footprints?.stop();
                this.releaseExecSlot(entry, sessionId);
                this.sessions.delete(sessionId);
                for (const [reqId, w] of this.contextWaits) {
                    if (w.sessionId === sessionId) {
                        this.contextWaits.delete(reqId);
                        w.resolve(null);
                    }
                }
            },
            update: (inputs, props) => {
                if (props && Object.prototype.hasOwnProperty.call(props, 'calc_bars_count')) {
                    const nextLimit = calcBarsLimit(props, req.prepared);
                    const prevLimit = entry.calcBarsLimit;
                    entry.calcBarsLimit = nextLimit;
                    // If the window widened (or became unbounded), refresh the worker's bar slice first.
                    if (nextLimit !== prevLimit && (nextLimit === 0 || (prevLimit > 0 && nextLimit > prevLimit))) {
                        const refreshed = this.barsForSession(entry);
                        entry.firstSentTime = refreshed[0]?.time ?? 0;
                        entry.lastSentTime = refreshed[refreshed.length - 1]?.time ?? 0;
                        if (mode === 'live') {
                            this.postTo(entry.worker, { kind: 'bars', sessionId, bars: refreshed, restart: true });
                        } else {
                            this.postRun(entry, { kind: 'notifyBars', sessionId, bars: refreshed });
                        }
                    }
                }
                const msg: MainToWorker = { kind: 'update', sessionId, inputs, ...(props ? { props } : {}) };
                if (mode === 'live') {
                    this.clearLiveThrottle(entry);
                    this.postTo(entry.worker, msg);
                    entry.footprints?.runStarted(true); // the worker re-streams
                } else this.postRun(entry, msg);
            },
            setVisibleRange: (range) => {
                if (mode === 'live') this.postTo(entry.worker, { kind: 'setVisibleRange', sessionId, range });
                else this.postRun(entry, { kind: 'setVisibleRange', sessionId, range });
            },
            notifyBars: (reason) => this.notifyBars(sessionId, reason),
        };
    }

    /**
     * Coalesced bar-change notification: shipping a full bars snapshot + a complete re-run per
     * tick is wasteful when ticks burst (a gap heal, a fast market) — while ANY run is in flight
     * for the session, just mark it dirty and re-run ONCE (with a fresh snapshot) when the run
     * lands. The worker can't read the live bars array, hence the snapshot per posted run.
     *
     * `'backfill'` notifications never cross to the worker at all: every posted run ships a
     * FRESH full snapshot anyway, so intermediate partial-history snapshots buy nothing — the
     * worker sees the deepened history on the `'complete'` (or next tick) run. This also keeps
     * the pending-run bookkeeping honest (a posted-but-skipped run would jam the coalescing).
     */
    private notifyBars(sessionId: number, reason?: 'backfill' | 'complete', forceRestart = false): void {
        if (reason === 'backfill') return;
        const s = this.sessions.get(sessionId);
        if (!s) return;
        // Throttle live tick forwarding while the browser tab is hidden so background tabs
        // do not re-execute Pine every second. History completions ('complete') always flow
        // immediately, and any deferred ticks flush immediately when the tab becomes visible.
        if (reason === undefined && this.hiddenBarThrottleMs > 0 && this.isDocumentHidden()) {
            const now = Date.now();
            if (s.lastHiddenFlushMs === 0) s.lastHiddenFlushMs = now;
            if (now - s.lastHiddenFlushMs < this.hiddenBarThrottleMs) {
                s.hiddenDirty = true;
                return;
            }
            s.lastHiddenFlushMs = now;
            s.hiddenDirty = false;
        } else {
            s.hiddenDirty = false;
        }
        if (s.mode === 'live') {
            const bars = this.barsForSession(s);
            if (reason === 'complete') {
                // Skip redundant full restarts when the stream already started over the exact
                // same historical prefix (e.g. a no-op backfill complete that prepended no bars),
                // unless forced (e.g. footprint history arrived for existing bars).
                const prefixUnchanged = !forceRestart && !s.deferred && bars.length > 0 && s.firstSentTime > 0 && bars[0]!.time === s.firstSentTime;
                if (!prefixUnchanged) {
                    // Backfill finished (or older history prepended): (re)start over full depth.
                    this.clearLiveThrottle(s);
                    this.postTo(s.worker, { kind: 'bars', sessionId, bars, restart: true });
                    s.deferred = false;
                    s.firstSentTime = bars[0]?.time ?? 0;
                    s.lastSentTime = bars[bars.length - 1]?.time ?? 0;
                    s.lastLiveFlushMs = Date.now();
                    s.footprints?.runStarted(true);
                    return;
                }
            }
            // If the host trimmed older bars off the front (session bar ceiling), restart the
            // live stream cleanly over the new window so worker bars & PineTS histories don't
            // grow unbounded over multi-day sessions.
            if (!s.deferred && bars.length > 0 && s.firstSentTime > 0 && bars[0]!.time > s.firstSentTime) {
                this.clearLiveThrottle(s);
                this.postTo(s.worker, { kind: 'bars', sessionId, bars, restart: true });
                s.firstSentTime = bars[0]!.time;
                s.lastSentTime = bars[bars.length - 1]!.time;
                s.lastLiveFlushMs = Date.now();
                s.footprints?.runStarted(true);
                return;
            }
            // A tick: ship only the bars at/after the last sent one (>= — the forming bar
            // keeps its open time across updates; a heal's whole range arrives the same way).
            if (bars.length === 0 || bars[bars.length - 1]!.time < s.lastSentTime) return;
            const newestTime = bars[bars.length - 1]!.time;
            const isIntraBarTick = reason === undefined && s.lastSentTime > 0 && newestTime === s.lastSentTime;
            if (isIntraBarTick && this.liveBarThrottleMs > 0 && s.lastLiveFlushMs > 0) {
                const remaining = this.liveBarThrottleMs - (Date.now() - s.lastLiveFlushMs);
                if (remaining > 0) {
                    s.liveDirty = true;
                    this.scheduleLiveFlush(sessionId, s, remaining);
                    return;
                }
            }
            this.clearLiveThrottle(s);
            this.flushLiveTail(sessionId, s, bars);
            return;
        }
        if (reason === 'complete' && !forceRestart && s.calcBarsLimit > 0 && s.pendingRuns === 0 && !s.deferred) {
            const bars = this.barsForSession(s);
            const sliceUnchanged =
                bars.length > 0 &&
                s.firstSentTime > 0 &&
                bars[0]!.time === s.firstSentTime &&
                bars[bars.length - 1]!.time === s.lastSentTime;
            if (sliceUnchanged) return;
        }
        if (s.pendingRuns > 0) {
            s.dirtyBars = true;
            return;
        }
        if (reason === undefined && this.staticBarThrottleMs > 0 && s.lastStaticFinishMs > 0) {
            const remaining = this.staticBarThrottleMs - (Date.now() - s.lastStaticFinishMs);
            if (remaining > 0) {
                s.dirtyBars = true;
                this.scheduleStaticFlush(sessionId, s, remaining);
                return;
            }
        }
        s.dirtyBars = false;
        this.clearStaticThrottle(s);
        this.postRun(s, this.buildStaticNotifyMsg(sessionId, s, reason, forceRestart));
    }

    private clearStaticThrottle(s: SessionEntry): void {
        if (s.staticThrottleTimer !== null) {
            clearTimeout(s.staticThrottleTimer);
            s.staticThrottleTimer = null;
        }
    }

    private clearLiveThrottle(s: SessionEntry): void {
        if (s.liveThrottleTimer !== null) {
            clearTimeout(s.liveThrottleTimer);
            s.liveThrottleTimer = null;
        }
        s.liveDirty = false;
    }

    private flushLiveTail(sessionId: number, s: SessionEntry, bars: OHLCV[]): void {
        if (bars.length === 0 || bars[bars.length - 1]!.time < s.lastSentTime) return;
        let start = bars.length - 1;
        while (start > 0 && bars[start - 1]!.time >= s.lastSentTime) start -= 1;
        const tail = bars.slice(start);
        this.postTo(s.worker, { kind: 'bars', sessionId, bars: tail });
        if (s.firstSentTime === 0) s.firstSentTime = bars[0]!.time;
        s.lastSentTime = tail[tail.length - 1]!.time;
        s.lastLiveFlushMs = Date.now();
    }

    private scheduleLiveFlush(sessionId: number, s: SessionEntry, delayMs: number): void {
        if (s.liveThrottleTimer !== null) return;
        s.liveThrottleTimer = setTimeout(() => {
            s.liveThrottleTimer = null;
            if (!this.sessions.has(sessionId) || !s.liveDirty) return;
            s.liveDirty = false;
            const bars = this.barsForSession(s);
            this.flushLiveTail(sessionId, s, bars);
        }, Math.max(1, delayMs));
    }

    private scheduleStaticFlush(sessionId: number, s: SessionEntry, delayMs: number): void {
        if (s.staticThrottleTimer !== null) return;
        s.staticThrottleTimer = setTimeout(() => {
            s.staticThrottleTimer = null;
            if (!this.sessions.has(sessionId) || s.pendingRuns > 0 || !s.dirtyBars) return;
            s.dirtyBars = false;
            this.postRun(s, this.buildStaticNotifyMsg(sessionId, s));
        }, Math.max(1, delayMs));
    }

    /**
     * Build a static `notifyBars` message. On real-sized histories (`bars.length > 64`)
     * where the oldest bar is unchanged and the tip advanced/mutated in place, ship only
     * the tail delta (`delta: true`) instead of structured-cloning 10k–20k bars on every tick.
     */
    private barsForSession(s: SessionEntry): OHLCV[] {
        const bars = this.barsOf(s.req);
        return s.calcBarsLimit > 0 && bars.length > s.calcBarsLimit ? bars.slice(-s.calcBarsLimit) : bars;
    }

    private buildStaticNotifyMsg(
        sessionId: number,
        s: SessionEntry,
        reason?: 'backfill' | 'complete',
        forceRestart = false,
    ): MainToWorker {
        const bars = this.barsForSession(s);
        const prefixUnchanged =
            !forceRestart &&
            reason !== 'complete' &&
            !s.deferred &&
            bars.length > 64 &&
            s.firstSentTime > 0 &&
            bars[0]!.time === s.firstSentTime &&
            bars[bars.length - 1]!.time >= s.lastSentTime;
        if (prefixUnchanged) {
            let start = bars.length - 1;
            while (start > 0 && bars[start - 1]!.time >= s.lastSentTime) start -= 1;
            const tail = bars.slice(start);
            s.lastSentTime = tail[tail.length - 1]!.time;
            return { kind: 'notifyBars', sessionId, bars: tail, delta: true };
        }
        s.deferred = false;
        s.firstSentTime = bars[0]?.time ?? 0;
        s.lastSentTime = bars[bars.length - 1]?.time ?? 0;
        return { kind: 'notifyBars', sessionId, bars };
    }

    /** Post a message that triggers exactly one worker run (acked by one `done`/`error`). */
    private postRun(entry: SessionEntry, msg: MainToWorker): void {
        this.clearStaticThrottle(entry);
        entry.pendingRuns += 1;
        this.postTo(entry.worker, msg);
    }

    /** A worker run finished (`done` or `error`): flush a coalesced bar notification, if any. */
    private runFinished(sessionId: number): void {
        const s = this.sessions.get(sessionId);
        if (!s || s.mode === 'live') return; // a live stream's 'error' is not a run ack
        s.pendingRuns = Math.max(0, s.pendingRuns - 1);
        if (s.pendingRuns === 0) {
            s.lastStaticFinishMs = Date.now();
            if (s.dirtyBars) {
                if (this.staticBarThrottleMs > 0) {
                    this.scheduleStaticFlush(sessionId, s, this.staticBarThrottleMs);
                } else {
                    s.dirtyBars = false;
                    this.postRun(s, this.buildStaticNotifyMsg(sessionId, s));
                }
            }
        }
    }

    /** Flush any bar ticks that were deferred while the tab was hidden. */
    flushHiddenSessions(): void {
        for (const [sessionId, s] of this.sessions) {
            if (!s.hiddenDirty) continue;
            s.hiddenDirty = false;
            s.lastHiddenFlushMs = 0;
            this.notifyBars(sessionId);
        }
    }

    /** Terminate all workers (prepare worker + execution pool). */
    terminate(): void {
        if (this.onVisibilityChange && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('visibilitychange', this.onVisibilityChange);
        }
        const unique = new Set<WorkerLike>();
        if (this.prepWorker) unique.add(this.prepWorker);
        for (const slot of this.execWorkers) unique.add(slot.worker);
        for (const w of unique) w.terminate();
        this.prepWorker = null;
        this.execWorkers.length = 0;
        for (const s of this.sessions.values()) {
            this.clearStaticThrottle(s);
            this.clearLiveThrottle(s);
        }
        this.sessions.clear();
        for (const p of this.prepares.values()) p.reject(new Error('PineWorkerEngine terminated'));
        this.prepares.clear();
        for (const w of this.contextWaits.values()) w.resolve(null);
        this.contextWaits.clear();
    }

    private barsOf(req: ExecutionRequest): OHLCV[] {
        return (req.getBars ?? ((): OHLCV[] => req.bars))();
    }

    private attachWorker(worker: WorkerLike): WorkerLike {
        if (!this.attachedWorkers.has(worker)) {
            this.attachedWorkers.add(worker);
            worker.addEventListener('message', (e) => this.onMessage(worker, e.data as WorkerToMain));
            const onFault = (ev: unknown): void => {
                const msg = (ev as { message?: string } | null)?.message || 'Pine worker crashed unexpectedly';
                if (worker === this.prepWorker) {
                    this.prepWorker = null;
                    for (const [id, p] of this.prepares) {
                        this.prepares.delete(id);
                        p.reject(new Error(msg));
                    }
                }
                const slotIdx = this.execWorkers.findIndex((s) => s.worker === worker);
                if (slotIdx >= 0) {
                    const slot = this.execWorkers[slotIdx]!;
                    this.execWorkers.splice(slotIdx, 1);
                    for (const sid of [...slot.sessions]) {
                        const s = this.sessions.get(sid);
                        if (s) {
                            this.clearStaticThrottle(s);
                            this.clearLiveThrottle(s);
                            s.handlers.onError?.(new Error(msg));
                            s.footprints?.stop();
                            this.sessions.delete(sid);
                        }
                        for (const [reqId, w] of this.contextWaits) {
                            if (w.sessionId === sid) {
                                this.contextWaits.delete(reqId);
                                w.resolve(null);
                            }
                        }
                    }
                }
                try { worker.terminate(); } catch { /* already dead */ }
            };
            if (typeof Worker !== 'undefined' && worker instanceof Worker) {
                worker.addEventListener('error', onFault);
                worker.addEventListener('messageerror', onFault);
            }
        }
        return worker;
    }

    private prepareWorker(): WorkerLike {
        if (!this.prepWorker) {
            this.prepWorker = this.attachWorker(this.spawn());
        }
        return this.prepWorker;
    }

    private acquireExecSlot(sessionId: number, mode: 'static' | 'live'): ExecWorkerSlot {
        const addTo = (slot: ExecWorkerSlot): ExecWorkerSlot => {
            slot.sessions.add(sessionId);
            if (mode === 'live') slot.liveSessions += 1;
            else slot.staticSessions += 1;
            return slot;
        };
        // Reuse an idle worker if available; otherwise grow pool up to poolSize.
        const idle = this.execWorkers.find((slot) => slot.sessions.size === 0);
        if (idle) return addTo(idle);
        if (this.execWorkers.length < this.poolSize) {
            const slot: ExecWorkerSlot = {
                worker: this.attachWorker(this.spawn()),
                sessions: new Set(),
                liveSessions: 0,
                staticSessions: 0,
            };
            this.execWorkers.push(slot);
            return addTo(slot);
        }
        // Pool is full: isolate `live` streams from long-running `static` viewport scripts
        // so static reruns don't head-of-line block live ticks on the same worker thread.
        if (mode === 'live') {
            const pureLive = this.execWorkers.filter((s) => s.staticSessions === 0);
            const pool = pureLive.length > 0 ? pureLive : this.execWorkers;
            let best = pool[0]!;
            for (let i = 1; i < pool.length; i += 1) {
                const cand = pool[i]!;
                if (cand.sessions.size < best.sessions.size) best = cand;
            }
            return addTo(best);
        }
        // `static`: prefer a worker that already hosts static runs (packing static scripts
        // together to protect pure-live workers), else pick the worker with fewest live sessions.
        const existingStatic = this.execWorkers.filter((s) => s.staticSessions > 0);
        const pool = existingStatic.length > 0 ? existingStatic : this.execWorkers;
        let best = pool[0]!;
        for (let i = 1; i < pool.length; i += 1) {
            const cand = pool[i]!;
            if (
                cand.liveSessions < best.liveSessions ||
                (cand.liveSessions === best.liveSessions && cand.sessions.size < best.sessions.size)
            ) {
                best = cand;
            }
        }
        return addTo(best);
    }

    private releaseExecSlot(entry: SessionEntry, sessionId: number): void {
        if (entry.slot.sessions.delete(sessionId)) {
            if (entry.mode === 'live') entry.slot.liveSessions = Math.max(0, entry.slot.liveSessions - 1);
            else entry.slot.staticSessions = Math.max(0, entry.slot.staticSessions - 1);
        }
    }

    private postTo(worker: WorkerLike, msg: MainToWorker): void {
        worker.postMessage(msg);
    }

    private onMessage(sourceWorker: WorkerLike, msg: WorkerToMain): void {
        switch (msg.kind) {
            case 'prepared': {
                const p = this.prepares.get(msg.reqId);
                if (!p) return;
                this.prepares.delete(msg.reqId);
                if (msg.error) p.reject(new Error(msg.error));
                else if (msg.prepared) p.resolve(msg.prepared);
                return;
            }
            case 'model': {
                const entry = this.sessions.get(msg.sessionId);
                if (!entry) return;
                entry.lastModel = msg.model;
                entry.handlers.onModel(msg.model);
                entry.footprints?.runEnded(); // a live stream's first run is in
                return;
            }
            case 'modelDelta': {
                const entry = this.sessions.get(msg.sessionId);
                if (!entry || !entry.lastModel) return;
                const patched = applyModelDelta(entry.lastModel, msg.delta, { inPlace: true });
                entry.lastModel = patched;
                entry.handlers.onModel(patched);
                return;
            }
            case 'alert':
                this.sessions.get(msg.sessionId)?.handlers.onAlert?.(msg.alert);
                return;
            case 'warning':
                this.sessions.get(msg.sessionId)?.handlers.onWarning?.(msg.warning);
                return;
            case 'error':
                this.sessions.get(msg.sessionId)?.handlers.onError?.(msg.refusal ? refusalError(msg.message, msg.refusal) : new Error(msg.message));
                this.runFinished(msg.sessionId);
                this.sessions.get(msg.sessionId)?.footprints?.runEnded();
                return;
            case 'done':
                this.sessions.get(msg.sessionId)?.handlers.onDone?.();
                this.runFinished(msg.sessionId);
                return;
            case 'reactsToViewport': {
                const s = this.sessions.get(msg.sessionId);
                if (s) s.req.prepared.reactsToViewport = msg.value; // refine in place, like PineEngine
                return;
            }
            case 'fetchSeries':
                void this.serveFetch(sourceWorker, msg.reqId, msg.sessionId, msg.symbol, msg.timeframe, msg.range);
                return;
            case 'fetchFootprints':
                void this.serveFootprints(sourceWorker, msg.reqId, msg.sessionId, msg.symbol, msg.timeframe, msg.range);
                return;
            case 'resolveImport':
                void this.serveImport(sourceWorker, msg.reqId, msg.path, msg.info);
                return;
            case 'contextResult': {
                const waiter = this.contextWaits.get(msg.reqId);
                this.contextWaits.delete(msg.reqId);
                waiter?.resolve(msg.snapshot);
                return;
            }
        }
    }

    /**
     * Answer a worker's secondary-fetch request via the orchestrator's gateway. If
     * `sessionId` was already stopped, answer empty instead of borrowing another cell's gateway.
     */
    private async serveFetch(worker: WorkerLike, reqId: number, sessionId: number | undefined, symbol: string, timeframe: string, range: BarRange): Promise<void> {
        const fetchSeries =
            sessionId !== undefined
                ? this.sessions.get(sessionId)?.req.fetchSeries
                : [...this.sessions.values()].find((s) => s.req.fetchSeries)?.req.fetchSeries;
        if (!fetchSeries) {
            this.postTo(worker, { kind: 'fetchSeriesResult', reqId, bars: [] });
            return;
        }
        try {
            this.postTo(worker, { kind: 'fetchSeriesResult', reqId, bars: await fetchSeries(symbol, timeframe, range) });
        } catch (err) {
            this.postTo(worker, { kind: 'fetchSeriesResult', reqId, error: err instanceof Error ? err.message : String(err), ...(isSeriesRefusal(err) ? { refusal: refusalFields(err) } : {}) });
        }
    }

    /**
     * Answer a worker's footprint request from the engine's `footprints` option. The
     * worker only asks when `execute` flagged a source, so a missing one here is a
     * host bug — answer empty rather than hang the script's await. So does the ask of a
     * session stopped meanwhile, whose run posts nothing.
     */
    private async serveFootprints(worker: WorkerLike, reqId: number, sessionId: number, symbol: string, timeframe: string, range: FootprintRange): Promise<void> {
        const watch = this.sessions.get(sessionId)?.footprints;
        if (!watch) {
            this.postTo(worker, { kind: 'fetchFootprintsResult', reqId, bars: [] });
            return;
        }
        try {
            this.postTo(worker, { kind: 'fetchFootprintsResult', reqId, bars: await watch.ask(symbol, timeframe, range) });
        } catch (err) {
            this.postTo(worker, { kind: 'fetchFootprintsResult', reqId, error: err instanceof Error ? err.message : String(err) });
        }
    }

    /** Answer a worker's library request from the engine's `importResolver` (null: unknown library). */
    private async serveImport(worker: WorkerLike, reqId: number, path: string, info: PineLibraryImport): Promise<void> {
        const resolver = this.importResolver;
        try {
            const source = !resolver ? null : typeof resolver === 'function' ? await resolver(path, info) : await resolver.resolve(path, info);
            this.postTo(worker, { kind: 'resolveImportResult', reqId, source: source ?? null });
        } catch (err) {
            this.postTo(worker, { kind: 'resolveImportResult', reqId, error: err instanceof Error ? err.message : String(err) });
        }
    }
}
