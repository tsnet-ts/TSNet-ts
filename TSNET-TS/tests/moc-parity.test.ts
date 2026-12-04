import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TransientModel, Initializer, MOCSimulator } from '../src/index.ts';
import { setSteadyInteriorEngine, steadyKernelLoaded } from '../src/simulation/steady-interior.ts';

const inp = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '../examples/networks/Tnet0.inp',
);

/**
 * Samples of node 2 head (tf=2, dt=0.01), in tests/fixtures/moc-parity-samples.json
 * (shared with the GPU test). Re-locked when the pipe slope was fixed to
 * sin(atan(dz / L)); Python TSNet uses sin(atan(dz) / L).
 */
const PARITY = JSON.parse(fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/moc-parity-samples.json'), 'utf8',
)) as { sampleAt: number[]; head: Record<string, number[]> };
const SAMPLE_AT = PARITY.sampleAt;
const GOLDEN = PARITY.head;

async function node2Head(friction: string): Promise<number[]> {
    let tm = await TransientModel.create(inp);
    tm.set_wavespeed(1200);
    tm.set_time(2, 0.01);
    tm.valve_closure('3', [0, 0, 0, 1]);
    tm = Initializer(tm, 0, 'PDD');
    tm = MOCSimulator(tm, 'no', friction);
    return tm.get_node('2')._head as number[];
}

describe('Tnet0 MOC parity', () => {
    for (const friction of ['steady', 'quasi-steady', 'unsteady'] as const) {
        it(`matches the locked ${friction} head samples`, async () => {
            const head = await node2Head(friction);
            expect(head).toHaveLength(200);
            SAMPLE_AT.forEach((index, i) => {
                expect(head[index]).toBeCloseTo(GOLDEN[friction][i], 6);
            });
        });
    }

    it('keeps full resolution when outputEvery is 1 and thins when it is 10', async () => {
        let tm = await TransientModel.create(inp);
        tm.set_wavespeed(1200);
        tm.set_time(2, 0.01);
        tm.valve_closure('3', [0, 0, 0, 1]);
        tm = Initializer(tm, 0, 'PDD');
        tm = MOCSimulator(tm, 'no', 'steady', undefined, 10);
        const head = tm.get_node('2')._head as number[];
        expect(head).toHaveLength(20);
        expect(tm.simulation_timestamps).toHaveLength(20);
        expect(tm.simulation_timestamps[5]).toBeCloseTo(0.5, 6);
        expect(head[0]).toBeCloseTo(GOLDEN.steady[0], 6);
        expect(head[5]).toBeCloseTo(GOLDEN.steady[1], 6);
        expect(head[10]).toBeCloseTo(GOLDEN.steady[2], 6);
        expect(head[15]).toBeCloseTo(GOLDEN.steady[3], 6);
    });

    it('matches steady heads with the JS interior and the WASM interior', async () => {
        expect(steadyKernelLoaded()).toBe(true);
        setSteadyInteriorEngine('js');
        const jsHead = await node2Head('steady');
        setSteadyInteriorEngine('wasm');
        const wasmHead = await node2Head('steady');
        setSteadyInteriorEngine('auto');
        SAMPLE_AT.forEach((index, i) => {
            expect(jsHead[index]).toBeCloseTo(GOLDEN.steady[i], 6);
            expect(wasmHead[index]).toBeCloseTo(GOLDEN.steady[i], 6);
        });
    });
});
