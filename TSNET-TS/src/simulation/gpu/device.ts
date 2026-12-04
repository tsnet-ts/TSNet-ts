/// <reference types="@webgpu/types" />
/**
 * GPU device for the MOC engine: one device per GPU object, plus a one-off
 * self-test of the emulated 64-bit (df64) arithmetic. Some drivers reorder or
 * fuse float operations, which breaks df64; the test catches that.
 */

import { wgslReal, toR } from './real.ts';

export interface GpuHandle {
    device: GPUDevice;
    adapterName: string;
    /** Result of the df64 self-test; null until it has run. */
    df64Ok: boolean | null;
    /** Worst relative error per self-tested op (ad ml dv sq ad(ml) lg ex pw). */
    df64Errors: number[];
    lost: boolean;
}

const handles = new WeakMap<object, Promise<GpuHandle>>();

/** WebGPU entry point: the given one, or `navigator.gpu`. */
export function gpuEntry(gpu?: GPU): GPU | null {
    if (gpu) return gpu;
    const nav = (globalThis as { navigator?: { gpu?: GPU } }).navigator;
    return nav?.gpu ?? null;
}

export async function getGpu(gpu?: GPU): Promise<GpuHandle> {
    const entry = gpuEntry(gpu);
    if (!entry) throw new Error('WebGPU is not available (no navigator.gpu)');
    let p = handles.get(entry);
    if (!p) {
        p = (async () => {
            const adapter = await entry.requestAdapter({ powerPreference: 'high-performance' });
            if (!adapter) throw new Error('WebGPU: no GPU adapter');
            const lim = adapter.limits;
            const device = await adapter.requestDevice({
                requiredLimits: {
                    maxStorageBufferBindingSize: lim.maxStorageBufferBindingSize,
                    maxBufferSize: lim.maxBufferSize,
                    maxStorageBuffersPerShaderStage: Math.min(8, lim.maxStorageBuffersPerShaderStage),
                },
            });
            const info = (adapter as { info?: GPUAdapterInfo }).info;
            const name = info ? [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(' ') : '';
            const h: GpuHandle = { device, adapterName: name || 'GPU', df64Ok: null, df64Errors: [], lost: false };
            void device.lost.then(() => {
                h.lost = true;
                handles.delete(entry);
            });
            return h;
        })();
        handles.set(entry, p);
        p.catch(() => handles.delete(entry));
    }
    return p;
}

/** Ops checked per input pair: ad ml dv sq ad(ml) lg ex pw. */
const N_OPS = 8;
const SELFTEST = /* wgsl */ `
@group(0) @binding(0) var<storage, read> IN: array<R>;
@group(0) @binding(1) var<storage, read_write> OUT: array<R>;
@compute @workgroup_size(1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    DF_ONE = IN[arrayLength(&IN) - 1u].x;
    let i = gid.x;
    let a = IN[2u * i];
    let b = IN[2u * i + 1u];
    let o = ${N_OPS}u * i;
    OUT[o] = ad(a, b);
    OUT[o + 1u] = ml(a, b);
    OUT[o + 2u] = dv(a, b);
    OUT[o + 3u] = sq(ab(a));
    OUT[o + 4u] = ad(b, ml(a, b));
    OUT[o + 5u] = lg(ab(a));
    OUT[o + 6u] = ex(ml(b, cf(0.01)));
    OUT[o + 7u] = pw(ab(a), cf(0.2));
}
`;

/** Check df64 add/mul/div/sqrt/log/exp/pow against float64 on this device. */
export async function df64SelfTest(h: GpuHandle): Promise<boolean> {
    if (h.df64Ok !== null) return h.df64Ok;
    const { device } = h;
    const pairs: [number, number][] = [
        [653.123456789012, 0.00816666666666667],
        [-1.234567890123, 3.14159265358979],
        [0.000123456789012, 598.697],
        [12345.6789012345, -0.333333333333333],
        [9.8, 1200.0],
        [1e-5, 7.77777777777777],
    ];
    const inF64 = new Float64Array(pairs.length * 2 + 1);
    inF64[pairs.length * 2] = 1;
    pairs.forEach(([a, b], i) => { inF64[2 * i] = a; inF64[2 * i + 1] = b; });
    const inR = toR(inF64, 'df64');
    // The reference uses the exact values the GPU sees (hi + lo).
    const val = (i: number) => inR[2 * i] + inR[2 * i + 1];
    const outBytes = pairs.length * N_OPS * 8;
    const module = device.createShaderModule({ code: wgslReal('df64') + SELFTEST });
    const pipe = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } });
    const inBuf = device.createBuffer({ size: inR.byteLength, usage: 0x80 | 0x8 });
    device.queue.writeBuffer(inBuf, 0, inR);
    const outBuf = device.createBuffer({ size: outBytes, usage: 0x80 | 0x4 });
    const rb = device.createBuffer({ size: outBytes, usage: 0x1 | 0x8 });
    const bg = device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: inBuf } }, { binding: 1, resource: { buffer: outBuf } }],
    });
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(pipe);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(pairs.length);
    pass.end();
    enc.copyBufferToBuffer(outBuf, 0, rb, 0, outBytes);
    device.queue.submit([enc.finish()]);
    await rb.mapAsync(1);
    const out = new Float32Array(rb.getMappedRange().slice(0));
    rb.unmap();
    inBuf.destroy(); outBuf.destroy(); rb.destroy();
    let ok = true;
    for (let i = 0; i < pairs.length; i++) {
        const a = val(2 * i), b = val(2 * i + 1);
        const want = [a + b, a * b, a / b, Math.sqrt(Math.abs(a)), b + a * b,
            Math.log(Math.abs(a)), Math.exp(b * Math.fround(0.01)), Math.abs(a) ** Math.fround(0.2)];
        for (let j = 0; j < N_OPS; j++) {
            const got = out[2 * (N_OPS * i + j)] + out[2 * (N_OPS * i + j) + 1];
            const rel = Math.abs(got - want[j]) / Math.max(Math.abs(want[j]), 1e-30);
            h.df64Errors[j] = Math.max(h.df64Errors[j] ?? 0, rel);
            if (!(rel < 1e-11)) ok = false;
        }
    }
    h.df64Ok = ok;
    return ok;
}
