/**
 * Time the MOC loop for each example case and show where it spends time.
 * Usage: bun scripts/profile-moc.ts [caseId ...]
 * Bun-only: uses the JavaScriptCore sampling profiler from `bun:jsc`.
 */
import { profile } from 'bun:jsc';
import { MOCSimulator } from '../src/index.ts';
import { CASES, caseById, prepareCase } from './moc-cases.ts';

const print = console.log.bind(console);
console.log = () => {};
console.warn = () => {};

const ids = process.argv.slice(2);
const cases = ids.length ? ids.map(caseById) : CASES;

for (const c of cases) {
    const { tm, friction } = await prepareCase(c);
    let segs = 0;
    for (const [, p] of tm.pipes()) segs += p.number_of_segments ?? 0;
    const steps = Math.floor(tm.simulation_period / tm.time_step);
    const t0 = performance.now();
    MOCSimulator(tm, 'no', friction);
    const ms = performance.now() - t0;
    print(`${c.id.padEnd(26)} ${friction.padEnd(12)} pipes ${String(tm.num_pipes).padStart(4)}  segs ${String(segs).padStart(6)}  steps ${String(steps).padStart(6)}  ${ms.toFixed(0).padStart(6)} ms  ${(ms * 1000 / steps).toFixed(0).padStart(5)} µs/step`);
}

if (process.env.PROFILE) {
    const c = caseById(process.env.PROFILE);
    const { tm, friction } = await prepareCase(c);
    const res = await profile(() => { MOCSimulator(tm, 'no', friction); }, 200);
    print(`\nSampling profile: ${c.id}`);
    print(res.functions.split('\n').slice(0, 40).join('\n'));
}
