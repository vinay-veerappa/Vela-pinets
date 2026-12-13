import { describe, it, expect } from 'vitest';
import { PineEngine } from '../src/pinets/PineEngine';
import type { ExecutionRequest, ExecutionHandlers } from '@luxalgo/vela/plugin';
import type { IndicatorModel } from '@luxalgo/vela/plugin';
import type { OHLCV } from '@luxalgo/vela/plugin';

/**
 * Policy-A gating of the IN-PROCESS engine (the worker engine shares the same
 * policy; its main-thread half is covered in pine-worker-engine.test.ts): a
 * session started during a history backfill holds every run — merging state
 * changes meanwhile — until the `'complete'` notification, then runs ONCE over
 * the full history.
 */

const SOURCE = `//@version=5
indicator("Gate probe", overlay=true)
plot(close, "c")
`;

function makeBars(n: number): OHLCV[] {
    const out: OHLCV[] = [];
    for (let i = 0; i < n; i += 1) {
        out.push({ time: 1_700_000_000_000 + i * 60_000, open: 100 + i, high: 101 + i, low: 99 + i, close: 100.5 + i, volume: 1 });
    }
    return out;
}

async function waitFor(cond: () => boolean, ms = 10_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!cond()) {
        if (Date.now() > deadline) throw new Error('timed out waiting for condition');
        await new Promise((r) => setTimeout(r, 20));
    }
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 150));

async function prepared(engine: PineEngine): Promise<ExecutionRequest['prepared']> {
    return engine.prepare(SOURCE, 'gate-1');
}

function makeReq(p: ExecutionRequest['prepared'], bars: OHLCV[], extra: Partial<ExecutionRequest> = {}): ExecutionRequest {
    return { prepared: p, market: { symbol: 'TEST', timeframe: '60' }, bars, getBars: () => bars, inputs: {}, mode: 'static', ...extra };
}

describe('PineEngine policy-A gating (static)', () => {
    it('runs immediately when no historyState is given (regression: today’s behavior)', async () => {
        const engine = new PineEngine();
        const p = await prepared(engine);
        const models: IndicatorModel[] = [];
        engine.execute(makeReq(p, makeBars(10)), { onModel: (m) => models.push(m) });
        await waitFor(() => models.length === 1);
    });

    it('defers under backfill: no run on start/update/setVisibleRange/tick — ONE run on complete', async () => {
        const engine = new PineEngine();
        const p = await prepared(engine);
        const bars = makeBars(10);
        const models: IndicatorModel[] = [];
        const errors: Error[] = [];
        const handlers: ExecutionHandlers = { onModel: (m) => models.push(m), onError: (e) => errors.push(e) };
        const session = engine.execute(makeReq(p, bars, { historyState: 'backfill' }), handlers);

        session.update({ anything: 1 });
        session.setVisibleRange({ left: bars[0]!.time, right: bars[9]!.time });
        session.notifyBars('backfill'); // chunk prepended
        session.notifyBars(); // live tick during backfill — still held (policy A)
        await settle();
        expect(models).toHaveLength(0);
        expect(errors).toHaveLength(0);

        bars.unshift(...makeBars(5).map((b) => ({ ...b, time: b.time - 5 * 60_000 }))); // history deepened
        session.notifyBars('complete');
        await waitFor(() => models.length === 1);
        // The single run saw the FULL deepened history (15 bars → 15 plotted points).
        const series = models[0]!.series.find((s) => 'points' in s) as { points: unknown[] } | undefined;
        expect(series?.points).toHaveLength(15);

        // After completion the session behaves normally: a tick re-runs.
        session.notifyBars();
        await waitFor(() => models.length === 2);
        session.stop();
    });

    it('backfill pokes on a NON-deferred session are ignored; complete is just a run', async () => {
        const engine = new PineEngine();
        const p = await prepared(engine);
        const models: IndicatorModel[] = [];
        const session = engine.execute(makeReq(p, makeBars(10)), { onModel: (m) => models.push(m) });
        await waitFor(() => models.length === 1);

        session.notifyBars('backfill'); // a mid-life backfill started — hold further runs? No:
        await settle(); // policy A only DEFERS; an already-produced model stays, backfill pokes are skipped
        expect(models).toHaveLength(1);

        session.notifyBars('complete');
        await waitFor(() => models.length === 2);
        session.stop();
    });
});

describe('PineEngine static reliability & live empty-bars deferral', () => {
    it('resets running=false in finally when a static run errors', async () => {
        const secSource = `//@version=6
indicator("Err probe", overlay=true)
s = request.security("BAD", "5", close)
plot(s, "s")
`;
        const engine = new PineEngine();
        const p = await engine.prepare(secSource, 'err-1');
        let shouldFail = false;
        const bars = makeBars(5);
        const models: IndicatorModel[] = [];
        const errors: Error[] = [];
        const session = engine.execute(
            makeReq(p, bars, {
                fetchSeries: async () => {
                    if (shouldFail) throw new Error('transient failure');
                    return bars;
                },
            }),
            { onModel: (m) => models.push(m), onError: (e) => errors.push(e) },
        );
        await waitFor(() => models.length === 1);
        const okSnap = await session.getContext!();
        expect(okSnap?.phase).toBe('idle');

        shouldFail = true;
        session.notifyBars();
        await waitFor(() => errors.length === 1);
        const afterErrSnap = await session.getContext!();
        expect(afterErrSnap?.phase).toBe('idle');
        session.stop();
    });

    it('serializes overlapping static runs FIFO so slow fetchSeries cannot overwrite newer inputs', async () => {
        const secSource = `//@version=6
indicator("Order probe", overlay=true)
mult = input.int(1, "Mult")
s = request.security("ES1!", "5", close)
plot(s * mult, "val")
`;
        const engine = new PineEngine();
        const p = await engine.prepare(secSource, 'fifo-1');
        const bars = makeBars(5).map((b) => ({ ...b, open: 10, high: 10, low: 10, close: 10 }));
        let fetchCount = 0;
        const models: IndicatorModel[] = [];
        const session = engine.execute(
            makeReq(p, bars, {
                inputs: { Mult: 1 },
                fetchSeries: async () => {
                    fetchCount += 1;
                    const delay = fetchCount === 1 ? 120 : 10;
                    await new Promise((r) => setTimeout(r, delay));
                    return bars;
                },
            }),
            { onModel: (m) => models.push(m) },
        );

        // Immediately queue an update while Run 1 is awaiting its slow fetchSeries.
        await new Promise((r) => setTimeout(r, 10));
        session.update({ Mult: 4 });

        await waitFor(() => models.length === 2);
        const lastPts = (models[1]!.series[0] as { points: Array<{ value: number | null }> }).points;
        expect(lastPts[lastPts.length - 1]!.value).toBe(40);
        session.stop();
    });

    it('live mode defers opening stream when bars are empty and starts on notifyBars tick', async () => {
        const engine = new PineEngine();
        const p = await prepared(engine);
        const bars: OHLCV[] = [];
        const models: IndicatorModel[] = [];
        const session = engine.execute(
            makeReq(p, bars, { mode: 'live', historyState: 'complete' }),
            { onModel: (m) => models.push(m) },
        );
        await settle();
        expect(models).toHaveLength(0);

        bars.push(...makeBars(10));
        session.notifyBars(); // regular bar arrival (no 'complete') starts the deferred stream
        await waitFor(() => models.length >= 1);
        const series = models[0]!.series.find((s) => 'points' in s) as { points: unknown[] } | undefined;
        expect(series?.points).toHaveLength(10);
        session.stop();
    }, 15_000);
});
