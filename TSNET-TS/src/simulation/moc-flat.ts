/**
 * MOC time loop on flat typed arrays.
 *
 * `buildMocPlan` turns a TransientModel (after `Initializer`) into plain,
 * structured-clone-safe data: pipe geometry, topology as flat point indices,
 * per-step valve/pump settings and node parameters. `createMocState` holds
 * every value that changes during the run in flat Float64Arrays, which can
 * sit on a SharedArrayBuffer so several threads can step one run.
 *
 * Within one time step a pipe reads only the previous step (buffer
 * `(ts-1) % 2`) and writes only its own points (buffer `ts % 2`), so pipes
 * are independent inside a step. The only values several pipes write are
 * node outputs (demand/emitter discharge, tank level/flow). In the original
 * loop the last pipe in `tm.pipes()` order wins, so here that pipe is the
 * owner and is the only one that writes. Results are bit-identical to the
 * object-based loop in main.ts.
 *
 * The boundary maths is the same code (`inner_pipe`, `left_boundary`,
 * `right_boundary` from single.ts) running on typed-array views.
 */

import { topology, fillClosedPipeResults } from '../network/topology.ts';
import { valve_curve } from '../utils/valve-curve.ts';
import { calc_parabola_vertex } from '../utils/calc-parabola-vertex.ts';
import type { TransientModel } from '../network/model.ts';
import type { Node, Pipe } from '../epanet-bridge.ts';

import {
    KIND_INNER, KIND_LEFT, KIND_RIGHT, beginStep, createMocContext, stepPipes,
    type MocPlan, type MocState, type PlanNode, type PlanPipe, type PumpCtl,
} from './moc-step.ts';

export * from './moc-step.ts';

type Alloc = (length: number) => Float64Array;

export const plainAlloc: Alloc = (n) => new Float64Array(n);

export function sharedAlloc(n: number): Float64Array {
    return new Float64Array(new SharedArrayBuffer(n * 8));
}

