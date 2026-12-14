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

const q = new URLSearchParams(location.search);
const FOCAL: AgentId = 'DPP3';
const OPPONENT: AgentId = 'DPP4';
// Edges a participant can see: every edge not sent by the participant (backend createGroupWithPool)
const VISIBLE = ALL_EDGES.filter(e => e.source !== FOCAL).map(e => e.id);

// The survey puts the participant at the centroid and shuffles the other three over the vertices.
type Pos = Record<AgentId, { x: number; y: number }>;
const BASE = generateTrianglePositions(FOCAL, false); // unshuffled: KMT1 top-left, KMT2 top-right, DPP4 bottom
const SLOT_NAME = ['左上', '右上', '下'];
// Agent at each slot. Even/odd pairs differ only by swapping the two identical-looking KMT nodes.
const PERMS: AgentId[][] = [
  ['KMT1', 'KMT2', 'DPP4'], ['KMT2', 'KMT1', 'DPP4'], // partner bottom
  ['KMT1', 'DPP4', 'KMT2'], ['KMT2', 'DPP4', 'KMT1'], // partner top-right
  ['DPP4', 'KMT1', 'KMT2'], ['DPP4', 'KMT2', 'KMT1'], // partner top-left
];
const LAYOUTS = PERMS.map(perm => {
  const slots = [BASE.KMT1, BASE.KMT2, BASE.DPP4];
  const positions = { [FOCAL]: BASE[FOCAL] } as Pos;
  perm.forEach((agent, slot) => { positions[agent] = slots[slot]; });
  const name = (a: AgentId) => a === FOCAL ? '您' : `${a === OPPONENT ? '搭' : '國'}${SLOT_NAME[perm.indexOf(a)]}`;
  return { positions, name, title: `搭檔在${SLOT_NAME[perm.indexOf(OPPONENT)]}` };
});

const edgeLabel = (layout: typeof LAYOUTS[number], id: string) => {
  const e = ALL_EDGES.find(x => x.id === id)!;
  return `${layout.name(e.source)}→${layout.name(e.target)}`;
};

const setup = (activeEdgeIds: string[]): Session => ({
  _id: 'gallery', scenarioIds: [], activeEdgeIds, focalNode: FOCAL, opponentNode: OPPONENT, sampleSize: 1, submissionCount: 0, createdAt: '', updatedAt: '',
});

const scenarioFor = (activeEdgeIds: string[], states?: Record<string, string>) => ({
  activeEdgeIds,
  // Edge states change only the colour, never the route: alternate them so both colours show
  edgeStates: states ?? Object.fromEntries(activeEdgeIds.map((id, i) => [id, i % 2 === 0 ? 'give' : 'not give'])),
});

let cellSeq = 0;
function Graph({ layoutIdx, edges, decision, states }: { layoutIdx: number; edges: string[]; decision: boolean; states?: Record<string, string> }) {
  // NetworkGraph's avatar clipPath ids are page-global (one graph per page in the survey);
  // many graphs on one page would all clip to the first graph's node positions, so make them unique.
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const n = ++cellSeq;
    ref.current!.querySelectorAll('clipPath').forEach(c => { c.id = `${c.id}-${n}`; });
    ref.current!.querySelectorAll('[clip-path]').forEach(el => el.setAttribute('clip-path', el.getAttribute('clip-path')!.replace(/\)$/, `-${n})`)));
  }, []);
  return (
    <div ref={ref} className="w-full h-full">
    <NetworkGraph
      mode="survey"
      setup={setup(edges)}
      scenario={scenarioFor(edges, states)}
      positionOverrides={LAYOUTS[layoutIdx].positions}
      hideDecisionEdge={!decision}
      hasInteracted={false}
    />
    </div>
  );
}

// ── Geometry export: what is actually drawn in one cell, in SVG user units ─────
function extract(svg: SVGSVGElement, layoutIdx: number, active: string[], withDecision: boolean) {
  const kids = Array.from(svg.children);
  const sample = (p: SVGPathElement, n = 60) => {
    const len = p.getTotalLength();
    return Array.from({ length: n + 1 }, (_, i) => { const pt = p.getPointAtLength((len * i) / n); return [+pt.x.toFixed(1), +pt.y.toFixed(1)]; });
  };
  const order = ALL_EDGES.filter(e => active.includes(e.id));
  // Layer order in NetworkGraph: <defs>, one <g> per ALL_EDGES entry, then the decision edge <g>
  const edges: Record<string, { pts: number[][]; source: string; target: string }> = {};
  ALL_EDGES.forEach((e, i) => {
    if (active.includes(e.id)) edges[e.id] = { pts: sample(kids[1 + i].querySelectorAll('path')[1] as SVGPathElement), source: e.source, target: e.target };
  });
  // Bubbles: 68-wide pills in ALL_EDGES order, then the 80-wide decision pill
  const centre = (r: Element) => (r.parentElement!.getAttribute('transform')!.match(/-?[\d.]+/g)!).map(Number);
  const pills = Array.from(svg.querySelectorAll('rect[width="68"]'));
  const bubbles: Record<string, { cx: number; cy: number; w: number; h: number }> = {};
  order.forEach((e, i) => { const [cx, cy] = centre(pills[i]); bubbles[e.id] = { cx, cy, w: 68, h: 30 }; });
  if (withDecision) {
    edges.DEC = { pts: sample(kids[1 + ALL_EDGES.length].querySelector('path') as SVGPathElement), source: FOCAL, target: OPPONENT };
    const [dx, dy] = centre(svg.querySelector('rect[width="80"]')!);
    bubbles.DEC = { cx: dx, cy: dy, w: 80, h: 30 };
  }
  const { positions, name } = LAYOUTS[layoutIdx];
  const nodes = Object.fromEntries(Object.entries(positions).map(([id, p]) => [id, {
    ...p, r: RADIUS, badgeW: id === FOCAL ? 118 : id === OPPONENT ? 138 : 72, name: name(id as AgentId),
  }]));
  const labels = Object.fromEntries([...active.map(id => [id, edgeLabel(LAYOUTS[layoutIdx], id)]), ['DEC', '您→搭(決策)']]);
  return { layout: layoutIdx, title: LAYOUTS[layoutIdx].title, nodes, edges, bubbles, labels };
}

