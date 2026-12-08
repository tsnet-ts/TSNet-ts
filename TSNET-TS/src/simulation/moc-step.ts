/**
 * The per-step half of the flat MOC loop (see moc-flat.ts): data types, the
 * per-thread context and `stepPipes`. Kept apart from the plan builder so a
 * compute worker loads only this and the single.ts/solver.ts maths.
 */

import { inner_pipe, left_boundary, right_boundary } from './single.ts';
import type { Node, Pipe } from '../epanet-bridge.ts';

export const KIND_INNER = 0;
export const KIND_LEFT = 1;
export const KIND_RIGHT = 2;

/** Pump end: coefficients are fixed, or one [A, B, C] row per time step. */
export interface PumpCtl { side: 's' | 'd'; coef: number[]; series: Float64Array | null }
/** Source pump: sump head plus curve, fixed or per step. */
export interface SourcePumpCtl { head: number; coef: number[]; series: Float64Array | null }

export interface PlanPipe {
    name: string;
    /** pipe.id - 1: index into neighbour lists and the point offsets. */
    pn: number;
    n: number;
    off: number;
    length: number;
    area: number;
    diameter: number;
    roughness: number;
    roughness_height: number;
    wavev: number;
    theta: number;
    startNode: number;
    endNode: number;
    kind: number;
    utype: [string, unknown];
    dtype: [string, unknown];
    links1: number[];
    links2: number[];
    /** Flat point index of each neighbour sample: 'a' for H/V/dVdt, 'b' for dVdx. */
    nb1a: Int32Array; nb1b: Int32Array;
    nb2a: Int32Array; nb2b: Int32Array;
    // Per-step boundary settings
    uKL: Float64Array | null;
    dKL: Float64Array | null;
    uPump: PumpCtl | null;
    dPump: PumpCtl | null;
    srcPump: SourcePumpCtl | null;
    presetH0: number | null;
    presetHn: number | null;
    presetV0: number | null;
    presetVn: number | null;
    presetV0Series: Float64Array | null;
    presetVnSeries: Float64Array | null;
    /** Writes node discharge at start/end (as the original loop does). */
    writesStart: boolean;
    writesEnd: boolean;
    /** Last writer of that node's discharge: the only pipe that stores it. */
    ownsStart: boolean;
    ownsEnd: boolean;
    /** Last writer of a tank node's level/flow at start/end. */
    ownsStartTank: boolean;
    ownsEndTank: boolean;
    warnStart: string | null;
    warnEnd: string | null;
}

export interface PlanNode {
    name: string;
    elevation: number;
    demand_coeff: number;
    emitter_coeff: number;
    base_demand_coeff: number;
    block_per: number;
    transient_node_type: string;
    tank_shape: number[] | null;
    water_level: number;
    tank_flow: number;
    burst: Float64Array | null;
    pulse: Float64Array | null;
    isTank: boolean;
    /** Row in the tank result arrays, or -1. */
    tankIdx: number;
    hasTankOwner: boolean;
}

export interface MocPlan {
    tn: number;
    /**
     * Results are recorded at steps ts % every === 0, into row ts / every, so
     * a run keeps nOut rows instead of tn (memory on big networks).
     */
    every: number;
    nOut: number;
    dt: number;
    friction: string;
    totalPoints: number;
    pipes: PlanPipe[];
    nodes: PlanNode[];
    /** Node indices updated every step (burst or demand pulse). */
    stepNodes: Int32Array;
    tankNodes: Int32Array;
}

/** Everything that changes during the run. All flat, so it can be shared. */
export interface MocState {
    H: [Float64Array, Float64Array];
    V: [Float64Array, Float64Array];
    dVdt: [Float64Array, Float64Array];
    dVdx: [Float64Array, Float64Array];
    /** Pipe results, row-major [pipe k][recorded row], nOut rows each. */
    sh: Float64Array; eh: Float64Array;
    sv: Float64Array; ev: Float64Array;
    sq: Float64Array; eq: Float64Array;
    /** Node results [node][ts]; tank results [tankIdx][ts]. */
    demand: Float64Array; emitter: Float64Array;
    level: Float64Array; tankflow: Float64Array;
    /** Current tank level/flow per node (written by the owner pipe). */
    tankLevelNow: Float64Array; tankFlowNow: Float64Array;
    // ^ double-buffered by step parity: index (ts % 2) * nodes + node, so a
    //   thread reading step ts-1 never races the owner writing step ts.

}


