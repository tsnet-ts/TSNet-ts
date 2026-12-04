/**
 * The tsnet.simulation.solver module contains methods to solver MOC
 * for different grid configurations, including:
 * 1. inner_node
 * 2. valve_node
 * 3. pump_node
 * 4. source_pump
 * 5. valve_end
 * 6. dead_end
 * 7. rev_end
 * 8. add_leakage
 */

import type { Pipe } from '../epanet-bridge.ts';


export function Reynold(V: number, D: number): number {
    /**
     * Calculate Reynold number
     *
     * Parameters
     * ----------
     * V : float
     *     velocity
     * D : float
     *     diameter
     *
     * Returns
     * -------
     * Re : float
     *     Reynold number
     */
    const nu = 1.004e-6;  // kinematic viscosity [m^2/s]
    const Re = Math.abs(V * D / nu);
    return Re;
}

export function quasi_steady_friction_factor(Re: number, KD: number): number {
    /**
     * Update friction factor based on Reynold number
     *
     * Parameters
     * ----------
     * Re : float
     *     velocity
     * KD : float
     *     relative roughness height (K/D)
     *
     * Returns
     * -------
     * f : float
     *     quasi-steady friction factor
     */

    const a = -1.8 * Math.log10(6.9 / Re + KD);
    const f = (1. / a) ** 2.;
    return f;
}

export function unsteady_friction(Re: number, dVdt: number, dVdx: number, V: number, a: number, g: number): number {
    /**
     * Calculate unsteady friction
     *
     * Parameters
     * ----------
     * Re : float
     *     velocity
     * dVdt : float
     *     local instantaneous acceleration
     * dVdx : float
     *     instantaneous convective acceleration
     * V : float
     *     velocity
     * a : float
     *     wave speed
     * g: float
     *     gravitational acceleration
     *
     * Returns
     * -------
     * Ju : float
     *     unsteady friction factor
     */

    // calculate Vardy's shear decay coefficient (C)
    let C: number;
    if (Re < 2000) { // laminar flow
        C = 4.76e-3;
    } else {
        C = 7.41 / Re ** (Math.log10(14.3 / Re ** 0.05));
    }

    // calculate Brunone's friction coefficient
    const k = Math.sqrt(C) / 2.;
    // TO DO: check the sign of unsteady friction
    const Ju = k / g / 2. * (dVdt + a * Math.sign(V) * Math.abs(dVdx));
    return Ju;
}

export function cal_friction(friction: string, f: number, D: number, V: number, KD: number,
    dt: number, dVdt: number, dVdx: number, a: number, g: number): number {
    /**
     * Calculate friction term
     *
     * Parameters
     * ----------
     * friction : str
     *     friction model, e.g., 'steady', 'quasi-steady', 'unsteady',
     *     by default 'steady'
     * f : float
     *     steady friction factor
     * D : float
     *     pipe diameter
     * V : float
     *     pipe flow velocity
     * KD : float
     *     relative roughness height
     * dt : float
     *     time step
     * dVdt : float
     *     local instantaneous acceleration
     * dVdx : float
     *     convective instantaneous acceleration
     * a : float
     *     wave speed
     * g : float
     *     gravitational accelerations
     *
     * Returns
     * -------
     * float
     *     total friction, including steady and unsteady
     */
    const tol = 1;
    let Ju = 0;
    let Js: number;

    if (friction === 'steady') {
        Ju = 0;
        Js = f * dt / 2. / D * V * Math.abs(V); // steady friction
    } else {
        const Re = Reynold(V, D);
        if (Re < tol) {
            Js = 0;
        } else {
            f = quasi_steady_friction_factor(Re, KD);
            Js = f * dt / 2. / D * V * Math.abs(V);
        }
        if (friction === 'quasi-steady') {
            Ju = 0;
        } else if (friction === 'unsteady') {
            Ju = unsteady_friction(Re, dVdt, dVdx, V, a, g);
        }
    }
    return Ju + Js!;
}

