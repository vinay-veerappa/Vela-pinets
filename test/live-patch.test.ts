import { describe, it, expect } from 'vitest';
import { LiveModelPatcher, applyModelDelta } from '../src/pinets/livePatch';
import { pineCtxToModel, preparePine } from '../src/pinets/runtime';
import { PineWorkerEngine } from '../src/pinets-worker/PineWorkerEngine';
import type { WorkerLike, MainToWorker } from '../src/pinets-worker/protocol';
import type { OHLCV } from '@luxalgo/vela/plugin';

function makeRawCtx(opts: {
    points: Array<{ time: number; value: number; color?: string }>;
    lines?: Array<Record<string, unknown>>;
    barColors?: Array<{ time: number; color?: string }>;
    showLast?: number;
    offset?: number;
    trackprice?: boolean;
    plotColor?: string;
    extraPlot?: boolean;
    extraTrackPlot?: boolean;
}) {
    const plots: Record<string, unknown> = {
        ema: {
            title: 'EMA',
            options: {
                style: 'line',
                color: opts.plotColor ?? '#2962FF',
                linewidth: 2,
                ...(opts.showLast ? { show_last: opts.showLast } : {}),
                ...(opts.offset ? { offset: opts.offset } : {}),
                ...(opts.trackprice ? { trackprice: true } : {}),
            },
            data: opts.points.map((p) => ({
                time: p.time,
                value: p.value,
                ...(p.color ? { options: { color: p.color } } : {}),
            })),
        },
    };
    if (opts.barColors) {
        plots.bc = {
            title: 'bc',
            options: { style: 'barcolor' },
            data: opts.barColors.map((b) => ({
                time: b.time,
                value: true,
                ...(b.color ? { options: { color: b.color } } : {}),
            })),
        };
    }
    if (opts.lines) {
        plots.__lines__ = {
            title: '__lines__',
            options: { style: 'drawing_line' },
            data: [{ time: opts.points[opts.points.length - 1]?.time ?? 0, value: opts.lines }],
        };
    }
    if (opts.extraPlot) {
        plots.extra = {
            title: 'Extra',
            options: { style: 'line', color: '#ff0000' },
            data: opts.points.map((p) => ({ time: p.time, value: p.value + 1 })),
        };
    }
    if (opts.extraTrackPlot) {
        plots.tr2 = {
            title: 'Track2',
            options: { style: 'line', color: '#ff0000', trackprice: true },
            data: opts.points.map((p) => ({ time: p.time, value: p.value + 5 })),
        };
    }
    return {
        fullContext: {
            indicator: { title: 'Test Ind', overlay: true },
            plots,
        },
    };
}

