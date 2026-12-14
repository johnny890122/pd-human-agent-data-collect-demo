// Screenshot + measure every survey network layout × edge combination (see gallery.tsx).
// Usage: node scripts/graph-gallery/capture.mjs [--no-sheets] [--compare-only] [--out <dir>]   (GALLERY_KMAX=4)
// Writes <out>/compare-reported.png, single-edges.png, sweep/k<k>-<n>.png and report.json; prints a summary.
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const OUT = path.resolve(args.includes('--out') ? args[args.indexOf('--out') + 1] : path.join(ROOT, 'test-results/graph-gallery'));
const PORT = Number(process.env.GALLERY_PORT || 3200);
const PAGE = `http://localhost:${PORT}/scripts/graph-gallery/index.html`;
// The survey shows at most 4 edges per question (2026-12 decision), so only k = 1..4 is checked
const KMAX = Number(process.env.GALLERY_KMAX || 4);
const TAILWIND_CACHE = path.join(ROOT, 'docs/irb/screenshots/.cache/tailwindcss-cdn.js');

// Scenarios from the 2026-12 feedback screenshots, as compare-view specs (title|layout|edge=g/n,...)
const REPORTED = process.env.GALLERY_COMPARE || [
  '回報 1（第 2 題）|5|KMT2-DPP4=g,DPP4-KMT2=n,KMT2-DPP3=n,KMT1-KMT2=n',
  '回報 2（第 8 題）|5|KMT2-DPP4=n,KMT2-DPP3=g,KMT1-KMT2=g,DPP4-KMT1=n',
  '回報 3（第 13 題）|0|KMT1-KMT2=n,KMT1-DPP3=n,DPP4-KMT1=g,KMT1-DPP4=g',
].join(';');

// ── Geometry helpers ───────────────────────────────────────────────────────────
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const angle = (u, v) => {
  const c = (u[0] * v[0] + u[1] * v[1]) / (Math.hypot(...u) * Math.hypot(...v));
  return (Math.acos(Math.max(-1, Math.min(1, c))) * 180) / Math.PI;
};
const inRect = (p, b, pad = 0) => Math.abs(p[0] - b.cx) <= b.w / 2 + pad && Math.abs(p[1] - b.cy) <= b.h / 2 + pad;
const rectsOverlap = (a, b) => Math.abs(a.cx - b.cx) < (a.w + b.w) / 2 && Math.abs(a.cy - b.cy) < (a.h + b.h) / 2;
const rectHitsCircle = (b, c, r) => {
  const nx = Math.max(b.cx - b.w / 2, Math.min(c.x, b.cx + b.w / 2));
  const ny = Math.max(b.cy - b.h / 2, Math.min(c.y, b.cy + b.h / 2));
  return Math.hypot(nx - c.x, ny - c.y) < r;
};
const badgeOf = n => ({ cx: n.x, cy: n.y + 31, w: n.badgeW, h: 26 }); // NetworkGraph: pill at y + (r-2) - 22, 26 high
const segCross = (p, p2, q, q2) => {
  const d = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  return d(p, p2, q) * d(p, p2, q2) < 0 && d(q, q2, p) * d(q, q2, p2) < 0;
};
/** Crossing points of two polylines, ignoring the zone right around any node (arrows meeting at a node). */
const crossings = (a, b, nodes) => {
  let n = 0;
  for (let i = 1; i < a.length; i++) for (let j = 1; j < b.length; j++) {
    if (!segCross(a[i - 1], a[i], b[j - 1], b[j])) continue;
    if (nodes.some(nd => dist(a[i], [nd.x, nd.y]) < nd.r + 10)) continue;
    n++;
  }
  return n;
};

