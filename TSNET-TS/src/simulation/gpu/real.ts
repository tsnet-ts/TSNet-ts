/**
 * WGSL number helpers for the GPU MOC kernels.
 *
 * The kernels are written once against a type `R` and a small set of
 * functions (ad, sb, ml, dv, ...). This file supplies two versions:
 *
 *  - 'f32':  R is a plain f32; the helpers are the operators.
 *  - 'df64': R is vec2<f32> (hi, lo), an unevaluated sum giving ~48 bits of
 *            mantissa (Dekker / Knuth error-free transforms, no fma needed).
 *
 * Host side: `toR` / `fromR` convert between Float64Array and the buffer layout.
 */

export type Precision = 'f32' | 'df64';

/** Number of f32 words per R value. */
export function rWords(p: Precision): number {
    return p === 'df64' ? 2 : 1;
}

const F32 = /* wgsl */ `
alias R = f32;
var<private> DF_ONE: f32 = 1.0;
fn cf(x: f32) -> R { return x; }
fn tf(x: R) -> f32 { return x; }
fn ad(a: R, b: R) -> R { return a + b; }
fn sb(a: R, b: R) -> R { return a - b; }
fn ml(a: R, b: R) -> R { return a * b; }
fn dv(a: R, b: R) -> R { return a / b; }
fn ng(a: R) -> R { return -a; }
fn ab(a: R) -> R { return abs(a); }
fn sq(a: R) -> R { return sqrt(a); }
fn lt(a: R, b: R) -> bool { return a < b; }
fn le(a: R, b: R) -> bool { return a <= b; }
fn gt(a: R, b: R) -> bool { return a > b; }
fn ge(a: R, b: R) -> bool { return a >= b; }
fn mx(a: R, b: R) -> R { return max(a, b); }
fn sgn(a: R) -> R { return sign(a); }
fn lg(a: R) -> R { return log(a); }
fn ex(a: R) -> R { return exp(a); }
fn pw(a: R, b: R) -> R { return pow(a, b); }
fn lg10(a: R) -> R { return log2(a) * 0.30102999566398120; }
// Newton stop test: CPU uses |step| < 1e-10, below f32 resolution, so relative here.
fn newtonDone(dq: R, x: R) -> bool { return abs(dq) < 1.0e-6 * max(abs(x), 1.0e-9); }
`;

