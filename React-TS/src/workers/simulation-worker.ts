import {
  TransientModel, Initializer, MOCSimulatorParallel, lastParallelRun, sharedMemoryAvailable,
  MOCSimulatorGPU, lastGpuRun, gpuMocSupport, mocWorkSize, MIN_GPU_POINTS,
} from '@tsnet-ts/ts-net';
import type { Pipe } from '@tsnet-ts/ts-net';
import { autoThreadCount } from '@/lib/thread-count';
import type { ComputeChoice } from '@/lib/compute-preference';

const LOG_PREFIX = '[TSNet Debug]';

export type { ComputeChoice };

function debug(stage: string, detail?: Record<string, unknown> | string): void {
  const payload = typeof detail === 'string' ? { message: detail } : detail;
  console.log(`${LOG_PREFIX} [worker] ${stage}`, payload ?? '');
  self.postMessage({ type: 'debug', stage, detail: payload ?? null, ts: Date.now() });
}

function postProgress(value: number, stage: string): void {
  debug(`progress ${value}%`, stage);
  self.postMessage({ type: 'progress', value, stage });
}

function collectBuffers(result: WorkerSimulationResults): ArrayBuffer[] {
  const seen = new Set<ArrayBuffer>();
  const add = (series?: Float32Array) => {
    if (series && !seen.has(series.buffer)) seen.add(series.buffer);
  };
  add(result.time);
  for (const node of Object.values(result.nodes)) {
    add(node.head);
    add(node.demandDischarge);
    add(node.emitterDischarge);
    add(node.waterLevel);
    add(node.tankFlow);
  }
  for (const pipe of Object.values(result.pipes)) {
    add(pipe.startHead);
    add(pipe.endHead);
    add(pipe.startVelocity);
    add(pipe.endVelocity);
    add(pipe.startFlow);
    add(pipe.endFlow);
  }
  return [...seen];
}

function postResult(result: WorkerSimulationResults): void {
  self.postMessage({ type: 'result', result }, collectBuffers(result));
}

function postError(stage: string, err: unknown): void {
  const error = err instanceof Error ? err : new Error(String(err));
  const message = stage ? `[${stage}] ${error.message}` : error.message;
  const stack = error.stack ?? '';
  console.error(`${LOG_PREFIX} [worker] ERROR at ${stage}:`, error);
  self.postMessage({ type: 'error', error: message, stack, stage });
}

async function runStage<T>(stage: string, fn: () => T | Promise<T>): Promise<T> {
  debug(`${stage} — start`);
  const t0 = performance.now();
  try {
    const result = await fn();
    debug(`${stage} — done`, { elapsedMs: Math.round(performance.now() - t0) });
    return result;
  } catch (err) {
    debug(`${stage} — FAILED`, {
      elapsedMs: Math.round(performance.now() - t0),
      error: err instanceof Error ? err.message : String(err),
    });
    postError(stage, err);
    throw err;
  }
}

export interface WorkerSimulationInput {
  inpContent: string;
  events: WorkerTransientEvent[];
  settings: {
    wavespeed: number;
    simulationPeriod: number;
    dt: number | null;
    frictionModel: 'steady' | 'quasi-steady' | 'unsteady';
    demandModel?: 'DD' | 'PDD';
    /** Threads for the MOC run: 'auto' or a count the user picked. */
    threads?: 'auto' | number;
    /** Where the MOC loop runs; GPU choices fall back to the CPU when unavailable. */
    compute?: ComputeChoice;
  };
}

export type WorkerTransientEvent =
  | { type: 'valve-closure'; elementName: string; tc: number; ts: number; se: number; m: number }
  | { type: 'valve-opening'; elementName: string; tc: number; ts: number; se: number; m: number }
  | { type: 'pump-shutdown'; elementName: string; tc: number; ts: number; se: number; m: number }
  | { type: 'pump-startup'; elementName: string; tc: number; ts: number; se: number; m: number }
  | { type: 'burst'; elementName: string; ts: number; tc: number; finalBurstCoeff: number }
  | { type: 'leak'; elementName: string; coeff: number }
  | { type: 'demand-pulse'; elementName: string; tc: number; ts: number; tp: number; dp: number }
  | { type: 'surge-tank'; elementName: string; tankType: 'open' | 'closed'; area: number; height?: number; waterLevel?: number };

function packSeries(arr: ArrayLike<number> | undefined | null, n: number): Float32Array {
  const out = new Float32Array(n);
  if (arr != null && arr.length > 0) {
    const len = Math.min(n, arr.length);
    for (let i = 0; i < len; i++) out[i] = arr[i] as number;
  }
  return out;
}

