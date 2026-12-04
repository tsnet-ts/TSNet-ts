/**
 * The tsnet.utils.valve_curve contains function to define
 * valve characteristics curve, gate valve by default.
 */
import * as np from 'numpy-ts';

// loss coefficients for a gate valve
const GATE_KL = [1 / 0.2, 2.50, 1.25, 0.625, 0.333, 0.17,
    0.100, 0.0556, 0.0313, 0.0167, 0.0];
let gateTable: [number[], number[]] | null = null;

/** Ascending x/y tables per coefficient pair, so each call skips the reverse and copy. */
const tables = new WeakMap<object, [number[], number[]]>();

function ascending(coeff: [number[], number[]]): [number[], number[]] {
    let t = tables.get(coeff);
    if (!t) {
        t = [[...coeff[0]].reverse().map(Number), [...coeff[1]].reverse().map(Number)];
        tables.set(coeff, t);
    }
    return t;
}

/**
 * Same arithmetic as numpy-ts `np.interp` (non-periodic): clamp to the end
 * values, binary search, then `y0 + (x - x0) / (x1 - x0) * (y1 - y0)`.
 * Plain JS, so the MOC loop no longer builds numpy arrays every step.
 */
function interp(x: number, xp: number[], yp: number[]): number {
    const n = xp.length;
    if (x <= xp[0]) return yp[0];
    if (x >= xp[n - 1]) return yp[n - 1];
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (xp[mid] <= x) lo = mid; else hi = mid;
    }
    const x0 = xp[lo];
    const y0 = yp[lo];
    const s = (x - x0) / (xp[hi] - x0);
    return y0 + s * (yp[hi] - y0);
}

/**
 * Define valve curve
 *
 * @param s - open percentage
 * @param coeff - [percent_open, kl] arrays, optional
 * @returns k - Friction coefficient with given open percentage
 */
export function valve_curve(s: number, coeff: [number[], number[]] | null = null): number {
    let table: [number[], number[]];
    if (coeff == null) {
        gateTable ??= ascending([np.linspace(100, 0, 11).tolist() as number[], GATE_KL]);
        table = gateTable;
    } else {
        table = ascending(coeff);
    }
    return interp(s, table[0], table[1]);
}
