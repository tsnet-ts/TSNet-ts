/**
 * WGSL source for the GPU MOC step.
 *
 * MAINTENANCE: these kernels are a second copy of the CPU maths in
 * `solver.ts` / `single.ts` / `moc-step.ts`. Every function below names the
 * TS function it mirrors. A change to the MOC formulas must be made in both
 * places; `tests/moc-gpu.test.ts` fails when the two disagree.
 *
 * Entry points, once per time step:
 *   fric      quasi-steady/unsteady only, before mocStep: Re, the quasi-steady
 *             term and the unsteady k for every grid point's V (and each
 *             valve_end's preset V), so the costly log10/pow code is compiled once
 *   mocStep   one dispatch: interiorAt() for every grid point (points 1..n-1
 *             of each pipe) and endAt() for every pipe end (boundary/junction
 *             solve, node and tank outputs, recorded results, warning flags)
 *   accel     unsteady friction only, after mocStep: dV/dt and dV/dx
 *
 * The shader is generated per ShaderFeatures: only the network's friction
 * model and pipe-end kinds are in it.
 *
 * Every value is R (real.ts), so in df64 all of it, friction factors and the
 * air-chamber Newton solve included, runs in emulated 64-bit. Constants of
 * the TS maths are exact R values (MOC_CONSTS below).
 *
 * Heads are gauge heads (H - datum) to keep f32 precision; every formula is
 * shift-invariant except add_leakage's block_per weight, corrected below.
 */

import { wgslConsts, wgslReal, type Precision } from './real.ts';

/** Boundary kinds of a pipe end (see pack.ts). */
export const END_NONE = 0;
export const END_RES = 1;
export const END_VEND = 2;
export const END_DEAD = 3;
export const END_SRCPUMP = 4;
export const END_JUNC = 5;
export const END_SURGE = 6;
export const END_CHAMBER = 7;
export const END_PUMP = 8;
export const END_VALVE = 9;

/** Pipe-end flag bits. */
export const F_OWN_DIS = 1;
export const F_WRITES_DIS = 2;
export const F_OWN_TANK = 4;
export const F_HAS_PH = 8;
export const F_HAS_PV = 16;
export const F_PV_SERIES = 32;
export const F_PUMP_D = 64;
export const F_PUMP_SERIES = 128;

/** Warning bits set by `ends` (per pipe end; node flags use bit 1 only). */
export const W_VALVE_ROOT = 1;
export const W_PUMP_ROOT = 2;
export const W_SRCPUMP_ROOT = 4;
export const W_REVERSE = 8;
export const W_BYPASS = 16;
export const W_DEAD_ROOT_START = 32;
export const W_DEAD_ROOT_END = 64;
export const W_LEAK_ROOT = 128;

/** Table strides (in values) shared with pack.ts. */
export const PR = 16;   // pipe R
export const PU = 2;    // pipe u32: off, n
export const EU = 8;    // end u32: kind node flags g1s g1c g2s g2c slot
export const ER = 8;    // end R: presetH presetV pumpA pumpB pumpC sump
export const NU = 4;    // node u32: isJunction emitterSlot demandSlot tankIdx
export const NR = 4;    // node R: elev demand emitter block_per
export const TR = 8;    // tank R: As ht C z0 Q0 isChamber levelFloor
export const NB = 4;    // neighbour u32: pipe k, point a, point b, negative sign
export const NO_SLOT = 0xffffffff;

/** Uniform `Lay` fields, in order (u32 each). */
export const LAY_FIELDS = [
    'nPts', 'np', 'nEnds', 'nn', 'nt', 'nSlots', 'recStride', 'friction',
    'oPipeR', 'oEndR', 'oNodeR', 'oTankR', 'oPipeU', 'oPointPipe', 'oEndU', 'oNb',
    'oNodeU', 'oH', 'oV', 'oT', 'oX', 'oTL', 'oTF', 'recNodes',
    'recTanks', 'oF', 'nF', 'pad3',
] as const;

/**
 * What one shader is generated for. Only the friction model and the pipe-end
 * kinds of the network are compiled in: the df64 code is large and the
 * driver's compile time grows with it.
 */
export interface ShaderFeatures {
    /** 0 steady, 1 quasi-steady, 2 unsteady */
    friction: 0 | 1 | 2;
    /** bit (1 << kind) for each END_* kind present */
    kinds: number;
}

