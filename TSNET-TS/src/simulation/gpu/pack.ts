/**
 * Turn the flat MOC plan (moc-flat.ts `buildMocPlan` / `createMocState`) into
 * the tables the GPU kernels read. Values stay Float64 here; the runner
 * converts them to the chosen precision.
 *
 * Every pipe end becomes one row with a boundary kind and two neighbour
 * groups, laid out exactly as the CPU passes them to solver.ts: at a pipe
 * start, group 1 = upstream neighbours and group 2 = this pipe (sign -1);
 * at a pipe end, group 1 = this pipe (sign +1) and group 2 = downstream
 * neighbours.
 */

import { KIND_INNER, KIND_LEFT, KIND_RIGHT, type MocPlan, type MocState, type PlanPipe } from '../moc-step.ts';
import {
    END_NONE, END_RES, END_VEND, END_DEAD, END_SRCPUMP, END_JUNC, END_SURGE, END_CHAMBER, END_PUMP, END_VALVE,
    F_OWN_DIS, F_WRITES_DIS, F_OWN_TANK, F_HAS_PH, F_HAS_PV, F_PV_SERIES, F_PUMP_D, F_PUMP_SERIES,
    PR, PU, EU, ER, NU, NR, TR, NB, NO_SLOT, LAY_FIELDS,
} from './moc.wgsl.ts';

const G = 9.8;

export interface GpuPack {
    np: number;
    nPts: number;
    nEnds: number;
    nn: number;
    nt: number;
    tn: number;
    datum: number;
    friction: 0 | 1 | 2;
    /** bit (1 << kind) for each END_* kind present, for the shader's features */
    kinds: number;
    nSlots: number;
    recStride: number;
    recNodes: number;
    recTanks: number;
    staticR: Float64Array;
    staticU: Uint32Array;
    /** Initial state buffer (H, V, dVdt, dVdx with 2 parities each, tank level/flow with 2 parities). */
    state: Float64Array;
    lay: Uint32Array;
    /** Write the control values of step ts into out[base .. base + nSlots). */
    fillCtrl(ts: number, out: Float64Array, base: number): void;
    /** One-off warnings the CPU prints on the first step. */
    startWarnings: string[];
    /** Node indices whose demand/emitter results are written (have an owner). */
    ownedNodes: Int32Array;
}

type Slot = (ts: number) => number;