export function cal_Cs(
    link1: Pipe[], link2: Pipe[],
    H1: number[], V1: number[], H2: number[], V2: number[],
    s1: number[], s2: number[], g: number, dt: number,
    friction: string,
    dVdx1: number[], dVdx2: number[],
    dVdt1: number[], dVdt2: number[]
): [number[], number[], number[][], number[][]] {
    /**
     * Calculate coefficients for MOC characteristic lines
     */

    // property of left adjacent pipe
    const f1 = link1.map(l => l.roughness);       // unitless
    const D1 = link1.map(l => l.diameter);        // m
    const a1 = link1.map(l => l.wavev);           // m/s
    const A1 = D1.map(d => Math.PI * d ** 2. / 4.);   // m^2
    const C1: number[][] = Array.from({ length: link1.length }, () => [0, 0]);
    const theta1 = link1.map(l => l.theta);
    const KD1 = link1.map(l => l.roughness_height);

    for (let i = 0; i < link1.length; i++) {
        const J = cal_friction(friction, f1[i], D1[i], V1[i], KD1[i],
            dt, dVdt1[i], dVdx1[i], a1[i], g);
        C1[i][0] = s1[i] * V1[i] + g / a1[i] * H1[i] - s1[i] * J + g / a1[i] * dt * V1[i] * theta1[i];
        C1[i][1] = g / a1[i];
    }

    // property of right adjacent pipe
    const f2 = link2.map(l => l.roughness);      // unitless
    const D2 = link2.map(l => l.diameter);       // m
    const a2 = link2.map(l => l.wavev);          // m/s
    const A2 = D2.map(d => Math.PI * d ** 2. / 4.);  // m^2
    const C2: number[][] = Array.from({ length: link2.length }, () => [0, 0]);
    const theta2 = link2.map(l => l.theta);
    const KD2 = link2.map(l => l.roughness_height);

    for (let i = 0; i < link2.length; i++) {
        const J = cal_friction(friction, f2[i], D2[i], V2[i], KD2[i],
            dt, dVdt2[i], dVdx2[i], a2[i], g);
        C2[i][0] = s2[i] * V2[i] + g / a2[i] * H2[i] - s2[i] * J + g / a2[i] * dt * V2[i] * theta2[i];
        C2[i][1] = g / a2[i];
    }

    return [A1, A2, C1, C2];
}

/**
 * Allocation-free version of `cal_Cs` used by the junction solvers on every
 * time step. Same formulas in the same order, so results are bit-identical;
 * it only writes into reused scratch buffers instead of building arrays.
 * Inputs may be a scalar or an array (the old code wrapped scalars in arrays).
 */
type Num = number | number[];
const elem = (x: Num, i: number): number => (Array.isArray(x) ? x[i] : x);
const lengthOf = (x: Pipe | Pipe[]): number => (Array.isArray(x) ? x.length : 1);
const pipeAt = (x: Pipe | Pipe[], i: number): Pipe => (Array.isArray(x) ? x[i] : x);

class CsScratch {
    n1 = 0; n2 = 0;
    A1 = new Float64Array(8); A2 = new Float64Array(8);
    C1a = new Float64Array(8); C1b = new Float64Array(8);
    C2a = new Float64Array(8); C2b = new Float64Array(8);
    ensure(n: number): void {
        if (n <= this.A1.length) return;
        const m = Math.max(n, this.A1.length * 2);
        this.A1 = new Float64Array(m); this.A2 = new Float64Array(m);
        this.C1a = new Float64Array(m); this.C1b = new Float64Array(m);
        this.C2a = new Float64Array(m); this.C2b = new Float64Array(m);
    }
}
const cs = new CsScratch();

function fillSide(
    link: Pipe | Pipe[], H: Num, V: Num, s: number[], g: number, dt: number,
    friction: string, dVdx: Num, dVdt: Num,
    A: Float64Array, Ca: Float64Array, Cb: Float64Array,
): number {
    const n = lengthOf(link);
    for (let i = 0; i < n; i++) {
        const l = pipeAt(link, i);
        const D = l.diameter;
        const a = l.wavev;
        const Vi = elem(V, i);
        A[i] = Math.PI * D ** 2. / 4.;
        const J = cal_friction(friction, l.roughness, D, Vi, l.roughness_height,
            dt, elem(dVdt, i), elem(dVdx, i), a, g);
        Ca[i] = s[i] * Vi + g / a * elem(H, i) - s[i] * J + g / a * dt * Vi * l.theta;
        Cb[i] = g / a;
    }
    return n;
}