function arr(x: unknown): number[] {
    return x as number[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function pumpSeries(link: any, tn: number): Float64Array | null {
    if (link.operating !== true) return null;
    const points = link.get_pump_curve().points as [number, number][];
    const rule = arr(link.operation_rule);
    const out = new Float64Array(tn * 3);
    for (let ts = 1; ts < tn; ts++) {
        const po = rule[ts];
        const scaled = points.map(([i, j]) => [i * po, j * po ** 2] as [number, number]) as [[number, number], [number, number], [number, number]];
        const [A, B, C] = calc_parabola_vertex(scaled);
        out[ts * 3] = A; out[ts * 3 + 1] = B; out[ts * 3 + 2] = C;
    }
    return out;
}

/** Same valve coefficient the original loop computes each step. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function valveSeries(link: any, tn: number): Float64Array {
    const out = new Float64Array(tn);
    for (let ts = 1; ts < tn; ts++) {
        if (link.operating === true) {
            out[ts] = valve_curve(arr(link.operation_rule)[ts] * 100, link.valve_coeff);
        } else if (link.initial_status.name === 'Open') {
            out[ts] = valve_curve(100, link.valve_coeff);
        } else if (link.initial_status.name === 'Closed') {
            out[ts] = valve_curve(0, link.valve_coeff);
        }
    }
    return out;
}

/**
 * Build the run plan. Call after `Initializer`, and after the per-run node
 * setup MOCSimulator does (base demand, tank shape), which `runMocFlat` does.
 * `outputEvery` > 1 records results only every that many steps.
 */
export function buildMocPlan(tm: TransientModel, friction: string, outputEvery: number = 1): MocPlan {
    const [links1raw, links2raw, utype, dtype] = topology(tm);
    const links1 = links1raw as unknown as number[][];
    const links2 = links2raw as unknown as number[][];
    const dt = tm.time_step;
    const tn = Math.floor(tm.simulation_period / tm.time_step);
    const every = Number.isInteger(outputEvery) && outputEvery > 1 ? outputEvery : 1;
    const nOut = tn > 0 ? Math.floor((tn - 1) / every) + 1 : 0;

    const nodeIndex = new Map<Node, number>();
    const nodes: PlanNode[] = [];
    let tankCount = 0;
    for (const [, node] of tm.nodes()) {
        nodeIndex.set(node, nodes.length);
        const isTank = node.transient_node_type === 'SurgeTank' || node.transient_node_type === 'Chamber';
        nodes.push({
            name: node.name,
            elevation: node.elevation,
            demand_coeff: node.demand_coeff,
            emitter_coeff: node.emitter_coeff,
            base_demand_coeff: node.base_demand_coeff,
            block_per: node.block_per,
            transient_node_type: node.transient_node_type,
            tank_shape: isTank ? [...node.tank_shape] : null,
            water_level: node.water_level,
            tank_flow: node.tank_flow,
            burst: node.burst_status === true ? Float64Array.from(arr(node.burst_coeff)) : null,
            pulse: node.pulse_status === true ? Float64Array.from(arr(node.pulse_coeff)) : null,
            isTank,
            tankIdx: isTank ? tankCount++ : -1,
            hasTankOwner: false,
        });
    }

    const pipesObj: Pipe[] = [];
    for (const [, pipe] of tm.pipes()) pipesObj.push(pipe);
    // Point offsets, by pipe.id - 1 (how neighbour ids address arrays).
    const offByPn: number[] = [];
    const nByPn: number[] = [];
    let total = 0;
    for (const pipe of pipesObj) {
        const pn = pipe.id - 1;
        offByPn[pn] = total;
        nByPn[pn] = pipe.number_of_segments;
        total += pipe.number_of_segments + 1;
    }
    const indices = (links: number[], sel: 'a' | 'b'): Int32Array => {
        const out = new Int32Array(links.length);
        for (let i = 0; i < links.length; i++) {
            const id = links[i];
            if (typeof id !== 'number' || offByPn[Math.abs(id) - 1] === undefined) {
                throw new Error(`MOC plan: pipe neighbour ${String(id)} has no grid`);
            }
            const q = Math.abs(id) - 1;
            out[i] = id > 0 ? offByPn[q] + nByPn[q] - 1 : offByPn[q] + (sel === 'a' ? 1 : 0);
        }
        return out;
    };
    const lm = tm.links_map as Record<string, any>;

    const pipes: PlanPipe[] = pipesObj.map((pipe) => {
        const pn = pipe.id - 1;
        const n = pipe.number_of_segments;
        const l1 = links1[pn] as unknown as (number | string)[];
        const l2 = links2[pn] as unknown as (number | string)[];
        const u = utype[pn] as [string, unknown];
        const d = dtype[pn] as [string, unknown];
        let kind: number;
        if (l1.length && l2.length && l1[0] !== 'End' && l2[0] !== 'End') kind = KIND_INNER;
        else if (!l1.length || l1[0] === 'End') kind = KIND_LEFT;
        else kind = KIND_RIGHT;

        const pp: PlanPipe = {
            name: pipe.name, pn, n, off: offByPn[pn],
            length: pipe.length, area: pipe.area, diameter: pipe.diameter,
            roughness: pipe.roughness, roughness_height: pipe.roughness_height as number,
            wavev: pipe.wavev, theta: pipe.theta,
            startNode: nodeIndex.get(pipe.start_node)!,
            endNode: nodeIndex.get(pipe.end_node)!,
            // Only the type string is used while stepping; drop node objects so the plan can be cloned.
            kind, utype: [u[0], typeof u[1] === 'object' ? null : u[1]], dtype: [d[0], typeof d[1] === 'object' ? null : d[1]],
            links1: [], links2: [],
            nb1a: new Int32Array(0), nb1b: new Int32Array(0),
            nb2a: new Int32Array(0), nb2b: new Int32Array(0),
            uKL: null, dKL: null, uPump: null, dPump: null, srcPump: null,
            presetH0: null, presetHn: null, presetV0: null, presetVn: null,
            presetV0Series: null, presetVnSeries: null,
            writesStart: false, writesEnd: false, ownsStart: false, ownsEnd: false,
            ownsStartTank: false, ownsEndTank: false,
            warnStart: null, warnEnd: null,
        };
        const pumpEnd = (linkName: string, nodeName: string): PumpCtl => {
            const link = lm[linkName];
            return {
                side: nodeName === link.start_node.name ? 's' : 'd',
                coef: link.curve_coef,
                series: pumpSeries(link, tn),
            };
        };
        const ivLast = pipe.initial_velocity[pipe.initial_velocity.length - 1];

        if (kind === KIND_INNER) {
            if (u[0] === 'Pump') pp.uPump = pumpEnd(u[1] as string, pipe.start_node.name);
            else if (u[0] === 'Valve') pp.uKL = valveSeries(lm[u[1] as string], tn);
            if (d[0] === 'Pump') pp.dPump = pumpEnd(d[1] as string, pipe.end_node.name);
            else if (d[0] === 'Valve') pp.dKL = valveSeries(lm[d[1] as string], tn);
            pp.writesStart = pipe.start_node.transient_node_type === 'Junction';
            pp.writesEnd = pipe.end_node.transient_node_type === 'Junction';
        } else if (kind === KIND_LEFT) {
            if (u[0] === 'Reservoir' || u[0] === 'Tank') {
                pp.presetH0 = pipe.initial_head[0];
            } else if (u[0] === 'Junction') {
                pp.presetV0 = pipe.initial_velocity[0];
            } else if (u[0] === 'Valve') {
                const link = lm[u[1] as string];
                if (link.operating === true) {
                    const rule = arr(link.operation_rule);
                    pp.presetV0Series = new Float64Array(tn);
                    for (let ts = 1; ts < tn; ts++) pp.presetV0Series[ts] = pipe.initial_velocity[0] * rule[ts];
                } else if (link.initial_status.name === 'Open') {
                    pp.presetV0 = pipe.initial_velocity[0];
                }
            } else if (u[0] === 'Pump') {
                const link = lm[u[1] as string];
                pp.srcPump = { head: link.start_node.initial_head, coef: link.curve_coef, series: pumpSeries(link, tn) };
            } else if (u[0] !== 'Closed') {
                pp.warnStart = `Pipe ${pipe.name} miss ${u[0]} upstream.`;
            }
            if (d[0] === 'Pump') {
                pp.dPump = pumpEnd(d[1] as string, pipe.end_node.name);
            } else if (d[0] === 'Valve') {
                pp.dKL = valveSeries(lm[d[1] as string], tn);
                // The original loop drops the 'End' marker on its first step.
                if (l2[0] === 'End') links2[pn] = [];
            } else if (d[0] === 'Junction') {
                pp.presetVn = ivLast;
            } else if (d[0] === 'Reservoir' || d[0] === 'Tank') {
                pp.presetHn = pipe.initial_head[pipe.initial_head.length - 1];
            }
            // A closed pipe is sealed off from its nodes: it writes no node output.
            pp.writesStart = u[0] !== 'Closed';
            pp.writesEnd = u[0] !== 'Closed';
        } else {
            if (d[0] === 'Reservoir' || d[0] === 'Tank') {
                pp.presetHn = pipe.initial_head[pipe.initial_head.length - 1];
            } else if (d[0] === 'Junction') {
                pp.presetVn = ivLast;
            } else if (d[0] === 'Valve') {
                const link = lm[d[1] as string];
                if (link.operating === true) {
                    const rule = arr(link.operation_rule);
                    pp.presetVnSeries = new Float64Array(tn);
                    for (let ts = 1; ts < tn; ts++) pp.presetVnSeries[ts] = ivLast * rule[ts];
                } else if (link.initial_status.name === 'Open') {
                    pp.presetVn = ivLast;
                } else if (link.initial_status.name === 'Closed') {
                    pp.presetVn = 0;
                }
            } else if (d[0] === 'Pump') {
                // The original reads this each step; a bad lookup throws there too.
                void lm[u[1] as string]!.end_node.initial_head;
            } else {
                pp.warnEnd = `Pipe ${pipe.name} miss ${d[0]} downstream.`;
            }
            if (u[0] === 'Pump') pp.uPump = pumpEnd(u[1] as string, pipe.start_node.name);
            else if (u[0] === 'Valve') pp.uKL = valveSeries(lm[u[1] as string], tn);
            pp.writesStart = true;
            pp.writesEnd = true;
        }
        pp.links1 = links1[pn] as number[];
        pp.links2 = links2[pn] as number[];
        if (kind !== KIND_LEFT) { pp.nb1a = indices(pp.links1, 'a'); pp.nb1b = indices(pp.links1, 'b'); }
        if (kind !== KIND_RIGHT) { pp.nb2a = indices(pp.links2, 'a'); pp.nb2b = indices(pp.links2, 'b'); }
        return pp;
    });

    // Owners: the last pipe (in tm.pipes() order) that writes each node output.
    const lastDischarge = new Map<number, [number, 's' | 'e']>();
    const lastTank = new Map<number, [number, 's' | 'e']>();
    pipes.forEach((pp, k) => {
        if (pp.writesStart) lastDischarge.set(pp.startNode, [k, 's']);
        if (pp.writesEnd) lastDischarge.set(pp.endNode, [k, 'e']);
        // Tank level/flow writes in single.ts: a 'Pipe' side whose node is a tank.
        const sType = nodes[pp.startNode].transient_node_type;
        const eType = nodes[pp.endNode].transient_node_type;
        const startTank = (pp.kind === KIND_INNER || pp.kind === KIND_RIGHT) && pp.utype[0] === 'Pipe' &&
            (sType === 'SurgeTank' || sType === 'Chamber');
        const endTank = (pp.kind === KIND_INNER || pp.kind === KIND_LEFT) && pp.dtype[0] === 'Pipe' &&
            (eType === 'SurgeTank' || eType === 'Chamber');
        if (startTank) lastTank.set(pp.startNode, [k, 's']);
        if (endTank) lastTank.set(pp.endNode, [k, 'e']);
    });
    for (const [, [k, side]] of lastDischarge) {
        if (side === 's') pipes[k].ownsStart = true; else pipes[k].ownsEnd = true;
    }
    for (const [node, [k, side]] of lastTank) {
        if (side === 's') pipes[k].ownsStartTank = true; else pipes[k].ownsEndTank = true;
        nodes[node].hasTankOwner = true;
    }

    const stepNodes: number[] = [];
    const tankNodes: number[] = [];
    nodes.forEach((nd, i) => {
        if (nd.burst || nd.pulse) stepNodes.push(i);
        if (nd.isTank) tankNodes.push(i);
    });

    return {
        tn, every, nOut, dt, friction, totalPoints: total, pipes, nodes,
        stepNodes: Int32Array.from(stepNodes), tankNodes: Int32Array.from(tankNodes),
    };
}

/** State with the initial condition loaded. Rows ts=0 of the results come from the model. */
export function createMocState(plan: MocPlan, tm: TransientModel, alloc: Alloc = plainAlloc): MocState {
    const { nOut, totalPoints } = plan;
    const np = plan.pipes.length;
    const nn = plan.nodes.length;
    const s: MocState = {
        H: [alloc(totalPoints), alloc(totalPoints)],
        V: [alloc(totalPoints), alloc(totalPoints)],
        dVdt: [alloc(totalPoints), alloc(totalPoints)],
        dVdx: [alloc(totalPoints), alloc(totalPoints)],
        sh: alloc(np * nOut), eh: alloc(np * nOut),
        sv: alloc(np * nOut), ev: alloc(np * nOut),
        sq: alloc(np * nOut), eq: alloc(np * nOut),
        demand: alloc(nn * nOut), emitter: alloc(nn * nOut),
        level: alloc(plan.tankNodes.length * nOut), tankflow: alloc(plan.tankNodes.length * nOut),
        tankLevelNow: alloc(2 * nn), tankFlowNow: alloc(2 * nn),
    };
    const pipesObj: Pipe[] = [];
    for (const [, pipe] of tm.pipes()) pipesObj.push(pipe);
    plan.pipes.forEach((pp, k) => {
        const pipe = pipesObj[k];
        // Buffer 0 holds step 0; step ts reads (ts-1)%2 and writes ts%2.
        s.H[0].set(pipe.initial_head, pp.off);
        s.V[0].set(pipe.initial_velocity, pp.off);
        if (plan.friction === 'unsteady') {
            const dx = pipe.length / pipe.number_of_segments;
            const v = pipe.initial_velocity;
            for (let i = 0; i < pp.n; i++) s.dVdx[0][pp.off + i] = (v[i + 1] - v[i]) / dx;
        }
        const row = k * nOut;
        s.sh[row] = pipe.start_node_head[0]; s.eh[row] = pipe.end_node_head[0];
        s.sv[row] = pipe.start_node_velocity[0]; s.ev[row] = pipe.end_node_velocity[0];
        s.sq[row] = pipe.start_node_flowrate[0]; s.eq[row] = pipe.end_node_flowrate[0];
    });
    plan.nodes.forEach((nd, i) => {
        if (nd.isTank) {
            s.tankLevelNow[i] = s.tankLevelNow[nn + i] = nd.water_level;
            s.tankFlowNow[i] = s.tankFlowNow[nn + i] = nd.tank_flow;
            s.level[nd.tankIdx * nOut] = nd.water_level;
        }
    });
    return s;
}

/** Node setup MOCSimulator does before its loop (mutates tm like the original). */
export function prepareNodesForMoc(tm: TransientModel, tn: number): void {
    const Hb = 10.3;
    for (const [, node] of tm.nodes()) {
        if (node.pulse_status === true) {
            node.base_demand_coeff = node.demand_coeff;
        }
        if (node.transient_node_type === 'SurgeTank' || node.transient_node_type === 'Chamber') {
            if (node.transient_node_type === 'Chamber') {
                const m = 1.2;
                const Ha = node.initial_head - node.water_level + Hb;
                const Va = node.tank_shape[0] * (node.tank_height - node.water_level);
                node.air_constant = Ha * Va ** m;
                node.tank_shape.splice(2, 0, node.air_constant);
            } else if (node.transient_node_type === 'SurgeTank') {
                node.water_level = node.initial_head;
                node.tank_shape.splice(1, 0, node.water_level);
            }
            node.water_level_timeseries = new Array(tn).fill(0);
            node.tank_flow_timeseries = new Array(tn).fill(0);
            node.water_level_timeseries[0] = node.water_level;
        }
    }
}

/**
 * Copy results back into the model in the shape MOCSimulator produces:
 * per-pipe/per-node arrays, final node coefficients and tank state,
 * timestamps and node `_head`. Results hold the plan's recorded rows
 * (every `plan.every` steps), already thinned.
 */
export function finishMoc(tm: TransientModel, plan: MocPlan, state: MocState): void {
    const { tn, dt, every, nOut } = plan;
    const pipesObj: Pipe[] = [];
    for (const [, pipe] of tm.pipes()) pipesObj.push(pipe);
    const nodesObj: Node[] = [];
    for (const [, node] of tm.nodes()) nodesObj.push(node);

    // Row 0 is already in dst (the initial condition); rows 1.. come from the run.
    const copy = (dst: number[], src: Float64Array, base: number) => {
        dst.length = nOut;
        for (let i = 1; i < nOut; i++) dst[i] = src[base + i];
    };
    pipesObj.forEach((pipe, k) => {
        const base = k * nOut;
        copy(pipe.start_node_head, state.sh, base);
        copy(pipe.end_node_head, state.eh, base);
        copy(pipe.start_node_velocity, state.sv, base);
        copy(pipe.end_node_velocity, state.ev, base);
        copy(pipe.start_node_flowrate, state.sq, base);
        copy(pipe.end_node_flowrate, state.eq, base);
    });
    const owned = new Set<number>();
    for (const pp of plan.pipes) {
        if (pp.ownsStart) owned.add(pp.startNode);
        if (pp.ownsEnd) owned.add(pp.endNode);
    }
    nodesObj.forEach((node, i) => {
        const nd = plan.nodes[i];
        const base = i * nOut;
        if (owned.has(i)) {
            copy(node.demand_discharge, state.demand, base);
            copy(node.emitter_discharge, state.emitter, base);
        } else {
            // No pipe writes this node: zeros after the initial value.
            for (const a of [node.demand_discharge, node.emitter_discharge]) {
                const v0 = a[0] ?? 0;
                a.length = nOut;
                a.fill(0, 1);
                a[0] = v0;
            }
        }
        // Final coefficients, as the original leaves them after its last step.
        if (tn > 1) {
            if (nd.burst) node.emitter_coeff = nd.burst[tn - 1];
            if (nd.pulse) node.demand_coeff = node.base_demand_coeff * (1. + nd.pulse[tn - 1]);
        }
        if (nd.isTank) {
            if (nd.hasTankOwner) {
                copy(node.water_level_timeseries, state.level, nd.tankIdx * nOut);
                copy(node.tank_flow_timeseries, state.tankflow, nd.tankIdx * nOut);
                node.water_level = state.tankLevelNow[((tn - 1) & 1) * plan.nodes.length + i];
                node.tank_flow = state.tankFlowNow[((tn - 1) & 1) * plan.nodes.length + i];
            } else {
                node.water_level_timeseries.length = nOut;
                node.tank_flow_timeseries.length = nOut;
                for (let r = 1; r < nOut; r++) {
                    node.water_level_timeseries[r] = Math.max(node.water_level, 0);
                    node.tank_flow_timeseries[r] = node.tank_flow;
                }
            }
            if (tn > 1) {
                node.tank_shape[node.tank_shape.length - 2] = Math.max(node.water_level, 0);
                node.tank_shape[node.tank_shape.length - 1] = node.tank_flow;
            }
        }
    });

    const tt: number[] = [0];
    for (let r = 1; r < nOut; r++) tt.push(r * every * dt);

    fillClosedPipeResults(tm);
    for (const pipe of pipesObj) {
        if (!Array.isArray(pipe.start_node._head) || pipe.start_node._head.length === 0) {
            pipe.start_node._head = [...pipe.start_node_head];
        }
        if (!Array.isArray(pipe.end_node._head) || pipe.end_node._head.length === 0) {
            pipe.end_node._head = [...pipe.end_node_head];
        }
    }
    tm.simulation_timestamps = tt;
}

/** Log lines the original loop prints at steps 2 and 3. */
export function stepLogs(plan: MocPlan, state: MocState, ts: number, starttime: number, printTime: (s: number) => string): void {
    // Step 1 is only in the results when every step is recorded.
    if (ts === 2 && plan.every === 1) {
        const { nOut } = plan;
        plan.pipes.forEach((pp, k) => {
            const diff1 = state.sh[k * nOut + 1] - state.sh[k * nOut];
            const diff2 = state.eh[k * nOut + 1] - state.eh[k * nOut];
            if (Math.abs(diff1) > 5e-1) console.log(`Initial condition discrepancy of pressure (${diff1.toFixed(4)} m) on the ${plan.nodes[pp.startNode].name} node`);
            if (Math.abs(diff2) > 5e-1) console.log(`Initial condition discrepancy of pressure (${diff2.toFixed(4)} m) on the ${plan.nodes[pp.endNode].name} node`);
        });
    }
    if (ts === 3) {
        const timeperstep = (Date.now() - starttime) / 2.;
        console.log('Estimated simulation time %s', printTime(timeperstep * plan.tn / 1000));
    }
}

/** The MOC loop on flat arrays, single-threaded. Same contract as MOCSimulator. */
export function MOCSimulatorFlat(
    tm: TransientModel, friction: string = 'steady',
    onProgress?: (percent: number) => void, outputEvery: number = 1,
    printTime: (s: number) => string = String,
): TransientModel {
    const tn = Math.floor(tm.simulation_period / tm.time_step);
    if (!['steady', 'unsteady', 'quasi-steady'].includes(friction)) {
        console.log("Please specify a friction model from 'steady', 'unsteady', and 'quasi-steady'");
    }
    prepareNodesForMoc(tm, tn);
    const plan = buildMocPlan(tm, friction, outputEvery);
    const state = createMocState(plan, tm);
    const ctx = createMocContext(plan, state);
    const np = plan.pipes.length;
    const starttime = Date.now();
    for (let ts = 1; ts < tn; ts++) {
        stepLogs(plan, state, ts, starttime, printTime);
        if (ts % Math.floor(tn / 10) === 0) {
            const tp = ts / tn * 100;
            console.log('Transient simulation completed %i %%...', Math.floor(tp));
            onProgress?.(Math.floor(tp));
        }
        beginStep(ctx, ts);
        stepPipes(ctx, 0, np, ts);
    }
    finishMoc(tm, plan, state);
    return tm;
}
