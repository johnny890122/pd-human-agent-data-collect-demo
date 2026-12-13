// Simulated pilot data check (NFR-9; docs/design.md Phases 55, 68, 69).
// Fills a local paired study (REQ-420: one 國民黨 pair, sessions 國國 + 國民) with simulated code holders
// of known behaviour (personas). Each holder takes both sessions on two devices; some come only once,
// drop-outs stop partway. Their codes lapse and codes are added as the admin page suggests until every
// scenario has its target of completed answers in each session (REQ-420.24). Then the research CSV and the payment ledger of both sessions
// are exported from the real admin page and every value is checked against what was sent — so data
// problems show up before real participants are recruited.
// Usage: npm run sim:data   (builds dist/ first)
// Env: SIM_MAX_K (2) SIM_PER_SESSION (10) SIM_TARGET (2) SIM_CONCURRENCY (8) SIM_SEED (1) SIM_PORT (3300)
// Output: test-results/sim/<timestamp>/ — report.md, research-國國.csv, research-國民.csv, payments-國國.csv,
//         payments-國民.csv, ground-truth.json, server.log
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { existsSync, createWriteStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { chromium } from 'playwright-core';
import { QUESTIONNAIRE } from '../../utils/questionnaire.js';
import { turnstileCookieValue } from '../turnstile-cookie.mjs';
import { payoffPoints, totalPayoutNtd, MIN_TOTAL_NTD, MAX_TOTAL_NTD } from '../../utils/payment.js';
import { SessionGroupModel } from '../../backend/models/SessionGroup.js';
import { SessionModel } from '../../backend/models/Session.js';
import { ScenarioModel } from '../../backend/models/Scenario.js';
import { SubmissionModel } from '../../backend/models/Submission.js';
import { RETURN_WINDOW_DAYS, normalizeCode, pairLabel } from '../../utils/pairCodes.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const env = (name, fallback) => Number(process.env[name] ?? fallback);
const PORT = env('SIM_PORT', 3300);
const BASE_URL = `http://localhost:${PORT}`;
const ADMIN_PASSWORD = 'sim-admin';
const STUDY = { party: 'KMT', maxK: env('SIM_MAX_K', 2), scenariosPerSession: env('SIM_PER_SESSION', 10), targetSizePerScenario: env('SIM_TARGET', 2) };
const CONCURRENCY = env('SIM_CONCURRENCY', 8);
const PLANTED_SLOPE = 0.6; // Conditional: p = 0.2 + 0.6 × share
const stamp = new Date().toLocaleString('sv').replace(/\D/g, '').replace(/^(\d{8})/, '$1_'); // local time, as the e2e
const OUT_DIR = path.join(ROOT, 'test-results/sim', stamp);

// ── Seeded randomness (mulberry32), so a run's personas and answers can be repeated ──
let seed = env('SIM_SEED', 1) >>> 0;
const rand = () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const normal = () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
const prob = (x) => Math.round(Math.min(1, Math.max(0, x)) * 100) / 100; // slider step 0.01
const ms = (median, spread = 0.4) => Math.max(0, Math.round(median * Math.exp(spread * normal())));
const giveShare = (edgeStates) => {
  const v = Object.values(edgeStates ?? {});
  return v.length ? v.filter((s) => s === 'give').length / v.length : 0;
};

const conditional = (sc) => prob(0.2 + PLANTED_SLOPE * giveShare(sc.edgeStates) + 0.08 * normal());
// `of20`: how many of every 20 participants get the persona. Handed out from a fixed deck, so
// every persona shows up in every run of 20+ (a random draw left whole personas out).
const PERSONAS = [
  { name: 'conditional', of20: 11, p: conditional, rt: () => ms(8000) },
  { name: 'cooperator', of20: 2, p: () => prob(0.9 + 0.05 * normal()), rt: () => ms(6000) },
  { name: 'defector', of20: 2, p: () => prob(0.1 + 0.05 * normal()), rt: () => ms(6000) },
  { name: 'straightliner', of20: 1, p: () => 0.5, rt: () => ms(3000, 0.2) },
  { name: 'speeder', of20: 1, p: () => prob(rand()), rt: () => 300 + Math.round(rand() * 1200) },
  { name: 'retrier', of20: 1, p: conditional, rt: () => ms(8000), retry: true },
  { name: 'dropout', of20: 2, p: conditional, rt: () => ms(8000), dropout: true },
];
const DECK = PERSONAS.flatMap((p) => Array(p.of20).fill(p));
// Interleave the deck (stride 7 is coprime with 20) so the rare personas are spread over the run
const personaOf = (n) => DECK[(n * 7) % DECK.length];

// ── API ──────────────────────────────────────────────────────────────────────
const PARTICIPANT = { Cookie: '' }; // REQ-102.1: signed cookie, set once the server is up
async function gql(query, variables = {}, headers = PARTICIPANT) {
  const response = await fetch(`${BASE_URL}/graphql`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ query, variables }),
  });
  const body = await response.json();
  if (body.errors?.length) throw new Error(body.errors.map((e) => e.message).join('; '));
  return body.data;
}

