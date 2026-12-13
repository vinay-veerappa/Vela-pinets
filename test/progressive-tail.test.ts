import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import type { OHLCV, IndicatorModel } from '@luxalgo/vela/plugin';
import type { MainToWorker, WorkerToMain } from '../src/pinets-worker/protocol';

/**
 * End-to-end tests for two-stage tail-first progressive execution in the real
 * compiled worker bundle (`worker_default`).
 *
 * When a chart holds `bars.length > progressiveTailBars * 2`, Stage 1 paints
 * the last `progressiveTailBars` bars immediately (stamped with `anchorTime`),
 * and Stage 2 promotes seamlessly to the full-history run in the background.
 */
function spawnRealWorker(): {
    send: (msg: MainToWorker) => void;
    messages: WorkerToMain[];
    waitFor: (pred: (msgs: WorkerToMain[]) => boolean, ms?: number) => Promise<void>;
} {
    const dist = readFileSync(resolve(import.meta.dirname, '..', 'dist', 'index.js'), 'utf8');
    const decl = dist.indexOf('var worker_default =');
    const end = dist.indexOf('// src/pinets-worker/PineWorkerEngine.ts');
    if (decl < 0 || end < 0) throw new Error('worker_default not found in dist/index.js — run build first');
    const sandbox: { worker_default?: string } = {};
    vm.runInNewContext(dist.slice(decl, end).trim(), sandbox);

    let listener: ((e: { data: unknown }) => void) | null = null;
    const messages: WorkerToMain[] = [];
    const scope: Record<string, unknown> = {
        console,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        AbortController,
        AbortSignal,
        Promise,
        Map,
        Set,
        WeakMap,
        WeakSet,
        Array,
        Object,
        Number,
        String,
        Boolean,
        Math,
        Date,
        RegExp,
        Error,
        TypeError,
        RangeError,
        JSON,
        Intl,
        URL,
        URLSearchParams,
        TextEncoder,
        TextDecoder,
        performance,
        crypto,
        Float64Array,
        Float32Array,
        Int32Array,
        Uint32Array,
        Uint8Array,
        ArrayBuffer,
        DataView,
        fetch: globalThis.fetch,
        postMessage(msg: WorkerToMain) {
            messages.push(msg);
        },
        addEventListener(type: string, fn: (e: { data: unknown }) => void) {
            if (type === 'message') listener = fn;
        },
        removeEventListener() {},
    };
    scope.self = scope;
    scope.globalThis = scope;
    vm.runInNewContext(sandbox.worker_default!, scope);

    return {
        send: (msg) => listener?.({ data: msg }),
        messages,
        waitFor: async (pred, ms = 5000) => {
            const deadline = Date.now() + ms;
            while (!pred(messages)) {
                if (Date.now() > deadline) throw new Error('timed out waiting for worker message');
                await new Promise((r) => setTimeout(r, 15));
            }
        },
    };
}

function makeBars(count: number): OHLCV[] {
    const t0 = Date.UTC(2026, 0, 5, 14, 30);
    const out: OHLCV[] = [];
    let p = 21000;
    for (let i = 0; i < count; i += 1) {
        const o = p;
        const c = o + ((i % 5) - 2) * 2;
        out.push({ time: t0 + i * 60_000, open: o, high: Math.max(o, c) + 1, low: Math.min(o, c) - 1, close: c, volume: 100 });
        p = c;
    }
    return out;
}

const SIMPLE_SMA = `//@version=6
indicator("Simple SMA", overlay=true)
plot(ta.sma(close, 5), "SMA")
`;

function seriesPointCount(model: IndicatorModel): number {
    const s = model.series[0];
    return s && 'points' in s ? s.points.length : 0;
}

