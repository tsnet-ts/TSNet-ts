import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TransientModel, Initializer, MOCSimulator } from '../src/index.ts';
import { digestResults } from '../scripts/moc-cases.ts';

// Regression: add_surge_tank used to keep the caller's array as the node's
// tank_shape, and the simulation edits that array. Reusing one shape array for
// a second model then shifted the closed-tank fields (the air constant was read
// as the water level), giving a negative air volume and NaN everywhere.

const NETWORKS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../examples/networks');

async function runClosedTank(shape: number[], friction: string) {
    let tm = await TransientModel.create(path.join(NETWORKS, 'Tnet3.inp'));
    tm.set_wavespeed(1200);
    tm.set_time(2, null);
    tm.add_burst('JUNCTION-73', 1, 1, 0.01);
    tm.add_surge_tank('JUNCTION-89', shape, 'closed');
    tm = Initializer(tm, 0, 'PDD');
    MOCSimulator(tm, 'no', friction);
    return digestResults(tm);
}

describe('add_surge_tank shape', () => {
    it('does not change the array it is given', async () => {
        const shape = [10, 10, 5];
        await runClosedTank(shape, 'steady');
        expect(shape).toEqual([10, 10, 5]);
    });

    it('gives the same NaN-free result when one shape array is reused', async () => {
        const shared = [10, 10, 5];
        for (const friction of ['steady', 'quasi-steady', 'unsteady']) {
            const first = await runClosedTank(shared, friction);
            const again = await runClosedTank(shared, friction);
            const fresh = await runClosedTank([10, 10, 5], friction);
            expect(first.nanCount).toBe(0);
            expect(again.digest).toBe(first.digest);
            expect(fresh.digest).toBe(first.digest);
        }
    }, 60000);
});