describe('LiveModelPatcher', () => {
    const prepared = preparePine('//@version=5\nindicator("Test Ind", overlay=true)\nplot(close)', 'inst-1');
    const buildFull = (ctx: unknown) => pineCtxToModel(ctx, 'inst-1', prepared, {}, {}, 1000);

    it('emits full on tick 1, noop on identical tick 2, and exact tail delta on forming & new bars', () => {
        const patcher = new LiveModelPatcher();
        const pts = Array.from({ length: 500 }, (_, i) => ({ time: 1000 + i * 60_000, value: 100 + i }));
        const ctx1 = makeRawCtx({ points: pts, trackprice: true });

        const out1 = patcher.process(ctx1, 'inst-1', buildFull);
        expect(out1.kind).toBe('full');
        if (out1.kind !== 'full') throw new Error('expected full');
        let current = out1.model;

        // Tick 2: identical data → noop
        const out2 = patcher.process(ctx1, 'inst-1', buildFull);
        expect(out2.kind).toBe('noop');

        // Tick 3: forming bar value changes → compact tail delta (2 points, not 500!)
        const pts3 = pts.slice();
        pts3[pts3.length - 1] = { time: pts3[pts3.length - 1]!.time, value: 999.5 };
        const ctx3 = makeRawCtx({ points: pts3, trackprice: true });
        const out3 = patcher.process(ctx3, 'inst-1', buildFull);
        expect(out3.kind).toBe('delta');
        if (out3.kind !== 'delta') throw new Error('expected delta');
        expect(out3.delta.series).toHaveLength(1);
        expect(out3.delta.series![0]!.kind).toBe('points');
        if (out3.delta.series![0]!.kind === 'points') {
            expect(out3.delta.series![0]!.points.length).toBeLessThanOrEqual(3);
        }
        expect(out3.delta.priceLines?.[0]?.price).toBe(999.5);
        current = applyModelDelta(current, out3.delta);
        expect(current).toEqual(buildFull(ctx3));

        // Tick 4: new bar appended → compact tail delta matches full model
        const pts4 = [...pts3, { time: 1000 + 500 * 60_000, value: 1005.25 }];
        const ctx4 = makeRawCtx({ points: pts4, trackprice: true });
        const out4 = patcher.process(ctx4, 'inst-1', buildFull);
        expect(out4.kind).toBe('delta');
        if (out4.kind !== 'delta') throw new Error('expected delta');
        current = applyModelDelta(current, out4.delta);
        expect(current).toEqual(buildFull(ctx4));
    });

    it('skips transparent trackprice plots and keeps a later visible trackprice line aligned', () => {
        const patcher = new LiveModelPatcher();
        const pts = Array.from({ length: 60 }, (_, i) => ({ time: 1000 + i * 60_000, value: 100 + i }));
        const opts = { points: pts, trackprice: true, plotColor: '#2962FF00', extraTrackPlot: true };
        const ctx1 = makeRawCtx(opts);
        const out1 = patcher.process(ctx1, 'inst-1', buildFull);
        expect(out1.kind).toBe('full');
        if (out1.kind !== 'full') throw new Error('expected full');
        expect(out1.model.priceLines.map((l) => l.title)).toEqual(['Track2']);
        expect(out1.model.priceLines[0]!.price).toBe(100 + 59 + 5);

        const pts3 = pts.slice();
        pts3[pts3.length - 1] = { time: pts3[pts3.length - 1]!.time, value: 999.5 };
        const ctx3 = makeRawCtx({ points: pts3, trackprice: true, plotColor: '#2962FF00', extraTrackPlot: true });
        const out3 = patcher.process(ctx3, 'inst-1', buildFull);
        expect(out3.kind).toBe('delta');
        if (out3.kind !== 'delta') throw new Error('expected delta');
        expect(out3.delta.priceLines).toHaveLength(1);
        expect(out3.delta.priceLines![0]!.price).toBe(1004.5);
        const next = applyModelDelta(out1.model, out3.delta);
        expect(next).toEqual(buildFull(ctx3));
    });

    it('tracks drawings & barColors incrementally and suppresses unchanged drawings', () => {
        const patcher = new LiveModelPatcher();
        const pts = [
            { time: 1000, value: 10 },
            { time: 2000, value: 20 },
            { time: 3000, value: 30 },
        ];
        const barColors = [
            { time: 1000, color: '#00ff00' },
            { time: 2000 },
            { time: 3000, color: '#ff0000' },
        ];
        const lines = [{ id: 'l1', x1: 1000, y1: 10, x2: 3000, y2: 30, xloc: 'bt', color: '#ffffff', width: 1 }];
        const ctx1 = makeRawCtx({ points: pts, barColors, lines });
        const out1 = patcher.process(ctx1, 'inst-1', buildFull);
        expect(out1.kind).toBe('full');
        let current = out1.kind === 'full' ? out1.model : buildFull(ctx1);

        // Update only forming bar price & barcolor; lines unchanged → delta omits `lines`
        const pts2 = [pts[0]!, pts[1]!, { time: 3000, value: 35 }];
        const bc2 = [barColors[0]!, barColors[1]!, { time: 3000, color: '#0000ff' }];
        const ctx2 = makeRawCtx({ points: pts2, barColors: bc2, lines });
        const out2 = patcher.process(ctx2, 'inst-1', buildFull);
        expect(out2.kind).toBe('delta');
        if (out2.kind !== 'delta') throw new Error('expected delta');
        expect(out2.delta.lines).toBeUndefined();
        expect(out2.delta.barColors).toBeDefined();
        current = applyModelDelta(current, out2.delta);
        expect(current).toEqual(buildFull(ctx2));

        // Now move a line without changing series points → delta carries only `lines`
        const lines3 = [{ id: 'l1', x1: 1000, y1: 10, x2: 3000, y2: 40, xloc: 'bt', color: '#ffffff', width: 1 }];
        const ctx3 = makeRawCtx({ points: pts2, barColors: bc2, lines: lines3 });
        const out3 = patcher.process(ctx3, 'inst-1', buildFull);
        expect(out3.kind).toBe('delta');
        if (out3.kind !== 'delta') throw new Error('expected delta');
        expect(out3.delta.series).toBeUndefined();
        expect(out3.delta.lines).toHaveLength(1);
        current = applyModelDelta(current, out3.delta);
        expect(current).toEqual(buildFull(ctx3));
    });

    it('falls back cleanly to full when structural invariants change (show_last length, per-bar color activation, new plot)', () => {
        const patcher = new LiveModelPatcher();
        const pts = [
            { time: 1000, value: 10 },
            { time: 2000, value: 20 },
            { time: 3000, value: 30 },
        ];
        const ctx1 = makeRawCtx({ points: pts, showLast: 2 });
        expect(patcher.process(ctx1, 'inst-1', buildFull).kind).toBe('full');

        // Same length forming-bar update works as delta even with show_last
        const ctx2 = makeRawCtx({ points: [pts[0]!, pts[1]!, { time: 3000, value: 31 }], showLast: 2 });
        expect(patcher.process(ctx2, 'inst-1', buildFull).kind).toBe('delta');

        // Appending a bar shifts show_last window → falls back to full
        const ctx3 = makeRawCtx({ points: [...pts, { time: 4000, value: 40 }], showLast: 2 });
        expect(patcher.process(ctx3, 'inst-1', buildFull).kind).toBe('full');

        // Per-bar color activating on a previously flat series → falls back to full
        const ctx4 = makeRawCtx({
            points: [pts[0]!, pts[1]!, pts[2]!, { time: 4000, value: 41, color: '#00ff00' }],
            showLast: 2,
        });
        expect(patcher.process(ctx4, 'inst-1', buildFull).kind).toBe('full');

        // New plot key appearing → falls back to full
        const ctx5 = makeRawCtx({
            points: [pts[0]!, pts[1]!, pts[2]!, { time: 4000, value: 41, color: '#00ff00' }],
            showLast: 2,
            extraPlot: true,
        });
        expect(patcher.process(ctx5, 'inst-1', buildFull).kind).toBe('full');
    });

    it('emits incremental deltas for forming-bar ticks on offset != 0 plots (both +N and -N) and falls back on bar close', () => {
        for (const offset of [5, -5]) {
            const patcher = new LiveModelPatcher();
            const pts = Array.from({ length: 40 }, (_, i) => ({ time: 1000 + i * 60_000, value: 100 + i }));
            const ctx1 = makeRawCtx({ points: pts, offset });
            const out1 = patcher.process(ctx1, 'inst-1', buildFull);
            expect(out1.kind).toBe('full');
            if (out1.kind !== 'full') throw new Error('expected full');
            let current = out1.model;

            // Identical forming bar → noop
            expect(patcher.process(ctx1, 'inst-1', buildFull).kind).toBe('noop');

            // Forming bar changes (same length) → compact delta matching full rebuild exactly
            const pts2 = pts.slice();
            pts2[pts2.length - 1] = { time: pts2[pts2.length - 1]!.time, value: 777.25 };
            const ctx2 = makeRawCtx({ points: pts2, offset });
            const out2 = patcher.process(ctx2, 'inst-1', buildFull);
            expect(out2.kind).toBe('delta');
            if (out2.kind !== 'delta') throw new Error('expected delta');
            current = applyModelDelta(current, out2.delta);
            expect(current).toEqual(buildFull(ctx2));

            // Bar close (length changes) → falls back cleanly to full
            const pts3 = [...pts2, { time: 1000 + 40 * 60_000, value: 780 }];
            const ctx3 = makeRawCtx({ points: pts3, offset });
            expect(patcher.process(ctx3, 'inst-1', buildFull).kind).toBe('full');
        }
    });
});