/**
 * Per-thread working objects: light pipe/node objects that the single.ts
 * solvers read, typed-array views per buffer, and reusable scratch.
 */
export interface MocContext {
    plan: MocPlan;
    state: MocState;
    pipes: Pipe[];
    nodes: Node[];
    /** views[buffer][k] = this pipe's points */
    Hv: [Float64Array[], Float64Array[]];
    Vv: [Float64Array[], Float64Array[]];
    Tv: [Float64Array[], Float64Array[]];
    Xv: [Float64Array[], Float64Array[]];
    nb: number[][];
    pump: [unknown[], unknown[]];
    valve: [number, number];
    coef: [number[], number[]];
    warned: Set<string>;
}

export function createMocContext(plan: MocPlan, state: MocState): MocContext {
    const nodes = plan.nodes.map((nd) => ({
        name: nd.name,
        elevation: nd.elevation,
        demand_coeff: nd.demand_coeff,
        emitter_coeff: nd.emitter_coeff,
        base_demand_coeff: nd.base_demand_coeff,
        block_per: nd.block_per,
        transient_node_type: nd.transient_node_type,
        tank_shape: nd.tank_shape ? [...nd.tank_shape] : nd.tank_shape,
        water_level: nd.water_level,
        tank_flow: nd.tank_flow,
    }) as unknown as Node);
    const pipes = plan.pipes.map((pp) => ({
        name: pp.name,
        number_of_segments: pp.n,
        length: pp.length,
        area: pp.area,
        diameter: pp.diameter,
        roughness: pp.roughness,
        roughness_height: pp.roughness_height,
        wavev: pp.wavev,
        theta: pp.theta,
        start_node: nodes[pp.startNode],
        end_node: nodes[pp.endNode],
    }) as unknown as Pipe);
    const views = (bufs: [Float64Array, Float64Array], len: (pp: PlanPipe) => number): [Float64Array[], Float64Array[]] =>
        [0, 1].map((b) => plan.pipes.map((pp) => bufs[b].subarray(pp.off, pp.off + len(pp)))) as [Float64Array[], Float64Array[]];
    return {
        plan, state, pipes, nodes,
        Hv: views(state.H, (pp) => pp.n + 1),
        Vv: views(state.V, (pp) => pp.n + 1),
        Tv: views(state.dVdt, (pp) => pp.n + 1),
        Xv: views(state.dVdx, (pp) => pp.n),
        nb: Array.from({ length: 8 }, () => []),
        pump: [[], []],
        valve: [0, 0],
        coef: [[0, 0, 0], [0, 0, 0]],
        warned: new Set(),
    };
}

/**
 * Bring this thread's node objects to step `ts`: burst/pulse coefficients,
 * and the tank shape update the original loop does at the end of step ts-1.
 */
export function beginStep(ctx: MocContext, ts: number): void {
    const { plan, nodes, state } = ctx;
    for (let j = 0; j < plan.stepNodes.length; j++) {
        const i = plan.stepNodes[j];
        const nd = plan.nodes[i];
        const node = nodes[i];
        if (nd.burst) node.emitter_coeff = nd.burst[ts];
        if (nd.pulse) node.demand_coeff = node.base_demand_coeff * (1. + nd.pulse[ts]);
    }
    if (ts >= 2) {
        const prev = ((ts - 1) & 1) * plan.nodes.length;
        for (let j = 0; j < plan.tankNodes.length; j++) {
            const i = plan.tankNodes[j];
            const shape = nodes[i].tank_shape;
            shape[shape.length - 2] = Math.max(state.tankLevelNow[prev + i], 0);
            shape[shape.length - 1] = state.tankFlowNow[prev + i];
        }
    }
}

function pull(buf: number[], idx: Int32Array, src: Float64Array): number[] {
    buf.length = idx.length;
    for (let i = 0; i < idx.length; i++) buf[i] = src[idx[i]];
    return buf;
}

function warnOnce(ctx: MocContext, key: string, message: string): void {
    if (ctx.warned.has(key)) return;
    ctx.warned.add(key);
    console.warn(message);
}

function pumpTuple(ctl: PumpCtl, scratch: number[], ts: number): unknown[] {
    let coef: number[] = ctl.coef;
    if (ctl.series) {
        scratch[0] = ctl.series[ts * 3]; scratch[1] = ctl.series[ts * 3 + 1]; scratch[2] = ctl.series[ts * 3 + 2];
        coef = scratch;
    }
    return [coef, ctl.side];
}

