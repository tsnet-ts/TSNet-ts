/**
 * The tsnet.network.control module includes method to define
 * network controls of the pump and valve. These control modify
 * parameters in the network during transient simulation.
 *
 * Curves are stored directly in flat Float64Arrays (with `.tolist()` / `.get()`
 * compatibility) instead of chaining WASM-backed numpy-ts NDArrays, avoiding
 * the 64 MiB WASM heap limit when `tn` is large on networks with short pipes.
 */
import type * as np from 'numpy-ts';

class ControlSeries extends Float64Array {
    tolist(): number[] {
        return Array.from(this);
    }
    get(idx: number[]): number {
        return this[idx[0]] ?? 0;
    }
}

function makeSeries(tn: number): ControlSeries {
    return new ControlSeries(Math.max(0, tn));
}

/** Lowest relative pump speed used in the MOC, to keep the curve fit finite. */
const PUMP_MIN_SPEED = 0.0001;

export function valveclosing(dt: number, tf: number, valve_op: number[]): np.NDArray {
    const [tc, ts, se, m] = valve_op;
    const tn = Math.floor(tf / dt);
    const out = makeSeries(tn);

    if (tc === 0) {
        for (let i = 0; i < tn; i++) {
            let v = (1 - (i * dt - ts)) ** 1;
            if (v > 1) v = 1;
            if (v < 1) v = se;
            out[i] = v;
        }
    } else {
        for (let i = 0; i < tn; i++) {
            let t = (i * dt - ts) / tc;
            if (t > 1) t = 1;
            if (t < 0) t = 0;
            let v = 1 - (1 - se) * (t ** m);
            if (v > 1) v = 1;
            if (v < se) v = se;
            out[i] = v;
        }
    }
    return out as unknown as np.NDArray;
}

export function valveopening(dt: number, tf: number, valve_op: number[]): np.NDArray {
    const [tc, ts, se, m] = valve_op;
    const tn = Math.floor(tf / dt);
    const out = makeSeries(tn);

    if (tc === 0) {
        for (let i = 0; i < tn; i++) {
            let v = (i * dt - ts) ** 1;
            if (v > 0) v = se;
            if (v < 0) v = 0;
            out[i] = v;
        }
    } else {
        for (let i = 0; i < tn; i++) {
            let t = (i * dt - ts) / tc;
            if (t > 1) t = 1;
            if (t < 0) t = 0;
            let v = se * (t ** m);
            if (v < 0) v = 0;
            if (v > se) v = se;
            out[i] = v;
        }
    }
    return out as unknown as np.NDArray;
}

export function pumpclosing(dt: number, tf: number, pump_op: number[]): np.NDArray {
    let [tc, ts, se, m] = pump_op;
    if (se === 0) {
        se = 0.0001;
    }

    const tn = Math.floor(tf / dt);
    const out = makeSeries(tn);

    if (tc !== 0) {
        for (let i = 0; i < tn; i++) {
            const t = Math.min(Math.max((i * dt - ts) / tc, 0), 1);
            let v = (1 - t) ** m;
            if (v > 1) v = 1;
            if (v < se) v = se;
            out[i] = v;
        }
    } else {
        for (let i = 0; i < tn; i++) {
            out[i] = i * dt <= ts ? 1 : se;
        }
    }
    return out as unknown as np.NDArray;
}

export function pumpopening(dt: number, tf: number, pump_op: number[]): np.NDArray {
    const [tc, ts, se, m] = pump_op;
    const tn = Math.floor(tf / dt);
    const out = makeSeries(tn);

    if (tc === 0) {
        for (let i = 0; i < tn; i++) {
            let v = (i * dt - ts) ** 1;
            if (v > 0) v = se;
            if (v < 0) v = 0;
            if (v < PUMP_MIN_SPEED) v = PUMP_MIN_SPEED;
            out[i] = v;
        }
    } else {
        for (let i = 0; i < tn; i++) {
            let t = (i * dt - ts) / tc;
            if (t > 1) t = 1;
            if (t < 0) t = 0;
            let v = se * (t ** m);
            if (v < 0) v = 0;
            if (v > se) v = se;
            if (v < PUMP_MIN_SPEED) v = PUMP_MIN_SPEED;
            out[i] = v;
        }
    }
    return out as unknown as np.NDArray;
}

export function burstsetting(dt: number, tf: number, ts: number, tc: number, final_burst_coeff: number): np.NDArray {
    const tn = Math.floor(tf / dt);
    const out = makeSeries(tn);

    if (tc !== 0) {
        for (let i = 0; i < tn; i++) {
            let v = (i * dt - ts) / tc;
            if (v > 1) v = 1;
            if (v < 0) v = 0;
            out[i] = v * final_burst_coeff;
        }
    } else {
        for (let i = 0; i < tn; i++) {
            let v = i * dt - ts;
            if (v > 0) v = 1;
            if (v < 0) v = 0;
            out[i] = v * final_burst_coeff;
        }
    }
    return out as unknown as np.NDArray;
}

export function demandpulse(dt: number, tf: number, tc: number, ts: number, tp: number, dp: number): np.NDArray {
    const tn = Math.floor(tf / dt);
    const out = makeSeries(tn);
    const t_change = tp;
    const stay = tc - 2 * tp;

    if (t_change !== 0) {
        for (let i = 0; i < tn; i++) {
            const xi = i * dt;
            let s = 0;
            if (xi <= ts) s = 0;
            if (xi > ts && xi <= ts + t_change) s = (xi - ts) / t_change;
            if (xi > ts + t_change && xi <= ts + t_change + stay) s = 1;
            if (xi > ts + t_change + stay && xi <= ts + tc) s = 1 - (xi - ts - t_change - stay) / t_change;
            if (xi > ts + tc) s = 0;
            out[i] = s * dp;
        }
    } else {
        for (let i = 0; i < tn; i++) {
            const xi = i * dt;
            let s = 0;
            if (xi <= ts) s = 0;
            if (xi > ts && xi <= ts + stay) s = 1;
            if (xi > ts + tc) s = 0;
            out[i] = s * dp;
        }
    }
    return out as unknown as np.NDArray;
}