const kernels = (f: ShaderFeatures) => /* wgsl */ `
struct Step { ts: u32, r: u32, w: u32, cs: u32 };
struct Lay {
${LAY_FIELDS.map((x) => `    ${x}: u32,`).join('\n')}
};

const FRICTION: u32 = ${f.friction}u;   // 0 steady, 1 quasi-steady, 2 unsteady

@group(0) @binding(0) var<uniform> st: Step;
@group(0) @binding(1) var<uniform> L: Lay;
@group(0) @binding(2) var<storage, read> SR: array<R>;        // consts + pipe/end/node/tank R tables
@group(0) @binding(3) var<storage, read> SU: array<u32>;      // pipe/point/end/neighbour/node u32 tables
@group(0) @binding(4) var<storage, read_write> S: array<R>;   // H V dVdt dVdx (2 buffers each), tank level/flow
@group(0) @binding(5) var<storage, read> CT: array<R>;        // per-step control values [cs][slot]
@group(0) @binding(6) var<storage, read_write> REC: array<R>;  // recorded results [cs][recStride]
@group(0) @binding(7) var<storage, read_write> FL: array<atomic<u32>>; // warning bits: ends, then nodes

const NO_SLOT: u32 = 0xffffffffu;

fn G() -> R { return SR[0]; }
fn DT() -> R { return SR[1]; }
fn DATUM() -> R { return SR[2]; }
fn P(k: u32, f: u32) -> R { return SR[L.oPipeR + k * ${PR}u + f]; }
fn PU_off(k: u32) -> u32 { return SU[L.oPipeU + k * ${PU}u]; }
fn PU_n(k: u32) -> u32 { return SU[L.oPipeU + k * ${PU}u + 1u]; }

fn Hr(i: u32) -> R { return S[L.oH + st.r * L.nPts + i]; }
fn Vr(i: u32) -> R { return S[L.oV + st.r * L.nPts + i]; }
fn Tr(i: u32) -> R { return S[L.oT + st.r * L.nPts + i]; }
fn Xr(i: u32) -> R { return S[L.oX + st.r * L.nPts + i]; }
fn Vw(i: u32) -> R { return S[L.oV + st.w * L.nPts + i]; }
fn setH(i: u32, x: R) { S[L.oH + st.w * L.nPts + i] = x; }
fn setV(i: u32, x: R) { S[L.oV + st.w * L.nPts + i] = x; }
fn ctl(slot: u32) -> R { return CT[st.cs * L.nSlots + slot]; }

// The friction factors below run in R, so df64 evaluates log10/pow in
// emulated 64-bit too (real.ts lg/ex/pw), in the same operation order as TS.

// mirrors solver.ts Reynold
fn reyn(V: R, D: R) -> R { return ab(dv(ml(V, D), K_NU)); }

// mirrors solver.ts quasi_steady_friction_factor
fn qsf(Re: R, KD: R) -> R {
    let a = ml(K_M1_8, lg10(ad(dv(K_6_9, Re), KD)));
    let ia = dv(cf(1.0), a);
    return ml(ia, ia);
}

// unsteady_friction's k / g / 2, the part that depends only on Re
fn ufrK(Re: R) -> R {
    var Cv: R;
    if (lt(Re, K_RE_LAM)) { Cv = K_C_LAM; } else { Cv = dv(K_7_41, pw(Re, lg10(dv(K_14_3, pw(Re, K_0_05))))); }
    let k = dv(sq(Cv), cf(2.0));
    return dv(dv(k, G()), cf(2.0));
}

// quasi-steady f * dt / 2. / D * V * |V| (solver.ts cal_friction, inner_node_*)
fn jqs(k: u32, V: R, Re: R) -> R {
    let D = P(k, 8u);
    let f = qsf(Re, P(k, 9u));
    return ml(ml(dv(dv(ml(f, DT()), cf(2.0)), D), V), ab(V));
}

// Friction values of item i, written by the fric pass each step: item = grid
// point p (V of the previous step), or nPts + e for a valve_end's preset V.
// Re, the quasi-steady term (0 when Re < K_TOL_INNER) and ufrK(Re).
fn fRe(i: u32) -> R { return S[L.oF + i]; }
fn fJ(i: u32) -> R { return S[L.oF + L.nF + i]; }
fn fK(i: u32) -> R { return S[L.oF + 2u * L.nF + i]; }

// mirrors solver.ts unsteady_friction, kk from the fric pass
fn ufrAt(i: u32, dVdt: R, dVdx: R, V: R, a: R) -> R {
    return ml(fK(i), ad(dVdt, ml(ml(a, sgn(V)), ab(dVdx))));
}

// mirrors solver.ts cal_friction (tol = 1) for item i with velocity V
fn calf(k: u32, i: u32, V: R, dVdt: R, dVdx: R) -> R {
    if (FRICTION == 0u) { return ml(ml(P(k, 3u), V), ab(V)); }
    var Js = cf(0.0);
    if (!lt(fRe(i), cf(1.0))) { Js = fJ(i); }
    if (FRICTION == 2u) { return ad(ufrAt(i, dVdt, dVdx, V, P(k, 10u)), Js); }
    return Js;
}

// ---------------------------------------------------------------- interior
// mirrors solver.ts inner_node_steady_into / inner_node_quasisteady_into / inner_node_unsteady_into
fn interiorAt(p: u32) {
    if (p >= L.nPts) { return; }
    let k = SU[L.oPointPipe + p];
    let off = PU_off(k);
    let n = PU_n(k);
    let i = p - off;
    if (i == 0u || i == n) { return; }
    let ga = P(k, 0u);
    let gadt = P(k, 2u);
    let theta = P(k, 6u);
    let twoGa = P(k, 4u);
    let V1 = Vr(p - 1u); let H1 = Hr(p - 1u);
    let V2 = Vr(p + 1u); let H2 = Hr(p + 1u);
    var J1: R; var J2: R;
    if (FRICTION == 0u) {
        let coef = P(k, 3u);
        J1 = ml(ml(coef, V1), ab(V1));
        J2 = ml(ml(coef, V2), ab(V2));
    } else {
        J1 = fJ(p - 1u);
        J2 = fJ(p + 1u);
        if (FRICTION == 2u) {
            let a = P(k, 10u);
            J1 = ad(J1, ufrAt(p - 1u, Tr(p - 1u), Xr(p - 1u), V1, a));
            J2 = ad(J2, ufrAt(p + 1u, Tr(p + 1u), Xr(p), V2, a));
        }
    }
    let Cp = ad(sb(ad(V1, ml(ga, H1)), J1), ml(ml(gadt, V1), theta));
    let Cm = ad(ad(ad(ng(V2), ml(ga, H2)), J2), ml(ml(gadt, V2), theta));
    let hp = dv(ad(Cp, Cm), twoGa);
    setH(p, hp);
    setV(p, ad(ng(Cm), ml(ga, hp)));
}

// ---------------------------------------------------------------- pipe ends
struct E { ca: R, cb: R, A: R, H: R, V: R, T: R, X: R, ia: u32 };

// one characteristic coefficient row, mirrors solver.ts fillSide
fn entry(j: u32) -> E {
    let b = L.oNb + j * ${NB}u;
    let k = SU[b];
    let ia = SU[b + 1u];
    let ib = SU[b + 2u];
    let H = Hr(ia); let V = Vr(ia); let T = Tr(ia); let X = Xr(ib);
    var s = cf(1.0);
    if (SU[b + 3u] == 1u) { s = cf(-1.0); }
    let ga = P(k, 0u);
    let J = calf(k, ia, V, T, X);
    let ca = ad(sb(ad(ml(s, V), ml(ga, H)), ml(s, J)), ml(ml(P(k, 2u), V), P(k, 6u)));
    return E(ca, ga, P(k, 5u), H, V, T, X, ia);
}

struct Sums { a1: R, b1: R, a2: R, b2: R, f1: E, f2: E };

fn sums(g1s: u32, g1c: u32, g2s: u32, g2c: u32) -> Sums {
    var o: Sums;
    o.a1 = cf(0.0); o.b1 = cf(0.0); o.a2 = cf(0.0); o.b2 = cf(0.0);
    for (var j = 0u; j < g1c; j++) {
        let e = entry(g1s + j);
        if (j == 0u) { o.f1 = e; }
        o.a1 = ad(o.a1, ml(e.ca, e.A));
        o.b1 = ad(o.b1, ml(e.cb, e.A));
    }
    for (var j = 0u; j < g2c; j++) {
        let e = entry(g2s + j);
        if (j == 0u) { o.f2 = e; }
        o.a2 = ad(o.a2, ml(e.ca, e.A));
        o.b2 = ad(o.b2, ml(e.cb, e.A));
    }
    return o;
}

struct Root { x: R, bad: bool };

// (-b + sqrt(b^2 - 4ac)) / (2a), cancellation-free; CPU fallbacks for d < 0
fn rootPlus(a: R, b: R, c: R) -> Root {
    let d = sb(ml(b, b), ml(ml(cf(4.0), a), c));
    if (ge(d, cf(0.0))) {
        let s = sq(d);
        if (gt(b, cf(0.0))) { return Root(dv(ml(cf(-2.0), c), ad(b, s)), false); }
        return Root(dv(ad(ng(b), s), ml(cf(2.0), a)), false);
    }
    return Root(dv(ng(b), ml(cf(2.0), a)), !gt(d, K_NEG_1E7));
}

// (-b - sqrt(b^2 - 4ac)) / (2a), cancellation-free
fn rootMinus(a: R, b: R, c: R) -> Root {
    let d = sb(ml(b, b), ml(ml(cf(4.0), a), c));
    if (ge(d, cf(0.0))) {
        let s = sq(d);
        if (lt(b, cf(0.0))) { return Root(dv(ml(cf(2.0), c), ad(ng(b), s)), false); }
        return Root(dv(sb(ng(b), s), ml(cf(2.0), a)), false);
    }
    return Root(dv(ng(b), ml(cf(2.0), a)), !gt(d, K_NEG_1E7));
}

fn nodeDem(n: u32) -> R {
    let s = SU[L.oNodeU + n * ${NU}u + 2u];
    if (s != NO_SLOT) { return ctl(s); }
    return SR[L.oNodeR + n * ${NR}u + 1u];
}
fn nodeEmi(n: u32) -> R {
    let s = SU[L.oNodeU + n * ${NU}u + 1u];
    if (s != NO_SLOT) { return ctl(s); }
    return SR[L.oNodeR + n * ${NR}u + 2u];
}

struct HV { H: R, V: R, warn: u32, level: R, flow: R };

// mirrors solver.ts add_leakage, solved in x = sqrt(HP - elev):
// (a - b HP)^2 = e^2 (HP - elev)  ->  HP = elev + (u / (r + k/2))^2,
// u = a/b - elev, k = e/b, r = sqrt(u + k^2/4). Same root as the CPU.
fn leakage(sm: Sums, node: u32, side: u32) -> HV {
    var o: HV; o.warn = 0u;
    let elev = SR[L.oNodeR + node * ${NR}u];
    let bp = SR[L.oNodeR + node * ${NR}u + 3u];
    let e = ad(nodeEmi(node), nodeDem(node));
    let aval = ad(ad(sm.a1, sm.a2), ml(ml(DATUM(), bp), sm.b2));
    let bval = ad(sm.b1, ml(sb(cf(1.0), bp), sm.b2));
    let u = sb(dv(aval, bval), elev);
    let kk = dv(e, bval);
    let q = ad(u, ml(ml(kk, kk), cf(0.25)));
    var y: R;
    if (ge(q, cf(0.0))) {
        let den = ad(sq(q), ml(kk, cf(0.5)));
        if (gt(den, cf(0.0))) { let t = dv(u, den); y = ml(t, t); } else { y = cf(0.0); }
    } else {
        y = ad(u, ml(ml(kk, kk), cf(0.5)));
        let dcpu = ml(ml(ml(ml(e, e), cf(4.0)), ml(bval, bval)), q);
        if (!gt(dcpu, K_NEG_1E7)) { o.warn = ${'W_LEAK_ROOT'}; }
    }
    o.H = ad(elev, y);
    if (side == 0u) { o.V = ad(ng(sm.f2.ca), ml(sm.f2.cb, o.H)); }
    else { o.V = sb(sm.f1.ca, ml(sm.f1.cb, o.H)); }
    return o;
}

// mirrors solver.ts surge_tank
fn surge(sm: Sums, g1s: u32, g1c: u32, g2s: u32, g2c: u32, z: R, Qs: R, As: R, side: u32) -> HV {
    var o: HV; o.warn = 0u;
    let at = dv(ml(cf(2.0), As), DT());
    o.H = dv(ad(ad(ad(sm.a1, sm.a2), ml(at, z)), Qs), ad(ad(sm.b1, sm.b2), at));
    var q1 = cf(0.0);
    for (var j = 0u; j < g1c; j++) { let e = entry(g1s + j); q1 = ad(q1, ml(sb(e.ca, ml(e.cb, o.H)), e.A)); }
    var q2 = cf(0.0);
    for (var j = 0u; j < g2c; j++) { let e = entry(g2s + j); q2 = ad(q2, ml(ad(ng(e.ca), ml(e.cb, o.H)), e.A)); }
    o.flow = sb(q1, q2);
    o.level = o.H;
    if (side == 0u) { o.V = ad(ng(sm.f2.ca), ml(sm.f2.cb, o.H)); }
    else { o.V = sb(sm.f1.ca, ml(sm.f1.cb, o.H)); }
    return o;
}

// mirrors solver.ts air_chamber (tank_flow / tank_flow_prime, Cor = 0).
// The stop test is newtonDone(): |step| < 1e-10 in df64 as on the CPU,
// relative in f32, which cannot resolve 1e-10.
fn chamber(sm: Sums, z: R, Qs: R, As: R, ht: R, Cc: R, side: u32) -> HV {
    var o: HV; o.warn = 0u;
    let at = dv(ml(cf(2.0), As), DT());
    let Va = ml(sb(ht, z), As);
    let aval = ad(sm.a1, sm.a2);
    let bval = ad(sm.b1, sm.b2);
    var Q = Qs;
    for (var it = 0; it < 100; it++) {
        let w = sb(Va, dv(ml(ad(Qs, Q), As), at));
        // (a - Q)/b is an absolute head (+ datum); the closed tank's z is not shifted.
        let pr = sb(sb(ad(ad(dv(sb(aval, Q), bval), DATUM()), K_HB), z), dv(ad(Qs, Q), at));
        let wm = pw(w, K_M);
        let fval = sb(ml(pr, wm), Cc);
        let p1 = ml(ml(dv(ml(ng(K_M), As), at), pw(w, K_M_1)), pr);
        let p2 = ml(sb(dv(cf(-1.0), bval), dv(cf(1.0), at)), wm);
        let dq = dv(fval, ad(p1, p2));
        Q = sb(Q, dq);
        if (newtonDone(dq, Q)) { break; }
    }
    let QP = Q;
    o.level = ad(z, dv(ad(Qs, QP), at));
    o.flow = QP;
    o.H = dv(sb(aval, QP), bval);
    if (side == 0u) { o.V = ad(ng(sm.f2.ca), ml(sm.f2.cb, o.H)); }
    else { o.V = sb(sm.f1.ca, ml(sm.f1.cb, o.H)); }
    return o;
}

// mirrors solver.ts pump_node
fn pumpNode(sm: Sums, coefA: R, coefB: R, coefC: R, sideD: bool, side: u32) -> HV {
    var o: HV; o.warn = 0u;
    let A1 = sm.f1.A; let A2 = sm.f2.A;
    let C1a = sm.f1.ca; let C1b = sm.f1.cb; let C2a = sm.f2.ca; let C2b = sm.f2.cb;
    let ap = ml(coefA, ml(A1, A1));
    let bp = ml(coefB, A1);
    let cp = coefC;
    let inv = dv(cf(1.0), ap);
    let bq = ml(inv, sb(sb(bp, dv(cf(1.0), C1b)), dv(dv(A1, C2b), A2)));
    let cq = ml(inv, ad(ad(dv(ng(C2a), C2b), dv(C1a, C1b)), cp));
    let rt = rootPlus(cf(1.0), bq, cq);
    if (rt.bad) { o.warn = o.warn | ${'W_PUMP_ROOT'}; }
    var VP = rt.x;
    let hp = ad(ad(ml(ap, ml(VP, VP)), ml(bp, VP)), cp);
    if (gt(VP, cf(0.0)) && ge(hp, cf(0.0))) {
        if (side == 0u) { VP = dv(ml(VP, A1), A2); o.H = dv(ad(C2a, VP), C2b); }
        else { o.H = dv(sb(C1a, VP), C1b); }
    } else if (lt(VP, cf(0.0))) {
        o.warn = o.warn | ${'W_REVERSE'};
        VP = cf(0.0);
        if (side == 0u) { o.H = dv(ad(C2a, VP), C2b); } else { o.H = dv(sb(C1a, VP), C1b); }
    } else {
        o.warn = o.warn | ${'W_BYPASS'};
        if (!sideD) {
            if (side == 0u) { o.H = dv(ad(C2a, VP), C2b); } else { o.H = dv(sb(C1a, VP), C1b); }
        } else {
            if (side == 0u) { o.H = dv(sb(C1a, VP), C1b); } else { o.H = dv(ad(C2a, VP), C2b); }
        }
    }
    o.V = VP;
    return o;
}

// mirrors solver.ts valve_node
fn valveNode(sm: Sums, KL: R, side: u32) -> HV {
    var o: HV; o.warn = 0u;
    let A1 = sm.f1.A; let A2 = sm.f2.A;
    let C1a = sm.f1.ca; let C1b = sm.f1.cb; let C2a = sm.f2.ca; let C2b = sm.f2.cb;
    let k2 = ml(ml(cf(2.0), G()), KL);
    var bq = ml(k2, ad(dv(dv(A2, A1), C1b), dv(cf(1.0), C2b)));
    var cq = ml(k2, sb(dv(C2a, C2b), dv(C1a, C1b)));
    var rt = rootPlus(cf(1.0), bq, cq);
    if (rt.bad) { o.warn = ${'W_VALVE_ROOT'}; }
    var VP = rt.x;
    if (ge(VP, cf(0.0))) {
        if (side == 0u) { o.H = dv(ad(C2a, VP), C2b); }
        else { VP = dv(ml(VP, A2), A1); o.H = dv(sb(C1a, VP), C1b); }
    } else {
        bq = ml(k2, sb(dv(dv(ng(A1), A2), C2b), dv(cf(1.0), C1b)));
        cq = ml(k2, ad(dv(ng(C2a), C2b), dv(C1a, C1b)));
        rt = rootMinus(cf(1.0), bq, cq);
        if (rt.bad) { o.warn = ${'W_VALVE_ROOT'}; }
        VP = rt.x;
        if (side == 0u) { VP = dv(ml(VP, A1), A2); o.H = dv(ad(C2a, VP), C2b); }
        else { o.H = dv(sb(C1a, VP), C1b); }
    }
    o.V = VP;
    return o;
}

// mirrors solver.ts source_pump (current pipe only, sign -1)
fn sourcePump(e: E, coefA: R, coefB: R, coefC: R, Hsump: R) -> HV {
    var o: HV; o.warn = 0u;
    let A2 = e.A; let C2a = e.ca; let C2b = e.cb;
    let ap = ml(coefA, ml(A2, A2));
    let bp = ml(coefB, A2);
    let aq = ml(ap, ml(C2b, C2b));
    let bq = sb(sb(ml(bp, C2b), ml(ml(ml(cf(2.0), ap), C2a), C2b)), cf(1.0));
    let cq = ad(ad(sb(ml(ap, ml(C2a, C2a)), ml(bp, C2a)), Hsump), coefC);
    let rt = rootMinus(aq, bq, cq);
    if (rt.bad) { o.warn = ${'W_SRCPUMP_ROOT'}; }
    var HP = rt.x;
    var VP: R;
    if (gt(HP, Hsump)) { VP = ad(ng(C2a), ml(C2b, HP)); }
    else { HP = Hsump; VP = ad(ng(C2a), ml(C2b, HP)); }
    if (le(VP, cf(0.0))) {
        o.warn = o.warn | ${'W_REVERSE'};
        VP = cf(0.0);
        HP = dv(ad(C2a, VP), C2b);
    }
    o.H = HP; o.V = VP;
    return o;
}

fn endAt(e: u32) {
    if (e >= L.nEnds) { return; }
    let k = e >> 1u;
    let side = e & 1u;
    let eb = L.oEndU + e * ${EU}u;
    let kind = SU[eb];
    let node = SU[eb + 1u];
    let fl = SU[eb + 2u];
    let g1s = SU[eb + 3u]; let g1c = SU[eb + 4u];
    let g2s = SU[eb + 5u]; let g2c = SU[eb + 6u];
    let slot = SU[eb + 7u];
    let rb = L.oEndR + e * ${ER}u;
    let off = PU_off(k);
    let n = PU_n(k);
    var pt = off;
    if (side == 1u) { pt = off + n; }

    var o: HV;
    o.warn = 0u;
    o.H = cf(0.0); o.V = cf(0.0);
    if ((fl & ${F_HAS_PH}u) != 0u) { o.H = SR[rb]; }
    if ((fl & ${F_PV_SERIES}u) != 0u) { o.V = ctl(slot); }
    else if ((fl & ${F_HAS_PV}u) != 0u) { o.V = SR[rb + 1u]; }

    var pa = SR[rb + 2u]; var pb = SR[rb + 3u]; var pc = SR[rb + 4u];
    if ((fl & ${F_PUMP_SERIES}u) != 0u) { pa = ctl(slot); pb = ctl(slot + 1u); pc = ctl(slot + 2u); }

    // tank state (z, Qs) as beginStep leaves tank_shape for this step
    var z = cf(0.0); var Qs = cf(0.0); var t = 0u;
    if (kind == ${END_SURGE}u || kind == ${END_CHAMBER}u) {
        t = SU[L.oNodeU + node * ${NU}u + 3u];
        let tb = L.oTankR + t * ${TR}u;
        if (st.ts == 1u) { z = SR[tb + 3u]; Qs = SR[tb + 4u]; }
        else {
            z = mx(S[L.oTL + st.r * L.nt + t], SR[tb + 6u]);   // max(level, 0) in this tank's frame
            Qs = S[L.oTF + st.r * L.nt + t];
        }
    }

    switch kind {
${endCases(f.kinds)}
        default: {}
    }
${ENDS_TAIL}
${f.friction > 0 ? FRIC_KERNEL : ''}
${f.friction === 2 ? ACCEL_KERNEL : ''}`;