function optionalSeries(arr: ArrayLike<number> | undefined | null, n: number): Float32Array | undefined {
  if (arr == null || arr.length === 0) return undefined;
  return packSeries(arr, n);
}

export interface WorkerSimulationResults {
  time: Float32Array;
  nodes: Record<string, {
    head: Float32Array;
    demandDischarge: Float32Array;
    emitterDischarge: Float32Array;
    waterLevel?: Float32Array;
    tankFlow?: Float32Array;
  }>;
  pipes: Record<string, {
    startHead: Float32Array;
    endHead: Float32Array;
    startVelocity: Float32Array;
    endVelocity: Float32Array;
    startFlow: Float32Array;
    endFlow: Float32Array;
  }>;
  /** A caution about accuracy to show with the results. */
  notice?: string;
  /** Seconds between saved results, when fewer than every time step were kept to save memory. */
  outputStep?: number;
}

function logModelStats(tm: TransientModel, label: string, extra?: Record<string, unknown>): void {
  let pipeCount = 0;
  let nodeCount = 0;
  let minSegments = Infinity;
  let maxSegments = 0;
  let minPipeLength = Infinity;
  let maxPipeLength = 0;
  let totalSegments = 0;
  let wavev: number | undefined;

  for (const [, pipe] of tm.pipes()) {
    pipeCount++;
    if (wavev === undefined) wavev = pipe.wavev;
    const segs = pipe.number_of_segments ?? 0;
    totalSegments += segs;
    if (segs < minSegments) minSegments = segs;
    if (segs > maxSegments) maxSegments = segs;
    if (pipe.length < minPipeLength) minPipeLength = pipe.length;
    if (pipe.length > maxPipeLength) maxPipeLength = pipe.length;
  }
  for (const _ of tm.nodes()) {
    void _;
    nodeCount++;
  }

  const tn = tm.time_step > 0 ? Math.floor(tm.simulation_period / tm.time_step) : 0;

  debug(label, {
    ...extra,
    nodes: nodeCount,
    pipes: pipeCount,
    simulationPeriod: tm.simulation_period,
    timeStep: tm.time_step,
    totalTimeSteps: tn,
    totalSegments,
    segmentsPerPipe: { min: minSegments === Infinity ? 0 : minSegments, max: maxSegments },
    pipeLength: {
      min: minPipeLength === Infinity ? 0 : minPipeLength,
      max: maxPipeLength,
    },
    wavespeed: wavev,
  });
}

/** Load the .inp, apply settings and events, and run the steady state. */
async function buildModel(input: WorkerSimulationInput): Promise<TransientModel> {
  postProgress(5, 'Loading EPANET model...');

  let tm = await runStage('createFromContent', () =>
    TransientModel.createFromContent(input.inpContent)
  );
  postProgress(15, 'Loading EPANET model...');
  logModelStats(tm, 'after EPANET load');

  tm = await runStage('set_wavespeed', () => {
    tm.set_wavespeed(input.settings.wavespeed);
    return tm;
  });

  tm = await runStage('set_time', () => {
    tm.set_time(input.settings.simulationPeriod, input.settings.dt);
    return tm;
  });
  logModelStats(tm, 'after discretization');

  postProgress(20, 'Configuring events...');

  for (let i = 0; i < input.events.length; i++) {
    const event = input.events[i];
    await runStage(`applyEvent[${i}] ${event.type}@${event.elementName}`, () => {
      switch (event.type) {
        case 'valve-closure':
          tm.valve_closure(event.elementName, [event.tc, event.ts, event.se, event.m]);
          break;
        case 'valve-opening':
          tm.valve_opening(event.elementName, [event.tc, event.ts, event.se, event.m]);
          break;
        case 'pump-shutdown':
          tm.pump_shut_off(event.elementName, [event.tc, event.ts, event.se, event.m]);
          break;
        case 'pump-startup':
          tm.pump_start_up(event.elementName, [event.tc, event.ts, event.se, event.m]);
          break;
        case 'burst':
          tm.add_burst(event.elementName, event.ts, event.tc, event.finalBurstCoeff);
          break;
        case 'leak':
          tm.add_leak(event.elementName, event.coeff);
          break;
        case 'demand-pulse':
          tm.add_demand_pulse(event.elementName, [event.tc, event.ts, event.tp, event.dp]);
          break;
        case 'surge-tank': {
          // A closed tank needs its height and starting water level; a missing
          // value used to reach the solver as undefined and give NaN.
          if (event.tankType !== 'open') {
            const { height, waterLevel } = event;
            if (!(typeof height === 'number' && height > 0) ||
                !(typeof waterLevel === 'number' && waterLevel > 0 && waterLevel < height)) {
              throw new Error(`Closed surge tank at ${event.elementName} needs a tank height above 0 ` +
                `and a starting water level between 0 and the tank height.`);
            }
          }
          const shape = event.tankType === 'open'
            ? [event.area]
            : [event.area, event.height as number, event.waterLevel as number];
          tm.add_surge_tank(event.elementName, shape, event.tankType);
          break;
        }
      }
      return tm;
    });
  }

  postProgress(25, 'Initializing steady state...');

  tm = await runStage('Initializer', () =>
    Initializer(tm, 0, input.settings.demandModel === 'PDD' ? 'PDD' : 'DD')
  );
  logModelStats(tm, 'after Initializer');
  return tm;
}