/**
 * One visit through the same calls the survey page makes: the code is taken at the start, not at the end
 * (REQ-420.14, .32). `stopAfter` answers, then the visit is left (a drop-out). Returns the visit's ground truth.
 */
async function visit({ code, groupId, persona, participantId, visitNo, stopAfter = Infinity }) {
  const { startMixedSession: s } = await gql(
    'mutation($g: ID!, $p: String, $c: String) { startMixedSession(groupId: $g, participantId: $p, code: $c) { sessionId assignedScenarios { _id edgeStates } } }',
    { g: groupId, p: participantId, c: code });
  const consent = { consentedAt: new Date().toISOString(), version: 'sim' }; // REQ-417
  const { startSurvey: sub } = await gql('mutation($s: ID!, $p: String, $c: ConsentInput) { startSurvey(sessionId: $s, participantId: $p, consent: $c) { _id } }', { s: s.sessionId, p: participantId, c: consent });
  const truth = {
    participantId, code, persona: persona.name, visit: visitNo, groupId, sessionId: s.sessionId, submissionId: sub._id,
    assigned: s.assignedScenarios.map((x) => x._id), answers: [], completed: false,
  };
  const save = 'mutation($id: ID!, $sc: ID!, $v: Float!, $t: Int!) { saveSurveyAnswer(submissionId: $id, scenarioId: $sc, cooperationProbability: $v, responseTime: $t) { _id } }';
  for (const scenario of s.assignedScenarios.slice(0, stopAfter)) {
    const answer = { scenarioId: scenario._id, p: persona.p(scenario), responseTime: persona.rt() };
    const vars = { id: sub._id, sc: answer.scenarioId, v: answer.p, t: answer.responseTime };
    await gql(save, vars);
    if (persona.retry) await gql(save, vars); // a network retry of the same confirm
    truth.answers.push(answer);
  }
  if (truth.answers.length < truth.assigned.length) return truth;
  const { drawRealisedRound: draw } = await gql('mutation($id: ID!) { drawRealisedRound(submissionId: $id) { payoutNtd } }', { id: sub._id });
  truth.email = `${participantId}@example.com`;
  // REQ-416: the option text
  truth.questionnaire = QUESTIONNAIRE.map((q) => ({ questionId: q.id, answer: q.options[Math.floor(rand() * q.options.length)] }));
  await gql(
    'mutation($id: ID!, $email: String!, $q: [QuestionnaireAnswerInput!]!) { completeSurvey(submissionId: $id, email: $email, questionnaire: $q) { _id } }',
    { id: sub._id, email: truth.email, q: truth.questionnaire });
  truth.completed = true;
  truth.shownPayoutNtd = draw.payoutNtd;
  return truth;
}

/**
 * Code holder `n`: one persona for both visits, each on its own device. Either session may come first
 * (REQ-420.13). A drop-out stops partway through visit 1 and never returns; others come once with ONCE_SHARE.
 */
async function codeHolder(n, code, groupIds) {
  const persona = personaOf(n);
  const once = !persona.dropout && rand() < ONCE_SHARE;
  const order = rand() < 0.5 ? groupIds : [...groupIds].reverse();
  const visits = [];
  for (const [i, groupId] of order.slice(0, persona.dropout || once ? 1 : 2).entries()) {
    const stopAfter = persona.dropout ? 1 + Math.floor(rand() * Math.max(1, STUDY.scenariosPerSession - 1)) : Infinity;
    visits.push(await visit({ code, groupId, persona, participantId: `sim-${String(n).padStart(4, '0')}-${i + 1}`, visitNo: i + 1, stopAfter }));
  }
  return { n, code, persona: persona.name, once, dropout: Boolean(persona.dropout), visits };
}

// ── Export through the admin page ────────────────────────────────────────────
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; } else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; } else if (c !== '\r') cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [header = [], ...body] = rows.filter((r) => r.some(Boolean));
  return { header, raw: text, rows: body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? '']))) };
}

