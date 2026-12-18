import { describe, it, expect } from 'vitest';

/**
 * Static sessions on one worker share its single thread. They must run one at a time:
 * when several ran interleaved, every run's wall-clock deadline (15 s, armed when the run
 * starts) ticked while the other sessions held the CPU, so a cold tab with a pack of
 * indicators overran the deadline on a ~2 s script and reported "Script execution deadline
 * exceeded". Serializing them also keeps a quick script from overtaking an earlier heavy one
 * and means each run gets the whole thread and its own fresh deadline.
 */

type AnyMsg = Record<string, any>;

const makeBars = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
        time: 1_700_000_000_000 + i * 60_000,
        open: 100 + i,
        high: 101 + i,
        low: 99 + i,
        close: 100.5 + i,
        volume: 1,
    }));

async function waitFor(cond: () => boolean, ms = 25_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!cond()) {
        if (Date.now() > deadline) throw new Error('timed out waiting for condition');
        await new Promise((r) => setTimeout(r, 10));
    }
}

describe('worker module: static runs are serialized on the shared worker thread', () => {
    it('a heavy static run submitted first posts its model before a light one submitted right after', async () => {
        const out: AnyMsg[] = [];
        const listeners: Array<(e: { data: unknown }) => void> = [];
        (globalThis as Record<string, unknown>).self = {
            postMessage: (m: unknown) => out.push(m as AnyMsg),
            addEventListener: (_t: string, cb: (e: { data: unknown }) => void) => listeners.push(cb),
        };
        await import('../src/pinets-worker/worker');
        const send = (msg: AnyMsg) => listeners.forEach((l) => l({ data: msg }));

        const prepare = async (reqId: number, source: string, instanceId: string): Promise<AnyMsg> => {
            send({ kind: 'prepare', reqId, source, instanceId });
            await waitFor(() => out.some((m) => m.kind === 'prepared' && m.reqId === reqId));
            const reply = out.find((m) => m.kind === 'prepared' && m.reqId === reqId)!;
            expect(reply.error).toBeUndefined();
            return reply.prepared;
        };

        const heavySource = `//@version=6
indicator("Heavy", overlay = true)
var float acc = 0
for i = 1 to 18000
    acc += 1
plot(acc)
`;
        const lightSource = `//@version=6
indicator("Light", overlay = true)
plot(close)
`;

        const preparedHeavy = await prepare(1, heavySource, 'heavy-1');
        const preparedLight = await prepare(2, lightSource, 'light-1');
        const bars = makeBars(250);
        const market = { symbol: 'TEST', timeframe: '60' };

        // Start the heavy static session, then submit the light one a moment later, while the
        // heavy one is still running. Interleaved execution would let the light run finish
        // long before the heavy one; FIFO serialization keeps 101 first.
        send({ kind: 'execute', sessionId: 101, prepared: preparedHeavy, market, bars, inputs: {}, mode: 'static', historyState: 'complete' });
        await new Promise((r) => setTimeout(r, 120));
        send({ kind: 'execute', sessionId: 102, prepared: preparedLight, market, bars, inputs: {}, mode: 'static', historyState: 'complete' });

        await waitFor(() => new Set(out.filter((m) => m.kind === 'model').map((m) => m.sessionId)).size >= 2);
        const modelOrder = out.filter((m) => m.kind === 'model').map((m) => m.sessionId);
        expect(modelOrder[0]).toBe(101);
        expect(modelOrder).toContain(102);
        expect(out.filter((m) => m.kind === 'error')).toEqual([]);

        send({ kind: 'stop', sessionId: 101 });
        send({ kind: 'stop', sessionId: 102 });
    }, 30_000);
});