/** Body of each `switch kind` case in endAt, in WGSL; only present kinds are compiled. */
const END_CASES: Record<number, string> = {
    [END_RES]: `   // mirrors solver.ts rev_end (H = preset)
            let se = entry(select(g2s, g1s, side == 1u));
            let J = calf(k, se.ia, se.V, se.T, se.X);
            let d = ml(P(k, 0u), sb(o.H, se.H));
            if (side == 0u) { o.V = sb(ad(se.V, d), J); } else { o.V = sb(sb(se.V, d), J); }`,
    [END_VEND]: `  // mirrors solver.ts valve_end (V = preset); friction of the preset V is item nPts + e
            let se = entry(select(g2s, g1s, side == 1u));
            let J = calf(k, L.nPts + e, o.V, se.T, se.X);
            let ag = P(k, 1u);
            if (side == 0u) { o.H = ad(ad(se.H, ml(ag, sb(o.V, se.V))), ml(ag, J)); }
            else { o.H = sb(sb(se.H, ml(ag, sb(o.V, se.V))), ml(ag, J)); }`,
    [END_DEAD]: `  // mirrors solver.ts dead_end
            let se = entry(select(g2s, g1s, side == 1u));
            let V1 = se.V; let H1 = se.H;
            let J = calf(k, se.ia, V1, se.T, se.X);
            let ag = P(k, 1u); let ga = P(k, 0u); let gadt = P(k, 2u); let theta = P(k, 6u);
            let elev = SR[L.oNodeR + node * ${NR}u];
            let kc = ad(nodeDem(node), nodeEmi(node));
            let bqm = dv(ml(ag, kc), P(k, 13u));
            let fr = ml(ml(P(k, 12u), V1), ab(V1));
            let th = ml(ml(gadt, V1), theta);
            if (side == 0u) {
                let bq = ng(bqm);
                let cq = ad(sb(sb(sb(ml(ag, V1), ml(ag, J)), H1), th), elev);
                let rt = rootMinus(cf(1.0), bq, cq);
                if (rt.bad) { o.warn = ${'W_DEAD_ROOT_START'}; }
                o.H = ad(ml(rt.x, rt.x), elev);
                o.V = sb(ad(sb(sb(V1, ml(ga, H1)), fr), ml(ga, o.H)), th);
            } else {
                let bq = bqm;
                let cq = ad(sb(sb(ad(ml(ng(ag), V1), ml(ag, J)), H1), th), elev);
                let rt = rootPlus(cf(1.0), bq, cq);
                if (rt.bad) { o.warn = ${'W_DEAD_ROOT_END'}; }
                o.H = ad(ml(rt.x, rt.x), elev);
                o.V = ad(sb(sb(ad(V1, ml(ga, H1)), fr), ml(ga, o.H)), th);
            }`,
    [END_SRCPUMP]: `
            let se = entry(g2s);
            o = sourcePump(se, pa, pb, pc, SR[rb + 5u]);`,
    [END_JUNC]: `
            o = leakage(sums(g1s, g1c, g2s, g2c), node, side);`,
    [END_SURGE]: `
            let As = SR[L.oTankR + t * ${TR}u];
            o = surge(sums(g1s, g1c, g2s, g2c), g1s, g1c, g2s, g2c, z, Qs, As, side);`,
    [END_CHAMBER]: `
            let tb = L.oTankR + t * ${TR}u;
            o = chamber(sums(g1s, g1c, g2s, g2c), z, Qs, SR[tb], SR[tb + 1u], SR[tb + 2u], side);`,
    [END_PUMP]: `
            o = pumpNode(sums(g1s, g1c, g2s, g2c), pa, pb, pc, (fl & ${F_PUMP_D}u) != 0u, side);`,
    [END_VALVE]: `
            o = valveNode(sums(g1s, g1c, g2s, g2c), ctl(slot), side);`,
};

