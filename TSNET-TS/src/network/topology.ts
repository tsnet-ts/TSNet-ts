/**
 * The tsnet.network.topology figure out the topology, i.e.,
 * upstream and downstream adjacent links for each pipe, and
 * store the information in lists.
 */

import type { TransientModel } from './model.ts';
import type { Node } from '../epanet-bridge.ts';

type LinkType = [string, number | string | Node];

type AnyLink = {
    name: string; link_type: string; start_node: Node; end_node: Node;
    initial_status?: { name: string }; operating?: boolean;
    check_valve?: boolean; initial_flow?: number;
};

/** Reservoirs and EPANET tanks hold a fixed head for every pipe attached to them. */
function isFixedHead(node: Node): boolean {
    return node.transient_node_type === 'Reservoir' || node.transient_node_type === 'Tank';
}

/**
 * A pump that is closed at the start and never switched on passes no flow,
 * so it behaves as a closed valve (the valve code reads its 'Closed' status).
 * Treating it as a running pump would push water through it.
 */
export function isClosedPump(link: AnyLink): boolean {
    return link.link_type === 'Pump' && link.initial_status?.name === 'Closed' && link.operating !== true;
}

/** EPANET leaves ~1e-8 m^3/s through a closed link. */
const CLOSED_FLOW = 1e-6;

/**
 * A pipe that carries no flow for the whole run: closed in the .inp file, or a
 * check-valve pipe whose valve is shut in the steady state. It is taken out of
 * the junction equations and simulated sealed at both ends (see topology and
 * fillClosedPipeResults). Before, it was simulated as an open pipe.
 */
export function isClosedPipe(link: AnyLink): boolean {
    if (link.link_type !== 'Pipe') return false;
    if (link.initial_status?.name === 'Closed') return true;
    return link.check_valve === true && typeof link.initial_flow === 'number' &&
        Math.abs(link.initial_flow) < CLOSED_FLOW;
}

const warnedCv = new WeakSet<object>();

/**
 * The MOC boundaries put a pump or valve between exactly one pipe on each
 * side (or a reservoir/tank, or a dead end). Anything else used to run on
 * the wrong neighbour and give wrong numbers or NaN, so refuse it clearly.
 */
function checkInlineLinks(wn: TransientModel): void {
    const atNode = new Map<string, AnyLink[]>();
    for (const [, l] of wn.links()) {
        const link = l as unknown as AnyLink;
        for (const node of [link.start_node, link.end_node]) {
            const list = atNode.get(node.name);
            if (list) list.push(link); else atNode.set(node.name, [link]);
        }
    }
    for (const [, l] of wn.links()) {
        const link = l as unknown as AnyLink;
        if (link.link_type === 'Pipe') continue;
        const kind = link.link_type.toLowerCase();
        for (const node of [link.start_node, link.end_node]) {
            if (isFixedHead(node)) continue;
            const others = (atNode.get(node.name) ?? []).filter((o) => o !== link);
            const nonPipe = others.find((o) => o.link_type !== 'Pipe');
            if (others.length > 1 || nonPipe) {
                const names = others.map((o) => `${o.link_type.toLowerCase()} ${o.name}`).join(', ');
                throw new Error(
                    `Node ${node.name} connects ${kind} ${link.name} to ${names}. ` +
                    `A ${kind} must sit between one pipe on each side (or a reservoir/tank). ` +
                    `Add a short pipe between ${kind} ${link.name} and node ${node.name}.`);
            }
        }
    }
}