function selfCheck() {
  assert.equal(crossings([[0, 0], [10, 10]], [[0, 10], [10, 0]], []), 1);
  assert.equal(crossings([[0, 0], [10, 10]], [[0, 1], [10, 11]], []), 0);
  assert.ok(rectHitsCircle({ cx: 0, cy: 0, w: 10, h: 10 }, { x: 8, y: 0 }, 4));
  assert.ok(!rectHitsCircle({ cx: 0, cy: 0, w: 10, h: 10 }, { x: 10, y: 0 }, 4));
  assert.equal(Math.round(angle([1, 0], [0, 1])), 90);
}

// ── Per-edge and pairwise problems for one layout ───────────────────────────────
// Thresholds: a calm arc leaves and enters within ~45° of the straight line; 75°+ reads as a loop.
const LOOP_ANGLE = 75;
function analyseGraph(g) {
  const nodes = Object.values(g.nodes);
  const edge = {};
  for (const [id, e] of Object.entries(g.edges)) {
    const s = g.nodes[e.source], t = g.nodes[e.target], pts = e.pts, n = pts.length - 1;
    const chord = [t.x - s.x, t.y - s.y];
    const depart = angle([pts[4][0] - pts[0][0], pts[4][1] - pts[0][1]], chord);
    const arrive = angle([pts[n][0] - pts[n - 4][0], pts[n][1] - pts[n - 4][1]], chord);
    const len = pts.slice(1).reduce((sum, p, i) => sum + dist(p, pts[i]), 0);
    const stretch = len / (Math.hypot(...chord) - 2 * s.r - 2);
    // Max distance from the straight line between the centres, relative to its length
    const L = Math.hypot(...chord);
    const bulge = Math.max(...pts.map(p => Math.abs((p[0] - s.x) * chord[1] - (p[1] - s.y) * chord[0]) / L)) / L;
    const others = Object.entries(g.nodes).filter(([nid]) => nid !== e.source && nid !== e.target).map(([, nd]) => nd);
    const throughNode = others.filter(nd => pts.some(p => dist(p, [nd.x, nd.y]) < nd.r + 2 || inRect(p, badgeOf(nd)))).map(nd => nd.name);
    const b = g.bubbles[id];
    const bubbleOnNode = nodes.filter(nd => rectHitsCircle(b, nd, nd.r + 2) || rectsOverlap(b, badgeOf(nd))).map(nd => nd.name);
    // Arrowheads are drawn above the nodes, so a head landing on the target's name badge covers it.
    // Marker: tip 2 px past the path end, base 20 px back, 16 px wide.
    const dir = [(pts[n][0] - pts[n - 1][0]), (pts[n][1] - pts[n - 1][1])], dl = Math.hypot(...dir) || 1;
    const [ux, uy] = [dir[0] / dl, dir[1] / dl];
    const head = [[pts[n][0] + 2 * ux, pts[n][1] + 2 * uy], [pts[n][0] - 20 * ux - 8 * uy, pts[n][1] - 20 * uy + 8 * ux], [pts[n][0] - 20 * ux + 8 * uy, pts[n][1] - 20 * uy - 8 * ux]];
    const arrowOnBadge = head.some(p => inRect(p, badgeOf(t)));
    const bubbleOnOwnArrow = head.some(p => inRect(p, b)); // the edge's own label covers its arrowhead
    const issues = [];
    if (depart > LOOP_ANGLE || arrive > LOOP_ANGLE) issues.push('loop');
    if (arrowOnBadge) issues.push('arrowOnBadge');
    if (bubbleOnOwnArrow) issues.push('bubbleOnOwnArrow');
    if (throughNode.length) issues.push('throughNode');
    if (bubbleOnNode.length) issues.push('bubbleOnNode');
    edge[id] = { label: g.labels[id], depart: +depart.toFixed(0), arrive: +arrive.toFixed(0), stretch: +stretch.toFixed(2), bulge: +bulge.toFixed(2), throughNode, bubbleOnNode, issues };
  }
  const ids = Object.keys(g.edges);
  const pairs = [];
  for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
    const [a, b] = [ids[i], ids[j]], ea = g.edges[a], eb = g.edges[b];
    const issues = [];
    if (rectsOverlap(g.bubbles[a], g.bubbles[b])) issues.push('bubbleOverlap');
    if (eb.pts.some(p => inRect(p, g.bubbles[a], 1)) || ea.pts.some(p => inRect(p, g.bubbles[b], 1))) issues.push('bubbleOnOtherEdge');
    const reverse = ea.source === eb.target && ea.target === eb.source;
    const x = crossings(ea.pts, eb.pts, nodes);
    if (x && reverse) issues.push('reversePairCross');
    else if (x) issues.push('cross');
    if (issues.length) pairs.push({ a, b, labels: [g.labels[a], g.labels[b]], issues });
  }
  return { edge, pairs };
}