function calCsInto(
    link1: Pipe | Pipe[], link2: Pipe | Pipe[],
    H1: Num, V1: Num, H2: Num, V2: Num,
    s1: number[], s2: number[], g: number, dt: number, friction: string,
    dVdx1: Num, dVdx2: Num, dVdt1: Num, dVdt2: Num,
): CsScratch {
    cs.ensure(Math.max(lengthOf(link1), lengthOf(link2)));
    cs.n1 = fillSide(link1, H1, V1, s1, g, dt, friction, dVdx1, dVdt1, cs.A1, cs.C1a, cs.C1b);
    cs.n2 = fillSide(link2, H2, V2, s2, g, dt, friction, dVdx2, dVdt2, cs.A2, cs.C2a, cs.C2b);
    return cs;
}

/** Same summation order as the old `dot` helper: 0 + a0*b0 + a1*b1 ... */
function dotN(a: Float64Array, b: Float64Array, n: number): number {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += a[i] * b[i];
    return sum;
}

/** -C2a[i] + C2b[i]*HP (pipe start) or C1a[i] - C1b[i]*HP (pipe end); scalar when one pipe. */
function velocities(nn: number, c: CsScratch, HP: number): number | number[] {
    if (nn === 0) {
        if (c.n2 === 1) return -c.C2a[0] + c.C2b[0] * HP;
        const out = new Array<number>(c.n2);
        for (let i = 0; i < c.n2; i++) out[i] = -c.C2a[i] + c.C2b[i] * HP;
        return out;
    }
    if (c.n1 === 1) return c.C1a[0] - c.C1b[0] * HP;
    const out = new Array<number>(c.n1);
    for (let i = 0; i < c.n1; i++) out[i] = c.C1a[i] - c.C1b[i] * HP;
    return out;
}

/** Write interior nodes of an unsteady pipe into Hout/Vout. Endpoints are left unchanged. */
export function inner_node_unsteady_into(
    link: Pipe, H0: number[], V0: number[], dt: number, g: number,
    dVdx: number[], dVdt: number[], Hout: number[], Vout: number[],
): void {
    let f = link.roughness;
    const D = link.diameter;
    const a = link.wavev;
    const theta = link.theta;
    const KD = link.roughness_height;
    const ga = g / a;
    const gadt = ga * dt;
    const tol = 1e-1;
    const twoGa = 2 * ga;

    for (let i = 1; i < H0.length - 1; i++) {
        const V1 = V0[i - 1]; const H1 = H0[i - 1];
        const V2 = V0[i + 1]; const H2 = H0[i + 1];
        const dVdx1 = dVdx[i - 1]; const dVdx2 = dVdx[i];
        const dVdt1 = dVdt[i - 1]; const dVdt2 = dVdt[i + 1];

        let Re = Reynold(V1, D);
        let Js: number;
        if (Re < tol) {
            Js = 0;
        } else {
            f = quasi_steady_friction_factor(Re, KD);
            Js = f * dt / 2. / D * V1 * Math.abs(V1);
        }
        let Ju = unsteady_friction(Re, dVdt1, dVdx1, V1, a, g);
        const J1 = Js + Ju;
        const Cp = V1 + ga * H1 - J1 + gadt * V1 * theta;

        Re = Reynold(V2, D);
        if (Re < tol) {
            Js = 0;
        } else {
            f = quasi_steady_friction_factor(Re, KD);
            Js = f * dt / 2. / D * V2 * Math.abs(V2);
        }
        Ju = unsteady_friction(Re, dVdt2, dVdx2, V2, a, g);
        const J2 = Js + Ju;
        const Cm = -V2 + ga * H2 + J2 + gadt * V2 * theta;

        const hp = (Cp + Cm) / twoGa;
        Hout[i] = hp;
        Vout[i] = -Cm + ga * hp;
    }
}

export function inner_node_unsteady(link: Pipe, H0: number[], V0: number[], dt: number, g: number,
    dVdx: number[], dVdt: number[]): [number[], number[]] {
    /**
     * Inner boundary MOC using C+ and C- characteristic curve with unsteady friction
     */
    const HP = new Array(H0.length).fill(0);
    const VP = new Array(V0.length).fill(0);
    inner_node_unsteady_into(link, H0, V0, dt, g, dVdx, dVdt, HP, VP);
    return [HP.slice(1, -1), VP.slice(1, -1)];
}

