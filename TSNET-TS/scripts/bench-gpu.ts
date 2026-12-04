/**
 * Time the MOC loop on the CPU (flat, 1 thread) and on the GPU (f32, df64)
 * for each example case, in ms per time step.
 *
 * Needs WebGPU in Node (the `webgpu` package / Dawn), so run it with Node,
 * not Bun (Bun cannot load dawn.node):
 *   npx tsx scripts/bench-gpu.ts [caseId ...]
 * The first GPU run per precision includes compiling the shaders.
 * The GPU numbers are only meaningful on a real GPU; on Mesa lavapipe (a CPU
 * Vulkan driver) they show overhead, not speed. Use the browser for real
 * hardware. Times are best of REPEAT runs and exclude model preparation.
 */
import { MOCSimulatorFlat, MOCSimulatorGPU, lastGpuRun, mocWorkSize } from '../src/index.ts';
import { CASES, caseById, prepareCase } from './moc-cases.ts';

const print = console.log.bind(console);
console.log = () => {};
console.warn = () => {};

const REPEAT = Number(process.env.REPEAT ?? 2);
const ids = process.argv.slice(2);
const cases = ids.length ? ids.map(caseById) : CASES;

const mod = await import('webgpu');
Object.assign(globalThis, mod.globals);
const gpu = mod.create([]);

async function best(run: () => Promise<number>): Promise<number> {
    let min = Infinity;
    for (let i = 0; i < REPEAT; i++) min = Math.min(min, await run());
    return min;
}

print(`case                       friction      points   steps   cpu ms/step  f32 ms/step  df64 ms/step`);
for (const c of cases) {
    let points = 0, steps = 0;
    const cpu = await best(async () => {
        const { tm, friction } = await prepareCase(c);
        ({ points, steps } = mocWorkSize(tm));
        const t0 = performance.now();
        MOCSimulatorFlat(tm, friction);
        return performance.now() - t0;
    });
    const gpuMs = async (precision: 'f32' | 'df64') => best(async () => {
        const { tm, friction } = await prepareCase(c);
        await MOCSimulatorGPU(tm, friction, { gpu, precision });
        return lastGpuRun()!.ms;
    });
    const f32 = await gpuMs('f32');
    const df64 = await gpuMs('df64');
    const per = (ms: number) => (ms / Math.max(1, steps)).toFixed(4).padStart(12);
    print(`${c.id.padEnd(26)} ${c.friction.padEnd(12)} ${String(points).padStart(7)} ${String(steps).padStart(7)} ${per(cpu)} ${per(f32)} ${per(df64)}`);
}
