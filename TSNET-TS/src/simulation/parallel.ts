/**
 * One MOC run split across threads.
 *
 * The flat plan (moc-flat.ts) lets every pipe in a time step run on its own:
 * it reads the previous step and writes only its own points and the node
 * outputs it owns. So the pipes are cut into contiguous ranges, each thread
 * steps its range, and all threads meet at one barrier per time step. State
 * and results live in SharedArrayBuffers, so nothing is copied between
 * threads. Results are bit-identical to MOCSimulator.
 *
 * The calling thread is the coordinator and steps the first range itself.
 * It blocks in `Atomics.wait`, so in a browser call this from a worker, not
 * the page. SharedArrayBuffer needs a cross-origin-isolated page
 * (COOP/COEP); without it the run falls back to one thread.
 */

import type { TransientModel } from '../network/model.ts';
import {
    beginStep, buildMocPlan, createMocContext, createMocState, finishMoc,
    MOCSimulatorFlat, prepareNodesForMoc, sharedAlloc, stepLogs, stepPipes,
    type MocPlan,
} from './moc-flat.ts';
import {
    barrier, failRun, CTL_WORDS, type MocWorkerInit, type MocWorkerReply,
} from './moc-worker-core.ts';
import { print_time_delta } from '../utils/print-time-delta.ts';

export { serveMocWorker } from './moc-worker-core.ts';

/** Fixed cost of one pipe (boundary solve, bookkeeping) in units of interior points. */
const PIPE_COST = 100;
/** Extra cost of a pipe end on an air chamber (Newton solve every step). */
const CHAMBER_COST = Number((globalThis as { process?: { env?: Record<string, string> } }).process?.env?.MOC_CHAMBER_COST ?? 3000);
/** Below this much work per step, threads cost more than they save. */
export const MIN_PARALLEL_WORK = 4000;

export interface WorkerLike {
    postMessage(message: unknown): void;
    terminate(): void;
    addEventListener(type: 'message' | 'error', listener: (event: any) => void): void;
}

export interface ParallelOptions {
    /** Threads including the caller. Defaults to min(cores - 1, 4). */
    threads?: number;
    onProgress?: (percent: number) => void;
    outputEvery?: number;
    /** Make one compute worker. Defaults to the bundled moc-worker module. */
    createWorker?: () => WorkerLike;
    /** Override the work threshold below which the run stays on one thread. */
    minWork?: number;
}

export interface ParallelRunInfo {
    threads: number;
    reason: string;
    /** Time to get the helper threads ready, ms. */
    startMs: number;
    /** Time in the step loop, ms. */
    loopMs: number;
}

let lastRun: ParallelRunInfo = { threads: 1, reason: 'not run', startMs: 0, loopMs: 0 };

/** How the last MOCSimulatorParallel call ran (threads used, why, timings). */
export function lastParallelRun(): ParallelRunInfo {
    return lastRun;
}

export function sharedMemoryAvailable(): boolean {
    if (typeof SharedArrayBuffer === 'undefined' || typeof Atomics === 'undefined') return false;
    const g = globalThis as { crossOriginIsolated?: boolean };
    // Browsers expose crossOriginIsolated; Node and Bun do not and always allow SAB.
    return g.crossOriginIsolated !== false;
}

export function defaultThreadCount(): number {
    const cores = (globalThis as { navigator?: { hardwareConcurrency?: number } }).navigator?.hardwareConcurrency ?? 2;
    return Math.max(1, Math.min(cores - 1, 4));
}

/** Estimated work per step for each pipe, in interior-point units. */
function pipeWeights(plan: MocPlan): number[] {
    return plan.pipes.map((pp) => pp.n + 1 + PIPE_COST +
        (plan.nodes[pp.startNode].transient_node_type === 'Chamber' ? CHAMBER_COST : 0) +
        (plan.nodes[pp.endNode].transient_node_type === 'Chamber' ? CHAMBER_COST : 0));
}

/**
 * Split pipes into `parts` sets of about equal work: heaviest pipe first onto
 * the least-loaded set. Each set is sorted so memory access stays in order.
 * Pipes need not be contiguous; each writes only what it owns.
 */
export function partitionPipes(plan: MocPlan, parts: number): Int32Array[] {
    const w = pipeWeights(plan);
    parts = Math.max(1, Math.min(parts, w.length));
    const order = w.map((_, k) => k).sort((a, b) => w[b] - w[a] || a - b);
    const load = new Array<number>(parts).fill(0);
    const sets: number[][] = Array.from({ length: parts }, () => []);
    for (const k of order) {
        let best = 0;
        for (let p = 1; p < parts; p++) if (load[p] < load[best]) best = p;
        sets[best].push(k);
        load[best] += w[k];
    }
    return sets.map((s) => Int32Array.from(s.sort((a, b) => a - b)));
}

// ---------- worker pool (helpers stay warm between runs) ----------

interface Pooled {
    worker: WorkerLike;
    handler: ((reply: MocWorkerReply) => void) | null;
    onError: ((message: string) => void) | null;
}

const pools = new Map<() => WorkerLike, Pooled[]>();

function defaultWorker(): WorkerLike {
    const ext = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
    const W = (globalThis as unknown as { Worker: new (url: URL, opts: { type: 'module' }) => WorkerLike }).Worker;
    return new W(new URL(`./moc-worker.${ext}`, import.meta.url), { type: 'module' });
}

