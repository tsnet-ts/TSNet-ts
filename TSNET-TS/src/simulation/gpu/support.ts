/// <reference types="@webgpu/types" />
/**
 * Can this run use the GPU engine, and is it worth it?
 */

import type { TransientModel } from '../../network/model.ts';
import { df64SelfTest, getGpu, gpuEntry } from './device.ts';
import type { Precision } from './real.ts';

/**
 * Below this many grid points the per-step dispatch cost outweighs the GPU's
 * speed, so `auto` engine choice stays on the CPU. Measured on an Intel Xe-LPG
 * laptop GPU in Chrome: a fixed ~0.05 ms per step on the GPU (f32), against
 * ~40 ns per point per step on one CPU thread, so the GPU wins above ~1,200
 * points on one thread and ~3,000 points against 4 threads.
 */
export const MIN_GPU_POINTS = 3000;

export type GpuSupport = { ok: true; adapter: string } | { ok: false; reason: string };

export async function gpuMocSupport(opts: { gpu?: GPU; precision?: Precision } = {}): Promise<GpuSupport> {
    if (!gpuEntry(opts.gpu)) return { ok: false, reason: 'WebGPU is not available in this browser' };
    try {
        const h = await getGpu(opts.gpu);
        if (opts.precision === 'df64' && !(await df64SelfTest(h))) {
            return { ok: false, reason: 'GPU 64-bit emulation failed its self-test on this device' };
        }
        return { ok: true, adapter: h.adapterName };
    } catch (e) {
        return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    }
}

/** Grid points and time steps of a run (after Initializer). */
export function mocWorkSize(tm: TransientModel): { points: number; steps: number } {
    let points = 0;
    for (const [, pipe] of tm.pipes()) points += pipe.number_of_segments + 1;
    return { points, steps: Math.max(0, Math.floor(tm.simulation_period / tm.time_step) - 1) };
}
