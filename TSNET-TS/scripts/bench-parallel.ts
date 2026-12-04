/**
 * Time one MOC run at 1, 2, 3 and 4 threads for each example case.
 * Usage: bun scripts/bench-parallel.ts [caseId ...]
 * Times are best of REPEAT runs and include starting the worker threads.
 */
import { MOCSimulator, MOCSimulatorParallel, lastParallelRun, setMocEngine } from '../src/index.ts';
import { CASES, caseById, prepareCase } from './moc-cases.ts';

const print = console.log.bind(console);
console.log = () => {};
console.warn = () => {};

const REPEAT = Number(process.env.REPEAT ?? 3);
const THREADS = (process.env.THREADS ?? '2,3,4').split(',').map(Number);
const ids = process.argv.slice(2);
const cases = ids.length ? ids.map(caseById) : CASES;

async function best(run: () => Promise<void>): Promise<number> {
    let min = Infinity;
    for (let i = 0; i < REPEAT; i++) {
        const t0 = performance.now();
        await run();
        min = Math.min(min, performance.now() - t0);
    }
    return min;
}

print(`case                       friction      legacy     flat  ${THREADS.map((t) => `${t} thr`.padStart(8)).join(' ')}`);
for (const c of cases) {
    const legacy = await best(async () => {
        const { tm, friction } = await prepareCase(c);
        setMocEngine('legacy');
        MOCSimulator(tm, 'no', friction);
        setMocEngine('flat');
    });
    const flat = await best(async () => {
        const { tm, friction } = await prepareCase(c);
        MOCSimulator(tm, 'no', friction);
    });
    const par: string[] = [];
    const loops: string[] = [];
    for (const t of THREADS) {
        const ms = await best(async () => {
            const { tm, friction } = await prepareCase(c);
            await MOCSimulatorParallel(tm, friction, { threads: t, minWork: 0 });
        });
        const info = lastParallelRun();
        par.push(`${ms.toFixed(0)}${info.threads === t ? '' : '*'}`.padStart(8));
        loops.push(`${t}:${info.startMs.toFixed(0)}+${info.loopMs.toFixed(0)}`);
    }
    print(`${c.id.padEnd(26)} ${c.friction.padEnd(12)} ${legacy.toFixed(0).padStart(7)}  ${flat.toFixed(0).padStart(7)}  ${par.join(' ')}   start+loop ${loops.join(' ')}`);
}
print('\nms per run (includes model prep). * = ran on fewer threads.');
