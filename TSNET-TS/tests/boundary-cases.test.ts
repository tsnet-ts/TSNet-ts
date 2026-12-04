import { describe, it, expect, afterEach } from 'vitest';
import {
    TransientModel, Initializer, MOCSimulator, setMocEngine, type MocEngine,
    pumpclosing, pumpopening, demandpulse,
} from '../src/index.ts';
import { digestResults } from '../scripts/moc-cases.ts';

// Small hand-made networks for boundary cases that used to give silent NaN,
// silent zeros, or a running pump that should be closed.

interface Net {
    junctions: [string, number, number][]; // id, elevation (m), demand (L/s)
    reservoirs: [string, number][];        // id, head (m)
    // id, from, to, length (m), diameter (mm), optional status (Open, Closed, CV)
    pipes: ([string, string, string, number, number] | [string, string, string, number, number, string])[];
    pumps?: [string, string, string][];    // id, from, to (curve 1)
    valves?: [string, string, string][];   // id, from, to (TCV)
    status?: [string, string][];
    linksFirst?: boolean;                  // write [PUMPS]/[VALVES] before [PIPES]
}

function inp(n: Net): string {
    const rows = (xs: unknown[][]) => xs.map((x) => ' ' + x.join('\t')).join('\n');
    const pipes = `[PIPES]
${rows(n.pipes.map((p) => [...p.slice(0, 5), 100, 0, p[5] ?? 'Open']))}
`;
    const others = `[PUMPS]
${rows((n.pumps ?? []).map((p) => [...p, 'HEAD 1']))}
[VALVES]
${rows((n.valves ?? []).map((v) => [v[0], v[1], v[2], 300, 'TCV', 1, 0]))}
`;
    return `[TITLE]
[JUNCTIONS]
${rows(n.junctions)}
[RESERVOIRS]
${rows(n.reservoirs)}
${n.linksFirst ? others + pipes : pipes + others}[STATUS]
${rows(n.status ?? [])}
[CURVES]
 1\t0\t40
 1\t50\t30
 1\t100\t5
[TIMES]
 Duration\t0
[OPTIONS]
 Units\tLPS
 Headloss\tH-W
[END]
`;
}