/** Export CSV and Export Payments from each session's admin page, in Chrome. */
async function exportCsvs(groups, token) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const context = await browser.newContext({ acceptDownloads: true });
    await context.route(/cdn\.tailwindcss\.com|challenges\.cloudflare\.com/, (route) => route.abort());
    await context.addInitScript((t) => localStorage.setItem('token', t), token);
    const page = await context.newPage();
    const out = {};
    for (const { groupId, label } of groups) {
      await page.goto(`${BASE_URL}/admin/view/batch/${groupId}`);
      out[label] = {};
      for (const [button, kind] of [['Export CSV', 'research'], ['Export Payments', 'payments']]) {
        const el = page.getByRole('button', { name: button }).first();
        await el.waitFor({ state: 'visible', timeout: 30_000 });
        await page.waitForFunction((x) => !x.disabled, await el.elementHandle(), { timeout: 30_000 });
        const file = `${kind}-${label}.csv`;
        const [download] = await Promise.all([page.waitForEvent('download'), el.click({ force: true })]);
        await download.saveAs(path.join(OUT_DIR, file));
        out[label][kind] = parseCsv((await fs.readFile(path.join(OUT_DIR, file), 'utf8')).replace(/^﻿/, ''));
      }
    }
    return out;
  } finally {
    await browser.close();
  }
}

// ── The paired study (REQ-420; docs/design.md Phases 68, 69) ────────────────
const DAY_MS = 24 * 60 * 60 * 1000;
const ONCE_SHARE = 0.2; // code holders who never come back for the second visit
const MAX_ROUNDS = 12;
/** Rounds of code holders until the admin page suggests no more codes (REQ-420.29). */
async function runStudy({ db, admin }) {
  const { createPair: pair } = await gql('mutation($i: PairInput!) { createPair(input: $i) { pairId groupIds } }', {
    i: { name: `Simulated pair ${stamp}`, ...STUDY }, // no codeCount: the system gives it, as on the setup page (REQ-420.1)
  }, admin);
  const stateQuery = 'query($p: ID!) { pairCodes(pairId: $p) { stats { total paired waiting lapsed voided unused suggested progress } codes { code visits { status } } } }';
  const state = async () => (await gql(stateQuery, { p: pair.pairId }, admin)).pairCodes;
  const initialCodes = (await state()).stats.total;
  console.log(`Pair ${pair.pairId}: ${initialCodes} codes at creation, given by the system`);
  const holders = [];
  const added = [];
  let n = 0; // code holder number, for the persona
  let last;
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    const unused = (await state()).codes.filter((c) => c.visits.every((v) => v.status === 'not_started')).map((c) => c.code);
    let next = 0;
    await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
      while (next < unused.length) holders.push(await codeHolder(++n, unused[next++], pair.groupIds));
    }));
    // Time passes: every code not paired has its first visit moved past the return window, so it lapses (REQ-420.26)
    const unpaired = holders.filter((h) => h.visits.length < 2).map((h) => h.visits[0].sessionId);
    const past = new Date(Date.now() - (RETURN_WINDOW_DAYS + 1) * DAY_MS);
    await db.collection(SessionModel.collection.collectionName).updateMany({ _id: { $in: unpaired } }, { $set: { createdAt: past } });
    await db.collection(SubmissionModel.collection.collectionName).updateMany({ sessionId: { $in: unpaired }, isCompleted: true }, { $set: { completedAt: past } });
    last = await state();
    console.log(`  round ${round}: ${unused.length} codes used → ${last.stats.paired} paired, ${last.stats.lapsed} lapsed, suggested ${last.stats.suggested}`);
    if (!last.stats.suggested) break;
    await gql('mutation($p: ID!, $n: Int!) { addCodes(pairId: $p, count: $n) }', { p: pair.pairId, n: last.stats.suggested }, admin); // REQ-420.29
    added.push(last.stats.suggested);
  }
  return { pair, holders, added, initialCodes, stats: last.stats };
}

// ── Checks ───────────────────────────────────────────────────────────────────
const results = [];
const check = (id, label, expected, actual, pass = Object.is(expected, actual)) => {
  results.push({ id, label, expected, actual, pass: Boolean(pass) });
  console.log(`  ${pass ? '✓' : '✗'} ${id} ${label}${pass ? '' : ` — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`}`);
};
const observe = (label, actual) => {
  results.push({ id: 'obs', label, expected: '', actual, pass: true, note: true });
  console.log(`  ℹ ${label}: ${typeof actual === 'string' ? actual : JSON.stringify(actual)}`);
};
/** Up to 3 examples of what went wrong, so a failure points at the data. */
const firstBad = (list) => (list.length ? list.slice(0, 3) : 'none');
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : NaN; };
const sd = (xs) => { const m = xs.reduce((a, b) => a + b, 0) / xs.length; return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length); };
function slope(xs, ys) {
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let num = 0; let den = 0;
  xs.forEach((x, i) => { num += (x - mx) * (ys[i] - my); den += (x - mx) ** 2; });
  return num / den;
}
const round = (x, d = 3) => Math.round(x * 10 ** d) / 10 ** d;

