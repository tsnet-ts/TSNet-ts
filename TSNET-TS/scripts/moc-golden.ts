/**
 * Lock or check bit-exact MOC output for every example case and friction model.
 *   bun scripts/moc-golden.ts --write   record tests/fixtures/moc-golden.json from the current code
 *   bun scripts/moc-golden.ts           compare the current code against it (exit 1 on any change)
 * Extra args after the flag pick case ids.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    MOCSimulator, MOCSimulatorParallel, lastParallelRun, setMocEngine, getMocEngine, type MocEngine,
} from '../src/index.ts';
import { CASES, caseById, digestResults, prepareCase, type Friction } from './moc-cases.ts';

const print = console.log.bind(console);
console.log = () => {};
console.warn = () => {};

// MOC_ENGINE=legacy|flat picks the loop under test (default: the library default).
if (process.env.MOC_ENGINE) setMocEngine(process.env.MOC_ENGINE as MocEngine);
// MOC_THREADS=n runs MOCSimulatorParallel with n threads instead.
const threads = Number(process.env.MOC_THREADS ?? 0);
print(threads ? `engine: parallel, ${threads} threads` : `engine: ${getMocEngine()}`);

const FIXTURE =path.join(path.dirname(fileURLToPath(import.meta.url)), '../tests/fixtures/moc-golden.json');
const FRICTIONS: Friction[] = ['steady', 'quasi-steady', 'unsteady'];

const args = process.argv.slice(2);
const write = args.includes('--write');
const ids = args.filter((a) => !a.startsWith('--'));
const cases = ids.length ? ids.map(caseById) : CASES;

type Golden = Record<string, { digest: string; samples: number; checksum: number; nanCount: number }>;
const golden: Golden = fs.existsSync(FIXTURE) ? JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) : {};

let failed = 0;
for (const c of cases) {
    for (const friction of FRICTIONS) {
        const key = `${c.id}/${friction}`;
        const { tm } = await prepareCase(c, friction);
        const t0 = performance.now();
        if (threads) {
            await MOCSimulatorParallel(tm, friction, { threads, minWork: 0 });
            if (lastParallelRun().threads === 1 && threads > 1) throw new Error(`parallel fell back: ${lastParallelRun().reason}`);
        } else {
            MOCSimulator(tm, 'no', friction);
        }
        const ms = performance.now() - t0;
        const got = digestResults(tm);
        if (write) {
            golden[key] = got;
            print(`wrote  ${key.padEnd(40)} ${got.digest.slice(0, 16)}  ${ms.toFixed(0)} ms${got.nanCount ? `  (${got.nanCount} NaN)` : ""}`);
        } else {
            const want = golden[key];
            const ok = want && want.digest === got.digest;
            if (!ok) failed++;
            print(`${ok ? 'same ' : 'DIFF '} ${key.padEnd(40)} ${got.digest.slice(0, 16)}  ${ms.toFixed(0)} ms${ok || !want ? '' : `  checksum ${want.checksum} -> ${got.checksum}`}`);
        }
    }
}

if (write) {
    fs.mkdirSync(path.dirname(FIXTURE), { recursive: true });
    fs.writeFileSync(FIXTURE, JSON.stringify(golden, null, 2) + '\n');
} else if (failed) {
    print(`\n${failed} case(s) changed`);
    process.exit(1);
} else {
    print('\nAll cases bit-identical');
}