// Error-free transforms only work if the compiler keeps every rounding step.
// Some (e.g. Mesa lavapipe) simplify s - (s - a) to a, even through a multiply
// by an unknown 1.0. opq() passes each step through an integer xor with a zero
// the compiler cannot see (derived from DF_ONE, a 1.0 read from a buffer at
// kernel start); no float simplification can look through that.
const DF64 = /* wgsl */ `
alias R = vec2<f32>;
var<private> DF_ONE: f32 = 1.0;
fn opq(x: f32) -> f32 { return bitcast<f32>(bitcast<u32>(x) ^ (bitcast<u32>(DF_ONE) ^ 0x3f800000u)); }
fn cf(x: f32) -> R { return vec2<f32>(x, 0.0); }
fn tf(x: R) -> f32 { return x.x + x.y; }

fn quickTwoSum(a: f32, b: f32) -> vec2<f32> {
    let s = opq(a + b);
    let e = b - opq(s - a);
    return vec2<f32>(s, e);
}
fn twoSum(a: f32, b: f32) -> vec2<f32> {
    let s = opq(a + b);
    let v = opq(s - a);
    let e = opq(a - opq(s - v)) + opq(b - v);
    return vec2<f32>(s, e);
}
fn split(a: f32) -> vec2<f32> {
    let t = opq(4097.0 * a);
    let d = opq(t - a);
    let hi = opq(t - d);
    return vec2<f32>(hi, a - hi);
}
fn twoProd(a: f32, b: f32) -> vec2<f32> {
    let p = opq(a * b);
    let as_ = split(a);
    let bs = split(b);
    let t1 = opq(as_.x * bs.x - p);
    let t2 = opq(t1 + as_.x * bs.y);
    let t3 = opq(t2 + as_.y * bs.x);
    let err = t3 + as_.y * bs.y;
    return vec2<f32>(p, err);
}
fn ad(a: R, b: R) -> R {
    var s = twoSum(a.x, b.x);
    let t = twoSum(a.y, b.y);
    s.y = s.y + t.x;
    s = quickTwoSum(s.x, s.y);
    s.y = s.y + t.y;
    return quickTwoSum(s.x, s.y);
}
fn ng(a: R) -> R { return -a; }
fn sb(a: R, b: R) -> R { return ad(a, -b); }
fn ml(a: R, b: R) -> R {
    var p = twoProd(a.x, b.x);
    p.y = p.y + (a.x * b.y + a.y * b.x);
    return quickTwoSum(p.x, p.y);
}
fn mlf(a: R, b: f32) -> R {
    var p = twoProd(a.x, b);
    p.y = p.y + a.y * b;
    return quickTwoSum(p.x, p.y);
}
fn dv(a: R, b: R) -> R {
    let q1 = opq(a.x / b.x);
    var r = sb(a, mlf(b, q1));
    let q2 = opq(r.x / b.x);
    r = sb(r, mlf(b, q2));
    let q3 = r.x / b.x;
    let q = quickTwoSum(q1, q2);
    return ad(q, vec2<f32>(q3, 0.0));
}
fn sq(a: R) -> R {
    if (a.x <= 0.0) { return vec2<f32>(sqrt(max(a.x, 0.0)), 0.0); }
    let x = inverseSqrt(a.x);
    let y = opq(a.x * x);
    let yy = twoProd(y, y);
    let d = sb(a, quickTwoSum(yy.x, yy.y));
    let corr = d.x * (x * 0.5);
    return quickTwoSum(y, corr);
}
fn ab(a: R) -> R { if (a.x < 0.0 || (a.x == 0.0 && a.y < 0.0)) { return -a; } return a; }
fn lt(a: R, b: R) -> bool { return a.x < b.x || (a.x == b.x && a.y < b.y); }
fn le(a: R, b: R) -> bool { return a.x < b.x || (a.x == b.x && a.y <= b.y); }
fn gt(a: R, b: R) -> bool { return lt(b, a); }
fn ge(a: R, b: R) -> bool { return le(b, a); }
fn mx(a: R, b: R) -> R { if (lt(a, b)) { return b; } return a; }
fn sgn(a: R) -> R { if (gt(a, cf(0.0))) { return cf(1.0); } if (lt(a, cf(0.0))) { return cf(-1.0); } return cf(0.0); }

// exp: x = k*ln2 + r, e^r = (e^(r/32))^32 with a degree-9 Taylor series.
fn ex(x: R) -> R {
    let k = round(x.x * 1.4426950408889634);
    let r = sb(x, mlf(K_LN2, k));
    let s = vec2<f32>(r.x * 0.03125, r.y * 0.03125);
    var p = K_INVF9;
${[8, 7, 6, 5, 4, 3, 2, 1].map((n) => `    p = ad(ml(p, s), K_INVF${n});`).join('\n')}
    p = ad(ml(p, s), cf(1.0));
    for (var i = 0; i < 5; i++) { p = ml(p, p); }
    let ki = i32(k);
    return vec2<f32>(ldexp(p.x, ki), ldexp(p.y, ki));
}
// log: one Newton step on exp from the f32 log, y = y0 + a*e^-y0 - 1.
fn lg(a: R) -> R {
    let y0 = cf(log(a.x));
    return sb(ad(y0, ml(a, ex(ng(y0)))), cf(1.0));
}
fn pw(a: R, b: R) -> R { return ex(ml(b, lg(a))); }
fn lg10(a: R) -> R { return ml(lg(a), K_INV_LN10); }
fn newtonDone(dq: R, x: R) -> bool { return lt(ab(dq), K_NEWTON_TOL); }
`;

/** WGSL value of R for a float64 constant, bit-exact (no decimal parsing). */
export function rLit(x: number, p: Precision): string {
    const bits = (v: number) => {
        const u = new Uint32Array(new Float32Array([v]).buffer)[0];
        return `bitcast<f32>(0x${u.toString(16).padStart(8, '0')}u)`;
    };
    const hi = Math.fround(x);
    if (p === 'f32') return bits(hi);
    return `vec2<f32>(${bits(hi)}, ${bits(Math.fround(x - hi))})`;
}

/** `const NAME: R = ...;` lines for named float64 constants. */
export function wgslConsts(p: Precision, consts: Record<string, number>): string {
    return Object.entries(consts).map(([k, v]) => `const ${k}: R = ${rLit(v, p)};`).join('\n') + '\n';
}

function df64Tables(): string {
    const consts: Record<string, number> = { K_LN2: Math.LN2, K_INV_LN10: 1 / Math.LN10, K_NEWTON_TOL: 1e-10 };
    let f = 1;
    for (let n = 1; n <= 9; n++) { f *= n; consts[`K_INVF${n}`] = 1 / f; }
    return wgslConsts('df64', consts);
}

export function wgslReal(p: Precision): string {
    return p === 'df64' ? df64Tables() + DF64 : F32;
}

/** Float64 values to the GPU layout for R. */
export function toR(src: ArrayLike<number>, p: Precision): Float32Array {
    if (p === 'f32') return Float32Array.from(src, (x) => Math.fround(x));
    const out = new Float32Array(src.length * 2);
    for (let i = 0; i < src.length; i++) {
        const x = src[i];
        const hi = Math.fround(x);
        out[2 * i] = hi;
        out[2 * i + 1] = Math.fround(x - hi);
    }
    return out;
}

/** Read R value i from a GPU buffer view. */
export function readR(view: Float32Array, i: number, p: Precision): number {
    return p === 'f32' ? view[i] : view[2 * i] + view[2 * i + 1];
}