async function runChecks({ db, pair, holders, added, initialCodes, stats, files, labels }) {
  const c = (Model) => db.collection(Model.collection.collectionName);
  const sessions = await c(SessionModel).find({ groupId: { $in: pair.groupIds } }).toArray();
  const subs = await c(SubmissionModel).find({ sessionId: { $in: sessions.map((x) => String(x._id)) } }).toArray();
  const scenarios = await c(ScenarioModel).find({ groupId: { $in: pair.groupIds } }).toArray();
  const groups = await c(SessionGroupModel).find({ _id: { $in: pair.groupIds } }).toArray();
  const truths = holders.flatMap((h) => h.visits);
  const subById = new Map(subs.map((s) => [String(s._id), s]));
  const sessionById = new Map(sessions.map((s) => [String(s._id), s]));
  const subOfSession = new Map(subs.map((s) => [String(s.sessionId), s]));
  const poolOf = new Map(scenarios.map((x) => [String(x._id), x.poolIndex]));
  const indexes = (session) => (session?.scenarioIds ?? []).map((id) => poolOf.get(String(id))).sort((a, b) => a - b).join(',');
  const completedTruths = truths.filter((t) => t.completed);
  // Both sessions' research CSVs read as one (each session's page exports its own)
  const csv = { header: files[labels[0].label].research.header, rows: labels.flatMap(({ label }) => files[label].research.rows) };

  console.log('\nData checks (both sessions of the pair)');
  check('D0', 'Every simulated visit has a submission in the DB', truths.length, truths.filter((t) => subById.has(t.submissionId)).length);

  const d1 = completedTruths.flatMap((t) => {
    const s = subById.get(t.submissionId);
    const ids = s?.results.map((r) => r.scenarioId) ?? [];
    const inSession = new Set((sessionById.get(t.sessionId)?.scenarioIds ?? []).map(String));
    const bad = [];
    if (ids.length !== t.assigned.length) bad.push(`${t.participantId}: ${ids.length}/${t.assigned.length} answers`);
    if (new Set(ids).size !== ids.length) bad.push(`${t.participantId}: duplicate answers`);
    if (ids.some((id) => !inSession.has(String(id)))) bad.push(`${t.participantId}: answer outside its session`);
    return bad;
  });
  check('D1', 'Completed submissions: one answer per assigned scenario, no duplicates, none outside the session', 'none', firstBad(d1));

  const d2 = truths.flatMap((t) => t.answers.flatMap((a) => {
    const r = subById.get(t.submissionId)?.results.find((x) => x.scenarioId === a.scenarioId);
    if (!r) return [`${t.participantId}: answer to ${a.scenarioId} missing`];
    if (r.cooperationProbability !== a.p || r.responseTime !== a.responseTime || !r.answeredAt) {
      return [`${t.participantId}: sent p=${a.p} rt=${a.responseTime}, stored p=${r.cooperationProbability} rt=${r.responseTime} at=${r.answeredAt}`];
    }
    return [];
  }));
  check('D2', 'Every stored answer (probability, response time, answeredAt) equals what was sent', 'none', firstBad(d2));

  const stored = new Map();
  for (const s of subs) for (const r of s.results) stored.set(r.scenarioId, (stored.get(r.scenarioId) ?? 0) + 1);
  const d3 = scenarios.filter((sc) => sc.responseCount !== (stored.get(String(sc._id)) ?? 0))
    .map((sc) => `${sc._id}: responseCount ${sc.responseCount}, stored ${stored.get(String(sc._id)) ?? 0}`);
  check('D3', 'Scenario.responseCount = stored answers (retries not counted twice)', 'none', firstBad(d3));

  const d4 = completedTruths.flatMap((t) => {
    const s = subById.get(t.submissionId);
    const bad = [];
    if (!s?.isCompleted) bad.push(`${t.participantId}: not completed`);
    if (s?.registrationCode !== t.code) bad.push(`${t.participantId}: code '${s?.registrationCode}', entered at the start '${t.code}'`);
    if (s?.email !== t.email) bad.push(`${t.participantId}: email`);
    if (!s?.consentedAt || s?.consentVersion !== 'sim' || !s?.deviceType) bad.push(`${t.participantId}: consent/device`);
    if (JSON.stringify(s?.questionnaire?.map(({ questionId, answer }) => ({ questionId, answer }))) !== JSON.stringify(t.questionnaire)) bad.push(`${t.participantId}: Q1–Q8`);
    return bad;
  });
  check('D4', 'Stored Q1–Q8, email, consent and device equal what was sent; the code entered at the start is stored as XXXX-XXXX (REQ-420.32)', 'none', firstBad(d4));

  const d5 = completedTruths.flatMap((t) => {
    const s = subById.get(t.submissionId);
    const r = s?.realisedRoundIndex;
    const expected = totalPayoutNtd(payoffPoints(s?.myDecisions?.[r], s?.opponentDecisions?.[r]));
    const bad = [];
    if (s?.myDecisions?.length !== s?.results.length) bad.push(`${t.participantId}: ${s?.myDecisions?.length} decisions for ${s?.results.length} answers`);
    if (s?.payoutNtd !== expected || s?.payoutNtd !== t.shownPayoutNtd) bad.push(`${t.participantId}: stored ${s?.payoutNtd}, rule ${expected}, shown ${t.shownPayoutNtd}`);
    if (!(s?.payoutNtd >= MIN_TOTAL_NTD && s?.payoutNtd <= MAX_TOTAL_NTD)) bad.push(`${t.participantId}: ${s?.payoutNtd} outside ${MIN_TOTAL_NTD}–${MAX_TOTAL_NTD}`);
    return bad;
  });
  check('D5', 'Every payout follows the payment rule and was the amount shown (REQ-408)', 'none', firstBad(d5));

  // D6 — research CSVs vs DB
  const rowsBySub = new Map();
  for (const row of csv.rows) rowsBySub.set(row['Submission ID'], [...(rowsBySub.get(row['Submission ID']) ?? []), row]);
  const expectedRows = subs.reduce((n, s) => n + Math.max(1, s.results.length), 0);
  check('D6', `Research CSVs (${labels.map((l) => l.label).join(' + ')}): one row per stored answer (+1 per submission without answers)`, expectedRows, csv.rows.filter((r) => subById.has(r['Submission ID'])).length);
  const d6 = [];
  const required = ['Session ID', 'Participant ID', 'Scenario ID', 'Scenario Index', 'Edge States (JSON)', 'Cooperation Probability', 'Response Time (ms)', 'Answered At', 'Registration Code', 'Email', ...QUESTIONNAIRE.map((q) => q.id), 'Consented At', 'Consent Version', 'Device Type', 'Submission Completed At', 'Visit', 'Visit Started At', 'Pool Index'];
  for (const { label } of labels) for (const col of required) if (!files[label].research.header.includes(col)) d6.push(`${label}: missing column ${col}`);
  for (const s of subs) {
    const session = sessionById.get(String(s.sessionId));
    for (const r of s.results) {
      const row = rowsBySub.get(String(s._id))?.find((x) => x['Scenario ID'] === r.scenarioId);
      if (!row) { d6.push(`${s.participantId}/${r.scenarioId}: no row`); continue; }
      if (Number(row['Cooperation Probability']) !== r.cooperationProbability) d6.push(`${s.participantId}: p ${row['Cooperation Probability']} ≠ ${r.cooperationProbability}`);
      if (Number(row['Response Time (ms)']) !== r.responseTime || row['Response Time (ms)'] === '') d6.push(`${s.participantId}: RT '${row['Response Time (ms)']}' ≠ ${r.responseTime}`);
      if (row['Answered At'] !== r.answeredAt?.toISOString()) d6.push(`${s.participantId}: Answered At '${row['Answered At']}' is not the ISO time ${r.answeredAt?.toISOString()} (BUG-017)`);
      if (row['Submission Completed'] !== String(Boolean(s.isCompleted))) d6.push(`${s.participantId}: completed flag`);
      // REQ-420.36
      if (row.Visit !== String(session?.metadata.visit) || row['Visit Started At'] !== session?.createdAt.toISOString() || row['Pool Index'] !== String(poolOf.get(r.scenarioId))) {
        d6.push(`${s.participantId}/${r.scenarioId}: visit ${row.Visit}, started ${row['Visit Started At']}, pool ${row['Pool Index']}`);
      }
      if (s.isCompleted) {
        if (row['Registration Code'] !== s.registrationCode) d6.push(`${s.participantId}: code '${row['Registration Code']}'`);
        for (const q of QUESTIONNAIRE) if (row[q.id] !== s.questionnaire?.find((a) => a.questionId === q.id)?.answer) d6.push(`${s.participantId}: ${q.id}`);
        for (const col of required) if (csv.header.includes(col) && row[col] === '') d6.push(`${s.participantId}: empty ${col}`);
      }
    }
  }
  check('D6', 'Research CSV cells match the DB (incl. Visit, Visit Started At, Pool Index, REQ-420.36); required columns filled for completed submissions', 'none', firstBad(d6));
  // REQ-362 (2026-11-19): the research CSV carries the email next to the registration code
  const wrongEmail = completedTruths.filter((t) => (rowsBySub.get(t.submissionId) ?? []).some((row) => row.Email !== t.email)).map((t) => t.participantId);
  check('D6', 'Research CSV Email column equals the email sent (REQ-362)', 'none', firstBad(wrongEmail));

  // D7 — each session's payment ledger
  for (const { groupId, label } of labels) {
    const ledger = files[label].payments;
    const payable = subs.filter((s) => sessionById.get(String(s.sessionId))?.groupId === groupId && s.isCompleted && !s.isInvalid);
    check('D7', `Ledger ${label} = completed, valid submissions (no drop-outs, no duplicates)`, JSON.stringify(payable.map((s) => String(s._id)).sort()), JSON.stringify(ledger.rows.map((r) => r['Submission ID']).sort()));
    check('D7', `Ledger ${label} total = Σ stored payouts (NTD)`, payable.reduce((a, s) => a + s.payoutNtd, 0), ledger.rows.reduce((a, r) => a + Number(r['Total Payout (NTD)'] || 0), 0));
    const bad = ledger.rows.filter((r) => {
      const session = sessionById.get(String(subById.get(r['Submission ID'])?.sessionId));
      return r.Visit !== String(session?.metadata.visit) || r['Pool Indexes'].split(';').map(Number).sort((a, b) => a - b).join(',') !== indexes(session);
    }).map((r) => r['Submission ID']);
    check('D7', `Ledger ${label}: Visit and Pool Indexes match the DB on all ${ledger.rows.length} rows (REQ-420.36)`, 'none', firstBad(bad));
  }

  // D8 — design coverage, counted per session in completed answers (REQ-420.24)
  const byCode = new Map();
  for (const x of sessions) byCode.set(x.metadata.code, [...(byCode.get(x.metadata.code) ?? []), x]);
  const paired = [...byCode.values()].filter((list) => list.length === 2 && list.every((x) => subOfSession.get(String(x._id))?.isCompleted));
  const perIndex = new Array(groups[0].totalScenarios).fill(0); // paired people, for the observations
  for (const list of paired) for (const id of list[0].scenarioIds) perIndex[poolOf.get(String(id))]++;
  // per session (in the pair's order, as stats.progress): completed, valid answers per pool position
  const donePerSession = pair.groupIds.map((groupId) => {
    const counts = new Array(groups[0].totalScenarios).fill(0);
    for (const x of sessions) {
      const sub = subOfSession.get(String(x._id));
      if (x.groupId === groupId && sub?.isCompleted && !sub.isInvalid) for (const id of x.scenarioIds) counts[poolOf.get(String(id))]++;
    }
    return counts;
  });
  const under = donePerSession.flatMap((counts, g) => counts.map((k, i) => [i, k]).filter(([, k]) => k < STUDY.targetSizePerScenario).map(([i, k]) => `${labels[g].label} #${i}: ${k}/${STUDY.targetSizePerScenario}`));
  check('D8', 'The admin page stopped suggesting codes (REQ-420.29)', 0, stats.suggested);
  check('D8', `Every scenario has ≥ target completed answers in each session (${under.length}/${perIndex.length * 2} short) (REQ-420.24, .27)`, 'none', firstBad(under));
  check('D8', 'Both sessions at 100% and completed (REQ-420.37)', true, stats.progress.every((p) => p === 100) && groups.every((x) => x.status === 'completed'));

  console.log('\nPaired checks');
  const p1 = paired.filter(([a, b]) => indexes(a) !== indexes(b)).map(([a]) => a.metadata.code);
  check('P1', 'Each paired code saw the same scenarios (pool positions) in both sessions (REQ-420.23)', 'none', firstBad(p1));
  const returning = holders.filter((h) => h.visits.length === 2);
  check('P2', 'Panel: paired / lapsed = what the code holders did (REQ-420.29)', `${returning.length}/${holders.length - returning.length}`, `${stats.paired}/${stats.lapsed}`);
  const progressDb = donePerSession.map((counts) => (counts.reduce((sum, k) => sum + Math.min(STUDY.targetSizePerScenario, k), 0) * 100) / (counts.length * STUDY.targetSizePerScenario));
  check('P4', 'Panel: progress per session = the completed answers in the DB (REQ-420.37)', progressDb.join('/'), stats.progress.join('/'));
  const onceOnly = holders.filter((h) => h.visits.length === 1 && subOfSession.get(String(h.visits[0].sessionId))?.isCompleted);
  const p4 = onceOnly.filter((h) => {
    const x = sessionById.get(String(h.visits[0].sessionId));
    const counts = donePerSession[pair.groupIds.indexOf(x.groupId)];
    return x.scenarioIds.some((id) => counts[poolOf.get(String(id))] < 1);
  }).map((h) => h.code);
  check('P4', `A code that came once counts in the session it completed (${onceOnly.length} such codes) (REQ-420.24, .27)`, 'none', firstBad(p4));
  const p3 = returning.filter((h) => {
    const list = byCode.get(normalizeCode(h.code)) ?? [];
    return list.length !== 2 || h.visits.some((t) => sessionById.get(t.sessionId)?.metadata.visit !== t.visit);
  }).map((h) => h.code);
  check('P3', 'Returning holders: one visit-1 and one visit-2 session each, numbered in the order taken, whichever session came first (REQ-420.13)', 'none', firstBad(p3));

  // A1/A2 — analysis from the CSVs alone
  console.log('\nAnalysis checks (CSVs only)');
  const done = csv.rows.filter((r) => r['Submission Completed'] === 'true' && r.Valid === 'true' && r['Cooperation Probability'] !== '');
  const xs = done.map((r) => giveShare(JSON.parse(r['Edge States (JSON)'] || '{}')));
  const ys = done.map((r) => Number(r['Cooperation Probability']));
  const condRows = completedTruths.filter((t) => ['conditional', 'retrier'].includes(t.persona)).reduce((k, t) => k + t.answers.length, 0);
  const expectedSlope = PLANTED_SLOPE * condRows / completedTruths.reduce((k, t) => k + t.answers.length, 0);
  const got = slope(xs, ys);
  check('A1', `Planted effect recovered: slope of p on 給予 share = ${round(expectedSlope)} ± 0.1`, round(expectedSlope), round(got), Math.abs(got - expectedSlope) <= 0.1);

  // Per visit: each visit is its own device, so its own Participant ID
  const flagged = { straightliner: [], speeder: [] };
  for (const rows of rowsBySub.values()) {
    const r = rows.filter((x) => x['Submission Completed'] === 'true' && x['Cooperation Probability'] !== '');
    if (!r.length) continue;
    const pid = r[0]['Participant ID'];
    if (r.length >= 3 && sd(r.map((x) => Number(x['Cooperation Probability']))) === 0) flagged.straightliner.push(pid);
    if (median(r.map((x) => Number(x['Response Time (ms)']))) < 2000) flagged.speeder.push(pid);
  }
  for (const kind of ['straightliner', 'speeder']) {
    const planted = completedTruths.filter((t) => t.persona === kind).map((t) => t.participantId).sort();
    check('A2', `${kind} visits found from the CSVs = planted (${planted.length})`, JSON.stringify(planted), JSON.stringify(flagged[kind].sort()));
  }

  console.log('\nObservations');
  const counts = scenarios.map((sc) => sc.responseCount);
  const payable = subs.filter((s) => s.isCompleted && !s.isInvalid);
  observe('Code holders', `${holders.length}: ${returning.length} paired, ${holders.filter((h) => h.once).length} came once, ${holders.filter((h) => h.dropout).length} dropped out — ${truths.length} visits, ${completedTruths.length} completed`);
  observe('Personas (per holder)', Object.fromEntries(PERSONAS.map((p) => [p.name, holders.filter((h) => h.persona === p.name).length])));
  observe('Codes', `${initialCodes} at creation (given by the system: ⌈${groups[0].totalScenarios} × ${STUDY.targetSizePerScenario} ÷ ${STUDY.scenariosPerSession}⌉) + ${added.join(' + ') || '0'} added = ${stats.total}`);
  observe('Paired people per scenario min / median / max', `${Math.min(...perIndex)} / ${median(perIndex)} / ${Math.max(...perIndex)} (target ${STUDY.targetSizePerScenario}); progress ${stats.progress.map((p) => round(p, 1)).join('% / ')}%`);
  observe('Answers per scenario and session (responseCount) min / median / max', `${Math.min(...counts)} / ${median(counts)} / ${Math.max(...counts)} (${scenarios.length} scenarios in 2 sessions)`);
  observe('Answers above target (oversampling)', counts.reduce((a, k) => a + Math.max(0, k - STUDY.targetSizePerScenario), 0));
  const byShare = {};
  xs.forEach((x, i) => { (byShare[round(x, 2)] ??= []).push(ys[i]); });
  observe('Mean p by 給予 share (completed rows)', Object.fromEntries(Object.entries(byShare).sort().map(([k, v]) => [k, `${round(v.reduce((a, b) => a + b, 0) / v.length, 2)} (n=${v.length})`])));
  observe('Median response time (ms, completed rows)', median(done.map((r) => Number(r['Response Time (ms)']))));
  observe('Payouts (NTD)', Object.fromEntries([...new Set(payable.map((s) => s.payoutNtd))].sort((a, b) => a - b).map((v) => [v, payable.filter((s) => s.payoutNtd === v).length])));
}

