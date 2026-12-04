/**
 * Shared-memory step barrier and the compute-worker loop for
 * MOCSimulatorParallel. Imports only the step code, so a compute worker
 * stays small and starts fast.
 */

import { beginStep, createMocContext, stepPipes, type MocPlan, type MocState } from './moc-step.ts';

/** Control words in the shared Int32Array. */
export const CTL_COUNT = 0;
export const CTL_GEN = 1;
export const CTL_FAILED = 2;
export const CTL_WORDS = 4;
/** Busy-wait this many polls before sleeping in Atomics.wait. Steps are short. */
const SPIN = Number((globalThis as { process?: { env?: Record<string, string> } }).process?.env?.MOC_SPIN ?? 200000);

/** Wait until every participant has finished the current step. */
export function barrier(ctl: Int32Array, parties: number): void {
    const gen = Atomics.load(ctl, CTL_GEN);
    if (Atomics.add(ctl, CTL_COUNT, 1) === parties - 1) {
        Atomics.store(ctl, CTL_COUNT, 0);
        Atomics.add(ctl, CTL_GEN, 1);
        Atomics.notify(ctl, CTL_GEN);
        return;
    }
    for (let i = 0; i < SPIN; i++) {
        if (Atomics.load(ctl, CTL_GEN) !== gen) return;
    }
    while (Atomics.load(ctl, CTL_GEN) === gen) {
        if (Atomics.load(ctl, CTL_FAILED) !== 0) throw new Error('A MOC compute thread failed');
        Atomics.wait(ctl, CTL_GEN, gen, 100);
    }
    if (Atomics.load(ctl, CTL_FAILED) !== 0) throw new Error('A MOC compute thread failed');
}

/** Mark the run failed and wake everyone waiting at the barrier. */
export function failRun(ctl: Int32Array): void {
    Atomics.store(ctl, CTL_FAILED, 1);
    Atomics.add(ctl, CTL_GEN, 1);
    Atomics.notify(ctl, CTL_GEN);
}

export interface MocWorkerInit {
    type: 'moc-init';
    plan: MocPlan;
    state: MocState;
    ctl: Int32Array;
    /** Pipe indices (tm.pipes() order) this worker steps. */
    pipes: Int32Array;
    parties: number;
}

export type MocWorkerReply =
    | { type: 'moc-ready' }
    | { type: 'moc-done' }
    | { type: 'moc-error'; message: string };

interface WorkerScope {
    addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
    postMessage(message: unknown): void;
}

/**
 * Compute-worker side. Call once in a dedicated module worker:
 *   import { serveMocWorker } from '@tsnet-ts/ts-net'; serveMocWorker();
 * The worker can serve many runs one after another.
 */
export function serveMocWorker(scope: WorkerScope = globalThis as unknown as WorkerScope): void {
    // The solvers can warn on every step (e.g. "no real solution"). From several
    // threads at once that floods one shared console and stalls the run, so a
    // compute worker prints each distinct warning once.
    const seen = new Set<string>();
    const warn = console.warn.bind(console);
    console.warn = (...args: unknown[]) => {
        const key = args.map(String).join(' ');
        if (seen.has(key) || seen.size > 1000) return;
        seen.add(key);
        warn(...args);
    };
    scope.addEventListener('message', (e) => {
        const msg = e.data as MocWorkerInit;
        if (msg?.type !== 'moc-init') return;
        const { plan, state, ctl, pipes, parties } = msg;
        try {
            const ctx = createMocContext(plan, state);
            scope.postMessage({ type: 'moc-ready' } satisfies MocWorkerReply);
            for (let ts = 1; ts < plan.tn; ts++) {
                beginStep(ctx, ts);
                stepPipes(ctx, 0, pipes.length, ts, pipes);
                barrier(ctl, parties);
            }
            scope.postMessage({ type: 'moc-done' } satisfies MocWorkerReply);
        } catch (err) {
            failRun(ctl);
            scope.postMessage({ type: 'moc-error', message: err instanceof Error ? err.message : String(err) } satisfies MocWorkerReply);
        }
    });
}