function endCases(kinds: number): string {
    return Object.entries(END_CASES)
        .filter(([kind]) => kinds & (1 << Number(kind)))
        .map(([kind, body]) => `        case ${kind}u: {${body}\n        }`)
        .join('\n');
}

const ENDS_TAIL = /* wgsl */ `
    setH(pt, o.H);
    setV(pt, o.V);

    let rec = st.cs * L.recStride;
    REC[rec + k * 4u + side] = o.H;
    REC[rec + k * 4u + 2u + side] = o.V;

    // mirrors moc-step.ts discharge
    if ((fl & ${F_WRITES_DIS}u) != 0u) {
        let elev = SR[L.oNodeR + node * ${NR}u];
        let own = (fl & ${F_OWN_DIS}u) != 0u;
        let h = sb(o.H, elev);
        let nr = rec + L.recNodes + node * 2u;
        if (gt(h, cf(0.0))) {
            if (own) {
                let r = sq(h);
                REC[nr] = ml(nodeDem(node), r);
                REC[nr + 1u] = ml(nodeEmi(node), r);
            }
        } else {
            if (own) { REC[nr] = cf(0.0); REC[nr + 1u] = cf(0.0); }
            if (SU[L.oNodeU + node * ${NU}u] == 1u) { atomicOr(&FL[L.nEnds + node], 1u); }
        }
    }
    if ((fl & ${F_OWN_TANK}u) != 0u) {
        S[L.oTL + st.w * L.nt + t] = o.level;
        S[L.oTF + st.w * L.nt + t] = o.flow;
        REC[rec + L.recTanks + t * 2u] = o.level;
        REC[rec + L.recTanks + t * 2u + 1u] = o.flow;
    }
    if (o.warn != 0u) { atomicOr(&FL[e], o.warn); }
}

// One dispatch per step: the first ceil(nPts/64) workgroups do interior
// points, the rest do pipe ends. Both read only the previous step's buffers
// (parity st.r) and write only this step's (st.w), so they are independent.
@compute @workgroup_size(64)
fn mocStep(@builtin(global_invocation_id) gid: vec3<u32>) {
    DF_ONE = tf(SR[3]);
    let split = ((L.nPts + 63u) / 64u) * 64u;
    if (gid.x < split) { interiorAt(gid.x); } else { endAt(gid.x - split); }
}
`;