const TYPES = ['loop', 'arrowOnBadge', 'bubbleOnOwnArrow', 'throughNode', 'bubbleOnNode', 'bubbleOverlap', 'bubbleOnOtherEdge', 'reversePairCross', 'cross'];
const SEVERE = ['loop', 'arrowOnBadge', 'bubbleOnOwnArrow', 'throughNode', 'bubbleOnNode', 'bubbleOverlap', 'bubbleOnOtherEdge', 'reversePairCross'];

/** Problems in one drawn cell, for the reveal phase (no decision edge) and the decision phase (with it). */
function cellIssues(g) {
  const { edge, pairs } = analyseGraph(g);
  const phase = withDec => {
    const found = new Set();
    Object.entries(edge).forEach(([id, e]) => { if (withDec || id !== 'DEC') e.issues.forEach(t => found.add(t)); });
    pairs.forEach(p => { if (withDec || (p.a !== 'DEC' && p.b !== 'DEC')) p.issues.forEach(t => found.add(t)); });
    return [...found];
  };
  return { edge, pairs, reveal: phase(false), decision: phase(true) };
}

function tally(cells) {
  const byK = {};
  for (const c of cells) for (const [suffix, found] of [['', c.reveal], ['+DEC', c.decision]]) {
    const row = (byK[`${c.k}${suffix}`] ??= { n: 0, any: 0, ...Object.fromEntries(TYPES.map(t => [t, 0])) });
    row.n++;
    if (SEVERE.some(t => found.includes(t))) row.any++;
    found.forEach(t => row[t]++);
  }
  const pct = v => `${(100 * v).toFixed(0)}%`;
  const order = Object.keys(byK).sort((a, b) => a.endsWith('DEC') - b.endsWith('DEC') || parseInt(a) - parseInt(b));
  return Object.fromEntries(order.map(k => [k, Object.fromEntries(['any', ...TYPES].map(t => [t, pct(byK[k][t] / byK[k].n)]))]));
}

// ── Browser driving ─────────────────────────────────────────────────────────────
async function startVite() {
  const vite = spawn('npx', ['vite', '--port', String(PORT), '--strictPort'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  vite.stderr.on('data', d => process.stderr.write(d));
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(PAGE)).ok) return vite; } catch {}
    await new Promise(r => setTimeout(r, 500));
  }
  vite.kill();
  throw new Error(`Vite did not start on port ${PORT}`);
}

async function open(page, query, width, retry = true) {
  await page.setViewportSize({ width, height: 800 });
  try {
    await page.goto(`${PAGE}?${query}`);
    await page.waitForFunction(() => window.__ready === true, null, { timeout: 60_000 });
    await page.evaluate(() => document.fonts.ready);
  } catch (e) {
    // Vite reloads the page once when it re-optimises dependencies on a cold start
    if (!retry) throw e;
    await open(page, query, width, false);
  }
}

