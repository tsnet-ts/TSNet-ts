import { useEffect, useMemo, useRef } from 'react';
import { Marker, Tooltip, useMap } from 'react-leaflet';
import L from 'leaflet';
import { useNetworkStore } from '@/store';
import { useUIStore } from '@/store';
import { useAnimationStore } from '@/store';
import { useSimulationStore } from '@/store';
import { ELEMENT_COLORS, getIconSvgString } from '@/components/icons/network-elements';
import { buildColorIndexMap, computeColorRange, COLOR_PALETTE } from '@/lib/color-scale';
import type { NetworkNode, NetworkLink, TransientEvent } from '@/types';

type ElementType = NetworkNode['type'] | NetworkLink['type'];
type LinkWithPositions = NetworkLink & { positions: [number, number][] };

const LINK_EVENT_TYPES = new Set(['valve-closure', 'valve-opening', 'pump-shutdown', 'pump-startup']);

function createElementIcon(type: ElementType, isSelected: boolean, greyed = false) {
  const size = isSelected ? 20 : 16;
  const html = greyed
    ? `<div style="filter:grayscale(1) opacity(0.4)">${getIconSvgString(type, size, isSelected)}</div>`
    : getIconSvgString(type, size, isSelected);
  const h = type === 'tank' ? Math.round(size * 0.6) : size;
  return L.divIcon({
    className: '',
    iconSize: [size, h],
    iconAnchor: [size / 2, h / 2],
    html,
  });
}