function takeWorkers(make: () => WorkerLike, count: number): Pooled[] {
    let pool = pools.get(make);
    if (!pool) { pool = []; pools.set(make, pool); }
    const out: Pooled[] = [];
    while (out.length < count && pool.length) out.push(pool.pop()!);
    while (out.length < count) {
        const entry: Pooled = { worker: make(), handler: null, onError: null };
        // Idle pooled workers must not keep a Node/Bun process alive.
        (entry.worker as { unref?: () => void }).unref?.();
        entry.worker.addEventListener('message', (e: { data: MocWorkerReply }) => entry.handler?.(e.data));
        entry.worker.addEventListener('error', (e: { message?: string }) => entry.onError?.(e?.message ?? 'worker error'));
        out.push(entry);
    }
    return out;
}

function returnWorkers(make: () => WorkerLike, used: Pooled[]): void {
    const pool = pools.get(make) ?? [];
    for (const e of used) { e.handler = null; e.onError = null; pool.push(e); }
    pools.set(make, pool);
}

/** Stop all idle compute workers (for example when the host shuts down). */
export function terminateMocWorkers(): void {
    for (const pool of pools.values()) for (const e of pool) e.worker.terminate();
    pools.clear();
}

/**
 * Run the MOC loop on several threads. Same results as MOCSimulator.
 * Falls back to one thread when shared memory is unavailable, the network
 * is small, or `threads` <= 1; `lastParallelRun()` says what happened.
 */
export async function MOCSimulatorParallel(
    tm: TransientModel, friction: string = 'steady', options: ParallelOptions = {},
): Promise<TransientModel> {
    const outputEvery = options.outputEvery ?? 1;
    const threads = Math.max(1, Math.floor(options.threads ?? defaultThreadCount()));
    const single = (reason: string): TransientModel => {
        const t0 = performance.now();
        MOCSimulatorFlat(tm, friction, options.onProgress, outputEvery, print_time_delta);
        lastRun = { threads: 1, reason, startMs: 0, loopMs: performance.now() - t0 };
        return tm;
    };
    if (threads <= 1) return single('threads <= 1');
    if (!sharedMemoryAvailable()) return single('SharedArrayBuffer unavailable (page not cross-origin isolated)');

    // Work estimate before touching the model, so a fallback sees it unchanged.
    let work = 0;
    let pipeCount = 0;
    for (const [, pipe] of tm.pipes()) { work += pipe.number_of_segments + 1 + PIPE_COST; pipeCount++; }
    const minWork = options.minWork ?? MIN_PARALLEL_WORK;
    if (work < minWork) return single(`small network (${work} work units per step, threshold ${minWork})`);
    if (pipeCount < 2) return single('one pipe');

    const tn = Math.floor(tm.simulation_period / tm.time_step);
    if (!['steady', 'unsteady', 'quasi-steady'].includes(friction)) {
        console.log("Please specify a friction model from 'steady', 'unsteady', and 'quasi-steady'");
    }
    const tStart = performance.now();
    prepareNodesForMoc(tm, tn);
    const plan = buildMocPlan(tm, friction, outputEvery);
    const state = createMocState(plan, tm, sharedAlloc);
    const ranges = partitionPipes(plan, threads);
    const parties = ranges.length;
    const ctl = new Int32Array(new SharedArrayBuffer(CTL_WORDS * 4));
    const make = options.createWorker ?? defaultWorker;
    const helpers = takeWorkers(make, parties - 1);
    let workerError: string | null = null;
    let ok = false;
    let loopMs = 0;
    let startMs = 0;

    try {
        // Hand each helper its range and wait until all are ready. A thread
        // that blocks in Atomics.wait cannot start workers, so this comes first.
        await Promise.all(helpers.map((h, i) => new Promise<void>((resolve, reject) => {
            h.handler = (reply) => {
                if (reply.type === 'moc-ready') resolve();
                else if (reply.type === 'moc-error') {
                    workerError = reply.message;
                    reject(new Error(`MOC compute worker failed: ${reply.message}`));
                }
            };
            h.onError = (message) => {
                workerError = message;
                failRun(ctl);
                reject(new Error(`MOC compute worker failed to start: ${message}`));
            };
            const init: MocWorkerInit = { type: 'moc-init', plan, state, ctl, pipes: ranges[i + 1], parties };
            h.worker.postMessage(init);
        })));
        startMs = performance.now() - tStart;

        const t0 = performance.now();
        const ctx = createMocContext(plan, state);
        const mine = ranges[0];
        const starttime = Date.now();
        for (let ts = 1; ts < tn; ts++) {
            stepLogs(plan, state, ts, starttime, print_time_delta);
            if (ts % Math.floor(tn / 10) === 0) {
                const tp = ts / tn * 100;
                console.log('Transient simulation completed %i %%...', Math.floor(tp));
                options.onProgress?.(Math.floor(tp));
            }
            beginStep(ctx, ts);
            try {
                stepPipes(ctx, 0, mine.length, ts, mine);
            } catch (err) {
                failRun(ctl);
                throw err;
            }
            barrier(ctl, parties);
        }
        loopMs = performance.now() - t0;
        ok = true;
    } catch (err) {
        if (workerError && !(err instanceof Error && err.message.includes(workerError))) {
            throw new Error(`MOC compute worker failed: ${workerError}`);
        }
        throw err;
    } finally {
        if (ok) {
            returnWorkers(make, helpers);
        } else {
            for (const h of helpers) h.worker.terminate();
        }
    }

    finishMoc(tm, plan, state);
    lastRun = {
        threads: parties,
        reason: `${parties} threads; pipes per thread ${ranges.map((r) => r.length).join('/')}`,
        startMs, loopMs,
    };
    return tm;
}
