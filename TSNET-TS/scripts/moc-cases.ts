/**
 * The web app's example scenarios, as engine runs. Shared by the MOC benchmark,
 * the profiler and the parity tests so all three exercise the same physics:
 * leak (US Style), valve closure, demand pulse, pump trip with unsteady friction,
 * burst, and open/closed surge tanks.
 */
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TransientModel, Initializer } from '../src/index.ts';

export type Friction = 'steady' | 'quasi-steady' | 'unsteady';

type CaseEvent =
    | { type: 'valve-closure'; name: string; tc: number; ts: number; se: number; m: number }
    | { type: 'pump-shutdown'; name: string; tc: number; ts: number; se: number; m: number }
    | { type: 'burst'; name: string; ts: number; tc: number; coeff: number }
    | { type: 'leak'; name: string; coeff: number }
    | { type: 'demand-pulse'; name: string; tc: number; ts: number; tp: number; dp: number }
    | { type: 'surge-tank'; name: string; tankType: 'open' | 'closed'; shape: number[] };

export interface MocCase {
    id: string;
    file: string;
    wavespeed: number;
    period: number;
    dt: number | null;
    friction: Friction;
    demandModel: 'DD' | 'PDD';
    events: CaseEvent[];
    /** Large enough that threads should pay off. */
    large?: boolean;
}

export const CASES: MocCase[] = [
    {
        id: 'us-style-leak', file: 'us-style.inp', wavespeed: 1200, period: 20, dt: null,
        friction: 'steady', demandModel: 'PDD', large: true,
        events: [{ type: 'leak', name: 'J124', coeff: 0.01 }],
    },
    {
        id: 'tnet0-valve-closure', file: 'Tnet0.inp', wavespeed: 1200, period: 25, dt: 0.01,
        friction: 'steady', demandModel: 'DD',
        events: [{ type: 'valve-closure', name: '3', tc: 0, ts: 0, se: 0, m: 1 }],
    },
    {
        id: 'tnet1-demand-pulse', file: 'Tnet1.inp', wavespeed: 1200, period: 20, dt: 0.1,
        friction: 'steady', demandModel: 'DD',
        events: [{ type: 'demand-pulse', name: 'N2', tc: 1, ts: 1, tp: 0.2, dp: 1 }],
    },
    {
        id: 'tnet2-pump-shutdown', file: 'Tnet2.inp', wavespeed: 1200, period: 10, dt: null,
        friction: 'unsteady', demandModel: 'DD', large: true,
        events: [{ type: 'pump-shutdown', name: 'PUMP2', tc: 1, ts: 0, se: 0, m: 1 }],
    },
    {
        id: 'tnet3-burst', file: 'Tnet3.inp', wavespeed: 1200, period: 20, dt: null,
        friction: 'steady', demandModel: 'PDD', large: true,
        events: [{ type: 'burst', name: 'JUNCTION-20', ts: 1, tc: 1, coeff: 0.01 }],
    },
    {
        id: 'tnet0-surge-tank', file: 'Tnet0.inp', wavespeed: 1200, period: 60, dt: 0.1,
        friction: 'steady', demandModel: 'DD',
        events: [
            { type: 'valve-closure', name: '3', tc: 0, ts: 2, se: 0, m: 1 },
            { type: 'surge-tank', name: '2', tankType: 'open', shape: [100] },
        ],
    },
    {
        id: 'tnet3-burst-closed-tank', file: 'Tnet3.inp', wavespeed: 1200, period: 20, dt: null,
        friction: 'steady', demandModel: 'PDD', large: true,
        events: [
            { type: 'burst', name: 'JUNCTION-73', ts: 1, tc: 1, coeff: 0.01 },
            { type: 'surge-tank', name: 'JUNCTION-89', tankType: 'closed', shape: [10, 10, 5] },
        ],
    },
];

const NETWORKS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../examples/networks');

export function caseById(id: string): MocCase {
    const c = CASES.find((x) => x.id === id);
    if (!c) throw new Error(`Unknown case ${id}. Known: ${CASES.map((x) => x.id).join(', ')}`);
    return c;
}

/** Build the model up to the steady state, ready for the MOC loop. */
export async function prepareCase(c: MocCase, friction: Friction = c.friction): Promise<{ tm: TransientModel; friction: Friction }> {
    let tm = await TransientModel.create(path.join(NETWORKS, c.file));
    tm.set_wavespeed(c.wavespeed);
    tm.set_time(c.period, c.dt);
    for (const e of c.events) {
        switch (e.type) {
            case 'valve-closure': tm.valve_closure(e.name, [e.tc, e.ts, e.se, e.m]); break;
            case 'pump-shutdown': tm.pump_shut_off(e.name, [e.tc, e.ts, e.se, e.m]); break;
            case 'burst': tm.add_burst(e.name, e.ts, e.tc, e.coeff); break;
            case 'leak': tm.add_leak(e.name, e.coeff); break;
            case 'demand-pulse': tm.add_demand_pulse(e.name, [e.tc, e.ts, e.tp, e.dp]); break;
            // add_surge_tank appends to the array it gets; pass a copy so runs don't share state.
            case 'surge-tank': tm.add_surge_tank(e.name, [...e.shape], e.tankType); break;
        }
    }
    tm = Initializer(tm, 0, c.demandModel);
    return { tm, friction };
}

/**
 * Bit-exact fingerprint of every MOC output series: timestamps, node head,
 * demand/emitter discharge, tank level/flow, and pipe end head/velocity/flow.
 * Any change in any value, even the last bit of one sample, changes the digest.
 */
export function digestResults(tm: TransientModel): { digest: string; samples: number; checksum: number; nanCount: number } {
    const hash = createHash('sha256');
    let samples = 0;
    let checksum = 0;
    let nanCount = 0;
    const add = (label: string, arr: ArrayLike<number> | undefined | null) => {
        hash.update(label);
        if (!arr) { hash.update('∅'); return; }
        const f = Float64Array.from(arr as ArrayLike<number>);
        // NaN can carry different bit payloads run to run; hash one canonical NaN.
        let nan = 0;
        for (let i = 0; i < f.length; i++) if (f[i] !== f[i]) { f[i] = 0; nan++; hash.update(`nan@${i};`); }
        hash.update(new Uint8Array(f.buffer));
        samples += f.length;
        nanCount += nan;
        for (let i = 0; i < f.length; i += 97) checksum += f[i];
    };
    add('t', tm.simulation_timestamps);
    for (const [name, n] of tm.nodes()) {
        add(`n:${name}:head`, n._head as number[]);
        add(`n:${name}:demand`, n.demand_discharge as number[]);
        add(`n:${name}:emitter`, n.emitter_discharge as number[]);
        add(`n:${name}:level`, n.water_level_timeseries as number[]);
        add(`n:${name}:tankflow`, n.tank_flow_timeseries as number[]);
    }
    for (const [name, p] of tm.pipes()) {
        add(`p:${name}:sh`, p.start_node_head);
        add(`p:${name}:eh`, p.end_node_head);
        add(`p:${name}:sv`, p.start_node_velocity);
        add(`p:${name}:ev`, p.end_node_velocity);
        add(`p:${name}:sq`, p.start_node_flowrate);
        add(`p:${name}:eq`, p.end_node_flowrate);
    }
    return { digest: hash.digest('hex'), samples, checksum, nanCount };
}