/** Write interior nodes of a quasi-steady pipe into Hout/Vout. Endpoints are left unchanged. */
export function inner_node_quasisteady_into(
    link: Pipe, H0: number[], V0: number[], dt: number, g: number,
    Hout: number[], Vout: number[],
): void {
    const D = link.diameter;
    const a = link.wavev;
    const theta = link.theta;
    const KD = link.roughness_height;
    const ga = g / a;
    const gadt = ga * dt;
    const tol = 1e-1;
    const twoGa = 2 * ga;

    for (let i = 1; i < H0.length - 1; i++) {
        const V1 = V0[i - 1]; const H1 = H0[i - 1];
        const V2 = V0[i + 1]; const H2 = H0[i + 1];

        let Re = Reynold(V1, D);
        let J1: number;
        if (Re < tol) {
            J1 = 0;
        } else {
            const f = quasi_steady_friction_factor(Re, KD);
            J1 = f * dt / 2. / D * V1 * Math.abs(V1);
        }

        Re = Reynold(V2, D);
        let J2: number;
        if (Re < tol) {
            J2 = 0;
        } else {
            const f = quasi_steady_friction_factor(Re, KD);
            J2 = f * dt / 2. / D * V2 * Math.abs(V2);
        }

        const Cp = V1 + ga * H1 - J1 + gadt * V1 * theta;
        const Cm = -V2 + ga * H2 + J2 + gadt * V2 * theta;
        const hp = (Cp + Cm) / twoGa;
        Hout[i] = hp;
        Vout[i] = -Cm + ga * hp;
    }
}

export function inner_node_quasisteady(link: Pipe, H0: number[], V0: number[], dt: number, g: number): [number[], number[]] {
    /**
     * Inner boundary MOC using C+ and C- characteristic curve with quasi-steady friction
     */
    const HP = new Array(H0.length).fill(0);
    const VP = new Array(V0.length).fill(0);
    inner_node_quasisteady_into(link, H0, V0, dt, g, HP, VP);
    return [HP.slice(1, -1), VP.slice(1, -1)];
}

/** Write interior nodes of a steady-friction pipe into Hout/Vout. Endpoints are left unchanged. */
export function inner_node_steady_into(
    link: Pipe, H0: number[], V0: number[], dt: number, g: number,
    Hout: number[], Vout: number[],
): void {
    const f = link.roughness;
    const D = link.diameter;
    const a = link.wavev;
    const theta = link.theta;
    const ga = g / a;
    const coef = f * dt / 2 / D;
    const gadt = ga * dt;
    const twoGa = ga + ga;

    for (let i = 1; i < H0.length - 1; i++) {
        const V1 = V0[i - 1]; const H1 = H0[i - 1];
        const V2 = V0[i + 1]; const H2 = H0[i + 1];
        const J1 = coef * V1 * Math.abs(V1);
        const Cp = V1 + ga * H1 - J1 + gadt * V1 * theta;
        const J2 = coef * V2 * Math.abs(V2);
        const Cm = -V2 + ga * H2 + J2 + gadt * V2 * theta;
        const hp = (Cp + Cm) / twoGa;
        Hout[i] = hp;
        Vout[i] = -Cm + ga * hp;
    }
}

export function inner_node_steady(link: Pipe, H0: number[], V0: number[], dt: number, g: number): [number[], number[]] {
    /**
     * Inner boundary MOC using C+ and C- characteristic curve with steady friction
     */
    const HP = new Array(H0.length).fill(0);
    const VP = new Array(V0.length).fill(0);
    inner_node_steady_into(link, H0, V0, dt, g, HP, VP);
    return [HP.slice(1, -1), VP.slice(1, -1)];
}