describe('PineWorkerEngine hidden-tab throttling', () => {
    it('defers live bar deltas while hidden and flushes accumulated tail immediately when visible', () => {
        const posted: MainToWorker[] = [];
        const fakeWorker: WorkerLike = {
            postMessage: (m) => posted.push(m as MainToWorker),
            addEventListener: () => {},
            terminate: () => {},
        };
        let hidden = true;
        const engine = new PineWorkerEngine({
            createWorker: () => fakeWorker,
            poolSize: 1,
            hiddenBarThrottleMs: 15_000,
            isDocumentHidden: () => hidden,
        });
        const bars: OHLCV[] = [
            { time: 1000, open: 1, high: 2, low: 1, close: 1.5, volume: 10 },
            { time: 2000, open: 1.5, high: 2.5, low: 1.5, close: 2, volume: 10 },
        ];
        const prepared = preparePine('//@version=5\nindicator("T")\nplot(close)', 'i1');
        const session = engine.execute(
            {
                prepared,
                market: { symbol: 'MNQ', timeframe: '1m' },
                bars,
                getBars: () => bars,
                inputs: {},
                mode: 'live',
            },
            { onModel: () => {} },
        );

        // Initial execute posted 1 message
        expect(posted).toHaveLength(1);

        // While hidden, tick notifications do not flood the worker
        bars[1] = { time: 2000, open: 1.5, high: 3, low: 1.5, close: 2.8, volume: 20 };
        session.notifyBars();
        bars.push({ time: 3000, open: 2.8, high: 3.2, low: 2.7, close: 3.1, volume: 15 });
        session.notifyBars();
        expect(posted).toHaveLength(1);

        // Tab becomes visible → flush sends the full missed tail (bars 2000 & 3000) in one message
        hidden = false;
        engine.flushHiddenSessions();
        expect(posted).toHaveLength(2);
        const flushMsg = posted[1]!;
        expect(flushMsg.kind).toBe('bars');
        if (flushMsg.kind === 'bars') {
            expect(flushMsg.bars.map((b) => b.time)).toEqual([2000, 3000]);
        }
        engine.terminate();
    });
});