export function topology(wn: TransientModel): [
    (number[] | string[])[],
    (number[] | string[])[],
    LinkType[],
    LinkType[]
] {
    /**
     * Figure out the topology of the network
     *
     * Parameters
     * ----------
     * wn : TransientModel
     *     .inp file used for EPAnet simulation
     *
     * Returns
     * -------
     * links1 : list
     *     The id of adjacent pipe on the start node.
     *     The sign represents the direction of the pipe.
     *     + : flowing into the junction
     *     - : flowing out from the junction
     * links2 : list
     *     The id of adjacent pipe on the end node.
     *     The sign represents the direction of the pipe.
     *     + : flowing into the junction
     *     - : flowing out from the junction
     * utype : list
     *     The type of the upstream adjacent links.
     *     If the link is not pipe, the name of that link
     *     will also be included.
     *     If there is no upstream link, the type of the start node
     *     will be recorded.
     * dtype : list
     *     The type of the downstream adjacent links.
     *     If the link is not pipe, the name of that link
     *     will also be included.
     *     If there is no downstream link, the type of the end node
     *     will be recorded.
     */
    checkInlineLinks(wn);
    const npipe = wn.num_pipes;
    const length = wn.query_link_attribute('length');
    const G = wn.get_graph({ link_weight: length });

    // add 'id' attribute to networkx links (the model's link ids, which put
    // pipes first; see TransientModel._postInit)
    for (const [ln, link] of wn.links()) {
        G.edges[link.start_node.name][link.end_node.name][ln]['id'] = link.id;
    }

    // allocate the parameters
    const links1: (number[] | string[])[] = Array(wn.num_links).fill(0);
    const links2: (number[] | string[])[] = Array(wn.num_links).fill(0);
    const utype: LinkType[] = Array(npipe).fill(null).map(() => ['Pipe', 0]);
    const dtype: LinkType[] = Array(npipe).fill(null).map(() => ['Pipe', 0]);

    // Adjcant pipes for each pipe IN:+; OUT:-
    for (const [, link] of wn.links()) {
        const pn = link.id;
        const startPred: number[] = [];
        for (const [, attr] of Object.entries(G.pred[link.start_node.name])) {
            for (const [, p] of Object.entries(attr)) {
                if (p['id'] !== pn) {
                    startPred.push(p['id'] as number);
                }
            }
        }
        links1[pn - 1] = startPred;

        for (const [, attr] of Object.entries(G.succ[link.start_node.name])) {
            for (const [, p] of Object.entries(attr)) {
                if (p['id'] !== pn) {
                    (links1[pn - 1] as number[]).push(-1 * (p['id'] as number));
                }
            }
        }

        // right (end) adjcant pipes
        const endPred: number[] = [];
        for (const [, attr] of Object.entries(G.pred[link.end_node.name])) {
            for (const [, p] of Object.entries(attr)) {
                if (p['id'] !== pn) {
                    endPred.push(p['id'] as number);
                }
            }
        }
        links2[pn - 1] = endPred;

        for (const [, attr] of Object.entries(G.succ[link.end_node.name])) {
            for (const [, p] of Object.entries(attr)) {
                if (p['id'] !== pn) {
                    (links2[pn - 1] as number[]).push(-1 * (p['id'] as number));
                }
            }
        }
    }

    const linkById: AnyLink[] = [];
    for (const [, l] of wn.links()) linkById[l.id - 1] = l as unknown as AnyLink;

    // Closed pipes pass no flow: drop them from every neighbour list, so the
    // junctions they touch are solved without them.
    const closedIds = new Set<number>();
    for (const [, pipe] of wn.pipes()) {
        const link = pipe as unknown as AnyLink;
        if (isClosedPipe(link)) closedIds.add(pipe.id);
        else if (link.check_valve === true && !warnedCv.has(pipe)) {
            warnedCv.add(pipe);
            console.warn(`Pipe ${pipe.name} has a check valve. TSNet-TS simulates it as an open pipe, ` +
                `so reverse flow through it is not stopped during the transient.`);
        }
    }
    if (closedIds.size) {
        const keep = (xs: number[] | string[]) =>
            (xs as unknown[]).filter((x) => typeof x !== 'number' || !closedIds.has(Math.abs(x))) as number[];
        for (let k = 0; k < links1.length; k++) {
            if (Array.isArray(links1[k])) links1[k] = keep(links1[k]);
            if (Array.isArray(links2[k])) links2[k] = keep(links2[k]);
        }
    }
    const linkKind = (l: unknown): string => {
        const link = l as AnyLink;
        return isClosedPump(link) ? 'Valve' : link.link_type;
    };
    // A pump/valve between a pipe and a reservoir/tank is a boundary ('End'):
    // its far side is a fixed head, not more pipes.
    const farEndFixed = (idx: number): boolean => {
        const link = linkById[idx];
        return !!link && (isFixedHead(link.start_node) || isFixedHead(link.end_node));
    };

    // figure out downstream type and upstream type
    for (const [, pipe] of wn.pipes()) {
        const pn = pipe.id - 1;
        if (closedIds.has(pipe.id)) {
            // Sealed at both ends: no neighbours, zero velocity at each end.
            links1[pn] = [];
            links2[pn] = [];
            utype[pn] = ['Closed', pipe.start_node];
            dtype[pn] = ['Closed', pipe.end_node];
            continue;
        }
        // A reservoir/tank end is a fixed-head boundary, whatever else is
        // attached there. Without this, a reservoir with two or more pipes was
        // solved as a junction with the reservoir's demand coefficient: NaN.
        if (isFixedHead(pipe.start_node)) links1[pn] = [];
        if (isFixedHead(pipe.end_node)) links2[pn] = [];
        if ((links1[pn] as number[])?.length) {
            if (Math.max(...(links1[pn] as number[]).map(Math.abs)) > npipe) {
                utype[pn] = [...(function () {
                    for (const [, l] of wn.links()) {
                        if (l.id === Math.abs((links1[pn] as number[])[0])) {
                            return [linkKind(l), l.name] as LinkType;
                        }
                    }
                    return ['Pipe', 0] as LinkType;
                })()];

                const valveIdx1 = Math.abs((links1[pn] as number[])[0]) - 1;
                if (!farEndFixed(valveIdx1) &&
                    (links1[valveIdx1] as number[])?.length &&
                    (links2[valveIdx1] as number[])?.length) {
                    const candidates = [
                        links1[valveIdx1],
                        links2[valveIdx1]
                    ].filter(arr => Math.abs((arr as number[])[0]) - 1 !== pn);
                    links1[pn] = candidates[0];
                } else {
                    links1[pn] = ['End'];
                }
            }
        } else {
            utype[pn] = [wn.get_node(pipe.start_node.name).transient_node_type,
                         pipe.start_node];
        }

        if ((links2[pn] as number[])?.length) {
            if (Math.max(...(links2[pn] as number[]).map(Math.abs)) > npipe) {
                dtype[pn] = [...(function () {
                    for (const [, l] of wn.links()) {
                        if (l.id === Math.abs((links2[pn] as number[])[0])) {
                            return [linkKind(l), l.name] as LinkType;
                        }
                    }
                    return ['Pipe', 0] as LinkType;
                })()];

                const valveIdx2 = Math.abs((links2[pn] as number[])[0]) - 1;
                if (!farEndFixed(valveIdx2) &&
                    (links1[valveIdx2] as number[])?.length &&
                    (links2[valveIdx2] as number[])?.length) {
                    const candidates = [
                        links1[valveIdx2],
                        links2[valveIdx2]
                    ].filter(arr => Math.abs((arr as number[])[0]) - 1 !== pn);
                    links2[pn] = candidates[0];
                } else {
                    links2[pn] = ['End'];
                }
            }
        } else {
            dtype[pn] = [wn.get_node(pipe.end_node.name).transient_node_type,
                         pipe.end_node];
        }

        // Pump boundaries the MOC code can solve: a source pump feeding the
        // start of a pipe. Others were left at zero head and velocity.
        if (utype[pn][0] === 'Pump' && (links1[pn] as string[])[0] === 'End') {
            const pump = wn.links_map[utype[pn][1] as string] as unknown as AnyLink;
            if (pump.end_node !== pipe.start_node) {
                throw new Error(
                    `Pump ${pump.name} pumps out of pipe ${pipe.name} into a reservoir, tank or dead end. ` +
                    `TSNet-TS only models a pump at a network boundary as a source pump that feeds a pipe. ` +
                    `Add a short pipe on the other side of pump ${pump.name}.`);
            }
        }
        if (dtype[pn][0] === 'Pump' && (links2[pn] as string[])[0] === 'End') {
            const pump = wn.links_map[dtype[pn][1] as string] as unknown as AnyLink;
            throw new Error(
                `Pump ${pump.name} pumps from pipe ${pipe.name} into a reservoir, tank or dead end. ` +
                `TSNet-TS only models a pump at a network boundary as a source pump that feeds a pipe. ` +
                `Add a short pipe between pump ${pump.name} and its downstream node.`);
        }
    }

    return [links1, links2, utype, dtype];
}