export function valve_node(
    KL_inv: number,
    link1: Pipe | Pipe[], link2: Pipe | Pipe[],
    H1: number | number[], V1: number | number[],
    H2: number | number[], V2: number | number[],
    dt: number, g: number, nn: number, s1: number[], s2: number[],
    friction: string,
    dVdx1: number | number[], dVdx2: number | number[],
    dVdt1: number | number[], dVdt2: number | number[]
): [number, number] {
    /**
     * Inline valve node MOC calculation
     */

    const c = calCsInto(link1, link2, H1, V1, H2, V2, s1, s2, g, dt,
        friction, dVdx1, dVdx2, dVdt1, dVdt2);

    // parameters of the quadratic polynomial
    let aq = 1;
    let bq = 2 * g * KL_inv * (c.A2[0] / c.A1[0] / c.C1b[0] + 1 / c.C2b[0]);
    let cq = 2 * g * KL_inv * (c.C2a[0] / c.C2b[0] - c.C1a[0] / c.C1b[0]);

    // solve the quadratic equation
    let delta = bq ** 2 - 4 * aq * cq;
    let VP: number;
    let HP: number;

    if (delta >= 0) {
        VP = (-bq + Math.sqrt(delta)) / (2 * aq);
    } else if (delta > -1.0e-7 && delta < 0) {
        VP = (-bq) / (2 * aq);
    } else {
        VP = (-bq) / (2 * aq);
        console.warn('Error: The quadratic equation has no real solution (valve)');
    }

    if (VP >= 0) { // positive flow
        if (nn === 0) {  // pipe start
            VP = VP;
            HP = (c.C2a[0] + VP) / c.C2b[0];
        } else {        // pipe end
            VP = VP * c.A2[0] / c.A1[0];
            HP = (c.C1a[0] - VP) / c.C1b[0];
        }
    } else { // reverse flow
        // reconstruct the quadratic equation
        aq = 1;
        bq = 2 * g * KL_inv * (-c.A1[0] / c.A2[0] / c.C2b[0] - 1 / c.C1b[0]);
        cq = 2 * g * KL_inv * (-c.C2a[0] / c.C2b[0] + c.C1a[0] / c.C1b[0]);

        // solve the quadratic equation
        delta = bq ** 2 - 4 * aq * cq;

        if (delta >= 0) {
            VP = (-bq - Math.sqrt(delta)) / (2 * aq);
        } else if (delta > -1.0e-7 && delta < 0) {
            VP = (-bq) / (2 * aq);
        } else {
            VP = (-bq) / (2 * aq);
            console.warn('Error: The quadratic equation has no real solution (valve)');
        }

        if (nn === 0) {  // pipe start
            VP = VP * c.A1[0] / c.A2[0];
            HP = (c.C2a[0] + VP) / c.C2b[0];
        } else {        // pipe end
            VP = VP;
            HP = (c.C1a[0] - VP) / c.C1b[0];
        }
    }
    return [HP!, VP];
}

export function pump_node(
    pumpc: [[number, number, number], string],
    link1: Pipe | Pipe[], link2: Pipe | Pipe[],
    H1: number | number[], V1: number | number[],
    H2: number | number[], V2: number | number[],
    dt: number, g: number, nn: number, s1: number[], s2: number[],
    friction: string,
    dVdx1: number | number[], dVdx2: number | number[],
    dVdt1: number | number[], dVdt2: number | number[]
): [number, number] {
    /**
     * Inline pump node MOC calculation
     */

    const c = calCsInto(link1, link2, H1, V1, H2, V2, s1, s2, g, dt,
        friction, dVdx1, dVdx2, dVdt1, dVdt2);

    // pump power function
    let [ap, bp, cp] = pumpc[0];
    ap = ap * c.A1[0] ** 2.;
    bp = bp * c.A1[0];

    // parameters of the quadratic polynomial
    const aq = 1;
    const bq = 1 / ap * (bp - 1 / c.C1b[0] - c.A1[0] / c.C2b[0] / c.A2[0]);
    const cq = 1 / ap * (-c.C2a[0] / c.C2b[0] + c.C1a[0] / c.C1b[0] + cp);

    // solve the quadratic equation
    const delta = bq ** 2. - 4. * aq * cq;
    let VP: number;
    let HP: number;

    if (delta >= 0) {
        VP = (-bq + Math.sqrt(delta)) / (2 * aq);
    } else if (delta > -1.0e-7 && delta < 0) {
        VP = (-bq) / (2 * aq);
    } else {
        VP = (-bq) / (2 * aq);
        console.warn('Error: The quadratic equation has no real solution (pump)');
    }

    const hp = ap * VP ** 2. + bp * VP + cp; // head gain

    if (VP > 0 && hp >= 0) { // positive flow & positive head gain
        if (nn === 0) {  // pipe start
            VP = VP * c.A1[0] / c.A2[0];
            HP = (c.C2a[0] + VP) / c.C2b[0];
        } else {        // pipe end
            VP = VP;
            HP = (c.C1a[0] - VP) / c.C1b[0];
        }
    } else if (VP < 0) {
        console.warn("Reverse flow stopped by check valve!");
        VP = 0;
        if (nn === 0) {  // pipe start
            HP = (c.C2a[0] + VP) / c.C2b[0];
        } else {
            HP = (c.C1a[0] - VP) / c.C1b[0];
        }
    } else { // positive flow and negative head gain
        console.warn("Negative head gain activates by-pass!");
        const hp_bypass = 0;
        // suction or discharge side?
        if (pumpc[1] === "s") { // suction side
            if (nn === 0) {  // pipe start
                HP = (c.C2a[0] + VP) / c.C2b[0];
            } else {
                HP = (c.C1a[0] - VP) / c.C1b[0];
            }
        } else {
            if (nn === 0) {  // pipe start
                HP = (c.C1a[0] - VP) / c.C1b[0] + hp_bypass;
            } else {
                HP = (c.C2a[0] + VP) / c.C2b[0] + hp_bypass;
            }
        }
    }

    return [HP!, VP];
}