// ---------------------------------------------------------------- friction factors
// Quasi-steady and unsteady friction only, before mocStep: the log10/pow maths
// (large in df64) appears once here instead of at every call site in mocStep.
// Item i < nPts: grid point i, previous step's V. Item nPts + e: a valve_end's
// preset V for this step (the one velocity that is not a grid point's).
const FRIC_KERNEL = /* wgsl */ `
@compute @workgroup_size(64)
fn fric(@builtin(global_invocation_id) gid: vec3<u32>) {
    DF_ONE = tf(SR[3]);
    let i = gid.x;
    if (i >= L.nF) { return; }
    var k: u32;
    var V: R;
    if (i < L.nPts) {
        k = SU[L.oPointPipe + i];
        V = Vr(i);
    } else {
        let e = i - L.nPts;
        let eb = L.oEndU + e * ${EU}u;
        if (SU[eb] != ${END_VEND}u) { return; }
        k = e >> 1u;
        let fl = SU[eb + 2u];
        V = cf(0.0);
        if ((fl & ${F_PV_SERIES}u) != 0u) { V = ctl(SU[eb + 7u]); }
        else if ((fl & ${F_HAS_PV}u) != 0u) { V = SR[L.oEndR + e * ${ER}u + 1u]; }
    }
    let Re = reyn(V, P(k, 8u));
    var J = cf(0.0);
    if (!lt(Re, K_TOL_INNER)) { J = jqs(k, V, Re); }
    S[L.oF + i] = Re;
    S[L.oF + L.nF + i] = J;
    if (FRICTION == 2u) { S[L.oF + 2u * L.nF + i] = ufrK(Re); }
}
`;