/**
 * After a run: a closed pipe carries no flow, and each end reports the head of
 * the node it sits on (taken from an open pipe at that node, or the fixed head
 * of a reservoir/tank). Its own sealed-end MOC values are not meaningful.
 */
export function fillClosedPipeResults(wn: TransientModel): void {
    const pipes = [...wn.pipes()].map(([, p]) => p);
    const closed = pipes.filter((p) => isClosedPipe(p as unknown as AnyLink));
    if (!closed.length) return;
    const nodeHead = (node: Node): number[] | null => {
        for (const p of pipes) {
            if (isClosedPipe(p as unknown as AnyLink)) continue;
            if (p.start_node === node) return p.start_node_head;
            if (p.end_node === node) return p.end_node_head;
        }
        return null;
    };
    for (const pipe of closed) {
        const n = pipe.start_node_head.length;
        for (const [node, out] of [[pipe.start_node, pipe.start_node_head], [pipe.end_node, pipe.end_node_head]] as const) {
            const src = nodeHead(node);
            if (src) for (let i = 0; i < n; i++) out[i] = src[i];
            else if (isFixedHead(node)) out.fill(node.initial_head);
        }
        pipe.start_node_velocity.fill(0);
        pipe.end_node_velocity.fill(0);
        pipe.start_node_flowrate.fill(0);
        pipe.end_node_flowrate.fill(0);
    }
}