// ── Contact sheet ──────────────────────────────────────────────────────────────
// ?layouts=0,1&k=2&offset=0&count=64&decision=1&cols=8&size=220. window.__extract() returns every cell's geometry.
function SheetView() {
  const layouts = (q.get('layouts') ?? '0,1,2,3,4,5').split(',').map(Number);
  const ks = (q.get('k') ?? '1').split(',').map(Number);
  const decision = q.get('decision') === '1';
  const size = Number(q.get('size') ?? 260);
  const cells = layouts.flatMap(l => ks.flatMap(k => generateCombinations(VISIBLE, k).map(edges => ({ l, edges }))));
  const offset = Number(q.get('offset') ?? 0);
  const shown = cells.slice(offset, offset + Number(q.get('count') ?? cells.length));
  const refs = useRef<(HTMLDivElement | null)[]>([]);
  useEffect(() => {
    Object.assign(window, {
      __total: cells.length,
      __extract: () => shown.map(({ l, edges }, i) => ({ n: offset + i + 1, ...extract(refs.current[i]!.querySelector('svg')!, l, edges, decision) })),
      __ready: true,
    });
  }, []);
  return (
    <div className="flex flex-wrap gap-2 p-2" style={{ width: q.get('cols') ? Number(q.get('cols')) * (size + 8) + 8 : undefined }}>
      {shown.map(({ l, edges }, i) => (
        <div key={i} className="border border-gray-200 rounded-lg overflow-hidden" style={{ width: size }}>
          <div className="text-[11px] leading-tight px-1.5 py-1 bg-gray-50 border-b border-gray-200 text-gray-600" style={{ minHeight: 34 }}>
            <b className="text-gray-800">#{offset + i + 1}</b> {LAYOUTS[l].title} · k={edges.length}<br />
            {edges.map(id => edgeLabel(LAYOUTS[l], id)).join('，')}
          </div>
          <div ref={el => { refs.current[i] = el; }} style={{ width: size, height: size * 1.04 }} className="overflow-hidden">
            <Graph layoutIdx={l} edges={edges} decision={decision} />
          </div>
        </div>
      ))}
    </div>
  );
}

// ── Hand-picked scenarios (e.g. the reported ones), reveal phase and with the decision edge ──
// ?compare=<title>|<layout>|<edgeId>=g,<edgeId>=n;...  (g = 給予, n = 不給予)
function CompareView() {
  const cases = q.get('compare')!.split(';').map(c => {
    const [title, layout, spec] = c.split('|');
    const states = Object.fromEntries(spec.split(',').map(x => { const [id, v] = x.split('='); return [id, v === 'g' ? 'give' : 'not give']; }));
    return { title, layout: Number(layout), edges: Object.keys(states), states };
  });
  useEffect(() => { Object.assign(window, { __ready: true }); }, []);
  return (
    <div className="p-3 space-y-3" style={{ width: 2 * 380 + 180 }}>
      <div className="grid gap-3 text-sm font-bold text-gray-700" style={{ gridTemplateColumns: '150px 380px 380px' }}>
        <div /><div className="text-center">揭露階段</div><div className="text-center">決策階段</div>
      </div>
      {cases.map((c, i) => (
        <div key={i} className="grid gap-3 items-center" style={{ gridTemplateColumns: '150px 380px 380px' }}>
          <div className="text-[13px] leading-snug text-gray-700">
            <b className="text-gray-900">{c.title}</b><br />
            {c.edges.map(id => <div key={id}>{edgeLabel(LAYOUTS[c.layout], id)} {c.states[id] === 'give' ? '給予' : '不給予'}</div>)}
          </div>
          {[false, true].map(decision => (
            <div key={String(decision)} className="border border-gray-200 rounded-xl overflow-hidden" style={{ width: 380, height: 396 }}>
              <Graph layoutIdx={c.layout} edges={c.edges} states={c.states} decision={decision} />
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(q.get('compare') ? <CompareView /> : <SheetView />);