async function writeReport(meta) {
  const cell = (v) => String(typeof v === 'string' ? v : JSON.stringify(v)).replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const failed = results.filter((r) => !r.pass);
  const lines = [
    `# Simulated pilot data check (NFR-9) — ${failed.length ? `FAILED (${failed.length})` : 'PASSED'}`,
    '',
    `Run ${stamp} · seed ${env('SIM_SEED', 1)} · paired study ${JSON.stringify(STUDY)} · concurrency ${CONCURRENCY} · pair ${meta.pairId} · ${meta.labels.map((l) => `${l.label} ${l.groupId}`).join(', ')}`,
    '',
    '| Check | Result | What | Expected | Actual |',
    '|---|---|---|---|---|',
    ...results.map((r) => `| ${r.id} | ${r.note ? 'ℹ' : r.pass ? '✓' : '✗'} | ${cell(r.label)} | ${cell(r.expected)} | ${cell(r.actual)} |`),
    '',
    `Files: ${meta.labels.map((l) => `\`research-${l.label}.csv\`, \`payments-${l.label}.csv\``).join(', ')} (exported from each session's admin page), \`ground-truth.json\` (what each visit sent, with its code and persona), \`server.log\`.`,
  ];
  await fs.writeFile(path.join(OUT_DIR, 'report.md'), lines.join('\n') + '\n');
  return failed.length === 0;
}