/** `ri`: recorded row for this step, or -1 when this step is not recorded. */
function discharge(ctx: MocContext, nodeIdx: number, h0: number, ri: number, own: boolean, warnName: string, message: string): void {
    const node = ctx.nodes[nodeIdx];
    const row = nodeIdx * ctx.plan.nOut + ri;
    own = own && ri >= 0;
    if (h0 - node.elevation > 0) {
        const h = h0 - node.elevation;
        if (own) {
            ctx.state.demand[row] = node.demand_coeff * Math.sqrt(h);
            ctx.state.emitter[row] = node.emitter_coeff * Math.sqrt(h);
        }
    } else {
        if (own) {
            ctx.state.emitter[row] = 0.;
            ctx.state.demand[row] = 0.;
        }
        // Only a junction draws water; a reservoir or tank sits at ~0 pressure
        // head (float32 rounding), which is not a real negative pressure.
        if (node.transient_node_type === 'Junction') warnOnce(ctx, warnName + '\0' + message, message);
    }
}

/**
 * Step pipes from ts-1 to ts. Without `list`, pipes k in [from, to) (tm.pipes()
 * order); with `list`, pipes list[from..to). Any subset works: each pipe writes
 * only its own points and the node outputs it owns.
 */
export function stepPipes(ctx: MocContext, from: number, to: number, ts: number, list?: Int32Array): void {
    const { plan, state, nb } = ctx;
    const { dt, friction, nOut, every } = plan;
    const ri = ts % every === 0 ? ts / every : -1;
    const r = (ts - 1) & 1;
    const w = ts & 1;
    const Hr = state.H[r], Vr = state.V[r], Tr = state.dVdt[r], Xr = state.dVdx[r];
    const unsteady = friction === 'unsteady';
    for (let j = from; j < to; j++) {
        const k = list ? list[j] : j;
        const pp = plan.pipes[k];
        const pipe = ctx.pipes[k];
        const n = pp.n;
        const H = ctx.Hv[r][k], V = ctx.Vv[r][k];
        const HN = ctx.Hv[w][k], VN = ctx.Vv[w][k];
        const dVdt = ctx.Tv[r][k], dVdx = ctx.Xv[r][k];
        HN.fill(0);
        VN.fill(0);
        const pump = ctx.pump;
        const valve = ctx.valve;
        pump[0] = []; pump[1] = [];
        valve[0] = 0; valve[1] = 0;

        if (pp.kind === KIND_INNER) {
            if (pp.uPump) pump[0] = pumpTuple(pp.uPump, ctx.coef[0], ts);
            else if (pp.uKL) valve[0] = pp.uKL[ts];
            if (pp.dPump) pump[1] = pumpTuple(pp.dPump, ctx.coef[1], ts);
            else if (pp.dKL) valve[1] = pp.dKL[ts];
            inner_pipe(pipe, pp.pn, dt, pp.links1, pp.links2,
                pp.utype as [string, number | string], pp.dtype as [string, number | string], ctx.pipes,
                H as unknown as number[], V as unknown as number[], HN as unknown as number[], VN as unknown as number[],
                pull(nb[0], pp.nb1a, Hr), pull(nb[1], pp.nb1a, Vr),
                pull(nb[2], pp.nb2a, Hr), pull(nb[3], pp.nb2a, Vr),
                pump, valve, friction, dVdt as unknown as number[], dVdx as unknown as number[],
                pull(nb[4], pp.nb1a, Tr), pull(nb[5], pp.nb1b, Xr),
                pull(nb[6], pp.nb2a, Tr), pull(nb[7], pp.nb2b, Xr));
        } else if (pp.kind === KIND_LEFT) {
            if (pp.presetH0 !== null) HN[0] = pp.presetH0;
            else if (pp.presetV0 !== null) VN[0] = pp.presetV0;
            else if (pp.presetV0Series) VN[0] = pp.presetV0Series[ts];
            else if (pp.srcPump) {
                let coef: number[] = pp.srcPump.coef;
                if (pp.srcPump.series) {
                    const c = ctx.coef[0];
                    c[0] = pp.srcPump.series[ts * 3]; c[1] = pp.srcPump.series[ts * 3 + 1]; c[2] = pp.srcPump.series[ts * 3 + 2];
                    coef = c;
                }
                pump[0] = [pp.srcPump.head, coef];
            } else if (pp.warnStart) warnOnce(ctx, pp.warnStart, pp.warnStart);
            if (pp.dPump) pump[1] = pumpTuple(pp.dPump, ctx.coef[1], ts);
            else if (pp.dKL) valve[1] = pp.dKL[ts];
            else if (pp.presetVn !== null) VN[n] = pp.presetVn;
            else if (pp.presetHn !== null) HN[n] = pp.presetHn;
            left_boundary(pipe, pp.pn,
                HN as unknown as number[], VN as unknown as number[], H as unknown as number[], V as unknown as number[],
                pp.links2, ctx.pipes, pump, valve, dt,
                pull(nb[0], pp.nb2a, Hr), pull(nb[1], pp.nb2a, Vr),
                pp.utype as [string, number | string], pp.dtype as [string, number | string],
                friction, dVdt as unknown as number[], dVdx as unknown as number[],
                pull(nb[2], pp.nb2a, Tr), pull(nb[3], pp.nb2b, Xr));
        } else {
            if (pp.presetHn !== null) HN[n] = pp.presetHn;
            else if (pp.presetVn !== null) VN[n] = pp.presetVn;
            else if (pp.presetVnSeries) VN[n] = pp.presetVnSeries[ts];
            else if (pp.warnEnd) warnOnce(ctx, pp.warnEnd, pp.warnEnd);
            if (pp.uPump) pump[0] = pumpTuple(pp.uPump, ctx.coef[0], ts);
            else if (pp.uKL) valve[0] = pp.uKL[ts];
            right_boundary(pipe, pp.pn,
                H as unknown as number[], V as unknown as number[], HN as unknown as number[], VN as unknown as number[],
                pp.links1, ctx.pipes, pump, valve, dt,
                pull(nb[0], pp.nb1a, Hr), pull(nb[1], pp.nb1a, Vr),
                pp.utype as [string, number | string], pp.dtype as [string, number | string],
                friction, dVdt as unknown as number[], dVdx as unknown as number[],
                pull(nb[2], pp.nb1a, Tr), pull(nb[3], pp.nb1b, Xr));
        }

        // record results
        if (ri >= 0) {
            const row = k * nOut + ri;
            state.sv[row] = VN[0];
            state.ev[row] = VN[n];
            state.sq[row] = VN[0] * pp.area;
            state.eq[row] = VN[n] * pp.area;
            state.sh[row] = HN[0];
            state.eh[row] = HN[n];
        }

        const sName = ctx.nodes[pp.startNode].name;
        if (pp.writesStart) {
            discharge(ctx, pp.startNode, HN[0], ri, pp.ownsStart, sName,
                `Negative pressure on node ${sName}. Backflow stopped by reverse flow preventer.`);
        }
        if (pp.writesEnd) {
            const eName = ctx.nodes[pp.endNode].name;
            discharge(ctx, pp.endNode, HN[n], ri, pp.ownsEnd, eName,
                `Negative pressure on node ${eName}. Backflow stopped by reverse flow preventer.`);
        }
        if (pp.ownsStartTank) {
            const node = pipe.start_node;
            state.tankLevelNow[w * plan.nodes.length + pp.startNode] = node.water_level;
            state.tankFlowNow[w * plan.nodes.length + pp.startNode] = node.tank_flow;
            if (ri >= 0) {
                state.level[plan.nodes[pp.startNode].tankIdx * nOut + ri] = Math.max(node.water_level, 0);
                state.tankflow[plan.nodes[pp.startNode].tankIdx * nOut + ri] = node.tank_flow;
            }
        }
        if (pp.ownsEndTank) {
            const node = pipe.end_node;
            state.tankLevelNow[w * plan.nodes.length + pp.endNode] = node.water_level;
            state.tankFlowNow[w * plan.nodes.length + pp.endNode] = node.tank_flow;
            if (ri >= 0) {
                state.level[plan.nodes[pp.endNode].tankIdx * nOut + ri] = Math.max(node.water_level, 0);
                state.tankflow[plan.nodes[pp.endNode].tankIdx * nOut + ri] = node.tank_flow;
            }
        }

        // Unsteady friction: accelerations for the next step, into buffer w.
        if (unsteady) {
            const acc = ctx.Tv[w][k];
            for (let i = 0; i <= n; i++) acc[i] = (VN[i] - V[i]) / dt;
            const dx = pp.length / pp.n;
            const conv = ctx.Xv[w][k];
            for (let i = 0; i < n; i++) conv[i] = (V[i + 1] - V[i]) / dx;
        }
    }
}