export function packForGpu(plan: MocPlan, state: MocState): GpuPack {
    const { tn, dt, pipes, nodes } = plan;
    const np = pipes.length;
    const nn = nodes.length;
    const nt = plan.tankNodes.length;
    const nPts = plan.totalPoints;
    const nEnds = np * 2;

    let datum = Infinity;
    for (const nd of nodes) datum = Math.min(datum, nd.elevation);
    if (!Number.isFinite(datum)) datum = 0;

    const kByPn = new Map<number, number>();
    pipes.forEach((pp, k) => kByPn.set(pp.pn, k));

    // ---- control slots
    const slots: Slot[] = [];
    const addSlot = (f: Slot): number => { slots.push(f); return slots.length - 1; };

    // ---- pipe tables
    const pipeR = new Float64Array(np * PR);
    const pipeU = new Uint32Array(np * PU);
    const pointPipe = new Uint32Array(nPts);
    pipes.forEach((pp, k) => {
        const a = pp.wavev;
        const D = pp.diameter;
        const f = pp.roughness;
        const ga = G / a;
        const r = k * PR;
        pipeR[r] = ga;
        pipeR[r + 1] = a / G;
        pipeR[r + 2] = ga * dt;
        pipeR[r + 3] = f * dt / 2 / D;
        pipeR[r + 4] = ga + ga;
        pipeR[r + 5] = Math.PI * D ** 2. / 4.;
        pipeR[r + 6] = pp.theta;
        pipeR[r + 7] = f;
        pipeR[r + 8] = D;
        pipeR[r + 9] = pp.roughness_height;
        pipeR[r + 10] = a;
        pipeR[r + 11] = pp.length / pp.n;
        pipeR[r + 12] = f * dt / (2. * D);
        pipeR[r + 13] = Math.PI / 4. * D ** 2.;
        pipeU[k * PU] = pp.off;
        pipeU[k * PU + 1] = pp.n;
        for (let i = 0; i <= pp.n; i++) pointPipe[pp.off + i] = k;
    });

    // ---- node tables
    const nodeR = new Float64Array(nn * NR);
    const nodeU = new Uint32Array(nn * NU);
    const tankR = new Float64Array(Math.max(nt, 1) * TR);
    nodes.forEach((nd, i) => {
        nodeR[i * NR] = nd.elevation - datum;
        nodeR[i * NR + 1] = nd.demand_coeff;
        nodeR[i * NR + 2] = nd.emitter_coeff;
        nodeR[i * NR + 3] = nd.block_per;
        nodeU[i * NU] = nd.transient_node_type === 'Junction' ? 1 : 0;
        nodeU[i * NU + 1] = nd.burst ? addSlot(((b) => (ts: number) => b[ts])(nd.burst)) : NO_SLOT;
        nodeU[i * NU + 2] = nd.pulse
            ? addSlot(((p, base) => (ts: number) => base * (1. + p[ts]))(nd.pulse, nd.base_demand_coeff))
            : NO_SLOT;
        nodeU[i * NU + 3] = nd.tankIdx >= 0 ? nd.tankIdx : 0;
        if (nd.isTank) {
            const shape = nd.tank_shape!;
            const t = nd.tankIdx * TR;
            const chamber = nd.transient_node_type === 'Chamber';
            // An open tank's level is a head (shifted like H). A closed tank's
            // height and water level are its own measures and stay as given.
            const shift = chamber ? 0 : datum;
            tankR[t] = shape[0];
            tankR[t + 1] = chamber ? shape[1] : 0;
            tankR[t + 2] = chamber ? shape[2] : 0;
            tankR[t + 3] = shape[shape.length - 2] - shift;
            tankR[t + 4] = shape[shape.length - 1];
            tankR[t + 5] = chamber ? 1 : 0;
            tankR[t + 6] = -shift;
        }
    });

    // ---- pipe ends and neighbour groups
    const nb: number[] = [];
    const endU = new Uint32Array(nEnds * EU);
    const endR = new Float64Array(nEnds * ER);
    const startWarnings: string[] = [];

    const addSelf = (pp: PlanPipe, k: number, side: 0 | 1): number => {
        const at = nb.length / NB;
        if (side === 0) nb.push(k, pp.off + 1, pp.off, 1);
        else nb.push(k, pp.off + pp.n - 1, pp.off + pp.n - 1, 0);
        return at;
    };
    const addNeighbours = (ids: number[], a: Int32Array, b: Int32Array): number => {
        const at = nb.length / NB;
        ids.forEach((id, i) => {
            const k = kByPn.get(Math.abs(id) - 1);
            if (k === undefined) throw new Error(`GPU MOC: neighbour pipe ${id} not found`);
            nb.push(k, a[i], b[i], id < 0 ? 1 : 0);
        });
        return at;
    };

    pipes.forEach((pp, k) => {
        const sNode = nodes[pp.startNode];
        const eNode = nodes[pp.endNode];
        for (const side of [0, 1] as const) {
            const e = k * 2 + side;
            const u = e * EU;
            const r = e * ER;
            let kind = END_NONE;
            let flags = 0;
            let slot = 0;
            let presetH: number | null = null;
            let presetV: number | null = null;
            let pvSeries: Float64Array | null = null;
            const nodeIdx = side === 0 ? pp.startNode : pp.endNode;
            const node = side === 0 ? sNode : eNode;
            const type = side === 0 ? pp.utype[0] : pp.dtype[0];

            const pipeSideKind = (): number => {
                if (node.transient_node_type === 'SurgeTank') return END_SURGE;
                if (node.transient_node_type === 'Chamber') return END_CHAMBER;
                return END_JUNC;
            };
            const usePump = (ctl: NonNullable<PlanPipe['uPump']>) => {
                if (ctl.side === 'd') flags |= F_PUMP_D;
                endR[r + 2] = ctl.coef[0]; endR[r + 3] = ctl.coef[1]; endR[r + 4] = ctl.coef[2];
                if (ctl.series) {
                    flags |= F_PUMP_SERIES;
                    const s = ctl.series;
                    slot = addSlot((ts) => s[ts * 3]);
                    addSlot((ts) => s[ts * 3 + 1]);
                    addSlot((ts) => s[ts * 3 + 2]);
                }
            };
            const useKL = (kl: Float64Array) => { slot = addSlot((ts) => kl[ts]); };

            if (side === 0) {
                if (pp.kind === KIND_INNER || pp.kind === KIND_RIGHT) {
                    if (type === 'Pipe') kind = pipeSideKind();
                    else if (type === 'Pump') { kind = END_PUMP; usePump(pp.uPump!); }
                    else if (type === 'Valve') { kind = END_VALVE; useKL(pp.uKL!); }
                } else {
                    if (pp.presetH0 !== null) presetH = pp.presetH0;
                    else if (pp.presetV0 !== null) presetV = pp.presetV0;
                    else if (pp.presetV0Series) pvSeries = pp.presetV0Series;
                    else if (pp.srcPump) {
                        const sp = pp.srcPump;
                        endR[r + 2] = sp.coef[0]; endR[r + 3] = sp.coef[1]; endR[r + 4] = sp.coef[2];
                        endR[r + 5] = sp.head - datum;
                        if (sp.series) {
                            flags |= F_PUMP_SERIES;
                            const s = sp.series;
                            slot = addSlot((ts) => s[ts * 3]);
                            addSlot((ts) => s[ts * 3 + 1]);
                            addSlot((ts) => s[ts * 3 + 2]);
                        }
                    } else if (pp.warnStart) startWarnings.push(pp.warnStart);
                    if (type === 'Reservoir' || type === 'Tank') kind = END_RES;
                    else if (type === 'Valve') kind = END_VEND;
                    else if (type === 'Junction') kind = END_DEAD;
                    else if (type === 'Closed') { kind = END_VEND; presetH = null; presetV = null; pvSeries = null; }
                    else if (type === 'Pump') kind = END_SRCPUMP;
                }
            } else if (pp.kind === KIND_INNER) {
                if (type === 'Pipe') kind = pipeSideKind();
                else if (type === 'Pump') { kind = END_PUMP; usePump(pp.dPump!); }
                else if (type === 'Valve') { kind = END_VALVE; useKL(pp.dKL!); }
            } else if (pp.kind === KIND_LEFT) {
                if (pp.dPump) usePump(pp.dPump);
                else if (pp.dKL) { /* valve setting only */ }
                else if (pp.presetVn !== null) presetV = pp.presetVn;
                else if (pp.presetHn !== null) presetH = pp.presetHn;
                if (type === 'Pipe') kind = pipeSideKind();
                else if (type === 'Pump') kind = END_PUMP;
                else if (type === 'Valve') {
                    if (pp.links2.length === 0) kind = END_VEND;
                    else { kind = END_VALVE; useKL(pp.dKL!); }
                } else if (type === 'Junction') kind = END_DEAD;
                else if (type === 'Closed') { kind = END_VEND; presetV = null; }
                else if (type === 'Reservoir' || type === 'Tank') kind = END_RES;
            } else {
                if (pp.presetHn !== null) presetH = pp.presetHn;
                else if (pp.presetVn !== null) presetV = pp.presetVn;
                else if (pp.presetVnSeries) pvSeries = pp.presetVnSeries;
                else if (pp.warnEnd) startWarnings.push(pp.warnEnd);
                if (type === 'Reservoir' || type === 'Tank') kind = END_RES;
                else if (type === 'Valve') kind = END_VEND;
                else if (type === 'Junction') kind = END_DEAD;
            }

            if (presetH !== null) { flags |= F_HAS_PH; endR[r] = presetH - datum; }
            if (presetV !== null) { flags |= F_HAS_PV; endR[r + 1] = presetV; }
            if (pvSeries) { flags |= F_PV_SERIES; const s = pvSeries; slot = addSlot((ts) => s[ts]); }

            // neighbour groups
            let g1s = 0, g1c = 0, g2s = 0, g2c = 0;
            const multi = kind === END_JUNC || kind === END_SURGE || kind === END_CHAMBER || kind === END_PUMP || kind === END_VALVE;
            if (side === 0) {
                if (multi) { g1s = addNeighbours(pp.links1, pp.nb1a, pp.nb1b); g1c = pp.links1.length; }
                g2s = addSelf(pp, k, 0); g2c = 1;
            } else {
                g1s = addSelf(pp, k, 1); g1c = 1;
                if (multi) { g2s = addNeighbours(pp.links2, pp.nb2a, pp.nb2b); g2c = pp.links2.length; }
            }

            const writes = side === 0 ? pp.writesStart : pp.writesEnd;
            const owns = side === 0 ? pp.ownsStart : pp.ownsEnd;
            const ownsTank = side === 0 ? pp.ownsStartTank : pp.ownsEndTank;
            if (writes) flags |= F_WRITES_DIS;
            if (owns) flags |= F_OWN_DIS;
            if (ownsTank) flags |= F_OWN_TANK;

            endU[u] = kind;
            endU[u + 1] = nodeIdx;
            endU[u + 2] = flags;
            endU[u + 3] = g1s; endU[u + 4] = g1c;
            endU[u + 5] = g2s; endU[u + 6] = g2c;
            endU[u + 7] = slot;
        }
    });

    // ---- static tables: R = consts | pipeR | endR | nodeR | tankR
    // consts[3] = 1.0 feeds DF_ONE (see real.ts)
    const consts = [G, dt, datum, 1];
    const oPipeR = consts.length;
    const oEndR = oPipeR + pipeR.length;
    const oNodeR = oEndR + endR.length;
    const oTankR = oNodeR + nodeR.length;
    const staticR = new Float64Array(oTankR + tankR.length);
    staticR.set(consts, 0);
    staticR.set(pipeR, oPipeR);
    staticR.set(endR, oEndR);
    staticR.set(nodeR, oNodeR);
    staticR.set(tankR, oTankR);

    // u32 = pipeU | pointPipe | endU | nb | nodeU
    const nbU = Uint32Array.from(nb.length ? nb : [0, 0, 0, 0]);
    const oPipeU = 0;
    const oPointPipe = oPipeU + pipeU.length;
    const oEndU = oPointPipe + pointPipe.length;
    const oNb = oEndU + endU.length;
    const oNodeU = oNb + nbU.length;
    const staticU = new Uint32Array(oNodeU + nodeU.length);
    staticU.set(pipeU, oPipeU);
    staticU.set(pointPipe, oPointPipe);
    staticU.set(endU, oEndU);
    staticU.set(nbU, oNb);
    staticU.set(nodeU, oNodeU);

    // ---- state: H V T X (2 * nPts each), TL TF (2 * nt each),
    // F: fric pass output, Re | quasi-steady term | unsteady k (nF each)
    const ntS = Math.max(nt, 1);
    const nF = nPts + nEnds;
    const oH = 0, oV = 2 * nPts, oT = 4 * nPts, oX = 6 * nPts, oTL = 8 * nPts, oTF = oTL + 2 * ntS;
    const oF = oTF + 2 * ntS;
    const st = new Float64Array(oF + 3 * nF);
    for (let i = 0; i < nPts; i++) {
        st[oH + i] = state.H[0][i] - datum;
        st[oV + i] = state.V[0][i];
        st[oT + i] = state.dVdt[0][i];
        st[oX + i] = state.dVdx[0][i];
    }
    nodes.forEach((nd, i) => {
        if (!nd.isTank) return;
        const t = nd.tankIdx;
        const shift = nd.transient_node_type === 'Chamber' ? 0 : datum;
        st[oTL + t] = st[oTL + nt + t] = state.tankLevelNow[i] - shift;
        st[oTF + t] = st[oTF + nt + t] = state.tankFlowNow[i];
    });

    const recNodes = np * 4;
    const recTanks = recNodes + nn * 2;
    const recStride = recTanks + nt * 2;
    const friction = plan.friction === 'unsteady' ? 2 : plan.friction === 'quasi-steady' ? 1 : 0;

    const layVals: Record<(typeof LAY_FIELDS)[number], number> = {
        nPts, np, nEnds, nn, nt, nSlots: slots.length, recStride, friction,
        oPipeR, oEndR, oNodeR, oTankR, oPipeU, oPointPipe, oEndU, oNb,
        oNodeU, oH, oV, oT, oX, oTL, oTF, recNodes,
        recTanks, oF, nF, pad3: 0,
    };
    const lay = Uint32Array.from(LAY_FIELDS.map((f) => layVals[f]));

    let kinds = 0;
    for (let e = 0; e < nEnds; e++) kinds |= 1 << endU[e * EU];

    const owned: number[] = [];
    const ownedSet = new Set<number>();
    for (const pp of pipes) {
        if (pp.ownsStart) ownedSet.add(pp.startNode);
        if (pp.ownsEnd) ownedSet.add(pp.endNode);
    }
    for (const i of ownedSet) owned.push(i);

    return {
        np, nPts, nEnds, nn, nt, tn, datum, friction, kinds,
        nSlots: slots.length, recStride, recNodes, recTanks,
        staticR, staticU, state: st, lay,
        fillCtrl(ts, out, base) {
            for (let s = 0; s < slots.length; s++) out[base + s] = slots[s](ts);
        },
        startWarnings,
        ownedNodes: Int32Array.from(owned),
    };
}