async function main() {
  if (!existsSync(path.join(ROOT, 'dist/index.html'))) throw new Error('dist/ is missing — run `npm run sim:data` (it builds first)');
  await fs.mkdir(OUT_DIR, { recursive: true });
  const mongo = await MongoMemoryServer.create();
  const mongoUri = mongo.getUri('sim');
  const conn = await mongoose.createConnection(mongoUri).asPromise();
  const log = createWriteStream(path.join(OUT_DIR, 'server.log'));
  const server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), MONGODB_URI: mongoUri, ADMIN_PASSWORD, JWT_SECRET: 'sim-secret', NODE_ENV: 'development', CLIENT_ORIGIN: BASE_URL },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.pipe(log);
  server.stderr.pipe(log);
  let passed = false;
  try {
    for (let i = 0; ; i++) {
      try { if ((await fetch(`${BASE_URL}/api/turnstile/status`)).ok) break; } catch { /* not up yet */ }
      if (i > 120) throw new Error('Server did not start');
      await new Promise((r) => setTimeout(r, 250));
    }
    PARTICIPANT.Cookie = `turnstile_verified=${await turnstileCookieValue(BASE_URL)}`;
    const { token } = await (await fetch(`${BASE_URL}/api/admin/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: ADMIN_PASSWORD }),
    })).json();
    const admin = { Authorization: `Bearer ${token}` };

    const t0 = Date.now();
    const study = await runStudy({ db: conn.db, admin });
    console.log(`Simulated ${study.holders.length} code holders in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    await fs.writeFile(path.join(OUT_DIR, 'ground-truth.json'), JSON.stringify(study.holders.flatMap((h) => h.visits), null, 2));

    const groups = await conn.db.collection(SessionGroupModel.collection.collectionName).find({ _id: { $in: study.pair.groupIds } }).toArray();
    const labels = study.pair.groupIds.map((groupId) => {
      const g = groups.find((x) => x._id === groupId);
      return { groupId, label: pairLabel(g.config.focalNode, g.config.opponentNode) };
    });
    const files = await exportCsvs(labels, token);
    await runChecks({ db: conn.db, ...study, files, labels });
    passed = await writeReport({ pairId: study.pair.pairId, labels });
  } finally {
    server.kill();
    await conn.close();
    await mongo.stop();
  }
  console.log(`\n${passed ? 'SIM PASSED' : 'SIM FAILED'} — report: ${path.relative(ROOT, path.join(OUT_DIR, 'report.md'))}`);
  process.exitCode = passed ? 0 : 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