export function source_pump(
    pump: [number, [number, number, number]],
    link2: Pipe | Pipe[],
    H2: number | number[], V2: number | number[],
    dt: number, g: number, s2: number[],
    friction: string,
    dVdx2: number | number[], dVdt2: number | number[]
): [number, number] {
    /**
     * Source Pump boundary MOC calculation
     */
    const pumpc = pump[1];
    const Hsump = pump[0];

    const c = calCsInto(link2, link2, H2, V2, H2, V2, s2, s2, g, dt,
        friction, dVdx2, dVdx2, dVdt2, dVdt2);

    // pump power function
    let [ap, bp, cp] = pumpc;
    ap = ap * c.A2[0] ** 2.;
    bp = bp * c.A2[0];

    // parameters of the quadratic polynomial
    const aq = ap * c.C2b[0] ** 2.;
    const bq = bp * c.C2b[0] - 2. * ap * c.C2a[0] * c.C2b[0] - 1;
    const cq = ap * c.C2a[0] ** 2. - bp * c.C2a[0] + Hsump + cp;

    // solve the quadratic equation
    const delta = bq ** 2. - 4. * aq * cq;
    let HP: number;
    let VP: number;

    if (delta >= 0) {
        HP = (-bq - Math.sqrt(delta)) / (2 * aq);
    } else if (delta > -1.0e-7 && delta < 0) {
        HP = (-bq) / (2 * aq);
    } else {
        HP = (-bq) / (2 * aq);
        console.warn('The quadratic equation has no real solution (pump)');
    }

    if (HP! > Hsump) {
        VP = -c.C2a[0] + c.C2b[0] * HP!;
    } else {
        HP = Hsump;
        VP = -c.C2a[0] + c.C2b[0] * HP;
    }

    if (VP <= 0) { // positive flow
        console.warn("Reverse flow stopped by check valve!");
        VP = 0;
        HP = (c.C2a[0] + VP) / c.C2b[0];
    }

    return [HP!, VP!];
}

export function valve_end(H1: number, V1: number, V: number, nn: number, a: number, g: number,
    f: number, D: number, dt: number,
    KD: number, friction: string, dVdx2: number, dVdt2: number): [number, number] {
    /**
     * End Valve boundary MOC calculation
     */
    const J = cal_friction(friction, f, D, V, KD, dt, dVdt2, dVdx2, a, g);
    let HP: number;
    let VP: number;
    if (nn === 0) {
        HP = H1 + a / g * (V - V1) + a / g * J;
        VP = V;
    } else {
        HP = H1 - a / g * (V - V1) - a / g * J;
        VP = V;
    }
    return [HP, VP];
}