function createEventLabelIcon(label: string) {
  const html = `<div style="white-space:nowrap;font-size:10px;font-weight:500;color:#c2410c;text-shadow:0 0 3px #fff, 0 0 3px #fff, 0 0 3px #fff;">${label}</div>`;
  return L.divIcon({
    className: '',
    iconSize: [0, 0],
    iconAnchor: [-14, -4],
    html,
  });
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/**
 * Compute the geometric midpoint along a polyline.
 */
function computeMidpoint(positions: [number, number][]): [number, number] {
  if (positions.length === 1) return positions[0];
  if (positions.length === 2) {
    return [
      (positions[0][0] + positions[1][0]) / 2,
      (positions[0][1] + positions[1][1]) / 2,
    ];
  }
  // Walk segments and find the point at half the total length
  let totalLen = 0;
  const segLens: number[] = [];
  for (let i = 1; i < positions.length; i++) {
    const dx = positions[i][1] - positions[i - 1][1];
    const dy = positions[i][0] - positions[i - 1][0];
    const len = Math.hypot(dx, dy);
    segLens.push(len);
    totalLen += len;
  }
  const halfLen = totalLen / 2;
  let accum = 0;
  for (let i = 0; i < segLens.length; i++) {
    if (accum + segLens[i] >= halfLen) {
      const t = (halfLen - accum) / segLens[i];
      return [
        positions[i][0] + t * (positions[i + 1][0] - positions[i][0]),
        positions[i][1] + t * (positions[i + 1][1] - positions[i][1]),
      ];
    }
    accum += segLens[i];
  }
  return positions[positions.length - 1];
}

/** Element IDs that have transient events, split by node vs link, with a display label. */
function eventLabelMaps(events: TransientEvent[]) {
  const nodeMap = new Map<string, string>();
  const linkMap = new Map<string, string>();
  for (const evt of events) {
    const label = evt.type.split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
    if (LINK_EVENT_TYPES.has(evt.type)) {
      linkMap.set(evt.elementId, label);
    } else {
      nodeMap.set(evt.elementId, label);
    }
  }
  return { nodeEventLabels: nodeMap, linkEventLabels: linkMap };
}

function useLinksWithPositions(): LinkWithPositions[] {
  const network = useNetworkStore((s) => s.network);
  return useMemo(() => {
    if (!network) return [];
    const out: LinkWithPositions[] = [];
    for (const link of network.links.values()) {
      const startNode = network.nodes.get(link.startNodeId);
      const endNode = network.nodes.get(link.endNodeId);
      if (!startNode || !endNode) continue;
      // Build polyline: [lat, lng] positions (y=lat, x=lng after transform)
      const positions: [number, number][] = [[startNode.coordinates.y, startNode.coordinates.x]];
      if (link.vertices) {
        for (const v of link.vertices) positions.push([v.y, v.x]);
      }
      positions.push([endNode.coordinates.y, endNode.coordinates.x]);
      out.push({ ...link, positions });
    }
    return out;
  }, [network]);
}

function pickElement(id: string, type: ElementType) {
  const ui = useUIStore.getState();
  ui.selectElement(id, type);
  ui.addPlottedElement({ id, type });
}

/** "No animation colour" marker in the per-layer colour cache. */
const UNSET = -1;

interface LinkEntry {
  link: LinkWithPositions;
  layer: L.Polyline;
  lastColor: number;
}

interface JunctionEntry {
  node: NetworkNode;
  layer: L.CircleMarker;
  lastColor: number;
}

/**
 * Pipes and junctions, drawn on one shared canvas with plain Leaflet layers.
 *
 * Large networks have tens of thousands of these, so they are not React
 * components: the layers are built once per network, selection restyles only
 * the old and new element, and animation frames restyle only elements whose
 * colour changed, without re-rendering React.
 */
function NetworkCanvas({ links }: { links: LinkWithPositions[] }) {
  const map = useMap();
  const network = useNetworkStore((s) => s.network);
  const selectedElementId = useUIStore((s) => s.selectedElementId);
  const selectedElementType = useUIStore((s) => s.selectedElementType);
  const events = useSimulationStore((s) => s.events);
  const results = useSimulationStore((s) => s.results);
  const animationActive = useAnimationStore((s) => s.animationActive);
  const animationMetric = useAnimationStore((s) => s.animationMetric);

  const linkEntries = useRef(new Map<string, LinkEntry>());
  const junctionEntries = useRef(new Map<string, JunctionEntry>());
  // Current drawing state, read by the style helpers below.
  const state = useRef({
    selectedId: null as string | null,
    selectedType: null as string | null,
    nodeEventLabels: new Map<string, string>(),
    animating: false,
    colors: null as Map<string, Uint8Array> | null,
    index: 0,
  });

  // Style helpers. They read `state`, so they never go stale and are created once.
  const helpers = useMemo(() => {
    const isSelected = (id: string, type: string) => {
      const s = state.current;
      return !s.animating && s.selectedId === id && s.selectedType === type;
    };
    const colorIndex = (id: string): number | null => {
      const s = state.current;
      if (!s.animating || !s.colors) return null;
      const arr = s.colors.get(id);
      return arr ? (arr[s.index] ?? null) : null;
    };

    const styleLink = (entry: LinkEntry, force: boolean) => {
      const { link, layer } = entry;
      const ci = colorIndex(link.id);
      if (!force && (ci ?? UNSET) === entry.lastColor) return;
      entry.lastColor = ci ?? UNSET;
      const selected = isSelected(link.id, link.type);
      // Grey out valve/pump lines during animation (no sim data for them)
      const greyed = state.current.animating && link.type !== 'pipe' && ci === null;
      layer.setStyle({
        color: greyed ? '#9ca3af' : (ci !== null ? COLOR_PALETTE[ci] : (selected ? '#2563eb' : ELEMENT_COLORS[link.type].fill)),
        weight: selected ? 4 : (link.type === 'pipe' ? 2 : 3),
        opacity: greyed ? 0.4 : 0.8,
      });
    };

    const styleJunction = (entry: JunctionEntry, force: boolean) => {
      const { node, layer } = entry;
      const ci = colorIndex(node.id);
      if (!force && (ci ?? UNSET) === entry.lastColor) return;
      entry.lastColor = ci ?? UNSET;
      const selected = isSelected(node.id, node.type);
      const eventLabel = state.current.nodeEventLabels.get(node.id);
      const animColor = ci !== null ? COLOR_PALETTE[ci] : null;
      layer.setRadius(eventLabel ? 6 : (selected ? 7 : 4));
      layer.setStyle({
        fillColor: animColor ?? (selected ? '#2563eb' : (eventLabel ? '#ea580c' : ELEMENT_COLORS[node.type].fill)),
        fillOpacity: 0.9,
        color: animColor ?? (selected ? '#1d4ed8' : (eventLabel ? '#c2410c' : ELEMENT_COLORS[node.type].fill)),
        weight: selected ? 3 : (eventLabel ? 2 : 1),
        opacity: 1,
      });
      if (selected) {
        if (!layer.getTooltip()) {
          layer.bindTooltip(`<span class="text-xs font-medium">${escapeHtml(node.name)}</span>`, {
            permanent: true,
            direction: 'top',
            offset: [0, -8],
          });
        }
      } else if (layer.getTooltip()) {
        layer.unbindTooltip();
      }
    };

    const styleById = (id: string | null, type: string | null) => {
      if (!id) return;
      if (type === 'junction') {
        const e = junctionEntries.current.get(id);
        if (e) styleJunction(e, true);
      } else {
        const e = linkEntries.current.get(id);
        if (e && e.link.type === type) styleLink(e, true);
      }
    };

    const styleAll = (force: boolean) => {
      for (const e of linkEntries.current.values()) styleLink(e, force);
      for (const e of junctionEntries.current.values()) styleJunction(e, force);
    };

    return { styleLink, styleJunction, styleById, styleAll };
  }, []);

  // Build the canvas layers once per network.
  useEffect(() => {
    if (!network) return;
    const renderer = L.canvas({ padding: 0.5, tolerance: 5 });
    const group = L.layerGroup();
    const linkMap = linkEntries.current;
    const junctionMap = junctionEntries.current;

    for (const link of links) {
      const layer = L.polyline(link.positions, { renderer, smoothFactor: 1.5, interactive: true });
      layer.on('click', () => pickElement(link.id, link.type));
      const entry: LinkEntry = { link, layer, lastColor: UNSET };
      linkMap.set(link.id, entry);
      helpers.styleLink(entry, true);
      group.addLayer(layer);
    }
    // Junctions after links so they draw on top.
    for (const node of network.nodes.values()) {
      if (node.type !== 'junction') continue;
      const layer = L.circleMarker([node.coordinates.y, node.coordinates.x], {
        renderer,
        radius: 4,
        interactive: true,
      });
      layer.on('click', () => pickElement(node.id, node.type));
      const entry: JunctionEntry = { node, layer, lastColor: UNSET };
      junctionMap.set(node.id, entry);
      helpers.styleJunction(entry, true);
      group.addLayer(layer);
    }
    group.addTo(map);

    return () => {
      group.remove();
      renderer.remove();
      linkMap.clear();
      junctionMap.clear();
    };
  }, [map, network, links, helpers]);

  // Selection: restyle only the previously and newly selected element.
  useEffect(() => {
    const s = state.current;
    const prevId = s.selectedId;
    const prevType = s.selectedType;
    s.selectedId = selectedElementId;
    s.selectedType = selectedElementType;
    helpers.styleById(prevId, prevType);
    helpers.styleById(selectedElementId, selectedElementType);
  }, [selectedElementId, selectedElementType, network, helpers]);

  // Event highlights: restyle only junctions whose highlight changed.
  useEffect(() => {
    const s = state.current;
    const prev = s.nodeEventLabels;
    const next = eventLabelMaps(events).nodeEventLabels;
    s.nodeEventLabels = next;
    const changed = new Set<string>();
    for (const [id, label] of prev) if (next.get(id) !== label) changed.add(id);
    for (const [id, label] of next) if (prev.get(id) !== label) changed.add(id);
    for (const id of changed) helpers.styleById(id, 'junction');
  }, [events, network, helpers]);

  // Animation: precompute colours once, then follow currentIndex outside React.
  useEffect(() => {
    const s = state.current;
    if (!animationActive || !results) {
      if (s.animating) {
        s.animating = false;
        s.colors = null;
        helpers.styleAll(true);
      }
      return;
    }

    const range = computeColorRange(results, animationMetric, network);
    s.colors = buildColorIndexMap(results, animationMetric, range, network);
    s.animating = true;
    s.index = useAnimationStore.getState().currentIndex;
    helpers.styleAll(true);

    let pending = 0;
    const unsubscribe = useAnimationStore.subscribe((st, prevSt) => {
      if (st.currentIndex === prevSt.currentIndex) return;
      s.index = st.currentIndex;
      // Coalesce several index changes (e.g. fast scrubbing) into one restyle per frame.
      if (!pending) {
        pending = requestAnimationFrame(() => {
          pending = 0;
          helpers.styleAll(false);
        });
      }
    });

    return () => {
      unsubscribe();
      if (pending) cancelAnimationFrame(pending);
    };
  }, [animationActive, results, animationMetric, network, links, helpers]);

  return null;
}

/**
 * The few DOM markers: tanks, reservoirs, valve/pump icons and event labels.
 * Not subscribed to the animation index, so it does not re-render per frame.
 */
function NetworkMarkers({ links }: { links: LinkWithPositions[] }) {
  const network = useNetworkStore((s) => s.network);
  const selectedElementId = useUIStore((s) => s.selectedElementId);
  const selectedElementType = useUIStore((s) => s.selectedElementType);
  const animationActive = useAnimationStore((s) => s.animationActive);
  const events = useSimulationStore((s) => s.events);

  const { nodeEventLabels, linkEventLabels } = useMemo(() => eventLabelMaps(events), [events]);

  const specialLinks = useMemo(
    () => links.filter((l) => l.type !== 'pipe').map((l) => ({ link: l, mid: computeMidpoint(l.positions) })),
    [links],
  );

  const specialNodes = useMemo(() => {
    if (!network) return [];
    return [...network.nodes.values()].filter((n) => n.type !== 'junction');
  }, [network]);

  const eventJunctions = useMemo(() => {
    if (!network) return [];
    const out: NetworkNode[] = [];
    for (const id of nodeEventLabels.keys()) {
      const node = network.nodes.get(id);
      if (node && node.type === 'junction') out.push(node);
    }
    return out;
  }, [network, nodeEventLabels]);

  return (
    <>
      {/* Link midpoint icons for valves and pumps */}
      {specialLinks.map(({ link, mid }) => {
        const isSelected = !animationActive && link.id === selectedElementId && link.type === selectedElementType;
        return (
          <Marker
            key={`icon-${link.id}-${animationActive ? 'anim' : 'normal'}-${isSelected ? 's' : 'u'}`}
            position={mid}
            icon={createElementIcon(link.type, isSelected, animationActive)}
            eventHandlers={{ click: () => pickElement(link.id, link.type) }}
          />
        );
      })}

      {/* Event labels for links (valves/pumps) */}
      {!animationActive && specialLinks.filter(({ link }) => linkEventLabels.has(link.id)).map(({ link, mid }) => (
        <Marker
          key={`evt-label-${link.id}`}
          position={mid}
          icon={createEventLabelIcon(linkEventLabels.get(link.id)!)}
          interactive={false}
        />
      ))}

      {/* Reservoirs and tanks */}
      {specialNodes.map((node) => {
        const isSelected = !animationActive && node.id === selectedElementId && node.type === selectedElementType;
        return (
          <Marker
            key={node.id}
            position={[node.coordinates.y, node.coordinates.x]}
            icon={createElementIcon(node.type, isSelected)}
            eventHandlers={{ click: () => pickElement(node.id, node.type) }}
          >
            <Tooltip permanent direction="top" offset={[0, node.type === 'reservoir' ? -12 : -8]}>
              <span className="text-xs font-medium">{node.name}</span>
            </Tooltip>
          </Marker>
        );
      })}

      {/* Event labels for junction nodes */}
      {!animationActive && eventJunctions.map((node) => (
        <Marker
          key={`evt-label-${node.id}`}
          position={[node.coordinates.y, node.coordinates.x]}
          icon={createEventLabelIcon(nodeEventLabels.get(node.id)!)}
          interactive={false}
        />
      ))}
    </>
  );
}

export function NetworkLayer() {
  const network = useNetworkStore((s) => s.network);
  const links = useLinksWithPositions();
  if (!network) return null;
  return (
    <>
      <NetworkCanvas links={links} />
      <NetworkMarkers links={links} />
    </>
  );
}