/**
 * Most result values a run may keep (6 per pipe and 2 per node, per recorded
 * step). Each value costs about 20 bytes at its peak (the engine's 64-bit
 * arrays, the model's copy, then the 32-bit arrays sent to the page), so this
 * keeps a run's results near 300 MB at most. Recording every step of a big
 * network used to run the tab out of memory.
 */
const MAX_RESULT_VALUES = 16_000_000;

/** Record results every this many steps so a run fits MAX_RESULT_VALUES. */
function pickOutputEvery(tm: TransientModel): { every: number; perStep: number; steps: number } {
  let pipes = 0;
  let nodes = 0;
  for (const _ of tm.pipes()) { void _; pipes++; }
  for (const _ of tm.nodes()) { void _; nodes++; }
  const steps = tm.time_step > 0 ? Math.floor(tm.simulation_period / tm.time_step) : 0;
  const perStep = 6 * pipes + 2 * nodes;
  const every = Math.max(1, Math.ceil((perStep * steps) / MAX_RESULT_VALUES));
  return { every, perStep, steps };
}

type GpuPick = { precision: 'f32' | 'df64' } | { reason: string | null };

/**
 * Which engine runs the MOC loop. 'cpu' never asks for the GPU; 'auto' uses
 * GPU f32 only on networks big enough to gain from it; 'gpu-*' use the GPU
 * whenever it works. The reason says why the CPU is used instead.
 */
async function pickGpu(compute: ComputeChoice, tm: TransientModel): Promise<GpuPick> {
  if (compute === 'cpu') return { reason: null };
  const precision = compute === 'gpu-df64' ? 'df64' : 'f32';
  if (compute === 'auto') {
    const { points } = mocWorkSize(tm);
    if (points < MIN_GPU_POINTS) return { reason: `network too small for the GPU (${points} < ${MIN_GPU_POINTS} grid points)` };
  }
  // the first 64-bit check on a device compiles a small test shader
  postProgress(40, 'Checking the GPU...');
  const s = await gpuMocSupport({ precision });
  return s.ok ? { precision } : { reason: s.reason };
}

async function run(input: WorkerSimulationInput): Promise<WorkerSimulationResults> {
  debug('run — input summary', {
    inpBytes: input.inpContent.length,
    eventCount: input.events.length,
    events: input.events.map((e) => ({ type: e.type, element: e.elementName })),
    settings: input.settings,
  });

  let tm = await buildModel(input);

  const out = pickOutputEvery(tm);
  const outputEvery = out.every;
  const outputStep = outputEvery * tm.time_step;
  debug('result sampling', {
    outputEvery, outputStepS: outputStep, valuesPerStep: out.perStep, steps: out.steps,
    keptValues: out.perStep * Math.ceil(out.steps / outputEvery), budget: MAX_RESULT_VALUES,
  });
  const finish = (r: WorkerSimulationResults): WorkerSimulationResults => {
    if (outputEvery > 1) r.outputStep = outputStep;
    return r;
  };

  postProgress(40, 'Running MOC simulation...');
  const onProgress = (mocPercent: number) => {
    postProgress(40 + Math.floor(mocPercent * 0.5), 'Running MOC simulation...');
  };

  const compute = input.settings.compute ?? 'auto';
  const pick = await pickGpu(compute, tm);
  let fallback = 'reason' in pick ? pick.reason : null;
  if ('precision' in pick) {
    const t0 = performance.now();
    debug('MOCSimulatorGPU — start', { precision: pick.precision });
    try {
      // Shaders compile once per page load for each precision, friction model
      // and mix of boundary types; later runs reuse them.
      const onStage = (stage: 'compiling' | 'running') => {
        postProgress(40, stage === 'compiling'
          ? 'Compiling GPU shaders (first run only)...'
          : 'Running MOC simulation...');
      };
      tm = await MOCSimulatorGPU(tm, input.settings.frictionModel, {
        precision: pick.precision, outputEvery, onProgress, onStage,
      });
      debug('MOC engine', {
        engine: `gpu-${pick.precision}`, elapsedMs: Math.round(performance.now() - t0), compute, ...lastGpuRun(),
      });
      const result = extractResults(tm);
      if (pick.precision === 'f32') result.notice = lowPressureNotice(tm);
      return finish(result);
    } catch (err) {
      // The failed run changed the model, so the CPU starts again from the .inp.
      fallback = `GPU run failed: ${err instanceof Error ? err.message : String(err)}`;
      debug('MOCSimulatorGPU — FAILED', { elapsedMs: Math.round(performance.now() - t0), error: fallback });
      tm = await buildModel(input);
    }
  }
  postProgress(40, 'Running MOC simulation...');

  // 'auto': the app's default count, and small networks stay on one thread.
  // A number the user picked is used as given (the engine still needs
  // shared memory, and never uses more threads than there are pipes).
  const choice = input.settings.threads ?? 'auto';
  const picked = typeof choice === 'number' && Number.isInteger(choice) && choice >= 1;
  const threads = picked ? choice : autoThreadCount();
  tm = await runStage('MOCSimulator', () =>
    MOCSimulatorParallel(tm, input.settings.frictionModel, {
      threads,
      outputEvery,
      minWork: picked ? 0 : undefined,
      createWorker: () => new Worker(new URL('./moc-compute-worker.ts', import.meta.url), { type: 'module' }),
      onProgress,
    })
  );
  debug('MOC engine', { engine: 'cpu', fallbackReason: fallback, compute });
  debug('MOC threads', {
    choice,
    requested: threads,
    crossOriginIsolated: (self as { crossOriginIsolated?: boolean }).crossOriginIsolated ?? null,
    sharedMemory: sharedMemoryAvailable(),
    ...lastParallelRun(),
  });
  return finish(extractResults(tm));
}