async function main() {
  selfCheck();
  await fs.mkdir(path.join(OUT, 'sweep'), { recursive: true });
  const tailwind = await fs.readFile(TAILWIND_CACHE, 'utf8');
  const vite = await startVite();
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage({ deviceScaleFactor: 2 });
    await page.route(/cdn\.tailwindcss\.com/, r => r.fulfill({ body: tailwind, contentType: 'application/javascript' }));
    page.on('pageerror', e => console.error('[page]', e.message));

    // The reported scenarios, reveal and decision phase side by side
    if (!args.includes('--no-sheets')) {
      await open(page, `compare=${encodeURIComponent(REPORTED)}`, 980);
      await page.screenshot({ path: path.join(OUT, 'compare-reported.png'), fullPage: true });
    }
    if (args.includes('--compare-only')) return;

    // 1. Measure every drawn cell: 6 layouts × every edge set, k = 1..KMAX, decision edge drawn
    //    (both phases are derived: the decision edge never moves the other edges)
    const cells = [];
    for (let k = 1; k <= KMAX; k++) {
      await open(page, `k=${k}&decision=1&size=120`, 1400);
      for (const g of await page.evaluate(() => window.__extract())) {
        const r = cellIssues(g);
        cells.push({ k, n: g.n, sheet: `k${k}-${String(Math.ceil(g.n / 64)).padStart(2, '0')}.png`, layout: g.layout, title: g.title,
          edges: Object.keys(g.edges).filter(id => id !== 'DEC').map(id => g.labels[id]), reveal: r.reveal, decision: r.decision,
          ...(k === 1 ? { edge: r.edge } : {}), pairs: r.pairs });
      }
    }
    const report = { generatedAt: new Date().toISOString(), loopAngle: LOOP_ANGLE, byK: tally(cells), cells };
    await fs.writeFile(path.join(OUT, 'report.json'), JSON.stringify(report));

    if (!args.includes('--no-sheets')) {
      // 2. Every single edge on its own
      const shot = async (query, file, cols, size) => {
        await open(page, `${query}&cols=${cols}&size=${size}`, cols * (size + 8) + 24);
        await page.screenshot({ path: path.join(OUT, file), fullPage: true });
      };
      await shot('layouts=0,1,2,3,4,5&k=1', 'single-edges.png', 9, 220);
      // 3. Full sweep: all 6 layouts × every edge set (k = 1..KMAX), 64 per sheet. Swapping the two
      //    look-alike KMT nodes still changes the force layout, so the 6 are all distinct pictures.
      const PER = 64, COLS = 8, SIZE = 220;
      for (let k = 1; k <= KMAX; k++) {
        const total = cells.filter(c => c.k === k).length;
        for (let off = 0, n = 1; off < total; off += PER, n++) {
          await shot(`layouts=0,1,2,3,4,5&k=${k}&offset=${off}&count=${PER}`, `sweep/k${k}-${String(n).padStart(2, '0')}.png`, COLS, SIZE);
        }
        process.stdout.write(`k=${k}: ${total} graphs\n`);
      }
    }
    printSummary(report);
  } finally {
    await browser.close();
    vite.kill();
  }
}

function printSummary({ cells, byK, loopAngle }) {
  console.log(`\nSingle edges (k=1; layout 0 = 搭檔在下, 2 = 右上, 4 = 左上). loop = leaves/enters > ${loopAngle}° off the straight line`);
  for (const c of cells.filter(c => c.k === 1 && c.layout % 2 === 0)) {
    const e = Object.values(c.edge).find(x => x.label !== '您→搭(決策)');
    console.log(`  [${c.layout}] ${e.label.padEnd(10)} depart ${String(e.depart).padStart(3)}° arrive ${String(e.arrive).padStart(3)}° stretch ${e.stretch} ${e.issues.length ? '⚠ ' + e.issues.join(',') : ''}${e.throughNode.length ? ' through ' + e.throughNode : ''}${e.bubbleOnNode.length ? ' pill-on ' + e.bubbleOnNode : ''}`);
  }
  console.log(`\nShare of the ${cells.length} pictures with each problem, per k (all 6 layouts). "+DEC" = decision phase, decision edge drawn too`);
  console.table(byK);
}

main().catch(e => { console.error(e); process.exit(1); });
