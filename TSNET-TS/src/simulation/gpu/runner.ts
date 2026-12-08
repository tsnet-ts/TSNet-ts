/// <reference types="@webgpu/types" />
/**
 * MOC time loop on the GPU (WebGPU). Same contract as MOCSimulatorFlat /
 * MOCSimulatorParallel: fills the model's result arrays in place.
 *
 * Steps run in chunks: one command buffer per chunk, and per step a fric
 * dispatch (quasi-steady/unsteady), mocStep, and accel (unsteady). Results for the chunk
 * land in a ring buffer that is copied to a staging buffer and read back
 * while the next chunk runs.
 */

import type { TransientModel } from '../../network/model.ts';
import { buildMocPlan, createMocState, finishMoc, prepareNodesForMoc, stepLogs } from '../moc-flat.ts';
import { packForGpu, type GpuPack } from './pack.ts';
import { mocShader, type ShaderFeatures } from './moc.wgsl.ts';
import {
    W_VALVE_ROOT, W_PUMP_ROOT, W_SRCPUMP_ROOT, W_REVERSE, W_BYPASS, W_DEAD_ROOT_START, W_DEAD_ROOT_END, W_LEAK_ROOT,
} from './moc.wgsl.ts';
import { readR, rWords, toR, type Precision } from './real.ts';
import { df64SelfTest, getGpu, type GpuHandle } from './device.ts';

const STORAGE = 0x80, UNIFORM = 0x40, COPY_DST = 0x8, COPY_SRC = 0x4, MAP_READ = 0x1;
const STEP_STRIDE = 256;
const MAX_CHUNK_BYTES = 32 * 1024 * 1024;

export interface GpuOptions {
    precision?: Precision;
    outputEvery?: number;
    onProgress?: (percent: number) => void;
    /**
     * 'compiling' before shaders that are not compiled yet on this device are
     * built (the first run of a precision / friction / boundary mix; can take
     * seconds), then 'running' when the time loop starts.
     */
    onStage?: (stage: 'compiling' | 'running') => void;
    /** WebGPU entry point; defaults to navigator.gpu. */
    gpu?: GPU;
    /** Steps per command buffer (default 512). */
    chunkSteps?: number;
    printTime?: (s: number) => string;
}

export interface GpuRunInfo {
    precision: Precision;
    adapter: string;
    steps: number;
    chunk: number;
    ms: number;
}

let lastRun: GpuRunInfo | null = null;
export function lastGpuRun(): GpuRunInfo | null {
    return lastRun;
}

const WARN_TEXT: [number, string][] = [
    [W_VALVE_ROOT, 'Error: The quadratic equation has no real solution (valve)'],
    [W_PUMP_ROOT, 'Error: The quadratic equation has no real solution (pump)'],
    [W_SRCPUMP_ROOT, 'The quadratic equation has no real solution (pump)'],
    [W_REVERSE, 'Reverse flow stopped by check valve!'],
    [W_BYPASS, 'Negative head gain activates by-pass!'],
    [W_DEAD_ROOT_START, 'The quadratic equation has no real solution (dead end).                            The results might not be accurate.'],
    [W_DEAD_ROOT_END, 'The quadratic equation has no real solution (dead end).The results might not be accurate.'],
    [W_LEAK_ROOT, 'Error: The quadratic equation has no real solution (leakage)'],
];

interface Pipelines {
    layout: GPUBindGroupLayout;
    step: GPUComputePipeline;
    /** quasi-steady / unsteady only */
    fric: GPUComputePipeline | null;
    /** unsteady only */
    accel: GPUComputePipeline | null;
}
const pipelineCache = new WeakMap<GPUDevice, Map<string, Promise<Pipelines>>>();

const pipelineKey = (precision: Precision, f: ShaderFeatures) => `${precision}:${f.friction}:${f.kinds}`;