export function dead_end(linkp: Pipe, H1: number, V1: number, elev: number, nn: number,
    a: number, g: number, f: number, D: number, dt: number,
    KD: number, friction: string, dVdx1: number, dVdt1: number): [number, number] {
    /**
     * Dead end boundary MOC calculation with pressure dependant demand
     */

    const A = Math.PI / 4. * linkp.diameter ** 2.;
    const J = cal_friction(friction, f, D, V1, KD, dt, dVdt1, dVdx1, a, g);
    let HP: number;
    let VP: number;

    if (nn === 0) { // dead end is the start node of a pipe
        const k = linkp.start_node.demand_coeff + linkp.start_node.emitter_coeff;
        const aq = 1;
        const bq = -a / g * k / A;
        const cq = a / g * V1 - a / g * J - H1 - g / a * dt * V1 * linkp.theta + elev;
        // solve the quadratic equation
        const delta = bq ** 2. - 4. * aq * cq;
        if (delta >= 0) {
            HP = ((-bq - Math.sqrt(delta)) / (2 * aq)) ** 2. + elev;
        } else if (delta > -1.0e-7 && delta < 0) {
            HP = ((-bq) / (2 * aq)) ** 2. + elev;
        } else {
            HP = ((-bq) / (2 * aq)) ** 2. + elev;
            console.warn(`The quadratic equation has no real solution (dead end).\
                            The results might not be accurate.`);
        }
        VP = V1 - g / a * H1 - f * dt / (2. * D) * V1 * Math.abs(V1) + g / a * HP - g / a * dt * V1 * linkp.theta;
    } else { // dead end is the end node of a pipe
        const k = linkp.end_node.demand_coeff + linkp.end_node.emitter_coeff;
        const aq = 1;
        const bq = a / g * k / A;
        const cq = -a / g * V1 + a / g * J - H1 - g / a * dt * V1 * linkp.theta + elev;
        // solve the quadratic equation
        const delta = bq ** 2. - 4. * aq * cq;
        if (delta >= 0) {
            HP = ((-bq + Math.sqrt(delta)) / (2 * aq)) ** 2. + elev;
        } else if (delta > -1.0e-7 && delta < 0) {
            HP = ((-bq) / (2 * aq)) ** 2. + elev;
        } else {
            HP = ((-bq) / (2 * aq)) ** 2. + elev;
            console.warn("The quadratic equation has no real solution (dead end).\
The results might not be accurate.");
        }
        VP = V1 + g / a * H1 - f * dt / (2. * D) * V1 * Math.abs(V1) - g / a * HP + g / a * dt * V1 * linkp.theta;
    }
    return [HP!, VP!];
}

export function rev_end(H2: number, V2: number, H: number, nn: number, a: number, g: number,
    f: number, D: number, dt: number,
    KD: number, friction: string, dVdx2: number, dVdt2: number): [number, number] {
    /**
     * Reservoir/ Tank boundary MOC calculation
     */
    const J = cal_friction(friction, f, D, V2, KD, dt, dVdt2, dVdx2, a, g);
    let HP: number;
    let VP: number;
    if (nn === 0) {
        VP = V2 + g / a * (H - H2) - J;
        HP = H;
    } else {
        VP = V2 - g / a * (H - H2) - J;
        HP = H;
    }
    return [HP, VP];
}

export function add_leakage(
    emitter_coef: number, block_per: number,
    link1: Pipe | Pipe[], link2: Pipe | Pipe[], elev: number,
    H1: number | number[], V1: number | number[],
    H2: number | number[], V2: number | number[],
    dt: number, g: number, nn: number, s1: number[], s2: number[],
    friction: string,
    dVdx1: number | number[] = 0, dVdx2: number | number[] = 0,
    dVdt1: number | number[] = 0, dVdt2: number | number[] = 0
): [number, number | number[]] {
    /**
     * Leakage Node MOC calculation
     */

    const c = calCsInto(link1, link2, H1, V1, H2, V2, s1, s2, g, dt,
        friction, dVdx1, dVdx2, dVdt1, dVdt2);

    const a_val = dotN(c.C1a, c.A1, c.n1) + dotN(c.C2a, c.A2, c.n2);
    const b_val = dotN(c.C1b, c.A1, c.n1) + (1 - block_per) * dotN(c.C2b, c.A2, c.n2);
    // parameters of the quadratic polynomial
    const a1 = b_val ** 2;
    const b1 = -2 * a_val * b_val - emitter_coef ** 2.;
    const c1 = a_val ** 2 + emitter_coef ** 2. * elev;

    // solve the quadratic equation
    const delta = b1 ** 2 - 4 * a1 * c1;
    let HP: number;
    if (delta >= 0) {
        HP = (-b1 - Math.sqrt(delta)) / (2 * a1);
    } else if (delta > -1.0e-7 && delta < 0) {
        HP = (-b1) / (2 * a1);
    } else {
        HP = (-b1) / (2 * a1);
        console.warn('Error: The quadratic equation has no real solution (leakage)');
    }

    const VP = velocities(nn, c, HP!);
    return [HP!, VP];
}

