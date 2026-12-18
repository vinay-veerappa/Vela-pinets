import { describe, it, expect } from 'vitest';
import { preparePine, runPineStatic, openLiveStream } from '../src/pinets/runtime';
import type { OHLCV } from '@luxalgo/vela/plugin';

/**
 * `calc_bars_count` (the declaration property, overridable from the indicator's Properties) caps
 * the number of trailing chart bars a script executes over. The model is anchored at the first
 * bar of that slice (`anchorTime`), the same tail-anchored alignment the progressive preview uses.
 */

const MIN = 60_000;
const SRC = `//@version=6
indicator("cap", overlay = false)
plot(bar_index, "i")
`;

function makeBars(n: number, endMs: number): OHLCV[] {
    return Array.from({ length: n }, (_, i) => ({
        time: endMs - (n - i) * MIN,
        open: 100 + i,
        high: 101 + i,
        low: 99 + i,
        close: 100.5 + i,
        volume: 1,
    }));
}

describe('calc_bars_count: limit the trailing bars a script runs over', () => {
    it('static run executes over only the last N bars and anchors the model at the slice start', async () => {
        const bars = makeBars(100, Date.now() - 2 * MIN);
        const prepared = preparePine(SRC, 'cap-static');
        const res = await runPineStatic({
            ind: (await import('pinets')).Indicator.from(prepared.token.source),
            bars,
            market: { symbol: 'TEST', timeframe: '60' },
            visibleRange: undefined,
            prepared,
            instanceId: 'cap-static',
            inputs: {},
            props: { calc_bars_count: 30 },
            fetchSeries: undefined,
        });
        const series = res.model!.series[0] as unknown as { points: Array<{ time: number; value: number }> };
        expect(series.points).toHaveLength(30);
        expect(res.model!.anchorTime).toBe(bars[70]!.time);
        expect(series.points[0]!.time).toBe(bars[70]!.time);
        expect(series.points[29]!.time).toBe(bars[99]!.time);
        // The script's own bar_index restarts at the slice: 0..29, anchored onto chart bars 70..99.
        expect(series.points[0]!.value).toBe(0);
        expect(series.points[29]!.value).toBe(29);
    });

    it('without calc_bars_count the full loaded history runs (anchor at the first chart bar)', async () => {
        const bars = makeBars(100, Date.now() - 2 * MIN);
        const prepared = preparePine(SRC, 'cap-none');
        const res = await runPineStatic({
            ind: (await import('pinets')).Indicator.from(prepared.token.source),
            bars,
            market: { symbol: 'TEST', timeframe: '60' },
            visibleRange: undefined,
            prepared,
            instanceId: 'cap-none',
            inputs: {},
            props: {},
            fetchSeries: undefined,
        });
        const series = res.model!.series[0] as unknown as { points: Array<{ time: number; value: number }> };
        expect(series.points).toHaveLength(100);
        expect(res.model!.anchorTime).toBe(bars[0]!.time);
        expect(series.points[99]!.value).toBe(99);
    });

    it('live stream initial drain is bounded to the last N bars', async () => {
        const end = Math.floor(Date.now() / MIN) * MIN;
        const bars = makeBars(100, end);
        const prepared = preparePine(SRC, 'cap-live');
        const models: any[] = [];
        const stream = openLiveStream({
            token: prepared.token as never,
            cache: {},
            prepared,
            inputs: {},
            props: { calc_bars_count: 30 },
            bars: () => bars,
            market: () => ({ symbol: 'TEST', timeframe: '1' }),
            onModel: (model) => models.push(model),
        });
        try {
            const deadline = Date.now() + 5000;
            while (models.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 30));
            expect(models.length).toBeGreaterThanOrEqual(1);
            const model = models[0];
            const series = model.series[0] as unknown as { points: Array<{ time: number; value: number }> };
            expect(series.points).toHaveLength(30);
            expect(model.anchorTime).toBe(bars[70]!.time);
            expect(series.points[0]!.time).toBe(bars[70]!.time);
            expect(series.points[29]!.time).toBe(bars[99]!.time);
        } finally {
            stream.stop();
        }
    }, 20_000);
});