/** Pipelines for one shader variant, compiled once per device (see ShaderFeatures). */
async function pipelines(device: GPUDevice, precision: Precision, f: ShaderFeatures): Promise<Pipelines> {
    let m = pipelineCache.get(device);
    if (!m) { m = new Map(); pipelineCache.set(device, m); }
    const key = pipelineKey(precision, f);
    let p = m.get(key);
    if (!p) {
        p = (async () => {
            const module = device.createShaderModule({ code: mocShader(precision, f) });
            const info = await module.getCompilationInfo();
            const errors = info.messages.filter((x) => x.type === 'error');
            if (errors.length) throw new Error('GPU MOC shader: ' + errors.map((e) => `${e.lineNum}:${e.linePos} ${e.message}`).join('; '));
            const ro = { type: 'read-only-storage' as const };
            const rw = { type: 'storage' as const };
            const layout = device.createBindGroupLayout({
                entries: [
                    { binding: 0, visibility: 4, buffer: { type: 'uniform', hasDynamicOffset: true } },
                    { binding: 1, visibility: 4, buffer: { type: 'uniform' } },
                    { binding: 2, visibility: 4, buffer: ro },
                    { binding: 3, visibility: 4, buffer: ro },
                    { binding: 4, visibility: 4, buffer: rw },
                    { binding: 5, visibility: 4, buffer: ro },
                    { binding: 6, visibility: 4, buffer: rw },
                    { binding: 7, visibility: 4, buffer: rw },
                ],
            });
            const pl = device.createPipelineLayout({ bindGroupLayouts: [layout] });
            // async creation lets the driver compile the entry points in parallel
            const make = (entryPoint: string) => device.createComputePipelineAsync({
                layout: pl, compute: { module, entryPoint },
            });
            const [step, fric, accel] = await Promise.all([
                make('mocStep'),
                f.friction > 0 ? make('fric') : null,
                f.friction === 2 ? make('accel') : null,
            ]);
            return { layout, step, fric, accel };
        })();
        m.set(key, p);
        p.catch(() => m!.delete(key));
    }
    return p;
}

function storage(device: GPUDevice, data: ArrayBufferView, extra = 0): GPUBuffer {
    const size = Math.max(16, Math.ceil(data.byteLength / 4) * 4);
    const b = device.createBuffer({ size, usage: STORAGE | COPY_DST | extra });
    device.queue.writeBuffer(b, 0, data.buffer, data.byteOffset, data.byteLength);
    return b;
}

/** Run the MOC loop on the GPU. Resolves with the model, results filled in. */
export async function MOCSimulatorGPU(
    tm: TransientModel, friction: string = 'steady', options: GpuOptions = {},
): Promise<TransientModel> {
    const precision: Precision = options.precision ?? 'f32';
    const handle: GpuHandle = await getGpu(options.gpu);
    if (precision === 'df64' && handle.df64Ok === null) options.onStage?.('compiling');
    if (precision === 'df64' && !(await df64SelfTest(handle))) {
        throw new Error('GPU 64-bit emulation is not reliable on this device');
    }
    const { device } = handle;

    const tn = Math.floor(tm.simulation_period / tm.time_step);
    if (!['steady', 'unsteady', 'quasi-steady'].includes(friction)) {
        console.log("Please specify a friction model from 'steady', 'unsteady', and 'quasi-steady'");
    }
    prepareNodesForMoc(tm, tn);
    const plan = buildMocPlan(tm, friction, options.outputEvery ?? 1);
    const state = createMocState(plan, tm);
    const t0 = performance.now();

    if (tn > 1) {
        const pk = packForGpu(plan, state);
        for (const w of new Set(pk.startWarnings)) console.warn(w);
        await runChunks(device, handle, pk, precision, state, plan, options);
    }
    finishMoc(tm, plan, state);
    lastRun = {
        precision, adapter: handle.adapterName, steps: Math.max(0, tn - 1),
        chunk: options.chunkSteps ?? 512, ms: performance.now() - t0,
    };
    return tm;
}

