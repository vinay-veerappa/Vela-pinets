import { describe, it, expect } from 'vitest';
import { makeLiveProvider } from '../src/pinets/runtime';
import type { ExecutionMarket } from '@luxalgo/vela/plugin';
import type { OHLCV } from '@luxalgo/vela/plugin';

/**
 * The streaming-provider contract a live PineTS session polls (shared by the
 * in-process engine and the worker's streaming session): `sDate == null` = the
 * initial full-history load; non-null = a tail poll where an EMPTY result means
 * "no change — skip execution"; `markDirty()` forces the next poll through.
 */

const MARKET: ExecutionMarket = { symbol: 'TEST', timeframe: '60' };

function bar(i: number, close = 100 + i): OHLCV {
    return { time: 1_700_000_000_000 + i * 3_600_000, open: close, high: close + 1, low: close - 1, close, volume: 1 };
}

describe('makeLiveProvider (streaming provider contract)', () => {
    it('serves the full history on the initial load (sDate == null)', async () => {
        const bars = [bar(0), bar(1), bar(2)];
        const p = makeLiveProvider(() => bars, () => MARKET, undefined);
        const klines = (await p.getMarketData('TEST', '60')) as Array<{ openTime: number }>;
        expect(klines).toHaveLength(3);
        expect(klines[0]!.openTime).toBe(bars[0]!.time);
    });

    it('serves the tail per poll, then EMPTY while nothing changed, then the tail again on a change', async () => {
        const bars = [bar(0), bar(1), bar(2)];
        const p = makeLiveProvider(() => bars, () => MARKET, undefined);
        const sDate = bars[2]!.time;

        const first = (await p.getMarketData('TEST', '60', undefined, sDate));
        expect(first).toHaveLength(1); // the forming bar

        const unchanged = await p.getMarketData('TEST', '60', undefined, sDate);
        expect(unchanged).toEqual([]); // no change → the stream skips execution

        bars[2] = { ...bars[2]!, close: 999, high: 999 }; // a tick
        const changed = (await p.getMarketData('TEST', '60', undefined, sDate)) as Array<{ close: number }>;
        expect(changed).toHaveLength(1);
        expect(changed[0]!.close).toBe(999);

        bars.push(bar(3)); // a new bar
        const grown = await p.getMarketData('TEST', '60', undefined, sDate);
        expect(grown).toHaveLength(2); // previous + new
    });

    it('markDirty forces the next poll through even when the signature is unchanged', async () => {
        const bars = [bar(0), bar(1)];
        const p = makeLiveProvider(() => bars, () => MARKET, undefined);
        const sDate = bars[1]!.time;
        await p.getMarketData('TEST', '60', undefined, sDate); // prime the signature
        expect(await p.getMarketData('TEST', '60', undefined, sDate)).toEqual([]);
        p.markDirty();
        expect(await p.getMarketData('TEST', '60', undefined, sDate)).toHaveLength(1);
    });

    it('routes non-chart series to the fetchSeries gateway', async () => {
        const bars = [bar(0)];
        let asked: { sym: string; tf: string } | null = null;
        const p = makeLiveProvider(() => bars, () => MARKET, async (sym, tf) => ((asked = { sym, tf }), [bar(5)]));
        const sec = (await p.getMarketData('ETHUSDT', '240', 100));
        expect(asked).toEqual({ sym: 'ETHUSDT', tf: '240' });
        expect(sec).toHaveLength(1);
    });

    it('skips full toKlines scan/allocation on idle and changed tail polls while preserving session closeTime', async () => {
        const NY = { timezone: 'America/New_York', session: '0930-1600', session_extended: '0400-2000' };
        const nyT = (d: number, h: number, m: number): number => Date.UTC(2026, 0, d, h + 5, m);
        // 500 bars: bar 0 is pre-market (05:00 NY → infers extended session), last bar is 15:30 NY
        const raw: OHLCV[] = [];
        for (let i = 0; i < 499; i += 1) {
            raw.push({ time: nyT(12, 5, 0) + i * 60_000, open: 100, high: 101, low: 99, close: 100, volume: 1 });
        }
        raw.push({ time: nyT(12, 15, 30), open: 100, high: 101, low: 99, close: 100, volume: 1 });

        let nonTailReads = 0;
        const proxied = new Proxy(raw, {
            get(target, prop, receiver) {
                if (typeof prop === 'string' && /^\d+$/.test(prop)) {
                    const idx = Number(prop);
                    if (idx < target.length - 2) nonTailReads += 1;
                }
                return Reflect.get(target, prop, receiver);
            },
        });

        let fpTo: number | undefined;
        const p = makeLiveProvider(
            () => proxied,
            () => ({ symbol: 'AAPL', timeframe: '60', symbolInfo: NY as never }),
            undefined,
            async (_sym, _tf, range) => {
                fpTo = range.to;
                return [];
            },
        );

        // Initial load (sDate == null) inspects full history once and learns inferred extended session.
        const initial = await p.getMarketData('AAPL', '60');
        expect(initial).toHaveLength(500);
        nonTailReads = 0;

        // First tail poll sets lastKey; subsequent idle poll must read zero non-tail elements.
        const sDate = raw[raw.length - 1]!.time;
        const firstTail = (await p.getMarketData('AAPL', '60', undefined, sDate)) as Array<{ closeTime?: number }>;
        expect(firstTail).toHaveLength(1);
        // Preserves extended closeTime (16:30 NY) even though only the 15:30 bar was converted!
        expect(firstTail[0]!.closeTime).toBe(nyT(12, 16, 30));
        expect(nonTailReads).toBe(0);

        // Idle polls: zero non-tail reads and returns [] immediately.
        expect(await p.getMarketData('AAPL', '60', undefined, sDate)).toEqual([]);
        expect(await p.getMarketData('AAPL', '60', undefined, sDate)).toEqual([]);
        expect(nonTailReads).toBe(0);

        // Changed forming bar: only slices tail and reads zero earlier bars.
        raw[raw.length - 1] = { ...raw[raw.length - 1]!, close: 105 };
        const updated = (await p.getMarketData('AAPL', '60', undefined, sDate)) as Array<{ close: number; closeTime?: number }>;
        expect(updated).toHaveLength(1);
        expect(updated[0]!.close).toBe(105);
        expect(updated[0]!.closeTime).toBe(nyT(12, 16, 30));
        expect(nonTailReads).toBe(0);

        // footprintSurface chartEnd callback computes end from last bar without scanning all bars.
        await p.getFootprintData!('AAPL', '60', 500, raw[0]!.time);
        expect(fpTo).toBe(nyT(12, 16, 30));
        expect(nonTailReads).toBe(0);
    });

    it('throttles secondary request.security tail polls and short-circuits settlement D/W/M tail polls', async () => {
        const bars = [bar(0), bar(1)];
        let secCalls = 0;
        const p = makeLiveProvider(
            () => bars,
            () => MARKET,
            async () => {
                secCalls += 1;
                return [bar(5, 200)];
            },
        );
        const sDate = bar(5).time;

        // Initial Daily request.security fetch (with eDate) hits gateway once; identical concurrent/repeat coalesces.
        const init1 = await p.getMarketData('/MNQ', 'D', undefined, bar(0).time, bar(5).time);
        const init2 = await p.getMarketData('/MNQ', 'D', undefined, bar(0).time, bar(5).time);
        expect(init1).toHaveLength(1);
        expect(init2).toHaveLength(1);
        expect(secCalls).toBe(1);

        // Subsequent live updateTail poll (sDate set, eDate & limit omitted) on D returns [] without network.
        expect(await p.getMarketData('/MNQ', 'D', undefined, sDate)).toEqual([]);
        expect(await p.getMarketData('/MNQ', 'D', undefined, sDate)).toEqual([]);
        expect(secCalls).toBe(1);

        // Intraday secondary tail poll fetches once, then throttles repeat polls within TTL.
        const firstIntraday = await p.getMarketData('/ES', '5', undefined, sDate);
        expect(firstIntraday).toHaveLength(1);
        expect(secCalls).toBe(2);
        expect(await p.getMarketData('/ES', '5', undefined, sDate)).toEqual([]);
        expect(secCalls).toBe(2);
    });
});
