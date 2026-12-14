import React, { useState } from 'react';
import { AGENTS, ALL_EDGES, COLORS, RADIUS } from '../constants';
import { AgentId, Session, Scenario } from '../types';
import { clamp, distance, getBezierPoint, projectPointToSegmentT, findBezierTFromStart } from '../utils/math';

interface NetworkGraphProps {
  mode: 'admin' | 'survey';
  setup: Session;
  scenario?: any;
  onEdgeClick?: (edgeId: string) => void;
  onNodeClick?: (agentId: AgentId) => void;
  className?: string;
  /** Optional override for node positions (randomized layout) */
  positionOverrides?: Record<AgentId, { x: number; y: number }>;
  /** Custom group names shown in node badges */
  groupNames?: { KMT: string; DPP: string };
  /** The probability (0-100) of cooperating with the opponent */
  decision?: number;
  /** Callback for when the decision value is changed via interaction */
  onDecisionChange?: (value: number) => void;
  /** Gradual reveal: set of edge IDs the user has already clicked to reveal */
  revealedEdgeIds?: Set<string>;
  /** Gradual reveal: called when user clicks an unrevealed edge */
  onEdgeReveal?: (edgeId: string) => void;
  /** If true, suppresses the decision edge rendering entirely */
  hideDecisionEdge?: boolean;
  /** Called when user finishes interacting with the decision slider/bubble */
  onInteraction?: () => void;
  /** Whether the participant has interacted with the decision value yet; while false the decision edge renders as neutral/undecided */
  hasInteracted?: boolean;
}

