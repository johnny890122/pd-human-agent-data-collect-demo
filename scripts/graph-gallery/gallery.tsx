// Renders the real survey NetworkGraph for every node layout × visible-edge combination,
// so the edge routing can be checked by eye (contact sheets) and by numbers (geometry export).
// Driven by capture.mjs; open by hand with `npx vite` → /scripts/graph-gallery/index.html?k=2
import React, { useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import NetworkGraph from '../../components/NetworkGraph';
import { generateTrianglePositions } from '../../components/SurveyShared';
import { ALL_EDGES, RADIUS } from '../../constants';
import { generateCombinations } from '../../utils/combinations';
import type { AgentId, Session } from '../../types';

const FOCAL: AgentId = 'DPP3';
const OPPONENT: AgentId = 'DPP4';
// Edges a participant can see: every edge not sent by the participant (backend createGroupWithPool)
const VISIBLE = ALL_EDGES.filter(e => e.source !== FOCAL).map(e => e.id);

// The survey puts the participant at the centroid and shuffles the other three over the vertices.
const base = generateTrianglePositions(FOCAL, false); // unshuffled: KMT1 top-left, KMT2 top-right, DPP4 bottom
const SLOTS = [base.KMT1, base.KMT2, base.DPP4];
const SLOT_NAME = ['左上', '右上', '下'];
// Agent at each slot. Even/odd pairs differ only by swapping the two identical-looking KMT nodes.
const PERMS: AgentId[][] = [
  ['KMT1', 'KMT2', 'DPP4'], ['KMT2', 'KMT1', 'DPP4'], // partner bottom
  ['KMT1', 'DPP4', 'KMT2'], ['KMT2', 'DPP4', 'KMT1'], // partner top-right
  ['DPP4', 'KMT1', 'KMT2'], ['DPP4', 'KMT2', 'KMT1'], // partner top-left
];
const LAYOUTS = PERMS.map(perm => {
  const positions = { [FOCAL]: base[FOCAL] } as Record<AgentId, { x: number; y: number }>;
  perm.forEach((agent, slot) => { positions[agent] = SLOTS[slot]; });
  const name = (a: AgentId) => a === FOCAL ? '您' : `${a === OPPONENT ? '搭' : '國'}${SLOT_NAME[perm.indexOf(a)]}`;
  return { positions, name, title: `搭檔在${SLOT_NAME[perm.indexOf(OPPONENT)]}` };
});

const edgeLabel = (layout: typeof LAYOUTS[number], id: string) => {
  const e = ALL_EDGES.find(x => x.id === id)!;
  return `${layout.name(e.source)}→${layout.name(e.target)}`;
};

const setup = (activeEdgeIds: string[]): Session => ({
  _id: 'gallery', scenarioIds: [], activeEdgeIds, focalNode: FOCAL, opponentNode: OPPONENT, sampleSize: 1, submissionCount: 0,
});

const scenarioFor = (activeEdgeIds: string[]) => ({
  activeEdgeIds,
  // Edge states change only the colour, never the route: alternate them so both colours show
  edgeStates: Object.fromEntries(activeEdgeIds.map((id, i) => [id, i % 2 === 0 ? 'give' : 'not give'])),
});

function Graph({ layoutIdx, edges, decision }: { layoutIdx: number; edges: string[]; decision: boolean }) {
  return (
    <NetworkGraph
      mode="survey"
      setup={setup(edges)}
      scenario={scenarioFor(edges)}
      positionOverrides={LAYOUTS[layoutIdx].positions}
      hideDecisionEdge={!decision}
      hasInteracted={false}
    />
  );
}

// ── Geometry export: what is actually drawn, in SVG user units ─────────────────
function extract(svg: SVGSVGElement, layoutIdx: number) {
  const kids = Array.from(svg.children);
  const sample = (p: SVGPathElement, n = 120) => {
    const len = p.getTotalLength();
    return Array.from({ length: n + 1 }, (_, i) => { const q = p.getPointAtLength((len * i) / n); return [q.x, q.y]; });
  };
  // Layer order in NetworkGraph: <defs>, one <g> per ALL_EDGES entry, then the decision edge <g>
  const edges: Record<string, { pts: number[][]; source: string; target: string }> = {};
  ALL_EDGES.forEach((e, i) => {
    if (VISIBLE.includes(e.id)) edges[e.id] = { pts: sample(kids[1 + i].querySelectorAll('path')[1] as SVGPathElement), source: e.source, target: e.target };
  });
  edges.DEC = { pts: sample(kids[1 + ALL_EDGES.length].querySelector('path') as SVGPathElement), source: FOCAL, target: OPPONENT };
  // Bubbles: 68-wide pills in ALL_EDGES order, then the 80-wide decision pill
  const centre = (r: Element) => (r.parentElement!.getAttribute('transform')!.match(/-?[\d.]+/g)!).map(Number);
  const pills = Array.from(svg.querySelectorAll('rect[width="68"]'));
  const bubbles: Record<string, { cx: number; cy: number; w: number; h: number }> = {};
  VISIBLE.forEach((id, i) => { const [cx, cy] = centre(pills[i]); bubbles[id] = { cx, cy, w: 68, h: 30 }; });
  const [dx, dy] = centre(svg.querySelector('rect[width="80"]')!);
  bubbles.DEC = { cx: dx, cy: dy, w: 80, h: 30 };
  const { positions, name } = LAYOUTS[layoutIdx];
  const nodes = Object.fromEntries(Object.entries(positions).map(([id, p]) => [id, {
    ...p, r: RADIUS, badgeW: id === FOCAL ? 118 : id === OPPONENT ? 138 : 72, name: name(id as AgentId),
  }]));
  const labels = Object.fromEntries([...VISIBLE.map(id => [id, edgeLabel(LAYOUTS[layoutIdx], id)]), ['DEC', '您→搭(決策)']]);
  return { layout: layoutIdx, title: LAYOUTS[layoutIdx].title, nodes, edges, bubbles, labels };
}

function GeomView() {
  const refs = useRef<(HTMLDivElement | null)[]>([]);
  useEffect(() => {
    (window as any).__geom = LAYOUTS.map((_, i) => extract(refs.current[i]!.querySelector('svg')!, i));
    (window as any).__ready = true;
  }, []);
  return (
    <div className="flex flex-wrap">
      {LAYOUTS.map((_, i) => (
        <div key={i} ref={el => { refs.current[i] = el; }} style={{ width: 460, height: 480 }}>
          <Graph layoutIdx={i} edges={VISIBLE} decision />
        </div>
      ))}
    </div>
  );
}

// ── Contact sheet ──────────────────────────────────────────────────────────────
function SheetView({ q }: { q: URLSearchParams }) {
  const layouts = (q.get('layouts') ?? '0,2,4').split(',').map(Number);
  const ks = q.get('k') === 'all' ? VISIBLE.map((_, i) => i + 1) : (q.get('k') ?? '1').split(',').map(Number);
  const decision = q.get('decision') === '1';
  const size = Number(q.get('size') ?? 260);
  const cells = layouts.flatMap(l => ks.flatMap(k => generateCombinations(VISIBLE, k).map(edges => ({ l, edges }))));
  const offset = Number(q.get('offset') ?? 0);
  const shown = cells.slice(offset, offset + Number(q.get('count') ?? cells.length));
  useEffect(() => { (window as any).__total = cells.length; (window as any).__ready = true; }, []);
  return (
    <div className="flex flex-wrap gap-2 p-2" style={{ width: q.get('cols') ? Number(q.get('cols')) * (size + 8) + 8 : undefined }}>
      {shown.map(({ l, edges }, i) => (
        <div key={i} className="border border-gray-200 rounded-lg overflow-hidden" style={{ width: size }}>
          <div className="text-[11px] leading-tight px-1.5 py-1 bg-gray-50 border-b border-gray-200 text-gray-600" style={{ height: 34 }}>
            <b className="text-gray-800">#{offset + i + 1}</b> {LAYOUTS[l].title} · k={edges.length}<br />
            {edges.map(id => edgeLabel(LAYOUTS[l], id)).join('，')}
          </div>
          <div style={{ width: size, height: size * 1.04 }} className="overflow-hidden">
            <Graph layoutIdx={l} edges={edges} decision={decision} />
          </div>
        </div>
      ))}
    </div>
  );
}

const q = new URLSearchParams(location.search);
createRoot(document.getElementById('root')!).render(q.get('view') === 'geom' ? <GeomView /> : <SheetView q={q} />);