async function run(net: Net, friction = 'steady', setup?: (tm: TransientModel) => void) {
    let tm = await TransientModel.createFromContent(inp(net));
    tm.set_wavespeed(1000);
    tm.set_time(2, null);
    setup?.(tm);
    tm = Initializer(tm, 0, 'DD');
    MOCSimulator(tm, 'no', friction);
    return tm;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const link = (tm: TransientModel, name: string) => (tm.links_map as Record<string, any>)[name];
const maxAbs = (xs: number[]) => xs.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
const maxDrift = (xs: number[]) => xs.reduce((m, x) => Math.max(m, Math.abs(x - xs[0])), 0);

const ENGINES: MocEngine[] = ['flat', 'legacy'];
afterEach(() => setMocEngine('flat'));

describe.each(ENGINES)('boundary cases (%s engine)', (engine) => {
    it('solves a reservoir that feeds several pipes (used to be NaN)', async () => {
        setMocEngine(engine);
        const net: Net = {
            junctions: [['J1', 0, 20], ['J2', 0, 20], ['J3', 0, 10]],
            reservoirs: [['R', 60]],
            pipes: [['P1', 'R', 'J1', 500, 300], ['P2', 'R', 'J2', 800, 300],
                ['P3', 'J1', 'J3', 400, 200], ['P4', 'J2', 'J3', 400, 200]],
        };
        for (const friction of ['steady', 'quasi-steady', 'unsteady']) {
            const tm = await run(net, friction);
            expect(digestResults(tm).nanCount).toBe(0);
            // No event: the network must stay at its steady state.
            for (const p of ['P1', 'P2', 'P3', 'P4']) {
                expect(maxDrift(link(tm, p).start_node_head)).toBeLessThan(0.05);
                expect(maxDrift(link(tm, p).end_node_velocity)).toBeLessThan(0.01);
            }
            expect(maxDrift(link(tm, 'P1').start_node_head)).toBe(0); // the reservoir holds its head
        }
    });

    it('stays finite after a burst next to a multi-pipe reservoir', async () => {
        setMocEngine(engine);
        const tm = await run({
            junctions: [['J1', 0, 20], ['J2', 0, 20]],
            reservoirs: [['R', 60]],
            pipes: [['P1', 'R', 'J1', 500, 300], ['P2', 'R', 'J2', 800, 300], ['P3', 'J1', 'J2', 400, 200]],
        }, 'steady', (m) => m.add_burst('J1', 0.5, 0.2, 0.02));
        expect(digestResults(tm).nanCount).toBe(0);
    });

    it('solves a pipe between two reservoirs (end used to be zero)', async () => {
        setMocEngine(engine);
        const tm = await run({
            junctions: [['J1', 0, 5]],
            reservoirs: [['R1', 60], ['R2', 50]],
            pipes: [['P1', 'R1', 'R2', 1000, 300], ['P2', 'R1', 'J1', 300, 150]],
        });
        expect(digestResults(tm).nanCount).toBe(0);
        const p1 = link(tm, 'P1');
        expect(p1.end_node_head[5]).toBeCloseTo(50, 6);
        expect(Math.abs(p1.end_node_velocity[5])).toBeGreaterThan(0.1);
        expect(maxDrift(p1.end_node_velocity)).toBeLessThan(0.01);
    });

    it('keeps demand finite at a junction with no initial pressure (demand / sqrt(0))', async () => {
        setMocEngine(engine);
        const tm = await run({
            junctions: [['J1', 0, 10], ['HIGH', 70, 5]],
            reservoirs: [['R', 60]],
            pipes: [['P1', 'R', 'J1', 500, 300], ['P2', 'J1', 'HIGH', 300, 200]],
        });
        expect(digestResults(tm).nanCount).toBe(0);
        expect(tm.get_node('HIGH').demand_coeff).toBe(0);
    });

    it('treats a closed pump as closed, not running', async () => {
        setMocEngine(engine);
        const tm = await run({
            junctions: [['J1', 0, 0], ['J2', 0, 0], ['J3', 0, 10]],
            reservoirs: [['R1', 30], ['R2', 40]],
            pipes: [['P1', 'R1', 'J1', 500, 300], ['P2', 'J2', 'J3', 500, 300], ['P3', 'J3', 'R2', 500, 300]],
            pumps: [['PU', 'J1', 'J2']],
            status: [['PU', 'Closed']],
        });
        expect(digestResults(tm).nanCount).toBe(0);
        // EPANET leaves ~1e-7 m/s through a closed link at t=0.
        expect(maxAbs(link(tm, 'P1').end_node_velocity)).toBeLessThan(1e-6);
        expect(maxAbs(link(tm, 'P2').start_node_velocity)).toBeLessThan(1e-6);
        expect(maxDrift(link(tm, 'P3').start_node_head)).toBeLessThan(0.05);
    });

    // Pump between two pipes, R1 (30 m) -> R2 (40 m).
    const pumpNet = (status?: string): Net => ({
        junctions: [['J1', 0, 0], ['J2', 0, 0], ['J3', 0, 0]],
        reservoirs: [['R1', 30], ['R2', 40]],
        pipes: [['P1', 'R1', 'J1', 500, 300], ['P2', 'J2', 'J3', 500, 300], ['P3', 'J3', 'R2', 500, 300]],
        pumps: [['PU', 'J1', 'J2']],
        status: status ? [['PU', status]] : [],
    });

    it('starts up a closed pump without NaN (speed 0 used to break the curve fit)', async () => {
        setMocEngine(engine);
        const tm = await run(pumpNet('Closed'), 'steady', (m) => m.pump_start_up('PU', [0.5, 0.5, 1, 1]));
        expect(digestResults(tm).nanCount).toBe(0);
        const v = link(tm, 'P1').end_node_velocity as number[];
        // Off at the start (the steady state now sees the pump closed) ...
        expect(Math.abs(v[0])).toBeLessThan(1e-6);
        // ... and pumping forward once it has started.
        expect(Math.max(...v)).toBeGreaterThan(0.05);
    });

    it('starts a valve_opening from a closed steady state, even if the .inp has it open', async () => {
        setMocEngine(engine);
        const net: Net = {
            junctions: [['J1', 0, 0], ['J2', 0, 0]],
            reservoirs: [['R1', 60], ['R2', 50]],
            pipes: [['P1', 'R1', 'J1', 500, 300], ['P2', 'J2', 'R2', 500, 300]],
            valves: [['V1', 'J1', 'J2']],
        };
        const tm = await run(net, 'steady', (m) => m.valve_opening('V1', [1, 0.5, 1, 1]));
        expect(digestResults(tm).nanCount).toBe(0);
        const v = link(tm, 'P1').end_node_velocity as number[];
        expect(Math.abs(v[0])).toBeLessThan(1e-6); // used to start at full flow, then drop to 0
        expect(Math.abs(v[1])).toBeLessThan(1e-3);
        expect(Math.max(...v)).toBeGreaterThan(0.05);
    });

    it('runs an .inp with [VALVES] and [PUMPS] before [PIPES] (used to crash)', async () => {
        setMocEngine(engine);
        const net: Net = {
            junctions: [['J1', 0, 0], ['J2', 0, 0]],
            reservoirs: [['R1', 60], ['R2', 50]],
            pipes: [['P1', 'R1', 'J1', 500, 300], ['P2', 'J2', 'R2', 500, 300]],
            valves: [['V1', 'J1', 'J2']],
        };
        const setup = (m: TransientModel) => m.valve_closure('V1', [0.5, 0.2, 0, 1]);
        const a = await run(net, 'steady', setup);
        const b = await run({ ...net, linksFirst: true }, 'steady', setup);
        expect(digestResults(b).nanCount).toBe(0);
        for (const p of ['P1', 'P2']) {
            for (const k of ['start_node_head', 'end_node_head', 'end_node_velocity']) {
                const x = link(a, p)[k] as number[], y = link(b, p)[k] as number[];
                expect(maxAbs(x.map((xi, i) => xi - y[i]))).toBeLessThan(1e-6);
            }
        }
    });

    // Two parallel pipes J1 -> J2; the second one closed (or a shut check valve)
    // must behave as if it were not there. The reference swaps it for an
    // isolated pipe of the same length, so both runs get the same time step.
    const loop = (p3?: [string, string, string, number, number, string]): Net => ({
        junctions: [['J1', 0, 5], ['J2', 0, 20], ...(p3 ? [] : [['J3', 0, 0] as [string, number, number]])],
        reservoirs: [['R', 60], ...(p3 ? [] : [['R2', 60] as [string, number]])],
        pipes: [['P1', 'R', 'J1', 500, 300], ['P2', 'J1', 'J2', 400, 200],
            p3 ?? ['P3', 'R2', 'J3', 300, 200]],
    });
    for (const [label, p3] of [
        ['closed', ['P3', 'J1', 'J2', 300, 200, 'Closed']],
        ['shut check-valve', ['P3', 'J2', 'J1', 300, 200, 'CV']],
    ] as const) {
        it(`leaves a ${label} pipe out of the transient`, async () => {
            setMocEngine(engine);
            const burst = (m: TransientModel) => m.add_burst('J2', 0.5, 0.2, 0.02);
            const without = await run(loop(), 'steady', burst);
            const tm = await run(loop([...p3]), 'steady', burst);
            expect(digestResults(tm).nanCount).toBe(0);
            for (const p of ['P1', 'P2']) {
                const x = link(without, p).end_node_head as number[], y = link(tm, p).end_node_head as number[];
                expect(maxAbs(x.map((xi, i) => xi - y[i]))).toBeLessThan(1e-3);
            }
            const c = link(tm, 'P3');
            expect(maxAbs(c.start_node_velocity)).toBe(0);
            expect(maxAbs(c.end_node_flowrate)).toBe(0);
            // Its ends report the heads of the nodes they sit on.
            const atJ1 = link(tm, 'P2').start_node_head as number[];
            const j1 = (c.start_node.name === 'J1' ? c.start_node_head : c.end_node_head) as number[];
            expect(j1).toEqual(atJ1);
        });
    }

    it('keeps a surge tank head at the start of a dead-end pipe (was overwritten)', async () => {
        setMocEngine(engine);
        const tm = await run({
            junctions: [['J1', 0, 5], ['J2', 0, 10]],
            reservoirs: [['R', 60]],
            pipes: [['P1', 'R', 'J1', 500, 300], ['P2', 'J1', 'J2', 400, 200]],
        }, 'steady', (m) => {
            m.add_surge_tank('J1', [5], 'open');
            m.add_burst('J2', 0.5, 0.2, 0.02);
        });
        expect(digestResults(tm).nanCount).toBe(0);
        // Both pipes at J1 must see the same tank head every step.
        const a = link(tm, 'P1').end_node_head as number[], b = link(tm, 'P2').start_node_head as number[];
        expect(maxAbs(a.map((x, i) => x - b[i]))).toBeLessThan(1e-9);
    });
});

describe('model setup', () => {
    it('uses sin(atan(dz / L)) for the pipe slope', async () => {
        const tm = await TransientModel.createFromContent(inp({
            junctions: [['J1', 0, 5]], reservoirs: [['R', 60]], pipes: [['P1', 'R', 'J1', 500, 300]],
        }));
        // R sits at elevation 60, J1 at 0: dz = -60 over 500 m.
        expect(link(tm, 'P1').theta).toBeCloseTo(Math.sin(Math.atan(-60 / 500)), 12);
    });

    it('fits the same pump curve when Initializer runs twice', async () => {
        const tm = await TransientModel.createFromContent(inp({
            junctions: [['J1', 0, 0], ['J2', 0, 0], ['J3', 0, 0]],
            reservoirs: [['R1', 30], ['R2', 40]],
            pipes: [['P1', 'R1', 'J1', 500, 300], ['P2', 'J2', 'J3', 500, 300], ['P3', 'J3', 'R2', 500, 300]],
            pumps: [['PU', 'J1', 'J2']],
        }));
        tm.set_wavespeed(1000);
        tm.set_time(2, null);
        Initializer(tm, 0, 'DD');
        const first = [...link(tm, 'PU').curve_coef];
        Initializer(tm, 0, 'DD');
        expect(link(tm, 'PU').curve_coef).toEqual(first);
    });
});

describe('control curves', () => {
    const values = (a: unknown) => (a as { tolist(): number[] }).tolist();

    it('pump shut-off stays off after the closing time, for any exponent', () => {
        for (const m of [1, 1.5, 2, 3]) {
            const s = values(pumpclosing(0.1, 5, [2, 1, 0, m]));
            expect(s.every(Number.isFinite)).toBe(true);
            for (let i = 1; i < s.length; i++) expect(s[i]).toBeLessThanOrEqual(s[i - 1]);
            expect(s[s.length - 1]).toBe(0.0001);
        }
    });

    it('abrupt pump shut-off has no NaN at the start time', () => {
        const s = values(pumpclosing(0.1, 2, [0, 1, 0, 1]));
        expect(s.every(Number.isFinite)).toBe(true);
        expect(s[5]).toBe(1);
        expect(s[15]).toBe(0.0001);
    });

    it('pump start-up never goes below the minimum speed', () => {
        const s = values(pumpopening(0.1, 2, [0.5, 1, 1, 1]));
        expect(Math.min(...s)).toBe(0.0001);
        expect(s[s.length - 1]).toBe(1);
    });

    it('demand pulse lines up with the time steps', () => {
        // dt 0.1 s: total 2 s from t = 1 s, 0.5 s ramps, so 1.5..2.5 s at the peak.
        const s = values(demandpulse(0.1, 10, 2, 1, 0.5, 1));
        expect(s[10]).toBe(0);
        expect(s[15]).toBeCloseTo(1, 12);
        expect(s[25]).toBeCloseTo(1, 12);
        expect(s[30]).toBeCloseTo(0, 12);
    });
});

describe('unsupported layouts fail with a clear message', () => {
    it('refuses a pump that discharges straight into a reservoir', async () => {
        await expect(run({
            junctions: [['J1', 0, 0]],
            reservoirs: [['R1', 30], ['R2', 40]],
            pipes: [['P1', 'R1', 'J1', 500, 300]],
            pumps: [['PU', 'J1', 'R2']],
        })).rejects.toThrow(/Pump PU pumps from pipe P1 into a reservoir/);
    });

    it('refuses a valve at a node with other pipes', async () => {
        await expect(run({
            junctions: [['J1', 0, 0], ['J2', 0, 5], ['J3', 0, 5]],
            reservoirs: [['R', 60]],
            pipes: [['P1', 'R', 'J1', 500, 300], ['P2', 'J1', 'J3', 300, 200], ['P3', 'J2', 'J3', 300, 200]],
            valves: [['V1', 'J1', 'J2']],
        })).rejects.toThrow(/Node J1 connects valve V1 to pipe P1, pipe P2/);
    });
});