const NetworkGraph: React.FC<NetworkGraphProps> = ({
  mode,
  setup,
  scenario,
  onEdgeClick,
  onNodeClick,
  className = '',
  positionOverrides,
  groupNames = { KMT: '國民黨', DPP: '民進黨' },
  decision = 50,
  onDecisionChange,
  revealedEdgeIds,
  onEdgeReveal,
  hideDecisionEdge = false,
  onInteraction,
  hasInteracted = true,
}) => {
  const [hoveredNode, setHoveredNode] = useState<AgentId | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isHoveringDecision, setIsHoveringDecision] = useState(false);
  const [dragDirection, setDragDirection] = useState<'plus' | 'minus' | 'idle'>('idle');
  const [localDecision, setLocalDecision] = useState<number | null>(null);
  const svgRef = React.useRef<SVGSVGElement>(null);

  const handlePointerDown = (e: React.PointerEvent) => {
    if (!onDecisionChange) return;
    (e.target as Element).setPointerCapture(e.pointerId);
    setIsDragging(true);
    setLocalDecision(decision);
    handlePointerMove(e);
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (!isDragging || !onDecisionChange || !svgRef.current) return;

    const startNode = setup.focalNode;
    const endNode = setup.opponentNode;

    if (!startNode || !endNode) return;

    const start = positions[startNode];
    const end = positions[endNode];

    const svg = svgRef.current;
    const pt = svg.createSVGPoint();
    pt.x = e.clientX;
    pt.y = e.clientY;
    const loc = pt.matrixTransform(svg.getScreenCTM()?.inverse());

    // Project pointer to the decision segment to get a stable 0-100 scrub value.
    const t = projectPointToSegmentT(loc, start, end);
    if (t === null) return;

    const newDecision = Math.round(t * 100);

    setLocalDecision(newDecision);
    if (onDecisionChange && newDecision !== decision) {
      if (newDecision > decision) setDragDirection('plus');
      else if (newDecision < decision) setDragDirection('minus');
      onDecisionChange(newDecision);
    }
  };

  const handlePointerUp = (e: React.PointerEvent) => {
    if (isDragging && onInteraction) onInteraction();
    setIsDragging(false);
    setLocalDecision(null);
    setDragDirection('idle');
  };

  const positions = React.useMemo(() => {
    const defaultPositions: Record<AgentId, { x: number; y: number }> = {
      'KMT1': { x: 100, y: 100 },
      'KMT2': { x: 300, y: 100 },
      'DPP3': { x: 100, y: 300 },
      'DPP4': { x: 300, y: 300 },
    };
    return positionOverrides
      ? { ...defaultPositions, ...positionOverrides }
      : defaultPositions;
  }, [positionOverrides]);

  const getEdgeColor = (edgeId: string) => {
    if (mode === 'admin') {
      return (setup?.activeEdgeIds || []).includes(edgeId) ? COLORS.highlight : COLORS.edgeInactive;
    }
    // Survey mode: Use scenario.activeEdgeIds (for Mixed Mode support)
    const activeEdges = scenario?.activeEdgeIds || setup?.activeEdgeIds || [];
    if (activeEdges.includes(edgeId) && scenario) {
      return scenario.edgeStates[edgeId] === 'give' ? COLORS.coop : COLORS.defect;
    }
    return 'transparent';
  };

  const getEdgeOpacity = (edgeId: string) => {
    if (mode === 'admin') return 1;
    // Survey mode: Use scenario.activeEdgeIds (for Mixed Mode support)
    const activeEdges = scenario?.activeEdgeIds || setup?.activeEdgeIds || [];
    return activeEdges.includes(edgeId) ? 1 : 0;
  };

  const groupAColor = COLORS.kmt;
  const groupBColor = COLORS.dpp;

  // Edge routing (REQ-409.7, design Phase 80). Fixed rules instead of a force simulation, so a
  // question always gets the same picture: arrows to/from 您 are straight, the others bow away from
  // 您, both directions between two people become two lanes, arrow tips stop outside the target's
  // name badge, and each label takes the free spot nearest its preferred one. The decision edge
  // counts as shown from the start, so nothing moves when it appears.
  const OUT = 56;          // outward bow of the outer edges (control-point offset)
  const LANE = 44;         // two-way lane split, outer edges
  const SPOKE_LANE = 64;   // two-way lane split, partner ↔ 您 (room for both labels on the short spoke)
  const BIAS = 0.3;        // two-way label position, 0 = source end
  const ARROW_PAD = 5;     // tips stop this far outside the target's circle and name badge
  const SPOTS = 12;        // candidate label spots per edge
  const PILL_PAD = 2;      // labels keep this far from node circles and name badges
  const ARROW_CLEAR = 55;  // min distance from a label centre to its arrow tip
  const badgeWidthOf = (id: string) => id === setup.focalNode ? 118 : id === setup.opponentNode ? 138 : 72;
  const routes = React.useMemo(() => {
    type Box = { cx: number; cy: number; w: number; h: number };
    // Gap between two boxes, or a box and a node (circle + name badge); negative = overlapping
    const boxGap = (a: Box, b: Box) => Math.max(Math.abs(a.cx - b.cx) - (a.w + b.w) / 2, Math.abs(a.cy - b.cy) - (a.h + b.h) / 2);
    const badgeBox = (id: string): Box => ({ cx: positions[id as AgentId].x, cy: positions[id as AgentId].y + RADIUS - 11, w: badgeWidthOf(id), h: 26 });
    const nodeGap = (b: Box, id: string) => {
      const c = positions[id as AgentId];
      const nx = clamp(c.x, b.cx - b.w / 2, b.cx + b.w / 2), ny = clamp(c.y, b.cy - b.h / 2, b.cy + b.h / 2);
      return Math.min(Math.hypot(nx - c.x, ny - c.y) - RADIUS - 2, boxGap(b, badgeBox(id)));
    };
    // Largest t in [lo, hi] with ok(t), given ok(lo) and !ok(hi) (one crossing)
    const lastOk = (ok: (t: number) => boolean, lo: number, hi: number) => {
      for (let i = 0; i < 20; i++) { const m = (lo + hi) / 2; if (ok(m)) lo = m; else hi = m; }
      return lo;
    };

    // Admin mode draws all 12 edges, so all of them count as shown (and get lanes)
    const shown = new Set<string>(mode === 'admin' ? ALL_EDGES.map(e => e.id) : scenario?.activeEdgeIds || setup?.activeEdgeIds || []);
    const all = ALL_EDGES.map(e => ({ id: e.id, s: e.source as string, t: e.target as string }));
    if (setup.focalNode && setup.opponentNode) {
      all.push({ id: 'decision-edge', s: setup.focalNode, t: setup.opponentNode });
      shown.add('decision-edge');
    }
    const isShown = (s: string, t: string) => all.some(e => e.s === s && e.t === t && shown.has(e.id));
    const centre = positions[setup.focalNode as AgentId];
    let bowDecision = false; // set below: a straight decision arrow too short for its label bows like a lane

    const route = (e: typeof all[number], side: number) => {
      const a = positions[e.s as AgentId], b = positions[e.t as AgentId];
      const L = distance(a, b) || 1;
      const nx = -(b.y - a.y) / L, ny = (b.x - a.x) / L; // right-hand normal (screen y points down)
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      const twoWay = isShown(e.t, e.s) || (e.id === 'decision-edge' && bowDecision);
      const isSpoke = e.s === setup.focalNode || e.t === setup.focalNode;
      const outward = isSpoke || !centre ? 0 : Math.sign(nx * (mx - centre.x) + ny * (my - centre.y)) * OUT;
      const off = outward + (twoWay ? side * (isSpoke ? SPOKE_LANE : LANE) : 0);
      const cp = { x: mx + nx * off, y: my + ny * off };
      const P = (t: number) => getBezierPoint(t, a, cp, b);
      const pillW = e.id === 'decision-edge' ? 92 : 68; // decision pill incl. its ◀ ▶ drag hints
      const pill = (t: number): Box => ({ cx: P(t).x, cy: P(t).y, w: pillW, h: 30 });
      const tStart = findBezierTFromStart(a, cp, b, RADIUS);
      // The arrow tip is drawn above the nodes: stop it outside the target's circle AND its name badge
      const tEnd = lastOk(t => nodeGap({ cx: P(t).x, cy: P(t).y, w: 0, h: 0 }, e.t) >= ARROW_PAD, tStart, 1);
      const tip = P(tEnd), nearEnd = P(clamp(tEnd - 0.02, 0, 1));
      // Arrowhead triangle (marker: tip 2 past the path end, base 20 back, 16 wide)
      const hl = distance(nearEnd, tip) || 1, ux = (tip.x - nearEnd.x) / hl, uy = (tip.y - nearEnd.y) / hl;
      const head = [[2, 0], [-20, 8], [-20, -8]].map(([f, n]) => ({ cx: tip.x + f * ux - n * uy, cy: tip.y + f * uy + n * ux, w: 0, h: 0 }));
      // Pill range: clear of the source node, the target node and the arrowhead
      const tMin = lastOk(t => nodeGap(pill(t), e.s) < PILL_PAD, tStart, tEnd);
      const tMax = lastOk(t => distance(P(t), tip) >= ARROW_CLEAR && head.every(h => boxGap(pill(t), h) >= PILL_PAD)
        && nodeGap(pill(t), e.t) >= PILL_PAD, tStart, tEnd);
      const bias = twoWay ? BIAS : 0.5;
      const tPill = tMin <= tMax ? tMin + bias * (tMax - tMin) : tMin; // no room: keep the source clear
      // Where else the pill may go, nearest to the preferred spot first
      const spots = tMin < tMax
        ? Array.from({ length: SPOTS + 1 }, (_, i) => tMin + (i / SPOTS) * (tMax - tMin)).sort((u, v) => Math.abs(u - tPill) - Math.abs(v - tPill))
        : [];
      return {
        cp, start: P(tStart), end: tip, nearEnd, pill: pill(tPill), fits: tMin <= tMax,
        spots: [tPill, ...spots].map(pill),
        pts: Array.from({ length: 49 }, (_, i) => P(tStart + (i / 48) * (tEnd - tStart))),
      };
    };

    // Pills: each may sit at any of its spots (preferred spot first). Choose spots that keep pills
    // off each other and off the other shown arrows, moving two pills at a time while that helps.
    const ids = ['decision-edge', ...ALL_EDGES.map(e => e.id)].filter(id => all.some(e => e.id === id) && shown.has(id));
    const placePills = (results: Record<string, ReturnType<typeof route>>) => {
      const spots = ids.map(id => results[id].spots);
      // Per spot: points of other shown arrows under the pill, and any node it would cover
      const arrowHits = ids.map((id, i) => spots[i].map(b => ids.reduce((n, o) => o === id ? n :
        n + results[o].pts.filter(q => boxGap(b, { cx: q.x, cy: q.y, w: 0, h: 0 }) < PILL_PAD).length, 0) +
        100 * Object.keys(positions).filter(nd => nodeGap(b, nd) < PILL_PAD).length));
      const pick = ids.map(() => 0);
      const cost = () => ids.reduce((c, _, i) => c + arrowHits[i][pick[i]] + pick[i] / 100 +
        ids.slice(0, i).reduce((n, _, j) => { const g = boxGap(spots[i][pick[i]], spots[j][pick[j]]); return g < PILL_PAD ? n + 100 - g : n; }, 0), 0);
      let best = cost();
      // ponytail: brute force over spot pairs (≤ 5 pills × 14 spots); runs only when something overlaps
      for (let round = 0; round < 3 && best >= 1; round++) {
        for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
          let keep = [pick[i], pick[j]];
          for (let a = 0; a < spots[i].length; a++) for (let b = 0; b < spots[j].length; b++) {
            pick[i] = a; pick[j] = b;
            const c = cost();
            if (c < best) { best = c; keep = [a, b]; }
          }
          [pick[i], pick[j]] = keep;
        }
      }
      ids.forEach((id, i) => { results[id].pill = spots[i][pick[i]]; });
      return best;
    };

    // Two-way pairs become two lanes: both keep right, or both keep left. Try every combination of
    // sides and keep the one whose pills fit best; ties keep right.
    // Labels are only drawn in survey mode, so admin mode keeps every pair on the right.
    const pairs = all.filter(e => shown.has(e.id) && e.s < e.t && isShown(e.t, e.s)).map(e => [e.s, e.t].sort().join());
    // With the partner at a top corner, the straight 您 → partner arrow leaves its label no room
    // between 您 and the arrowhead: bow it (like a lane) and let the side search pick the side
    const dec = all.find(e => e.id === 'decision-edge');
    if (mode === 'survey' && dec && !isShown(dec.t, dec.s) && !route(dec, 1).fits) {
      bowDecision = true;
      pairs.push([dec.s, dec.t].sort().join());
    }
    let best: { cost: number; results: Record<string, ReturnType<typeof route>> } | null = null;
    for (let m = 0; m < (mode === 'survey' ? 1 << pairs.length : 1); m++) {
      const results = Object.fromEntries(all.map(e => {
        const k = pairs.indexOf([e.s, e.t].sort().join());
        return [e.id, route(e, k >= 0 && m & (1 << k) ? -1 : 1)];
      }));
      const cost = mode === 'survey' ? placePills(results) : 0;
      if (!best || cost < best.cost) best = { cost, results };
      if (cost < 1) break; // nothing overlaps
    }
    return best!.results;
  }, [positions, scenario, setup, mode]);

  return (
    <svg
      ref={svgRef}
      className={`w-full h-full max-w-full lg:max-w-[520px] mx-auto ${className} touch-none select-none overflow-visible`}
      viewBox="-20 -20 460 480"
      preserveAspectRatio="xMidYMid meet"
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerLeave={handlePointerUp}
    >
      <defs>
        {/* Glow filter for focal player */}
        <filter id="glow" x="-100%" y="-100%" width="300%" height="300%">
          <feGaussianBlur stdDeviation="8" result="blur" />
          <feComposite in="SourceGraphic" in2="blur" operator="over" />
        </filter>

        <filter id="soft-glow" x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="4" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>

        {/* Clip paths for avatar mode — positioned at actual node coordinates */}
        {Object.values(AGENTS).map(agent => (
          <clipPath key={`aclip-${agent.id}`} id={`aclip-${agent.id}`}>
            <circle cx={positions[agent.id].x} cy={positions[agent.id].y} r={RADIUS} />
          </clipPath>
        ))}

        {/* ── Arrow Markers ──────────────────────────────────────────────── */}
        {[COLORS.edgeInactive, COLORS.highlight, COLORS.coop, COLORS.defect, COLORS.neutral, 'transparent'].map((color, i) => (
          <marker
            key={`marker-${color.replace('#', '')}`}
            id={`arrow-${color.replace('#', '')}`}
            viewBox="0 -8 22 16"
            refX="20"
            refY="0"
            markerUnits="userSpaceOnUse"
            markerWidth="22"
            markerHeight="16"
            orient="auto"
          >
            <path d="M0,-8 L22,0 L0,8" fill={color} />
          </marker>
        ))}
      </defs>

      {/* ── Edges (Layer 1: Paths) ────────────────────────────────────── */}
      {ALL_EDGES.map(edge => {
        const start = positions[edge.source];
        const end = positions[edge.target];
        // Survey mode: Use scenario.activeEdgeIds (for Mixed Mode support)
        const activeEdges = (mode === 'survey' && scenario?.activeEdgeIds) || setup?.activeEdgeIds || [];
        const isActive = activeEdges.includes(edge.id);
        const color = getEdgeColor(edge.id);
        const opacity = getEdgeOpacity(edge.id);

        const r = routes[edge.id];
        const pathData = `M ${r.start.x} ${r.start.y} Q ${r.cp.x} ${r.cp.y} ${r.end.x} ${r.end.y}`;

        const isGradualMode = revealedEdgeIds !== undefined;
        const isRevealed = isGradualMode ? revealedEdgeIds!.has(edge.id) : true;
        const isUnrevealedActive = isActive && isGradualMode && !isRevealed;

        const edgeStroke = isUnrevealedActive ? COLORS.neutral : color;

        return (
          <g
            key={`path-${edge.id}`}
            onClick={() => {
              if (mode === 'admin') {
                onEdgeClick?.(edge.id);
              } else if (isUnrevealedActive && onEdgeReveal) {
                onEdgeReveal(edge.id);
              }
            }}
            className={`${mode === 'admin'
              ? 'cursor-pointer hover:opacity-80'
              : isUnrevealedActive
                ? 'cursor-pointer'
                : ''
              } transition-all duration-300`}
            style={{ opacity }}
          >
            {/* Wide transparent hit area for easier clicking */}
            <path d={pathData} stroke="transparent" strokeWidth="20" fill="none" />
            <path
              d={pathData}
              stroke={edgeStroke}
              strokeWidth={isActive ? 3 : 2}
              strokeDasharray={isUnrevealedActive ? '6 3' : undefined}
              fill="none"
            />
          </g>
        );
      })}

      {/* ── Decision Edge (Layer 2: Path) ──────────────────────────────── */}
      {!hideDecisionEdge && mode === 'survey' && setup.focalNode && setup.opponentNode && (() => {
        const startNode = setup.focalNode;
        const endNode = setup.opponentNode;

        const start = positions[startNode];
        const end = positions[endNode];
        if (!start || !end) return null;

        const visualDecision = isDragging && localDecision !== null ? localDecision : decision;

        let decisionColor: string;
        let edgeOpacity = 1;

        if (!hasInteracted) {
          decisionColor = COLORS.highlight;
          edgeOpacity = 0.5;
        } else if (visualDecision > 50) {
          decisionColor = COLORS.coop;
          edgeOpacity = 0.4 + (0.6 * (visualDecision - 50) / 50);
        } else if (visualDecision < 50) {
          decisionColor = COLORS.defect;
          edgeOpacity = 0.4 + (0.6 * (50 - visualDecision) / 50);
        } else {
          decisionColor = COLORS.highlight;
          edgeOpacity = 0.5;
        }

        const dist = distance(start, end);
        if (!Number.isFinite(dist) || dist <= 1e-6) return null;

        const r = routes['decision-edge'];
        const path = `M ${r.start.x} ${r.start.y} Q ${r.cp.x} ${r.cp.y} ${r.end.x} ${r.end.y}`;

        const dashSpeed = hasInteracted ? 1 - (decision / 100) * 0.6 : 0.7;

        return (
          <g style={{ transition: 'all 0.3s ease' }}>
            <path
              d={path}
              fill="none"
              stroke={decisionColor}
              strokeWidth="4"
              strokeDasharray="8 4"
              strokeOpacity={edgeOpacity}
              className="animate-[dash_var(--dash-speed)_linear_infinite]"
              style={{
                transition: 'stroke 0.3s ease, stroke-opacity 0.3s ease',
                // @ts-ignore
                '--dash-speed': `${dashSpeed}s`
              }}
            />
            <style>{`
              @keyframes dash {
                to { stroke-dashoffset: -12; }
              }
            `}</style>
          </g>
        );
      })()}

      {/* ── Nodes ─────────────────────────────────────────────────────── */}
      {Object.values(AGENTS).map(agent => {
        const pos = positions[agent.id];
        const isDecisionMaker = agent.id === setup.focalNode;
        const isOpponent = agent.id === setup.opponentNode;

        const groupColor = agent.group === 'KMT' ? groupAColor : groupBColor;
        const r = RADIUS;

        let strokeColor = groupColor;
        let strokeWidth = 2;


        if (isDecisionMaker) { 
          strokeColor = COLORS.highlight; strokeWidth = 4; 
        }
        else if (isOpponent) {
          strokeColor = COLORS.rolePartnerHighlight; strokeWidth = 4;
        }

        // ── Avatar body ──────────────────────────
        const isGroupA = agent.group === 'KMT';
        const clip = `url(#aclip-${agent.id})`;
        const ax = pos.x;
        const ay = pos.y;

        // Derive darker accent colors for avatar based on groupColor
        const getDarkerColor = (color: string): string => {
          // Predefined dark variants for better avatar appearance
          if (color === COLORS.kmt) return COLORS.avatarHairKmt;      // KMT dark blue
          if (color === COLORS.dpp) return COLORS.avatarHairDpp;      // DPP darker green
          if (color === COLORS.groupA) return COLORS.avatarHairGroupA;   // Darker variant of bright blue
          if (color === COLORS.groupB) return COLORS.avatarHairGroupB;   // Darker variant of red
          return COLORS.avatarHairFallback; // fallback
        };
        const getClothColor = (color: string): string => {
          if (color === COLORS.kmt) return COLORS.avatarClothKmt;
          if (color === COLORS.dpp) return COLORS.avatarClothDpp;
          if (color === COLORS.groupA) return COLORS.avatarClothGroupA;
          if (color === COLORS.groupB) return COLORS.avatarClothGroupB;
          return COLORS.avatarClothFallback;
        };
        const getGlassesColor = (color: string): string => {
          if ([COLORS.kmt, COLORS.groupA].includes(color)) return COLORS.avatarGlassesBlue;
          return COLORS.avatarGlassesBrown;
        };

        const avatarHairColor = getDarkerColor(groupColor);
        const avatarClothColor = getClothColor(groupColor);
        const avatarGlassesColor = getGlassesColor(groupColor);

        const avatarBody = (
          <g>
            <circle cx={ax} cy={ay} r={r} fill={groupColor} clipPath={clip} />
            <rect x={ax - r} y={ay + 9} width={r * 2} height={r} fill={avatarClothColor} clipPath={clip} />
            <path d={`M ${ax - 6} ${ay + 9} L ${ax - 2} ${ay + 5} L ${ax} ${ay + 7} L ${ax + 2} ${ay + 5} L ${ax + 6} ${ay + 9} Z`} fill="white" clipPath={clip} />
            <rect x={ax - 3} y={ay + 4} width={6} height={6} fill={COLORS.avatarSkin} clipPath={clip} />
            <circle cx={ax} cy={ay - 4} r={13} fill={COLORS.avatarSkin} clipPath={clip} />
            <circle cx={ax - 13} cy={ay - 3} r={2.5} fill={COLORS.avatarSkinShadow} clipPath={clip} />
            <circle cx={ax + 13} cy={ay - 3} r={2.5} fill={COLORS.avatarSkinShadow} clipPath={clip} />
            {isGroupA ? (
              <path d={`M ${ax - 13} ${ay - 8} Q ${ax - 8} ${ay - 22} ${ax} ${ay - 21} Q ${ax + 8} ${ay - 22} ${ax + 13} ${ay - 8} Q ${ax + 6} ${ay - 14} ${ax} ${ay - 16} Q ${ax - 6} ${ay - 14} ${ax - 13} ${ay - 8} Z`} fill={avatarHairColor} clipPath={clip} />
            ) : (
              <path d={`M ${ax - 13} ${ay - 8} Q ${ax - 11} ${ay - 23} ${ax - 4} ${ay - 22} Q ${ax} ${ay - 25} ${ax + 4} ${ay - 22} Q ${ax + 11} ${ay - 23} ${ax + 13} ${ay - 8} Q ${ax + 5} ${ay - 15} ${ax} ${ay - 17} Q ${ax - 5} ${ay - 15} ${ax - 13} ${ay - 8} Z`} fill={avatarHairColor} clipPath={clip} />
            )}
            <circle cx={ax - 4.5} cy={ay - 4.5} r={2} fill={COLORS.avatarFeature} clipPath={clip} />
            <circle cx={ax + 4.5} cy={ay - 4.5} r={2} fill={COLORS.avatarFeature} clipPath={clip} />
            <circle cx={ax - 3.8} cy={ay - 5.2} r={0.7} fill="white" clipPath={clip} />
            <circle cx={ax + 5.2} cy={ay - 5.2} r={0.7} fill="white" clipPath={clip} />
            <path d={`M ${ax - 3.5} ${ay - 0.5} Q ${ax} ${ay + 2} ${ax + 3.5} ${ay - 0.5}`} stroke={COLORS.avatarMouth} strokeWidth="1.2" fill="none" clipPath={clip} />
            {isGroupA && (
              <g clipPath={clip}>
                <rect x={ax - 8.5} y={ay - 7.5} width={6} height={4.5} rx={1.5} fill="none" stroke={avatarGlassesColor} strokeWidth="0.85" />
                <rect x={ax + 2.5} y={ay - 7.5} width={6} height={4.5} rx={1.5} fill="none" stroke={avatarGlassesColor} strokeWidth="0.85" />
                <line x1={ax - 2.5} y1={ay - 5.5} x2={ax + 2.5} y2={ay - 5.5} stroke={avatarGlassesColor} strokeWidth="0.85" />
              </g>
            )}
            <circle cx={ax} cy={ay} r={r} fill="none" stroke={strokeColor} strokeWidth={strokeWidth} />
          </g>
        );

        return (
          <g
            key={agent.id}
            transform={`translate(${pos.x}, ${pos.y})`}
            className={`transition-all duration-300 ${mode !== 'admin' && onNodeClick ? 'cursor-pointer hover:opacity-80' : ''}`}
            onMouseEnter={() => mode !== 'admin' && setHoveredNode(agent.id)}
            onMouseLeave={() => mode !== 'admin' && setHoveredNode(null)}
            onClick={() => {
              if (mode !== 'admin') {
                onNodeClick?.(agent.id);
              }
            }}
          >
            {/* Glow Aura */}
            {isDecisionMaker && (
              <circle
                r={r + 4}
                fill="none"
                stroke={COLORS.highlight}
                strokeWidth="4"
                strokeOpacity="0.6"
                filter="url(#glow)"
              >
                <animate attributeName="stroke-opacity" values="0.6;0.2;0.6" dur="2s" repeatCount="indefinite" />
                <animate attributeName="r" values={`${r + 4};${r + 8};${r + 4}`} dur="2s" repeatCount="indefinite" />
              </circle>
            )}

            {isOpponent && (
              <circle
                r={r + 4}
                fill="none"
                stroke={COLORS.rolePartnerHighlight}
                strokeWidth="4"
                strokeOpacity="0.6"
                filter="url(#glow)"
              >
                <animate attributeName="stroke-opacity" values="0.6;0.2;0.6" dur="2s" repeatCount="indefinite" />
                <animate attributeName="r" values={`${r + 4};${r + 8};${r + 4}`} dur="2s" repeatCount="indefinite" />
              </circle>
            )}

            {/* ── Node Body ── */}
            <g transform={`translate(${-pos.x}, ${-pos.y})`}>
              {avatarBody}
            </g>

            {/* ── Group Badge (with Role if applicable) ── */}
            {(() => {
              const baseName = agent.group === 'KMT' ? groupNames.KMT : groupNames.DPP;

              let roleTag = null;
              let roleFill = '';
              const badgeWidth = badgeWidthOf(agent.id); // 72 group name only; 118 / 138 with 您 / 搭檔

              if (isDecisionMaker) {
                roleTag = 'YOU';
                roleFill = COLORS.highlight; // yellow/amber
              } else if (isOpponent) {
                roleTag = 'Partner';
                roleFill = COLORS.rolePartnerHighlight;
              }

              // Use white pill with colored text
              const badgeFill = 'white';
              const strokeColor = roleTag ? roleFill : groupColor; // Match border to role color if role exists

              return (
                <g transform={`translate(0, ${r - 2})`}>
                  <rect x={-badgeWidth / 2} y="-22" width={badgeWidth} height="26" rx="13" fill={badgeFill} stroke={strokeColor} strokeWidth="1.5" opacity="0.95" />
                  <text y="-9" dominantBaseline="central" textAnchor="middle" fontSize="16" className="font-[800] pointer-events-none" style={{ textTransform: roleTag ? 'none' : 'uppercase' }}>
                    {roleTag ? (
                      <>
                        <tspan className="uppercase tracking-wider font-black" fill={roleFill}>{roleTag === 'YOU' ? '您' : '搭檔'}</tspan>
                        <tspan className="opacity-50 font-normal mx-1" fill={COLORS.neutral}> · </tspan>
                        <tspan className="uppercase tracking-widest" fill={groupColor}>{baseName}</tspan>
                      </>
                    ) : (
                      <tspan className="tracking-widest" fill={groupColor}>{baseName}</tspan>
                    )}
                  </text>
                </g>
              );
            })()}

            {/* ── Hover Tooltip ── */}
            {hoveredNode === agent.id && (
              <foreignObject x="-60" y="-90" width="120" height="52" className="pointer-events-none overflow-visible">
                <div style={{ background: 'white', border: `2px solid ${groupColor}`, borderRadius: '10px', padding: '5px 8px', boxShadow: `0 4px 12px ${COLORS.blackShadow15}`, textAlign: 'center', fontSize: '11px', fontWeight: 700, color: groupColor, whiteSpace: 'nowrap', lineHeight: 1.4 }}>
                  <div style={{ fontSize: '9px', fontWeight: 600, color: COLORS.neutral, textTransform: 'uppercase', letterSpacing: '0.05em' }}>群組</div>
                  <div>{agent.group === 'KMT' ? groupNames.KMT : groupNames.DPP}</div>
                </div>
                <svg style={{ position: 'absolute', bottom: 0, left: '50%', transform: 'translateX(-50%)' }} width="12" height="6">
                  <polygon points="0,0 12,0 6,6" fill={groupColor} />
                </svg>
              </foreignObject>
            )}


          </g>
        );
      })}

      {/* ── Edges (Layer 5: Bubbles — above nodes) ───────────────────────── */}
      {ALL_EDGES.map(edge => {
        const start = positions[edge.source];
        const end = positions[edge.target];
        // Survey mode: Use scenario.activeEdgeIds (for Mixed Mode support)
        const activeEdges = (mode === 'survey' && scenario?.activeEdgeIds) || setup?.activeEdgeIds || [];
        const isActive = activeEdges.includes(edge.id);
        const opacity = getEdgeOpacity(edge.id);

        const { cx: midX, cy: midY } = routes[edge.id].pill;

        const isGradualMode = revealedEdgeIds !== undefined;
        const isRevealed = isGradualMode ? revealedEdgeIds!.has(edge.id) : true;
        const isUnrevealedActive = isActive && isGradualMode && !isRevealed;

        let showBubble = false;
        let bubbleLabel = '';
        let bubbleColor = 'transparent';
        if (isActive && mode === 'survey' && scenario && isRevealed) {
          const state = scenario.edgeStates[edge.id];
          showBubble = true;
          bubbleLabel = state === 'give' ? '給予' : '不給予';
          bubbleColor = state === 'give' ? COLORS.coop : COLORS.defect;
        }

        if (!showBubble && !isUnrevealedActive) return null;

        return (
          <g
            key={`bubble-${edge.id}`}
            onClick={() => {
              if (mode === 'admin') {
                onEdgeClick?.(edge.id);
              } else if (isUnrevealedActive && onEdgeReveal) {
                onEdgeReveal(edge.id);
              }
            }}
            className={`${mode === 'admin'
              ? 'cursor-pointer hover:opacity-80'
              : isUnrevealedActive
                ? 'cursor-pointer'
                : ''
              } transition-all duration-300`}
            style={{ opacity }}
          >
            {/* Revealed: COOP/DEFECT bubble */}
            {showBubble && (
              <g transform={`translate(${midX}, ${midY})`}>
                <rect x="-34" y="-15" width="68" height="30" rx="15" fill={bubbleColor} stroke="white" strokeWidth="1.5" />
                <text
                  textAnchor="middle"
                  y="8"
                  fontSize="18"
                  fontWeight="800"
                  fill={bubbleLabel === '給予' ? 'white' : '#374151'}
                >
                  {bubbleLabel}
                </text>
              </g>
            )}

            {/* Unrevealed active edge: pulsing '?' prompt */}
            {isUnrevealedActive && (
              <g transform={`translate(${midX}, ${midY})`}>
                {/* Larger invisible tap target around the marker (REQ-409.3) */}
                <circle r="20" fill="transparent" />
                {/* Outer Glow */}
                <circle r="16" fill={COLORS.blue} fillOpacity="0.2">
                  <animate attributeName="r" values="15;19;15" dur="2s" repeatCount="indefinite" />
                  <animate attributeName="fill-opacity" values="0.2;0.4;0.2" dur="2s" repeatCount="indefinite" />
                </circle>
                <circle r="13" fill="white" stroke={COLORS.blue} strokeWidth="2.5" className="shadow-lg">
                  <animate attributeName="stroke-width" values="2.5;3.5;2.5" dur="1.4s" repeatCount="indefinite" />
                </circle>
                <text textAnchor="middle" y="6.5" fontSize="18" className="font-black fill-blue-600" style={{ filter: `drop-shadow(0px 1px 1px ${COLORS.blackShadow10})` }}>?</text>
              </g>
            )}
          </g>
        );
      })}

      {/* ── Decision Edge (Layer 6: Bubble — above nodes) ──────────────── */}
      {!hideDecisionEdge && mode === 'survey' && setup.focalNode && setup.opponentNode && (() => {
        const startNode = setup.focalNode as AgentId;
        const endNode = setup.opponentNode as AgentId;

        const start = positions[startNode];
        const end = positions[endNode];
        if (!start || !end) return null;

        const visualDecision = isDragging && localDecision !== null ? localDecision : decision;
        let decisionColor: string;
        let edgeOpacity = 1;

        if (!hasInteracted) {
          decisionColor = COLORS.highlight;
          edgeOpacity = 0.5;
        } else if (visualDecision > 50) {
          decisionColor = COLORS.coop;
          edgeOpacity = 0.4 + (0.6 * (visualDecision - 50) / 50);
        } else if (visualDecision < 50) {
          decisionColor = COLORS.defect;
          edgeOpacity = 0.4 + (0.6 * (50 - visualDecision) / 50);
        } else {
          decisionColor = COLORS.highlight;
          edgeOpacity = 0.5;
        }

        const dist = distance(start, end);
        if (!Number.isFinite(dist) || dist <= 1e-6) return null;

        const { cx: bx, cy: by } = routes['decision-edge'].pill;

        return (
          <g style={{ transition: 'all 0.3s ease' }}>
            <g
              transform={`translate(${bx}, ${by})`}
              style={{
                transition: isDragging ? 'none' : 'all 0.3s cubic-bezier(0.175, 0.885, 0.32, 1.275)',
                cursor: onDecisionChange ? (isDragging ? 'grabbing' : 'grab') : 'default'
              }}
              onPointerDown={handlePointerDown}
              onMouseEnter={() => onDecisionChange && setIsHoveringDecision(true)}
              onMouseLeave={() => setIsHoveringDecision(false)}
            >
              {/* Directional pulsing arrows */}
              {onDecisionChange && (
                <g>
                  {/* To Defect (-) */}
                  {(!isDragging || dragDirection === 'minus') && (
                    <g>
                      {!isDragging && (
                        <>
                          <animate attributeName="opacity" values="0.8;0.2;0.8" dur="1.5s" repeatCount="indefinite" />
                          <animate attributeName="transform" values="translate(0,0); translate(-4,0); translate(0,0)" dur="1.5s" repeatCount="indefinite" additive="sum" />
                        </>
                      )}
                      <path d="M -46 0 L -40 -5 L -40 5 Z" fill={decisionColor} />
                    </g>
                  )}
                  {/* To Cooperate (+) */}
                  {(!isDragging || dragDirection === 'plus') && (
                    <g>
                      {!isDragging && (
                        <>
                          <animate attributeName="opacity" values="0.8;0.2;0.8" dur="1.5s" repeatCount="indefinite" />
                          <animate attributeName="transform" values="translate(0,0); translate(4,0); translate(0,0)" dur="1.5s" repeatCount="indefinite" additive="sum" />
                        </>
                      )}
                      <path d="M 46 0 L 40 -5 L 40 5 Z" fill={decisionColor} />
                    </g>
                  )}
                </g>
              )}

              {/* Pulsing Halo (when idle or hovering) */}
              {onDecisionChange && !isDragging && (
                <circle
                  r={isHoveringDecision ? 28 : 24}
                  fill="none"
                  stroke={decisionColor}
                  strokeWidth="2"
                  strokeOpacity="0.4"
                  style={{ transition: 'all 0.2s ease' }}
                >
                  <animate attributeName="r" values={isHoveringDecision ? '28;32;28' : '24;28;24'} dur="2s" repeatCount="indefinite" />
                  <animate attributeName="stroke-opacity" values="0.4;0.1;0.4" dur="2s" repeatCount="indefinite" />
                </circle>
              )}

              {/* Large transparent hit area for easier grabbing */}
              <circle r="40" fill="transparent" className="cursor-pointer" />

              {/* Main Bubble - Matches standard edge style */}
              <rect
                x="-40"
                y="-15"
                width="80"
                height="30"
                rx="15"
                fill={decisionColor}
                fillOpacity={edgeOpacity}
                stroke="white"
                strokeOpacity={edgeOpacity}
                strokeWidth={isDragging ? 3 : 2}
                className="shadow-md"
                style={{ transition: 'fill 0.3s ease, stroke-width 0.2s ease, fill-opacity 0.3s ease, stroke-opacity 0.3s ease' }}
              />

              <text
                textAnchor="middle"
                y="8"
                fontSize="18"
                fontWeight="800"
                className="pointer-events-none"
                fill={hasInteracted && visualDecision < 50 ? '#374151' : 'white'}
                style={{ transition: 'all 0.2s ease' }}
              >
                {!hasInteracted ? '未決策' : visualDecision > 50 ? '給予' : visualDecision < 50 ? '不給予' : '中立'}
              </text>
            </g>
          </g>
        );
      })()}

      {/* ── Arrow Tips (last layer: always on top of nodes) ── */}
      {ALL_EDGES.map(edge => {
        const start = positions[edge.source];
        const end = positions[edge.target];
        const activeEdges = (mode === 'survey' && scenario?.activeEdgeIds) || setup?.activeEdgeIds || [];
        const isActive = activeEdges.includes(edge.id);
        const color = getEdgeColor(edge.id);
        const opacity = getEdgeOpacity(edge.id);
        if (opacity === 0 || color === 'transparent') return null;

        const isGradualMode = revealedEdgeIds !== undefined;
        const isRevealed = isGradualMode ? revealedEdgeIds!.has(edge.id) : true;
        const isUnrevealedActive = isActive && isGradualMode && !isRevealed;
        const arrowColor = isUnrevealedActive ? COLORS.neutral : color;
        if (arrowColor === 'transparent') return null;

        const { nearEnd: pNearEnd, end: pEnd } = routes[edge.id];

        return (
          <path
            key={`arrow-tip-${edge.id}`}
            d={`M ${pNearEnd.x} ${pNearEnd.y} L ${pEnd.x} ${pEnd.y}`}
            stroke={arrowColor}
            strokeWidth={isActive ? 3 : 2}
            fill="none"
            opacity={opacity}
            markerEnd={`url(#arrow-${arrowColor.replace('#', '')})`}
          />
        );
      })}

      {/* Decision edge arrow tip */}
      {!hideDecisionEdge && mode === 'survey' && setup.focalNode && setup.opponentNode && (() => {
        const start = positions[setup.focalNode as AgentId];
        const end = positions[setup.opponentNode as AgentId];
        if (!start || !end) return null;
        const dist = distance(start, end);
        if (!Number.isFinite(dist) || dist <= 1e-6) return null;

        const visualDecision = isDragging && localDecision !== null ? localDecision : decision;
        let decisionColor: string;
        let edgeOpacity = 1;
        if (!hasInteracted) {
          decisionColor = COLORS.highlight;
          edgeOpacity = 0.5;
        } else if (visualDecision > 50) {
          decisionColor = COLORS.coop;
          edgeOpacity = 0.4 + (0.6 * (visualDecision - 50) / 50);
        } else if (visualDecision < 50) {
          decisionColor = COLORS.defect;
          edgeOpacity = 0.4 + (0.6 * (50 - visualDecision) / 50);
        } else {
          decisionColor = COLORS.highlight;
          edgeOpacity = 0.5;
        }

        const { nearEnd: pNearEnd, end: pEnd } = routes['decision-edge'];

        return (
          <path
            d={`M ${pNearEnd.x} ${pNearEnd.y} L ${pEnd.x} ${pEnd.y}`}
            stroke={decisionColor}
            strokeWidth="4"
            fill="none"
            strokeOpacity={edgeOpacity}
            markerEnd={`url(#arrow-${decisionColor.replace('#', '')})`}
            style={{ transition: 'stroke 0.3s ease, stroke-opacity 0.3s ease' }}
          />
        );
      })()}
    </svg>
  );
};

export default NetworkGraph;