async function runChunks(
    device: GPUDevice, handle: GpuHandle, pk: GpuPack, precision: Precision,
    state: ReturnType<typeof createMocState>, plan: ReturnType<typeof buildMocPlan>, options: GpuOptions,
): Promise<void> {
    const words = rWords(precision);
    const rBytes = 4 * words;
    const { tn, np, nt, nSlots, recStride, datum } = pk;
    const steps = tn - 1;
    const byRec = Math.max(1, Math.floor(MAX_CHUNK_BYTES / (recStride * rBytes)));
    const byCtl = nSlots ? Math.max(1, Math.floor(MAX_CHUNK_BYTES / (nSlots * rBytes))) : Infinity;
    const chunk = Math.max(1, Math.min(options.chunkSteps ?? 512, steps, byRec, byCtl));

    const features: ShaderFeatures = { friction: pk.friction, kinds: pk.kinds };
    if (!pipelineCache.get(device)?.has(pipelineKey(precision, features))) options.onStage?.('compiling');
    const pipes = await pipelines(device, precision, features);
    options.onStage?.('running');

    const bufs: GPUBuffer[] = [];
    const track = (b: GPUBuffer) => { bufs.push(b); return b; };
    const stepBuf = track(device.createBuffer({ size: chunk * STEP_STRIDE, usage: UNIFORM | COPY_DST }));
    const layBuf = track(device.createBuffer({ size: Math.ceil(pk.lay.byteLength / 16) * 16, usage: UNIFORM | COPY_DST }));
    device.queue.writeBuffer(layBuf, 0, pk.lay);
    const srBuf = track(storage(device, toR(pk.staticR, precision)));
    const suBuf = track(storage(device, pk.staticU));
    const stBuf = track(storage(device, toR(pk.state, precision)));
    const ctlWords = Math.max(1, chunk * nSlots);
    const ctlBuf = track(device.createBuffer({ size: Math.max(16, ctlWords * rBytes), usage: STORAGE | COPY_DST }));
    const recBytes = chunk * recStride * rBytes;
    const recBuf = track(device.createBuffer({ size: Math.max(16, recBytes), usage: STORAGE | COPY_SRC | COPY_DST }));
    const flBytes = (pk.nEnds + pk.nn) * 4;
    const flBuf = track(device.createBuffer({ size: Math.max(16, flBytes), usage: STORAGE | COPY_SRC | COPY_DST }));
    const staging = [0, 1].map(() => track(device.createBuffer({ size: Math.max(16, recBytes), usage: MAP_READ | COPY_DST })));
    const flRead = track(device.createBuffer({ size: Math.max(16, flBytes), usage: MAP_READ | COPY_DST }));

    const bg = device.createBindGroup({
        layout: pipes.layout,
        entries: [
            { binding: 0, resource: { buffer: stepBuf, size: 16 } },
            { binding: 1, resource: { buffer: layBuf } },
            { binding: 2, resource: { buffer: srBuf } },
            { binding: 3, resource: { buffer: suBuf } },
            { binding: 4, resource: { buffer: stBuf } },
            { binding: 5, resource: { buffer: ctlBuf } },
            { binding: 6, resource: { buffer: recBuf } },
            { binding: 7, resource: { buffer: flBuf } },
        ],
    });

    const wgPts = Math.ceil(pk.nPts / 64);
    const wgStep = wgPts + Math.ceil(pk.nEnds / 64);
    const wgFric = Math.ceil((pk.nPts + pk.nEnds) / 64);
    if (wgStep > 65535 || wgFric > 65535) throw new Error(`GPU MOC: ${pk.nPts} grid points is more than one dispatch allows`);

    const stepData = new Uint32Array(chunk * STEP_STRIDE / 4);
    const ctl64 = new Float64Array(ctlWords);
    const tankShift = new Float64Array(Math.max(nt, 1));
    plan.nodes.forEach((nd) => { if (nd.isTank) tankShift[nd.tankIdx] = nd.transient_node_type === 'Chamber' ? 0 : datum; });
    const tankNodeOf = new Int32Array(Math.max(nt, 1));
    plan.nodes.forEach((nd, i) => { if (nd.isTank) tankNodeOf[nd.tankIdx] = i; });
    const ownedTanks = plan.nodes.filter((nd) => nd.isTank && nd.hasTankOwner).map((nd) => nd.tankIdx);
    const areas = plan.pipes.map((pp) => pp.area);

    const lastLevel = new Float64Array(Math.max(nt, 1));
    const lastFlow = new Float64Array(Math.max(nt, 1));
    let lastTs = 0;

    const { every, nOut } = plan;
    const consume = (view: Float32Array, start: number, count: number) => {
        for (let c = 0; c < count; c++) {
            const ts = start + c;
            const base = c * recStride;
            lastTs = ts;
            // Every step's tank state is kept for the final values; results
            // only for recorded steps (row ri).
            if (ts % every !== 0) {
                for (const t of ownedTanks) {
                    lastLevel[t] = readR(view, base + pk.recTanks + t * 2, precision) + tankShift[t];
                    lastFlow[t] = readR(view, base + pk.recTanks + t * 2 + 1, precision);
                }
                continue;
            }
            const ri = ts / every;
            for (let k = 0; k < np; k++) {
                const row = k * nOut + ri;
                const b = base + k * 4;
                const sv = readR(view, b + 2, precision);
                const ev = readR(view, b + 3, precision);
                state.sh[row] = readR(view, b, precision) + datum;
                state.eh[row] = readR(view, b + 1, precision) + datum;
                state.sv[row] = sv;
                state.ev[row] = ev;
                state.sq[row] = sv * areas[k];
                state.eq[row] = ev * areas[k];
            }
            for (let j = 0; j < pk.ownedNodes.length; j++) {
                const i = pk.ownedNodes[j];
                const b = base + pk.recNodes + i * 2;
                state.demand[i * nOut + ri] = readR(view, b, precision);
                state.emitter[i * nOut + ri] = readR(view, b + 1, precision);
            }
            for (const t of ownedTanks) {
                const b = base + pk.recTanks + t * 2;
                const level = readR(view, b, precision) + tankShift[t];
                const flow = readR(view, b + 1, precision);
                state.level[t * nOut + ri] = Math.max(level, 0);
                state.tankflow[t * nOut + ri] = flow;
                lastLevel[t] = level;
                lastFlow[t] = flow;
            }
        }
    };

    const printTime = options.printTime ?? String;
    const starttime = Date.now();
    let nextDecile = Math.floor(tn / 10) || 1;
    let pending: { buf: GPUBuffer; start: number; count: number } | null = null;

    const drain = async () => {
        if (!pending) return;
        const { buf, start, count } = pending;
        pending = null;
        await buf.mapAsync(MAP_READ, 0, count * recStride * rBytes);
        if (handle.lost) throw new Error('GPU device was lost during the run');
        consume(new Float32Array(buf.getMappedRange(0, count * recStride * rBytes)), start, count);
        buf.unmap();
        if (start <= 2 && start + count > 2) stepLogs(plan, state, 2, starttime, printTime);
        const done = start + count;
        while (done >= nextDecile && nextDecile < tn) {
            const tp = nextDecile / tn * 100;
            console.log('Transient simulation completed %i %%...', Math.floor(tp));
            options.onProgress?.(Math.floor(tp));
            nextDecile += Math.floor(tn / 10) || 1;
        }
    };

    try {
        let ci = 0;
        for (let start = 1; start < tn; start += chunk, ci++) {
            const count = Math.min(chunk, tn - start);
            for (let c = 0; c < count; c++) {
                const ts = start + c;
                const o = c * STEP_STRIDE / 4;
                stepData[o] = ts; stepData[o + 1] = (ts - 1) & 1; stepData[o + 2] = ts & 1; stepData[o + 3] = c;
                if (nSlots) pk.fillCtrl(ts, ctl64, c * nSlots);
            }
            device.queue.writeBuffer(stepBuf, 0, stepData, 0, count * STEP_STRIDE / 4);
            if (nSlots) {
                const ctlR = toR(ctl64.subarray(0, count * nSlots), precision);
                device.queue.writeBuffer(ctlBuf, 0, ctlR);
            }
            const enc = device.createCommandEncoder();
            const pass = enc.beginComputePass();
            const { fric, accel } = pipes;
            pass.setPipeline(pipes.step);
            for (let c = 0; c < count; c++) {
                pass.setBindGroup(0, bg, [c * STEP_STRIDE]);
                if (fric) {
                    pass.setPipeline(fric);
                    pass.dispatchWorkgroups(wgFric);
                    pass.setPipeline(pipes.step);
                }
                pass.dispatchWorkgroups(wgStep);
                if (accel) {
                    pass.setPipeline(accel);
                    pass.dispatchWorkgroups(wgPts);
                }
            }
            pass.end();
            const stg = staging[ci & 1];
            enc.copyBufferToBuffer(recBuf, 0, stg, 0, count * recStride * rBytes);
            device.queue.submit([enc.finish()]);
            // Read the previous chunk while this one runs.
            await drain();
            pending = { buf: stg, start, count };
        }
        await drain();

        // warnings
        const enc = device.createCommandEncoder();
        enc.copyBufferToBuffer(flBuf, 0, flRead, 0, flBytes);
        device.queue.submit([enc.finish()]);
        await flRead.mapAsync(MAP_READ, 0, flBytes);
        const flags = new Uint32Array(flRead.getMappedRange(0, flBytes).slice(0));
        flRead.unmap();
        const said = new Set<string>();
        for (let e = 0; e < pk.nEnds; e++) {
            for (const [bit, text] of WARN_TEXT) if (flags[e] & bit) said.add(text);
        }
        for (const t of said) console.warn(t);
        for (let i = 0; i < pk.nn; i++) {
            if (flags[pk.nEnds + i] & 1) {
                const name = plan.nodes[i].name;
                console.warn(`Negative pressure on node ${name}. Backflow stopped by reverse flow preventer.`);
            }
        }
    } finally {
        for (const b of bufs) b.destroy();
    }

    // Final tank state, as the CPU leaves tankLevelNow after the last step.
    if (lastTs === tn - 1) {
        const p = ((tn - 1) & 1) * plan.nodes.length;
        for (const t of ownedTanks) {
            state.tankLevelNow[p + tankNodeOf[t]] = lastLevel[t];
            state.tankFlowNow[p + tankNodeOf[t]] = lastFlow[t];
        }
    }
}