describe('two-stage progressive tail execution (worker)', () => {
    it('static session: emits fast tail-anchored preview first, then full-history model', async () => {
        const w = spawnRealWorker();
        w.send({ kind: 'prepare', reqId: 1, source: SIMPLE_SMA, instanceId: 'prog-static' });
        await w.waitFor((ms) => ms.some((m) => m.kind === 'prepared'));
        const prep = w.messages.find((m) => m.kind === 'prepared');
        if (!prep || prep.kind !== 'prepared' || !prep.prepared) throw new Error('prepare failed');

        const bars = makeBars(120);
        w.messages.length = 0;
        w.send({
            kind: 'execute',
            sessionId: 1,
            mode: 'static',
            prepared: prep.prepared,
            market: { symbol: 'NQ1!', timeframe: '1', symbolInfo: { ticker: 'NQ1!', name: 'NQ1!' } },
            bars,
            inputs: {},
            props: {},
            progressiveTailBars: 30,
        });

        await w.waitFor((ms) => ms.some((m) => m.kind === 'done'));
        const models = w.messages.filter((m): m is { kind: 'model'; sessionId: number; model: IndicatorModel } => m.kind === 'model').map((m) => m.model);
        expect(models).toHaveLength(2);
        // Stage 1: tail preview anchored at bars[90].time with 30 points
        expect(models[0]!.anchorTime).toBe(bars[90]!.time);
        expect(seriesPointCount(models[0]!)).toBe(30);
        // Stage 2: full-history model anchored at bars[0].time with all 120 points
        expect(models[1]!.anchorTime).toBe(bars[0]!.time);
        expect(seriesPointCount(models[1]!)).toBe(120);
    });

    it('live session: emits fast tail preview first, then promotes to full-history live stream', async () => {
        const w = spawnRealWorker();
        w.send({ kind: 'prepare', reqId: 1, source: SIMPLE_SMA, instanceId: 'prog-live' });
        await w.waitFor((ms) => ms.some((m) => m.kind === 'prepared'));
        const prep = w.messages.find((m) => m.kind === 'prepared');
        if (!prep || prep.kind !== 'prepared' || !prep.prepared) throw new Error('prepare failed');

        const bars = makeBars(120);
        w.messages.length = 0;
        w.send({
            kind: 'execute',
            sessionId: 2,
            mode: 'live',
            prepared: prep.prepared,
            market: { symbol: 'NQ1!', timeframe: '1', symbolInfo: { ticker: 'NQ1!', name: 'NQ1!' } },
            bars,
            inputs: {},
            props: {},
            progressiveTailBars: 30,
        });

        await w.waitFor((ms) => ms.filter((m) => m.kind === 'model').length >= 2);
        const models = w.messages.filter((m): m is { kind: 'model'; sessionId: number; model: IndicatorModel } => m.kind === 'model').map((m) => m.model);
        expect(models[0]!.anchorTime).toBe(bars[90]!.time);
        expect(seriesPointCount(models[0]!)).toBe(30);
        expect(models[1]!.anchorTime).toBe(bars[0]!.time);
        expect(seriesPointCount(models[1]!)).toBe(120);

        w.send({ kind: 'stop', sessionId: 2 });
    });

    it('live session stopped after Stage 1 cancels Stage 2 cleanly', async () => {
        const w = spawnRealWorker();
        w.send({ kind: 'prepare', reqId: 1, source: SIMPLE_SMA, instanceId: 'prog-cancel' });
        await w.waitFor((ms) => ms.some((m) => m.kind === 'prepared'));
        const prep = w.messages.find((m) => m.kind === 'prepared');
        if (!prep || prep.kind !== 'prepared' || !prep.prepared) throw new Error('prepare failed');

        const bars = makeBars(120);
        w.messages.length = 0;
        w.send({
            kind: 'execute',
            sessionId: 3,
            mode: 'live',
            prepared: prep.prepared,
            market: { symbol: 'NQ1!', timeframe: '1', symbolInfo: { ticker: 'NQ1!', name: 'NQ1!' } },
            bars,
            inputs: {},
            props: {},
            progressiveTailBars: 30,
        });

        // Wait for Stage 1 preview, then stop immediately before Stage 2 timer (50ms) fires
        await w.waitFor((ms) => ms.filter((m) => m.kind === 'model').length >= 1);
        w.send({ kind: 'stop', sessionId: 3 });
        await new Promise((r) => setTimeout(r, 150));

        const models = w.messages.filter((m) => m.kind === 'model');
        expect(models).toHaveLength(1);
    });

    it('static session skips Stage 1 progressive tail on subsequent pan/tick once a full run completed', async () => {
        const w = spawnRealWorker();
        w.send({ kind: 'prepare', reqId: 1, source: SIMPLE_SMA, instanceId: 'prog-once' });
        await w.waitFor((ms) => ms.some((m) => m.kind === 'prepared'));
        const prep = w.messages.find((m) => m.kind === 'prepared');
        if (!prep || prep.kind !== 'prepared' || !prep.prepared) throw new Error('prepare failed');

        const bars = makeBars(120);
        w.messages.length = 0;
        w.send({
            kind: 'execute',
            sessionId: 4,
            mode: 'static',
            prepared: prep.prepared,
            market: { symbol: 'NQ1!', timeframe: '1', symbolInfo: { ticker: 'NQ1!', name: 'NQ1!' } },
            bars,
            inputs: {},
            props: {},
            progressiveTailBars: 30,
        });

        await w.waitFor((ms) => ms.some((m) => m.kind === 'done'));
        expect(w.messages.filter((m) => m.kind === 'model')).toHaveLength(2);

        // Subsequent setVisibleRange / notifyBars must run ONLY once (full history, no Stage 1 tail preview).
        w.messages.length = 0;
        w.send({ kind: 'setVisibleRange', sessionId: 4, range: { left: bars[10]!.time, right: bars[110]!.time } });
        await w.waitFor((ms) => ms.some((m) => m.kind === 'done'));
        const panModels = w.messages.filter((m): m is { kind: 'model'; sessionId: number; model: IndicatorModel } => m.kind === 'model').map((m) => m.model);
        expect(panModels).toHaveLength(1);
        expect(seriesPointCount(panModels[0]!)).toBe(120);

        w.messages.length = 0;
        w.send({ kind: 'notifyBars', sessionId: 4, bars });
        await w.waitFor((ms) => ms.some((m) => m.kind === 'done'));
        const tickModels = w.messages.filter((m): m is { kind: 'model'; sessionId: number; model: IndicatorModel } => m.kind === 'model').map((m) => m.model);
        expect(tickModels).toHaveLength(1);
        expect(seriesPointCount(tickModels[0]!)).toBe(120);

        w.send({ kind: 'stop', sessionId: 4 });
    });

    it('static session discards stale gen results when update arrives mid-fetchSeries, and clears lastCtx on stop', async () => {
        const SEC_SOURCE = `//@version=6
indicator("Sec Gen Probe", overlay=true)
mult = input.int(1, "Mult")
s = request.security("ES1!", "5", close)
plot(s * mult, "val")
`;
        const w = spawnRealWorker();
        w.send({ kind: 'prepare', reqId: 1, source: SEC_SOURCE, instanceId: 'gen-race' });
        await w.waitFor((ms) => ms.some((m) => m.kind === 'prepared'));
        const prep = w.messages.find((m) => m.kind === 'prepared');
        if (!prep || prep.kind !== 'prepared' || !prep.prepared) throw new Error('prepare failed');

        const bars = makeBars(10);
        const secBars: OHLCV[] = bars.map((b) => ({ ...b, open: 100, high: 100, low: 100, close: 100 }));
        w.messages.length = 0;

        w.send({
            kind: 'execute',
            sessionId: 5,
            mode: 'static',
            prepared: prep.prepared,
            market: { symbol: 'NQ1!', timeframe: '1', symbolInfo: { ticker: 'NQ1!', name: 'NQ1!' } },
            bars,
            inputs: { Mult: 1 },
            props: {},
        });

        // Wait for the first run's fetchSeries request (and verify sessionId is attached).
        await w.waitFor((ms) => ms.some((m) => m.kind === 'fetchSeries'));
        const firstFetch = w.messages.find((m) => m.kind === 'fetchSeries');
        if (!firstFetch || firstFetch.kind !== 'fetchSeries') throw new Error('missing fetchSeries');
        expect(firstFetch.sessionId).toBe(5);

        // Before first fetch resolves, send an update (bumps s.gen) and resolve the stale fetch.
        w.send({ kind: 'update', sessionId: 5, inputs: { Mult: 3 } });
        w.send({ kind: 'fetchSeriesResult', reqId: firstFetch.reqId, bars: secBars });

        // First run finishes stale: must ack 'done' WITHOUT posting a model for Mult=1!
        await w.waitFor((ms) => ms.filter((m) => m.kind === 'done').length >= 1);
        expect(w.messages.filter((m) => m.kind === 'model')).toHaveLength(0);

        // Second run completes; answer any fetchSeries request it issues.
        const startTime = Date.now();
        while (w.messages.filter((m) => m.kind === 'done').length < 2) {
            if (Date.now() - startTime > 5000) throw new Error('timed out waiting for second run done');
            const nextFetch = w.messages.find((m) => m.kind === 'fetchSeries' && m.reqId > firstFetch.reqId);
            if (nextFetch && nextFetch.kind === 'fetchSeries') {
                w.send({ kind: 'fetchSeriesResult', reqId: nextFetch.reqId, bars: secBars });
                w.messages.splice(w.messages.indexOf(nextFetch), 1);
            }
            await new Promise((r) => setTimeout(r, 15));
        }

        const models = w.messages.filter((m): m is { kind: 'model'; sessionId: number; model: IndicatorModel } => m.kind === 'model').map((m) => m.model);
        expect(models).toHaveLength(1);
        const pts = (models[0]!.series[0] as { points: Array<{ value: number | null }> }).points;
        expect(pts[pts.length - 1]!.value).toBe(300); // Mult=3, never the stale Mult=1!

        // getContext returns snapshot before stop, and null after stop (lastCtx cleared).
        w.send({ kind: 'getContext', sessionId: 5, reqId: 901 });
        await w.waitFor((ms) => ms.some((m) => m.kind === 'contextResult' && m.reqId === 901));
        const beforeStop = w.messages.find((m) => m.kind === 'contextResult' && m.reqId === 901);
        expect(beforeStop && beforeStop.kind === 'contextResult' && beforeStop.snapshot).not.toBeNull();

        w.send({ kind: 'stop', sessionId: 5 });
        w.send({ kind: 'getContext', sessionId: 5, reqId: 902 });
        await w.waitFor((ms) => ms.some((m) => m.kind === 'contextResult' && m.reqId === 902));
        const afterStop = w.messages.find((m) => m.kind === 'contextResult' && m.reqId === 902);
        expect(afterStop && afterStop.kind === 'contextResult' && afterStop.snapshot).toBeNull();
    });
});