export function surge_tank(
    tank: number[],
    link1: Pipe | Pipe[], link2: Pipe | Pipe[],
    H1: number | number[], V1: number | number[],
    H2: number | number[], V2: number | number[],
    dt: number, g: number, nn: number, s1: number[], s2: number[],
    friction: string,
    dVdx1: number | number[], dVdx2: number | number[],
    dVdt1: number | number[], dVdt2: number | number[]
): [number, number | number[], number] {
    /**
     * Surge tank node MOC calculation
     */

    const c = calCsInto(link1, link2, H1, V1, H2, V2, s1, s2, g, dt,
        friction, dVdx1, dVdx2, dVdt1, dVdt2);

    const [As, z, Qs] = tank;
    const at = 2. * As / dt;

    const HP = (dotN(c.C1a, c.A1, c.n1) + dotN(c.C2a, c.A2, c.n2) + at * z + Qs) /
        (dotN(c.C1b, c.A1, c.n1) + dotN(c.C2b, c.A2, c.n2) + at);

    let q1 = 0;
    for (let i = 0; i < c.n1; i++) q1 += (c.C1a[i] - c.C1b[i] * HP) * c.A1[i];
    let q2 = 0;
    for (let i = 0; i < c.n2; i++) q2 += (-c.C2a[i] + c.C2b[i] * HP) * c.A2[i];
    const QPs = q1 - q2;
    const VP = velocities(nn, c, HP);
    return [HP, VP, QPs];
}

export function air_chamber(
    tank: number[],
    link1: Pipe | Pipe[], link2: Pipe | Pipe[],
    H1: number | number[], V1: number | number[],
    H2: number | number[], V2: number | number[],
    dt: number, g: number, nn: number, s1: number[], s2: number[],
    friction: string,
    dVdx1: number | number[], dVdx2: number | number[],
    dVdt1: number | number[], dVdt2: number | number[]
): [number, number | number[], number, number] {
    /**
     * Air chamber node MOC calculation
     */

    const c = calCsInto(link1, link2, H1, V1, H2, V2, s1, s2, g, dt,
        friction, dVdx1, dVdx2, dVdt1, dVdt2);

    // parameters
    const Hb = 10.3; // barometric pressure head
    const m = 1.2;
    const [As, ht, C_const, z, Qs] = tank;  // tank properties and results at last time step
    const at = 2. * As / dt;
    const Va = (ht - z) * As;  // air volume at last time step
    const Cor = 0;
    const a_val = dotN(c.C1a, c.A1, c.n1) + dotN(c.C2a, c.A2, c.n2);
    const b_val = dotN(c.C1b, c.A1, c.n1) + dotN(c.C2b, c.A2, c.n2);

    function tank_flow(QPs: number): number {
        return (((a_val - QPs) / b_val + Hb - z - (Qs + QPs) / at - Cor * QPs * Math.abs(QPs))
            * (Va - (Qs + QPs) * As / at) ** m - C_const);
    }

    function tank_flow_prime(QPs: number): number {
        const p1 = (-m * As / at * (Va - (Qs + QPs) * As / at) ** (m - 1) *
            ((a_val - QPs) / b_val + Hb - z - (Qs + QPs) / at - Cor * QPs * Math.abs(QPs)));
        const p2 = (-1 / b_val - 1 / at - Cor * 2. * QPs * Math.sign(QPs)) * (Va - (Qs + QPs) * As / at) ** m;
        return p1 + p2;
    }

    // solve nonlinear equation for tank flow at this time step using Newton's method
    let QPs = Qs;
    for (let iter = 0; iter < 100; iter++) {
        const fval = tank_flow(QPs);
        const fpval = tank_flow_prime(QPs);
        const step = fval / fpval;
        QPs = QPs - step;
        if (Math.abs(step) < 1e-10) break;
    }

    const zp = z + (Qs + QPs) / at;
    const HP = (a_val - QPs) / b_val;
    const VP = velocities(nn, c, HP);
    return [HP, VP, QPs, zp];
}

