/**
 * GPU MOC engine vs every golden result: each key of fixtures/moc-golden.json
 * (example case x friction model) and the moc-parity node-2 samples.
 *
 * The GPU kernels (src/simulation/gpu/moc.wgsl.ts) are a second copy of the
 * CPU maths; this test is what keeps the two in sync. For each golden key
 * the CPU run is first checked against the golden digest, then the GPU
 * run is compared with it (heads, sample count, NaN count, checksum).
 * Under Node the CPU run may differ from the (Bun-written) golden in the last
 * bit of Math.log10 / Math.pow; it must then match the golden checksum.
 *
 * Limits scale with how sensitive each CPU run is to rounding (CPU vs CPU
 * with diameters nudged by 1e-7 / 1e-12). f32 runs that are chaotic under
 * that nudge are only checked for shape and finite results.
 *
 * Needs WebGPU in Node: the `webgpu` package (Dawn) and a Vulkan device
 * (Mesa lavapipe works). Runs only with GPU_TESTS=1 under Node; Bun cannot
 * load dawn.node. Example:
 *   GPU_TESTS=1 node ../node_modules/vitest/vitest.mjs run tests/moc-gpu.test.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Initializer, MOCSimulatorFlat, MOCSimulatorGPU, TransientModel, gpuMocSupport } from '../src/index.ts';
import { CASES, digestResults, prepareCase, type Friction, type MocCase } from '../scripts/moc-cases.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const readJson = (f: string) => JSON.parse(fs.readFileSync(path.join(HERE, f), 'utf8'));
const GOLDEN = readJson('fixtures/moc-golden.json') as Record<string, { digest: string; samples: number; checksum: number; nanCount: number }>;
const PARITY = readJson('fixtures/moc-parity-samples.json') as { sampleAt: number[]; head: Record<string, number[]> };
const TNET0 = path.join(HERE, '../examples/networks/Tnet0.inp');
const FRICTIONS: Friction[] = ['steady', 'quasi-steady', 'unsteady'];

const enabled = process.env.GPU_TESTS === '1' && typeof (globalThis as { Bun?: unknown }).Bun === 'undefined';
const QUICK = process.env.GPU_QUICK === '1';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let gpu: any = null;

interface Diff { head: number; headRange: number; vel: number; demand: number; level: number; flow: number }

function compare(a: TransientModel, b: TransientModel): Diff {
    const d: Diff = { head: 0, headRange: 0, vel: 0, demand: 0, level: 0, flow: 0 };
    const pa = [...a.pipes()].map(([, p]) => p);
    const pb = [...b.pipes()].map(([, p]) => p);
    pa.forEach((p, k) => {
        const q = pb[k];
        const pairs: [number[], number[], 'head' | 'vel'][] = [
            [p.start_node_head, q.start_node_head, 'head'], [p.end_node_head, q.end_node_head, 'head'],
            [p.start_node_velocity, q.start_node_velocity, 'vel'], [p.end_node_velocity, q.end_node_velocity, 'vel'],
        ];
        for (const [x, y, kind] of pairs) {
            expect(y.length).toBe(x.length);
            let lo = Infinity, hi = -Infinity;
            for (let i = 0; i < x.length; i++) {
                d[kind] = Math.max(d[kind], Math.abs(x[i] - y[i]));
                lo = Math.min(lo, x[i]); hi = Math.max(hi, x[i]);
            }
            if (kind === 'head') d.headRange = Math.max(d.headRange, hi - lo);
        }
    });
    const na = [...a.nodes()].map(([, n]) => n);
    const nb = [...b.nodes()].map(([, n]) => n);
    na.forEach((n, i) => {
        const m = nb[i];
        const series: [number[] | undefined, number[] | undefined, keyof Diff][] = [
            [n.demand_discharge, m.demand_discharge, 'demand'], [n.emitter_discharge, m.emitter_discharge, 'demand'],
            [n.water_level_timeseries, m.water_level_timeseries, 'level'], [n.tank_flow_timeseries, m.tank_flow_timeseries, 'flow'],
        ];
        for (const [x, y, kind] of series) {
            if (!x || !y) continue;
            for (let i = 0; i < Math.min(x.length, y.length); i++) d[kind] = Math.max(d[kind], Math.abs(x[i] - y[i]));
        }
    });
    return d;
}

async function capture<T>(fn: () => Promise<T> | T): Promise<{ value: T; warns: Set<string> }> {
    const warns = new Set<string>();
    const log = console.log, warn = console.warn;
    console.log = () => {};
    console.warn = (m: unknown) => { warns.add(String(m)); };
    try {
        return { value: await fn(), warns };
    } finally {
        console.log = log; console.warn = warn;
    }
}

async function cpuRun(c: MocCase, friction: Friction, nudge = 0) {
    return capture(async () => {
        const { tm } = await prepareCase(c, friction);
        if (nudge) for (const [, p] of tm.pipes()) (p as { diameter: number }).diameter *= 1 + nudge;
        return MOCSimulatorFlat(tm, friction);
    });
}

/**
 * How far the CPU result itself moves when every pipe diameter changes by a
 * relative `nudge`. Some runs are ill-conditioned (e.g. the quasi-steady
 * friction factor has a pole near Re = 7, hit when flow passes through zero),
 * and no other engine can match those closer than this.
 */