/** Gauge pressure (m) below which a GPU 32-bit result gets a notice. */
const LOW_GAUGE_M = -10;

/**
 * GPU 32-bit runs round more than the CPU. Runs with strongly negative
 * pressures are very sensitive to that, so say so.
 */
function lowPressureNotice(tm: TransientModel): string | undefined {
  let min = Infinity;
  let where = '';
  for (const [name, node] of tm.nodes()) {
    const h = node._head;
    if (!h?.length) continue;
    for (let i = 0; i < h.length; i++) {
      const p = h[i] - node.elevation;
      if (p < min) { min = p; where = name; }
    }
  }
  if (!(min < LOW_GAUGE_M)) return undefined;
  return `Pressure fell to ${min.toFixed(1)} m at ${where}. ` +
    'Runs with strongly negative pressure are sensitive to rounding, and the 32-bit GPU rounds more than the CPU. ' +
    'Run again on the CPU or GPU (64-bit emulated) to confirm.';
}

function extractResults(tm: TransientModel): WorkerSimulationResults {
  postProgress(90, 'Extracting results...');

  const timestamps = tm.simulation_timestamps;
  const n = timestamps.length;
  const time = packSeries(timestamps, n);
  const nodes: WorkerSimulationResults['nodes'] = {};
  for (const [name, node] of tm.nodes()) {
    if (!node._head || node._head.length === 0) continue;
    const entry: WorkerSimulationResults['nodes'][string] = {
      head: packSeries(node._head, n),
      demandDischarge: packSeries(node.demand_discharge, n),
      emitterDischarge: packSeries(node.emitter_discharge, n),
    };
    const waterLevel = optionalSeries(node.water_level_timeseries, n);
    const tankFlow = optionalSeries(node.tank_flow_timeseries, n);
    if (waterLevel) entry.waterLevel = waterLevel;
    if (tankFlow) entry.tankFlow = tankFlow;
    nodes[name] = entry;
  }

  const pipes: WorkerSimulationResults['pipes'] = {};
  for (const [name, link] of tm.pipes()) {
    const pipe = link as unknown as Pipe;
    pipes[name] = {
      startHead: packSeries(pipe.start_node_head, n),
      endHead: packSeries(pipe.end_node_head, n),
      startVelocity: packSeries(pipe.start_node_velocity, n),
      endVelocity: packSeries(pipe.end_node_velocity, n),
      startFlow: packSeries(pipe.start_node_flowrate, n),
      endFlow: packSeries(pipe.end_node_flowrate, n),
    };
  }

  debug('extractResults — done', {
    timeSteps: time.length,
    nodesWithHead: Object.keys(nodes).length,
    pipesWithData: Object.keys(pipes).length,
  });

  postProgress(95, 'Transferring results…');
  return { time, nodes, pipes };
}

self.addEventListener('message', async (e: MessageEvent) => {
  if (e.data?.type === 'run') {
    debug('worker — message received', { type: 'run' });
    try {
      const result = await run(e.data.input);
      debug('worker — posting result');
      postResult(result);
    } catch {
      // postError already sent from runStage
    }
  }
});