// ---------------------------------------------------------------- unsteady accelerations
const ACCEL_KERNEL = /* wgsl */ `
// mirrors the tail of moc-step.ts stepPipes
@compute @workgroup_size(64)
fn accel(@builtin(global_invocation_id) gid: vec3<u32>) {
    DF_ONE = tf(SR[3]);
    let p = gid.x;
    if (p >= L.nPts) { return; }
    let k = SU[L.oPointPipe + p];
    let off = PU_off(k);
    let n = PU_n(k);
    let i = p - off;
    S[L.oT + st.w * L.nPts + p] = dv(sb(Vw(p), Vr(p)), DT());
    if (i < n) { S[L.oX + st.w * L.nPts + p] = dv(sb(Vr(p + 1u), Vr(p)), P(k, 11u)); }
}
`;

const WARN_CONSTS: Record<string, number> = {
    W_VALVE_ROOT, W_PUMP_ROOT, W_SRCPUMP_ROOT, W_REVERSE, W_BYPASS, W_DEAD_ROOT_START, W_DEAD_ROOT_END, W_LEAK_ROOT,
};

/**
 * Float64 constants of the TS maths, as exact R values (an f32 literal such
 * as 0.1 or 1.2 would differ from the CPU's double in df64).
 */
const MOC_CONSTS: Record<string, number> = {
    K_NU: 1.004e-6,          // Reynold: kinematic viscosity
    K_TOL_INNER: 1e-1,       // inner_node_*: Re below this has no quasi-steady friction
    K_M1_8: -1.8,            // quasi_steady_friction_factor
    K_6_9: 6.9,
    K_RE_LAM: 2000,          // unsteady_friction: laminar limit
    K_C_LAM: 4.76e-3,
    K_7_41: 7.41,
    K_14_3: 14.3,
    K_0_05: 0.05,
    K_HB: 10.3,              // air_chamber: barometric head
    K_M: 1.2,                // air_chamber: polytropic exponent m
    K_M_1: 1.2 - 1,          // m - 1, as the CPU computes it
    K_NEG_1E7: -1.0e-7,      // root warning threshold (delta > -1e-7)
};

/** All pipe-end kinds: a shader that can run any network (tests, warm-up). */
export const ALL_KINDS = Object.keys(END_CASES).reduce((m, k) => m | (1 << Number(k)), 0);

export function mocShader(p: Precision, f: ShaderFeatures = { friction: 0, kinds: ALL_KINDS }): string {
    const body = kernels(f).replace(/\b(W_[A-Z_]+)\b/g, (m) => (m in WARN_CONSTS ? `${WARN_CONSTS[m]}u` : m));
    return wgslReal(p) + wgslConsts(p, MOC_CONSTS) + body;
}