const spreads = new Map<string, number>();
async function spread(c: MocCase, friction: Friction, nudge: number): Promise<number> {
    const key = `${c.id}|${friction}|${nudge}`;
    if (!spreads.has(key)) {
        const a = await cpuRun(c, friction);
        const b = await cpuRun(c, friction, nudge);
        spreads.set(key, compare(a.value, b.value).head);
    }
    return spreads.get(key)!;
}

/** CPU results move more than this under an f32-sized nudge: chaotic, compare only finiteness. */
const ILL_CONDITIONED_M = 1;

const fmt = (d: Diff) => Object.entries(d).map(([k, v]) => `${k}=${v.toExponential(2)}`).join(' ');

describe.skipIf(!enabled)('GPU MOC engine matches the CPU engine', () => {
    beforeAll(async () => {
        const mod = await import('webgpu');
        Object.assign(globalThis, mod.globals);
        gpu = mod.create([]);
        const s = await gpuMocSupport({ gpu });
        if (!s.ok) throw new Error(`no WebGPU device for the test: ${s.reason}`);
    });
    afterAll(() => { gpu = null; });

    // Every locked golden result: each moc-golden.json key is one case/friction run.
    it('covers every key of moc-golden.json', () => {
        const keys = CASES.flatMap((c) => FRICTIONS.map((f) => `${c.id}/${f}`)).sort();
        expect(keys).toEqual(Object.keys(GOLDEN).sort());
    });

    const cases = QUICK ? CASES.filter((c) => !c.large) : CASES;
    for (const precision of ['f32', 'df64'] as const) {
        for (const c of cases) {
            const frictions: Friction[] = QUICK ? [c.friction] : FRICTIONS;
            for (const friction of frictions) {
                it(`${precision} ${c.id}/${friction}`, async () => {
                    const golden = GOLDEN[`${c.id}/${friction}`];
                    const cpu = await cpuRun(c, friction);
                    const cpuDigest = digestResults(cpu.value);
                    const g = await capture(async () => {
                        const { tm } = await prepareCase(c, friction);
                        return MOCSimulatorGPU(tm, friction, { precision, gpu });
                    });
                    const d = compare(cpu.value, g.value);
                    const gd = digestResults(g.value);
                    // f32-sized and df64-sized sensitivity of the CPU run itself
                    const sHi = await spread(c, friction, 1e-7);
                    const sLo = await spread(c, friction, 1e-12);
                    const rel = (x: number) => Math.abs(x - golden.checksum) / Math.abs(golden.checksum);
                    const checksumRel = rel(gd.checksum);
                    const cpuBitExact = cpuDigest.digest === golden.digest;
                    console.info(`${precision} ${c.id}/${friction}: ${fmt(d)} checksumRel=${checksumRel.toExponential(2)} ` +
                        `cpuSpread(1e-7)=${sHi.toExponential(2)} cpuSpread(1e-12)=${sLo.toExponential(2)} ` +
                        `cpuVsGolden=${cpuBitExact ? 'bit-exact' : rel(cpuDigest.checksum).toExponential(2)}`);
                    const chaotic = sHi > ILL_CONDITIONED_M || sLo > 0.01;
                    // The goldens are written under Bun. Node's Math.log10 / Math.pow can
                    // differ from Bun's in the last bit, so runs that use them (quasi-steady
                    // and unsteady friction, the air chamber) need not be bit-exact here;
                    // unless chaotic, they must still land on the golden checksum.
                    expect(cpuDigest.samples).toBe(golden.samples);
                    expect(cpuDigest.nanCount).toBe(golden.nanCount);
                    if (!cpuBitExact && !chaotic) expect(rel(cpuDigest.checksum)).toBeLessThan(1e-9);
                    // Same shape as the golden result, and no NaN where it has none.
                    expect(gd.samples).toBe(golden.samples);
                    expect(gd.nanCount).toBe(golden.nanCount);
                    expect(Number.isFinite(d.head)).toBe(true);

                    if (precision === 'f32') {
                        // chaotic run (big moves, or a jump to another branch from a 1e-12
                        // nudge): f32 rounding alone takes it elsewhere
                        if (chaotic) return;
                        const chamber = c.events.some((e) => e.type === 'surge-tank' && e.tankType === 'closed');
                        // f32 rounds at every step, not once like the nudge; on runs where a
                        // 1e-12 nudge already moves heads by > 0.1 mm, allow 1% of the range.
                        const sensitive = sLo > 1e-4 ? 0.01 * d.headRange : 0;
                        const tol = Math.max(chamber ? 0.1 : 0.05, 3 * sHi, sensitive);
                        expect(d.head).toBeLessThanOrEqual(tol);
                        return;
                    }
                    // df64 does all of the maths (friction factors and the air-chamber
                    // Newton included) in emulated 64-bit. Base 1e-4 m, not 1e-6: the CPU
                    // add_leakage quadratic cancels at junctions with no emitter/demand and
                    // is itself off by up to ~6e-5 m (the GPU uses a cancellation-free form).
                    // Chaotic runs (as for f32) go elsewhere from any rounding difference,
                    // so only their shape is checked. A sensitive run gets 10x what one
                    // 1e-12 nudge does to the CPU, since df64 rounds at every step.
                    if (chaotic) return;
                    const tol = Math.max(1e-4, 10 * sLo);
                    expect(d.head).toBeLessThanOrEqual(tol);
                    if (tol <= 1e-3) {
                        expect([...g.warns].sort()).toEqual([...cpu.warns].sort());
                        // relative 2e-8: the CPU add_leakage floor (~1e-5 m) summed over heads
                        expect(checksumRel).toBeLessThan(2e-8);
                    }
                }, 600_000);
            }
        }
    }

    // Golden node-2 samples of tests/moc-parity.test.ts (Tnet0, tf = 2 s, PDD).
    for (const friction of FRICTIONS) {
        it(`df64 matches the moc-parity ${friction} samples`, async () => {
            const { value: tm } = await capture(async () => {
                let m = await TransientModel.create(TNET0);
                m.set_wavespeed(1200);
                m.set_time(2, 0.01);
                m.valve_closure('3', [0, 0, 0, 1]);
                m = Initializer(m, 0, 'PDD');
                return MOCSimulatorGPU(m, friction, { precision: 'df64', gpu });
            });
            const head = tm.get_node('2')._head as number[];
            expect(head).toHaveLength(200);
            PARITY.sampleAt.forEach((index, i) => {
                expect(Math.abs(head[index] - PARITY.head[friction][i])).toBeLessThan(1e-6);
            });
        }, 600_000);
    }

    // Recording only every 7th step must keep exactly those rows of a full run
    // (cases with a surge tank and an air chamber cover the tank series).
    for (const id of ['tnet0-surge-tank', 'tnet3-burst-closed-tank']) {
        it(`df64 ${id}: outputEvery 7 keeps the same rows as a full run`, async () => {
            const c = CASES.find((x) => x.id === id)!;
            const run = (outputEvery: number) => capture(async () => {
                const { tm } = await prepareCase(c, c.friction);
                return MOCSimulatorGPU(tm, c.friction, { precision: 'df64', gpu, outputEvery });
            });
            const { value: full } = await run(1);
            const { value: thin } = await run(7);
            const every7 = (a: ArrayLike<number> | undefined) =>
                a ? Array.from(a).filter((_, i) => i % 7 === 0) : a;
            expect(thin.simulation_timestamps).toEqual(every7(full.simulation_timestamps));
            const fp = [...full.pipes()].map(([, p]) => p);
            [...thin.pipes()].forEach(([, p], k) => {
                expect(p.start_node_head).toEqual(every7(fp[k].start_node_head));
                expect(p.end_node_flowrate).toEqual(every7(fp[k].end_node_flowrate));
            });
            const fn = [...full.nodes()].map(([, n]) => n);
            [...thin.nodes()].forEach(([, n], i) => {
                expect(n._head).toEqual(every7(fn[i]._head as number[]));
                if (fn[i].demand_discharge.length > 1) expect(n.demand_discharge).toEqual(every7(fn[i].demand_discharge));
                expect(n.water_level_timeseries).toEqual(every7(fn[i].water_level_timeseries));
                expect(n.tank_flow_timeseries).toEqual(every7(fn[i].tank_flow_timeseries));
                expect(n.water_level).toBe(fn[i].water_level);
            });
        }, 600_000);
    }
});

describe('GPU support check', () => {
    it('reports a reason when WebGPU is missing', async () => {
        const nav = (globalThis as { navigator?: { gpu?: unknown } }).navigator;
        if (nav?.gpu) return;
        const s = await gpuMocSupport();
        expect(s.ok).toBe(false);
    });
});
