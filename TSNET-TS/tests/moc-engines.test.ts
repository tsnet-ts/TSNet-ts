import { describe, it, expect, afterEach } from 'vitest';
import { MOCSimulator, setMocEngine } from '../src/index.ts';
import { buildMocPlan, prepareNodesForMoc } from '../src/simulation/moc-flat.ts';
import { partitionPipes } from '../src/simulation/parallel.ts';
import { CASES, digestResults, prepareCase, type Friction } from '../scripts/moc-cases.ts';

// Small example cases, every friction model: the flat typed-array loop must give
// exactly the same output as the original object loop. The large cases and the
// multi-threaded runner are checked by `bun scripts/moc-golden.ts` (with
// MOC_THREADS=n), since workers need Bun or a browser.
const SMALL = CASES.filter((c) => !c.large);
const FRICTIONS: Friction[] = ['steady', 'quasi-steady', 'unsteady'];

async function digest(engine: 'legacy' | 'flat', id: string, friction: Friction, every = 1): Promise<string> {
    setMocEngine(engine);
    const { tm } = await prepareCase(CASES.find((c) => c.id === id)!, friction);
    MOCSimulator(tm, 'no', friction, undefined, every);
    return digestResults(tm).digest;
}

describe('MOC engines', () => {
    afterEach(() => setMocEngine('flat'));

    for (const c of SMALL) {
        for (const friction of FRICTIONS) {
            it(`${c.id} / ${friction}: flat matches legacy bit for bit`, async () => {
                const legacy = await digest('legacy', c.id, friction);
                const flat = await digest('flat', c.id, friction);
                expect(flat).toBe(legacy);
            });
        }
    }

    // The flat engine records only every 7th step; the legacy loop records all
    // and thins afterwards. Same rows either way.
    for (const c of SMALL) {
        for (const friction of ['steady', 'unsteady'] as Friction[]) {
            it(`${c.id} / ${friction}: recording every 7th step matches thinning afterwards`, async () => {
                const legacy = await digest('legacy', c.id, friction, 7);
                const flat = await digest('flat', c.id, friction, 7);
                expect(flat).toBe(legacy);
            });
        }
    }

    it('partitions every pipe exactly once, balanced', async () => {
        const { tm } = await prepareCase(CASES.find((c) => c.id === 'tnet3-burst')!);
        prepareNodesForMoc(tm, Math.floor(tm.simulation_period / tm.time_step));
        const plan = buildMocPlan(tm, 'steady');
        for (const parts of [1, 2, 3, 4, 7]) {
            const sets = partitionPipes(plan, parts);
            const all = sets.flatMap((s) => [...s]).sort((a, b) => a - b);
            expect(all).toEqual(plan.pipes.map((_, k) => k));
            const work = sets.map((s) => [...s].reduce((sum, k) => sum + plan.pipes[k].n + 101, 0));
            expect(Math.max(...work) / Math.min(...work)).toBeLessThan(1.2);
        }
    });
});
