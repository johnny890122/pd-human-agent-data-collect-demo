// Full-flow end-to-end test with a review report (NFR-8, NFR-8.1; docs/design.md Phases 44, 46, 69).
// Admin creates a 國民黨 pair (國國 + 國民) → participant A enters a code on the 國國 link and completes
// the survey → participant B stops halfway → A comes back for the 國民 session on two other devices →
// admin exports the payment ledger. Proves that the amount shown on the debrief = Submission.payoutNtd
// = the ledger's Total Payout. Then runs the edge cases (leave and return, codes, another device,
// an invalid visit, guards, delete, …; EC-9, EC-14 and EC-19 are retired).
// Usage: npm run test:e2e   (builds dist/ first)
// Output: test-results/e2e/<timestamp>/ — shots/, report.html, report.pdf, payments*.csv, server.log
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { existsSync, createWriteStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { chromium } from 'playwright-core';
import { SessionGroupModel } from '../../backend/models/SessionGroup.js';
import { QUESTIONNAIRE } from '../../utils/questionnaire.js';
import { SessionModel } from '../../backend/models/Session.js';
import { ScenarioModel } from '../../backend/models/Scenario.js';
import { SubmissionModel } from '../../backend/models/Submission.js';
import { PairModel, CodeModel, CodeAttemptModel } from '../../backend/models/Pair.js';
import { CODE_ALPHABET, CODE_CONTACT, CODE_MESSAGES, formatCode, normalizeCode, pairLabel } from '../../utils/pairCodes.js';
import {
  POINT_TO_NTD, PARTICIPATION_FEE_NTD, MIN_TOTAL_NTD, MAX_TOTAL_NTD, payoffPoints, totalPayoutNtd,
} from '../../utils/payment.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PORT = Number(process.env.E2E_PORT || 3200);
// Remote run (e.g. production): E2E_BASE_URL + E2E_MONGODB_URI + E2E_ADMIN_PASSWORD; no local server.
// E2E_WIPE_DB=<database name> empties that database first — each run needs an empty one, like the
// in-memory DB of a local run (some checks count across the whole database).
const REMOTE = Boolean(process.env.E2E_BASE_URL);
// E2E_LATENCY_MS: delay every GraphQL call locally, to reproduce production timing (see BUG-014)
const LATENCY_MS = Number(process.env.E2E_LATENCY_MS || 0);
const BASE_URL = REMOTE ? process.env.E2E_BASE_URL.replace(/\/$/, '') : `http://localhost:${PORT}`;
const ADMIN_PASSWORD = REMOTE ? process.env.E2E_ADMIN_PASSWORD : 'e2e-admin';
const TAILWIND_CDN = /^https:\/\/cdn\.tailwindcss\.com\//;
// Shared with the IRB capture, so both tools use one pinned Tailwind build
const TAILWIND_CACHE = path.join(ROOT, 'docs/irb/screenshots/.cache/tailwindcss-cdn.js');
// Local runs: the Cloudflare widget can't be solved headless, so the stub hands back a token at once
// and the real /api/turnstile/verify (which accepts any token in development) sets the signed cookie.
// Remote runs (E2E_BASE_URL) load the real widget: the server checks the token with Cloudflare.
// Cloudflare refuses automated browsers even after a human click (2026-11-19), so a remote run given
// E2E_TURNSTILE_SECRET (the server's JWT_SECRET) signs its own bot-check cookie instead: the server's
// signature check is exercised for real, only the Cloudflare round-trip is stubbed (checked by hand).
const SIGNED_COOKIE = REMOTE && process.env.E2E_TURNSTILE_SECRET
  ? jwt.sign({ tv: 1 }, process.env.E2E_TURNSTILE_SECRET, { expiresIn: '2h' }) : null;
const TURNSTILE_STUB = `window.turnstile = {
  render(el, opts) { setTimeout(() => { opts.callback('e2e-token'); window.__e2eTurnstileToken = true; }, 50); return 'e2e-widget'; },
  reset() {}, remove() {},
};`;
// A paired study (REQ-420): 國民黨 participants, sessions 國國 + 國民 (REQ-420.38: the only setup offered)
// codes: given by the system (REQ-420.1) = estimated participants ⌈18 scenarios × target 2 ÷ 5⌉ = 8
const STUDY = { party: 'KMT', maxK: 1, scenariosPerSession: 5, targetSizePerScenario: 2, codes: 8, expectedScenarios: 18 };
/** What the system gives a pair of this study's size (REQ-420.1). */
const systemCodes = (target) => Math.ceil((STUDY.expectedScenarios * target) / STUDY.scenariosPerSession);
const PAIR_NAME = 'E2E paired';
// `answers`: index of the option picked for Q1–Q8 (REQ-416). Codes come from the codes CSV at run time:
// A = codes[0], B = codes[1], C = codes[2]; codes[3] is tried on C's device, codes[4] starts the no-consent API call.
const A = { email: 'e2e-a@example.com', sliders: [70, 30, 90, 10, 50], answers: [0, 1, 0, 1, 1, 0, 1, 0], visit2: [55, 45, 65, 35, 75] };
const B = { sliders: [60, 40] };
const C = { email: 'e2e-c@example.com', sliders: [60, 40, 80, 25, 55], reanswer: 20, answers: [1, 1, 1, 1, 0, 0, 0, 0] };
// REQ-416: stored as the option text the participant clicked
const expectedAnswers = (picks) => QUESTIONNAIRE.map((q, i) => ({ questionId: q.id, answer: q.options[picks[i]] }));
const CONSENT = { consentedAt: new Date().toISOString(), version: 'e2e-api' };
// A browser context is one device; FingerprintJS hashes timezone and language among others
const DEVICES = {
  A: { timezoneId: 'Asia/Taipei', locale: 'zh-TW' },
  B: { timezoneId: 'America/New_York', locale: 'en-US' },
  C: { timezoneId: 'Europe/Berlin', locale: 'de-DE' },
  E: { timezoneId: 'Australia/Sydney', locale: 'en-AU' },
  X: { timezoneId: 'Asia/Singapore', locale: 'en-SG' },
  // A's second and third devices for the 國民 visit (EC-17)
  P2: { timezoneId: 'Europe/London', locale: 'en-GB' },
  P3: { timezoneId: 'America/Los_Angeles', locale: 'es-US' },
  P4: { timezoneId: 'Pacific/Auckland', locale: 'en-NZ' }, // the 民進黨 pair's participant
  // Own timezone: on a phone the fingerprint ignores the user agent, so sharing A's would make it "A again"
  firefox: { timezoneId: 'Asia/Tokyo', locale: 'zh-TW', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.0; rv:128.0) Gecko/20100101 Firefox/128.0' },
};

// Phone run (NFR-8.3): E2E_DEVICE=mobile puts every participant on an emulated phone
const MOBILE = process.env.E2E_DEVICE === 'mobile';
const PHONE = {
  viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
  userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
};
if (MOBILE) DEVICES.firefox.userAgent = 'Mozilla/5.0 (Android 14; Mobile; rv:128.0) Gecko/128.0 Firefox/128.0';

// The edge-case catalogue (requirements.md NFR-8.1)
const EDGE_CASES = [
  ['EC-1', 'Wrong quiz answers first', 'Hint shown; cannot continue until retried correctly'],
  ['EC-2', 'Malformed email', 'Email error, 送出 disabled (REQ-403)'],
  ['EC-3', 'Leaves during the intro', 'No session or submission created (REQ-307)'],
  ['EC-4', 'Refresh mid-scenario before confirming', 'Same scenario again; unconfirmed answer not saved (REQ-404)'],
  ['EC-5', 'Closes the tab, returns via the invite link', 'Resumes at the next unanswered scenario without the welcome page, same session/submission (REQ-313, REQ-404, REQ-420.15)'],
  ['EC-6', 'Browser Back to a confirmed scenario', 'Stays on the next unanswered scenario with the 「已確認的答案無法修改。」 toast; answer unchanged; API change rejected (REQ-402.4)'],
  ['EC-7', 'Returns after completing (same device)', 'The welcome page; the code gets 「您已參與本實驗」; nothing created or changed (REQ-420.11)'],
  ['EC-8', 'Same person, another device, same code, after completing', '「您已參與本實驗」; the server refuses the start (CODE_REJECTED:DONE); nothing created (REQ-420.11, REQ-420.14)'],
  ['EC-10', 'Non-Chrome browser', '繼續 disabled with the Chrome notice (REQ-415)'],
  ['EC-11', 'Invite link to an unknown group', '「找不到此實驗」 on arrival, no start button, no session (REQ-405.2)'],
  ['EC-12', 'Direct API misuse', 'Out-of-range answer, no or forged Turnstile cookie, a paired start without a code or with an unknown code, no admin login, editing or re-completing a completed submission, completing without the questionnaire, starting without consent all rejected (REQ-402, REQ-100, REQ-102.1, REQ-420.14, REQ-408.8, REQ-402.4, REQ-416, REQ-417)'],
  ['EC-13', 'No participant completed yet', 'Export Payments disabled (REQ-408.7)'],
  ['EC-15', 'Admin deletes a paired session (list and session page)', 'Refused without a valid admin login; Cancel changes nothing; the confirmation names both sessions; on confirm the pair and all its data are gone, other pairs stay (REQ-304.1, REQ-420.4)'],
  ['EC-16', 'Wrong registration code', '「代碼不正確…」, cannot continue; the attempt is logged for the admin (REQ-420.11, REQ-420.19)'],
  ['EC-17', 'Second visit on another device, leaves halfway, resumes on a third', 'Same scenarios as visit 1, reshuffled; the third device continues at the next scenario with no intro, same session and submission (REQ-420.15, REQ-420.23)'],
  ['EC-18', 'Same device, another code in the same session', '「此代碼無法再參與」 (status DEVICE_USED); nothing created (REQ-420.17)'],
  ['EC-20', 'The code\'s other session is still in progress', '「請先用原連結完成實驗」, cannot continue; nothing created (REQ-420.11, REQ-420.13)'],
  ['EC-21', 'A code of the other party\'s pair', '「代碼不正確…」, the same message as an unknown code (REQ-420.12)'],
  ['EC-22', 'Admin marks a completed visit invalid', 'Gone from the payment ledger; its code gets 「此代碼無法再參與」 (status VOIDED) in the other session (REQ-408.7, REQ-420.8)'],
  ['EC-23', 'Every code holder takes only one session of a pair', 'That session reaches 100% and is completed on its own, the other stays at 0% and active; progress is capped per scenario; the panel and the session list show both; the completed session still takes a new code (REQ-420.3, .18, .24, .37)'],
  ['EC-24', 'The code holders never come back: the return window passes', 'Lapsed; the session they completed still counts; the panel suggests the codes the other session needs; a lapsed code may still return; a replacement gets only scenarios still short (REQ-420.22, .24, .26–.29). Local runs only'],
  ['EC-25', 'A visit of a code that completed both sessions is marked invalid', 'The code is voided; its other, valid visit still counts; the voided visit\'s session goes back to active and the next first visit gets every scenario that became short (REQ-420.8, .22, .27, .37)'],
];

// The report's roadmap (NFR-8.2): journey stage → happy-path step → edge cases
const ROADMAP = [
  ['Admin sets up the pair', 'admin', []],
  ['Invite link and registration code', 'participantA', ['EC-16', 'EC-21', 'EC-10', 'EC-11']],
  ['Intro, quiz, Turnstile', 'participantA', ['EC-1', 'EC-3']],
  ['Scenarios', 'participantA', ['EC-4', 'EC-5', 'EC-6']],
  ['Outro: debrief, questionnaire, email', 'participantA', ['EC-2']],
  ['Second visit (the other session)', 'secondVisit', ['EC-17', 'EC-20']],
  ['Coming back later', null, ['EC-7', 'EC-8', 'EC-18']],
  ['Payment ledger and codes panel', 'ledger', ['EC-13', 'EC-22']],
  ['The 民進黨 pair', 'dppPair', []],
  ['Behind the UI (direct API)', null, ['EC-12']],
  ['Removing a pair', null, ['EC-15']],
  ['Each session collects its own target', null, ['EC-23', 'EC-25', 'EC-24']],
];
{
  const placed = ROADMAP.flatMap(([, , ids]) => ids);
  const bad = EDGE_CASES.map(([id]) => id).filter((id) => placed.filter((p) => p === id).length !== 1);
  if (bad.length || placed.length !== EDGE_CASES.length) throw new Error(`ROADMAP must place each edge case exactly once: ${bad.join(', ') || 'unknown id in ROADMAP'}`);
}

const stamp = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};
const OUT_DIR = process.env.E2E_OUT ? path.resolve(process.env.E2E_OUT) : path.join(ROOT, 'test-results/e2e', `${stamp()}${MOBILE ? '-mobile' : ''}`);
const SHOTS_DIR = path.join(OUT_DIR, 'shots');

// ── Recording ────────────────────────────────────────────────────────────────
const steps = [];
const run = { startedAt: new Date() };
let current = null;
let currentEc = null;
let shotCounter = 0;

/** Set the edge case that the following checks belong to. */
const ec = (id) => { currentEc = id; };

function check(label, expected, actual, pass = Object.is(expected, actual)) {
  current.checks.push({ kind: 'check', ec: currentEc, label, expected, actual, pass: Boolean(pass) });
  console.log(`  ${pass ? '✓' : '✗'} ${label}${pass ? '' : ` — expected ${fmt(expected)}, got ${fmt(actual)}`}`);
}

/** Behaviour no requirement defines: shown in the report, never fails the run. */
function observe(label, actual) {
  current.checks.push({ kind: 'note', ec: currentEc, label, expected: '', actual, pass: true });
  console.log(`  ℹ ${label}: ${fmt(actual)}`);
}

async function shot(page, id, caption) {
  const file = `shots/${String(++shotCounter).padStart(2, '0')}-${id}.png`;
  await page.screenshot({ path: path.join(OUT_DIR, file), fullPage: true, animations: 'disabled', caret: 'hide' });
  current.shots.push({ file, caption, phone: (page.viewportSize()?.width ?? 1440) < 600 });
}

const journeyOk = (id) => ['pass', 'fail'].includes(steps.find((s) => s.id === id)?.status);

/** A step runs unless a step it needs broke or did not run; failed checks never block. */
async function step(id, title, fn, { needs = [] } = {}) {
  current = { id, title, shots: [], checks: [], status: 'not run', error: null };
  currentEc = null;
  steps.push(current);
  const missing = needs.filter((n) => !journeyOk(n));
  if (missing.length) {
    current.error = `Not run: needs ${missing.join(', ')}`;
    console.log(`\n▷ ${title} — skipped (needs ${missing.join(', ')})`);
    return;
  }
  console.log(`\n▶ ${title}`);
  try {
    await fn();
    current.status = current.checks.every((c) => c.pass) ? 'pass' : 'fail';
  } catch (error) {
    current.status = 'broken';
    current.error = String(error?.stack || error);
    console.error(`  ✗ broken: ${error?.message || error}`);
    if (run.activePage && !run.activePage.isClosed()) {
      await shot(run.activePage, 'failure', `Page when the step broke: ${error?.message?.split('\n')[0]}`).catch(() => {});
    }
  }
}

// ── Browser helpers ──────────────────────────────────────────────────────────
async function loadTailwindRuntime() {
  if (existsSync(TAILWIND_CACHE)) return fs.readFile(TAILWIND_CACHE, 'utf8');
  const response = await fetch('https://cdn.tailwindcss.com', { redirect: 'follow' });
  if (!response.ok) throw new Error(`Could not download the Tailwind runtime: HTTP ${response.status}`);
  const body = await response.text();
  await fs.mkdir(path.dirname(TAILWIND_CACHE), { recursive: true });
  await fs.writeFile(TAILWIND_CACHE, body);
  return body;
}

let browser;
let tailwind;
async function newContext(device = DEVICES.A, { desktop = false } = {}) {
  const phone = MOBILE && !desktop ? PHONE : {};
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, ...phone, ...device });
  await context.route(TAILWIND_CDN, (route) => route.fulfill({ contentType: 'application/javascript', body: tailwind }));
  if (!REMOTE || SIGNED_COOKIE) await context.route('https://challenges.cloudflare.com/**', (route) => route.fulfill({ contentType: 'application/javascript', body: TURNSTILE_STUB }));
  if (SIGNED_COOKIE) {
    await context.route(`${BASE_URL}/api/turnstile/verify`, (route) => route.fulfill({ contentType: 'application/json', body: '{"success":true}' }));
    await context.addCookies([{ name: 'turnstile_verified', value: SIGNED_COOKIE, url: BASE_URL }]);
  }
  if (LATENCY_MS) await context.route('**/graphql', async (route) => { await new Promise((r) => setTimeout(r, LATENCY_MS)); await route.fallback(); });
  return context;
}

async function openPage(context, url) {
  const page = await context.newPage();
  run.activePage = page;
  if (url) {
    await page.goto(url);
    await settle(page);
  }
  return page;
}

async function settle(page) {
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 5000))]));
  await page.waitForTimeout(700); // Tailwind's CDN runtime styles new classes asynchronously
}

// force: glowing buttons scale forever and never pass Playwright's "stable" check, but a forced
// click skips the enabled check too, so wait for that first
async function click(locator, timeout = 15_000) {
  await locator.waitFor({ state: 'visible', timeout });
  const deadline = Date.now() + timeout;
  while (!(await locator.isEnabled())) {
    if (Date.now() > deadline) throw new Error(`Button stayed disabled: ${locator}`);
    await locator.page().waitForTimeout(100);
  }
  await locator.click({ force: true });
}
const button = (page, name) => page.getByRole('button', { name }).first();

/** Paired welcome page: enter the code, tick the consent box (REQ-417), then 繼續. Returns the code status. */
async function startStudy(page, code) {
  const status = await enterCode(page, code);
  await page.getByLabel('我已閱讀並同意參與本研究').check();
  await click(button(page, '繼續'));
  return status;
}

// The graph legend also draws a sample "?" that never goes away, so stop once a click reveals nothing
async function revealAll(page) {
  // Skip the legend's sample "?" — it sits in a <details> that is closed by default (REQ-409.5)
  const markers = page.locator('svg:not(details svg) text').filter({ hasText: /^\?$/ });
  for (let left = await markers.count(), guard = 0; left > 0 && guard < 30; guard++) {
    await markers.first().click({ force: true });
    await page.waitForTimeout(200);
    const now = await markers.count();
    if (now >= left) break;
    left = now;
  }
}

// Native setter + events, so React sees it exactly like a user drag
async function setSlider(page, value) {
  await page.locator('input[type="range"]').first().evaluate((input, v) => {
    // The start is random (REQ-402.1); if it already equals v, React sees no change and the
    // confirm button stays locked, so step through a neighbouring value first.
    for (const x of [v === 0 ? 1 : v - 1, v]) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, String(x));
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }, value);
}

const bodyText = (page) => page.locator('body').innerText();
const amountAfter = (text, label) => Number(text.match(new RegExp(`${label}\\s*新台幣\\s*(\\d+)\\s*元`))?.[1] ?? NaN);
const pathOf = (page) => new URL(page.url()).pathname;

/**
 * Walk the intro from step 0. `stopAt` leaves on that step (after its screenshot);
 * `wrongQuizFirst` submits a wrong quiz before the right one (EC-1).
 */
async function intro(page, { record = false, stopAt = null, wrongQuizFirst = false } = {}) {
  for (let i = 0; i <= 8; i++) {
    await page.waitForURL(new RegExp(`/survey/intro/${i}\\b`));
    await settle(page);
    if (i === 3 || i === 4) await revealAll(page);
    if (i === 6) {
      const inputs = page.locator('input[inputmode="numeric"]');
      if (wrongQuizFirst) {
        for (let n = 0; n < 4; n++) await inputs.nth(n).fill('0');
        await click(button(page, '提交'));
        await page.getByText('有部分答案不正確').waitFor();
        check('Wrong quiz answers show the rules hint', true, await page.getByText('有部分答案不正確').isVisible());
        check('Next is disabled until the quiz is correct', true, await button(page, '繼續').isDisabled());
        await shot(page, 'intro-6-wrong', 'Intro step 6 — wrong answers 0/0/0/0: hint shown, Next disabled (EC-1)');
        await click(button(page, '重新作答'));
      }
      for (const [n, answer] of ['1', '3', '3', '2'].entries()) await inputs.nth(n).fill(answer);
      await click(button(page, '提交'));
      await page.getByText('正確。您已經準備好可以繼續了。').waitFor();
    }
    if (i === 4 && record) {
      // REQ-409.5: legend and caption closed until tapped
      const legend = page.locator('details', { has: page.getByText('圖例', { exact: true }) }).first();
      const caption = page.locator('details', { has: page.getByText('圖說', { exact: true }) }).first();
      check('圖例 closed by default (REQ-409.5)', false, await legend.evaluate((d) => d.open));
      check('圖說 closed by default (REQ-409.5)', false, await caption.evaluate((d) => d.open));
      await shot(page, 'intro-4-closed', 'Intro step 4 — 圖說 and 圖例 closed (點擊展開)');
      await legend.locator('summary').click();
      await caption.locator('summary').click();
      check('Tapping opens 圖例 and 圖說', 'true / true', `${await legend.evaluate((d) => d.open)} / ${await caption.evaluate((d) => d.open)}`);
      await page.waitForTimeout(300);
    }
    if (i === 7 && record) {
      const text = await bodyText(page);
      check(`Payment page states the minimum 新台幣 ${MIN_TOTAL_NTD} 元`, true, text.includes(`最少為新台幣 ${MIN_TOTAL_NTD} 元`));
      check(`Payment page states the maximum 新台幣 ${MAX_TOTAL_NTD} 元`, true, text.includes(`最多為新台幣 ${MAX_TOTAL_NTD} 元`));
      check(`Payment page states 1 點 = 新台幣 ${POINT_TO_NTD} 元`, true, text.includes(`1 點 = 新台幣 ${POINT_TO_NTD} 元`));
    }
    if (record) await shot(page, `intro-${i}`, `Intro step ${i}${{ 3: ' — demo edge revealed', 4: ' — all edges revealed', 6: ' — quiz answered 1/3/3/2, correct', 7: ' — 點數兌換報酬說明' }[i] ?? ''}`);
    if (i === stopAt) return;
    await click(i < 8 ? button(page, /^下一步/) : button(page, '開始實驗！'));
  }
}

/** Click 進入測驗 in the Turnstile modal. Returns 'scenarios', or the modal's error text. */
async function enterSurvey(page) {
  // Clicking earlier is a no-op. The real widget (remote) fills cf-turnstile-response; if Cloudflare
  // asks for a click, run with E2E_HEADED=1 and tick the box within 2 minutes.
  await page.waitForFunction(() => window.__e2eTurnstileToken === true
    || Boolean(document.querySelector('[name="cf-turnstile-response"]')?.value), null, { timeout: REMOTE ? 120_000 : 30_000 });
  await page.waitForTimeout(100);
  await click(button(page, '進入測驗'));
  const error = page.locator('.text-red-600.font-medium').first();
  const outcome = await Promise.race([
    page.waitForURL(/\/survey\/scenarios\/\d+/, { timeout: 30_000 }).then(() => 'scenarios', () => null),
    error.waitFor({ timeout: 30_000 }).then(() => 'error', () => null),
  ]);
  if (outcome === 'error') return `error: ${await error.innerText()}`;
  if (outcome === 'scenarios' && !PARTICIPANT.cookie) {
    // REQ-102.1: API-only participants reuse the signed cookie the server issued to this browser
    const cookie = (await page.context().cookies(BASE_URL)).find((c) => c.name === 'turnstile_verified');
    if (cookie) PARTICIPANT.cookie = `turnstile_verified=${cookie.value}`;
  }
  return outcome ?? 'nothing happened within 30 s';
}

async function answerScenario(page, idx, value, total, record) {
  await page.waitForURL(new RegExp(`/survey/scenarios/${idx}\\b`));
  await settle(page);
  await revealAll(page);
  // The button reads 繼續 (disabled) until every edge is revealed, then 開始決策
  const decide = button(page, '開始決策');
  if (record) check(`Scenario ${idx + 1}: every edge revealed (開始決策 available)`, true, await decide.isVisible());
  await click(decide);
  await setSlider(page, value);
  await page.waitForTimeout(200);
  if (record) await shot(page, `scenario-${idx + 1}`, `Scenario ${idx + 1}/${total}: all edges revealed, slider set to ${value}`);
  await click(button(page, /^確認並(前往下一題|送出)$/));
}

/**
 * Outro step 3, the questionnaire (REQ-416): pick option `picks[i]` for Q(i+1), then 下一步.
 * `full` also checks the required gate and that answers survive a reload halfway through.
 */
async function answerQuestionnaire(page, picks, { prefix, record = false, full = false }) {
  await page.waitForURL(/\/survey\/outro\/3\b/);
  await settle(page);
  const pick = (i) => page.locator(`input[name="${QUESTIONNAIRE[i].id}"][value="${QUESTIONNAIRE[i].options[picks[i]]}"]`).check();
  if (full) {
    check('Questionnaire shows Q1–Q8 with two options each', 16, await page.locator('input[type="radio"]').count());
    check('下一步 disabled before any answer', true, await button(page, '下一步').isDisabled());
    if (record) await shot(page, `${prefix}-questionnaire-empty`, 'Outro 3: questionnaire Q1–Q8, nothing answered — 下一步 disabled');
    for (let i = 0; i < 4; i++) await pick(i);
    await page.reload();
    await settle(page);
    check('Answers to Q1–Q4 survive a reload', '已回答 4 / 8', (await bodyText(page)).match(/已回答 \d+ \/ 8/)?.[0]);
    for (let i = 4; i < 7; i++) await pick(i);
    check('下一步 still disabled with 7 of 8 answered', true, await button(page, '下一步').isDisabled());
    await pick(7);
  } else {
    for (let i = 0; i < QUESTIONNAIRE.length; i++) await pick(i);
  }
  if (record) await shot(page, `${prefix}-questionnaire`, `Outro 3: questionnaire answered — ${picks.map((p, i) => `Q${i + 1} ${QUESTIONNAIRE[i].options[p]}`).join('、')}`);
  await click(button(page, '下一步'));
  await page.waitForURL(/\/survey\/outro\/4\b/);
}

/** Outro steps 2–5 (a paired session has no code step, REQ-420.32): debrief, questionnaire, email; returns the debrief total. */
async function finishOutro(page, { email, answers, prefix, record }) {
  await page.waitForURL(/\/survey\/outro\/2\b/);
  await page.getByText('合計').first().waitFor({ timeout: 30_000 });
  await settle(page);
  const z = amountAfter(await bodyText(page), '合計');
  if (record) await shot(page, `${prefix}-debrief`, `Outro 2: debrief — 合計 新台幣 ${z} 元`);
  await click(button(page, '繼續'));
  await answerQuestionnaire(page, answers, { prefix, record });
  await settle(page);
  await page.locator('input[type="email"]').fill(email);
  await click(button(page, '送出'));
  await page.waitForURL(/\/survey\/outro\/5\b/);
  await settle(page);
  return z;
}

/** Paired welcome page (REQ-420.9): type a code, press 驗證代碼, return the status message. */
async function enterCode(page, code) {
  await page.locator('#pair-code').fill(code);
  await click(button(page, '驗證代碼'), REMOTE ? 120_000 : 15_000); // enabled once the bot check has a token
  const status = page.locator('[role="status"]', { hasText: CODE_CONTACT });
  await status.waitFor({ timeout: 15_000 });
  return (await status.innerText()).split('\n')[0].trim();
}
/** The status behind the last message: VOIDED and DEVICE_USED read the same (REQ-420.11). */
const codeStatusOf = (page) => page.locator('[role="status"]').getAttribute('data-code-status');
/** REQ-420.42 from the DB: the pair's refused entries from a device the code was used on, or entering the code. */
async function linkedInDb(code) {
  const c = normalizeCode(code);
  const groupIds = [run.groupId, run.otherGroupId];
  const devices = new Set((await col(SessionModel).find({ groupId: { $in: groupIds }, 'metadata.code': c }).toArray()).flatMap((x) => x.metadata.deviceIds ?? []));
  return (await col(CodeAttemptModel).find({ groupId: { $in: groupIds } }).toArray()).filter((a) => devices.has(a.participantId) || normalizeCode(a.codeEntered) === c);
}
/** 「INVALID×2; DONE×1」 → sorted entries, so the order does not matter. */
const reasonSet = (summary) => summary.split('; ').filter(Boolean).sort().join('; ');
const reasonsOf = (attempts) => reasonSet(Object.entries(attempts.reduce((n, a) => ({ ...n, [a.reason]: (n[a.reason] ?? 0) + 1 }), {})).map(([r, k]) => `${r}×${k}`).join('; '));

// ── DB + API helpers ─────────────────────────────────────────────────────────
let db;
const col = (Model) => db.collection(Model.collection.collectionName);
const sessionsOf = (groupId) => col(SessionModel).find({ groupId }).toArray();
/** REQ-420.24, .37: a session's progress as the pages show it — completed, valid answers per scenario, up to the target. */
async function progressOf(groupId, target = STUDY.targetSizePerScenario, total = STUDY.expectedScenarios) {
  const sessions = await sessionsOf(groupId);
  const completed = new Set((await col(SubmissionModel).find({ sessionId: { $in: sessions.map((x) => x._id) }, isCompleted: true, isInvalid: { $ne: true } }).toArray()).map((x) => String(x.sessionId)));
  const answers = new Map();
  for (const id of sessions.filter((x) => completed.has(String(x._id))).flatMap((x) => x.scenarioIds)) answers.set(String(id), (answers.get(String(id)) ?? 0) + 1);
  return Math.floor(([...answers.values()].reduce((sum, k) => sum + Math.min(target, k), 0) * 100) / (total * target));
}

/** GraphQL call that returns { data, error } instead of throwing. */
async function gqlRaw(query, variables = {}, { cookie, token } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${BASE_URL}/graphql`, { method: 'POST', headers, body: JSON.stringify({ query, variables }) });
  const body = await response.json();
  return { data: body.data, error: body.errors?.map((e) => e.message).join('; ') ?? null };
}
async function gql(query, variables, auth) {
  const { data, error } = await gqlRaw(query, variables, auth);
  if (error) throw new Error(error);
  return data;
}
// Filled by enterSurvey from the first browser that passes Turnstile (REQ-102.1)
const PARTICIPANT = { cookie: SIGNED_COOKIE ? `turnstile_verified=${SIGNED_COOKIE}` : '' };

/** A participant driven through the API only (a filler): the code is taken at the start (REQ-420.14, .32). */
async function apiParticipant(groupId, participantId, { code, email, probability = 0.5 }) {
  const { startMixedSession: s } = await gql(
    'mutation($g: ID!, $p: String, $c: String) { startMixedSession(groupId: $g, participantId: $p, code: $c) { sessionId assignedScenarios { _id } } }',
    { g: groupId, p: participantId, c: code }, PARTICIPANT);
  const { startSurvey: sub } = await gql(
    'mutation($s: ID!, $p: String, $c: ConsentInput) { startSurvey(sessionId: $s, participantId: $p, consent: $c) { _id } }', { s: s.sessionId, p: participantId, c: CONSENT }, PARTICIPANT);
  for (const scenario of s.assignedScenarios) {
    await gql('mutation($id: ID!, $sc: ID!, $v: Float!) { saveSurveyAnswer(submissionId: $id, scenarioId: $sc, cooperationProbability: $v, responseTime: 3000) { _id } }',
      { id: sub._id, sc: scenario._id, v: probability }, PARTICIPANT);
  }
  const { drawRealisedRound: draw } = await gql('mutation($id: ID!) { drawRealisedRound(submissionId: $id) { payoutNtd } }', { id: sub._id }, PARTICIPANT);
  const { completeSurvey: done } = await gql(
    'mutation($id: ID!, $email: String!, $q: [QuestionnaireAnswerInput!]!) { completeSurvey(submissionId: $id, email: $email, questionnaire: $q) { isCompleted } }',
    { id: sub._id, email, q: expectedAnswers(QUESTIONNAIRE.map(() => 0)) }, PARTICIPANT);
  return { sessionId: s.sessionId, submissionId: sub._id, scenarios: s.assignedScenarios.length, payoutNtd: draw.payoutNtd, isCompleted: done.isCompleted };
}

/** A session's pool: pool position → the scenario's edges and states (REQ-420.36). */
const poolOf = async (groupId) => Object.fromEntries((await col(ScenarioModel).find({ groupId }).toArray())
  .map((x) => [x.poolIndex, JSON.stringify([x.activeEdgeIds, x.edgeStates])]));
/** A session's scenarios as pool positions, in the order shown. */
async function poolOrder(session) {
  const byId = new Map((await col(ScenarioModel).find({ _id: { $in: session?.scenarioIds ?? [] } }).toArray()).map((x) => [String(x._id), x.poolIndex]));
  return (session?.scenarioIds ?? []).map((id) => byId.get(String(id)));
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (char === '"') quoted = false; else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') { row.push(cell); cell = ''; } else if (char === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; } else if (char !== '\r') cell += char;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

/** Click Export Payments on the open group page; returns { file, raw, header, rows, byId }. */
async function exportPayments(page, saveAs) {
  const [download] = await Promise.all([page.waitForEvent('download'), click(button(page, 'Export Payments'))]);
  await download.saveAs(path.join(OUT_DIR, saveAs));
  const raw = await fs.readFile(path.join(OUT_DIR, saveAs));
  const [header = [], ...rows] = parseCsv(raw.toString('utf8').replace(/^﻿/, '')).filter((r) => r.some(Boolean));
  const byId = Object.fromEntries(rows.map((r) => [r[0], Object.fromEntries(header.map((h, i) => [h, r[i]]))]));
  return { file: download.suggestedFilename(), raw, header, rows, byId };
}

/** Click a download button on the open page; returns { header, rows, col(name) }. */
async function downloadCsv(page, label, saveAs) {
  const [download] = await Promise.all([page.waitForEvent('download'), click(button(page, label))]);
  await download.saveAs(path.join(OUT_DIR, saveAs));
  const [header = [], ...rows] = parseCsv((await fs.readFile(path.join(OUT_DIR, saveAs), 'utf8')).replace(/^\uFEFF/, '')).filter((r) => r.some(Boolean));
  return { header, rows, col: (name) => rows.map((r) => r[header.indexOf(name)]) };
}

/** Σ Total Payout of an exported ledger vs the「Actual Payout」card on the open group page (REQ-408.9). */
async function checkPayoutCard(page, ledger, label) {
  const idx = ledger.header.indexOf('Total Payout (NTD)');
  const sum = ledger.rows.reduce((t, r) => t + Number(r[idx] || 0), 0);
  const card = page.locator('div', { has: page.getByText('Actual Payout', { exact: true }) }).last();
  const shown = Number((await card.locator('span').nth(1).innerText()).replace(/[^\d]/g, ''));
  check(`Actual Payout card = ledger total ${label} (REQ-408.9)`, sum, shown);
}

async function waitForServer(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if ((await fetch(url)).ok) return; } catch { /* not listening yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Server did not start at ${url}`);
}

// ── Journey ──────────────────────────────────────────────────────────────────
async function journey() {
  const admin = await newContext(DEVICES.A, { desktop: true });
  const adminPage = await admin.newPage();

  await step('admin', '1. Admin launches a paired study', async () => {
    run.activePage = adminPage;
    await adminPage.goto(`${BASE_URL}/admin/setup/mixed`);
    await adminPage.waitForURL(/\/login/);
    await settle(adminPage);
    await adminPage.locator('input[type="password"]').fill(ADMIN_PASSWORD);
    await shot(adminPage, 'admin-login', 'Admin login (visiting /admin/setup/mixed redirects here)');
    await click(button(adminPage, '登入'));
    await adminPage.waitForURL(/\/admin\/setup\/mixed/);
    await settle(adminPage);
    run.adminToken = await adminPage.evaluate(() => localStorage.getItem('token'));

    check('Setup page offers only the paired setup: no single option, no partner choice; the preview names both sessions (REQ-420.38)', 'false/true/false',
      `${await adminPage.getByText('Single session').isVisible()}/${await adminPage.getByText('國國 + 國民', { exact: true }).isVisible()}/${await adminPage.getByText('Partner Node').isVisible()}`);
    check('No number-of-codes input and no「Two sessions…」card (REQ-420.1)', '0/0',
      `${await adminPage.getByLabel('Codes', { exact: true }).count()}/${await adminPage.getByText(/Two sessions with the same parameters/).count()}`);
    // Name and Description sit in the left (configuration) column, above the party (REQ-420.1)
    const nameBox = await adminPage.getByLabel('Name', { exact: true }).boundingBox();
    const partyBox = await adminPage.getByText('Participant Party', { exact: true }).boundingBox();
    const previewBox = await adminPage.getByText('Est. Participants', { exact: true }).boundingBox();
    check('Name in the configuration column, above Participant Party', true,
      Boolean(nameBox && partyBox && previewBox) && nameBox.y < partyBox.y && (MOBILE || nameBox.x < previewBox.x));
    check('Return window is not a setting on the setup page (REQ-420.25)', 0, await adminPage.getByLabel('Return window (days)').count());
    const sliders = await adminPage.locator('[role="slider"]').all(); // max k, scenarios/participant, target
    for (const handle of sliders) {
      await handle.focus();
      await handle.press('Home'); // maxK 1, scenarios/participant 5 (UI minimum), target 1
    }
    await sliders[2].press('ArrowRight'); // target 2
    await adminPage.locator('input[placeholder*="配對"]').fill(PAIR_NAME);
    await settle(adminPage);
    const setupText = await bodyText(adminPage);
    check(`Codes given by the system: Est. Participants ~${STUDY.codes} = ⌈18 × 2 ÷ 5⌉ (REQ-420.1)`, `~${systemCodes(STUDY.targetSizePerScenario)}`, setupText.match(/Est\. Participants\s*(~\d+)/)?.[1]);
    check(`Est. cost = ${STUDY.codes} codes × 2 × NT$ ${MAX_TOTAL_NTD} (REQ-420.37)`, true, setupText.includes(`NT$ ${(STUDY.codes * 2 * MAX_TOTAL_NTD).toLocaleString()}`));
    await shot(adminPage, 'admin-setup', `Paired setup: participants 國民黨 → 國國 + 國民, max k ${STUDY.maxK}, ${STUDY.scenariosPerSession} scenarios/participant, target ${STUDY.targetSizePerScenario}, ${STUDY.codes} codes`);
    await click(button(adminPage, 'Launch Paired Sessions'));
    await click(button(adminPage, 'Yes, Launch'));
    await adminPage.waitForURL(/\/admin\/view\/batch\/[^/?]+/, { timeout: 60_000 });
    await settle(adminPage);

    const pair = await col(PairModel).findOne({ name: PAIR_NAME });
    const groups = await col(SessionGroupModel).find({ pairId: pair?._id ?? '-' }).toArray();
    const g = Object.fromEntries(groups.map((x) => [pairLabel(x.config.focalNode, x.config.opponentNode), x]));
    run.pairId = pair?._id;
    run.groupId = g['國國']?._id;
    run.otherGroupId = g['國民']?._id;
    check('One 國民黨 pair of two sessions 國國 + 國民 (REQ-420.1, .2)', 'KMT/國國,國民', `${pair?.party}/${Object.keys(g).sort().join(',')}`);
    check('Both sessions saved with the configured settings (國國 = KMT1 vs KMT2, 國民 = KMT1 vs DPP4)', true,
      groups.length === 2 && groups.every((x) => x.config.maxK === STUDY.maxK && x.config.scenariosPerSession === STUDY.scenariosPerSession
        && x.config.targetSizePerScenario === STUDY.targetSizePerScenario && x.config.focalNode === 'KMT1')
        && g['國國']?.config.opponentNode === 'KMT2' && g['國民']?.config.opponentNode === 'DPP4');
    check('Session names end in ・國國 / ・國民', `${PAIR_NAME}・國國 / ${PAIR_NAME}・國民`, `${g['國國']?.name} / ${g['國民']?.name}`);
    check('Opens the same-party session\'s page', `/admin/view/batch/${run.groupId}`, pathOf(adminPage));
    check('totalScenarios of each session', `${STUDY.expectedScenarios}/${STUDY.expectedScenarios}`, `${g['國國']?.totalScenarios}/${g['國民']?.totalScenarios}`);
    check('Scenario documents with responseCount 0, per session', `${STUDY.expectedScenarios}/${STUDY.expectedScenarios}`,
      `${await col(ScenarioModel).countDocuments({ groupId: run.groupId, responseCount: 0, status: 'active' })}/${await col(ScenarioModel).countDocuments({ groupId: run.otherGroupId, responseCount: 0, status: 'active' })}`);
    check('Both pools hold the same scenario at each pool position (REQ-420.36)', JSON.stringify(await poolOf(run.groupId)), JSON.stringify(await poolOf(run.otherGroupId)));

    const codesCsv = await downloadCsv(adminPage, 'Download Codes', 'paired-codes.csv');
    run.codes = codesCsv.col('Code');
    const shape = new RegExp(`^[${CODE_ALPHABET}]{4}-[${CODE_ALPHABET}]{4}$`);
    check(`Codes CSV: ${STUDY.codes} codes shown as XXXX-XXXX from the 31 symbols (REQ-420.5, .6)`, true, run.codes.length === STUDY.codes && run.codes.every((c) => shape.test(c)));
    check('Codes CSV = the codes stored', (await col(CodeModel).find({ pairId: run.pairId }).toArray()).map((c) => formatCode(c._id)).sort().join(' '), [...run.codes].sort().join(' '));
    check('Codes CSV columns', 'Code,國國 Status,國國 Completed At,國民 Status,國民 Completed At,Paired,Lapsed,Voided,Email,Notes', codesCsv.header.join(','));
    [A.code, B.code, C.code] = run.codes;
    run.inviteUrl = await adminPage.getByLabel('國國 link').inputValue();
    run.otherUrl = await adminPage.getByLabel('國民 link').inputValue();
    check('國國 invite link', `${BASE_URL}/survey/welcome?groupId=${run.groupId}&mode=mixed`, run.inviteUrl);
    check('國民 invite link', `${BASE_URL}/survey/welcome?groupId=${run.otherGroupId}&mode=mixed`, run.otherUrl);
    ec('EC-13');
    check('Export Payments disabled while nobody has completed', true, await button(adminPage, 'Export Payments').isDisabled());
    await shot(adminPage, 'admin-group', `國國 session page after launch — both links, ${STUDY.codes} unused codes, Export Payments disabled`);
  });

  await step('participantA', '2. Participant A completes the 國國 session from its invite link', async () => {
    const context = await newContext(DEVICES.A);
    const page = await openPage(context, run.inviteUrl);
    await shot(page, 'welcome', 'Welcome page of the 國國 link: registration code, consent');
    check('The paired link asks for the registration code (REQ-420.9)', true, await page.locator('#pair-code').isVisible());
    check('繼續 disabled before a code is accepted', true, await button(page, '繼續').isDisabled());
    ec('EC-16');
    check('Wrong code → 「代碼不正確」', CODE_MESSAGES.INVALID, await enterCode(page, 'ZZZZ-ZZZZ'));
    check('Wrong code: 繼續 stays disabled', true, await button(page, '繼續').isDisabled());
    check('Wrong code logged as INVALID (REQ-420.19)', 1, await col(CodeAttemptModel).countDocuments({ groupId: run.groupId, reason: 'INVALID' }));
    await shot(page, 'welcome-wrong-code', 'Wrong code ZZZZ-ZZZZ: 代碼不正確 (EC-16)');
    ec(null);
    check('Code typed in lower case with a space → first visit (REQ-420.7)', CODE_MESSAGES.FIRST, await enterCode(page, A.code.toLowerCase().replace('-', ' ')));
    check('繼續 disabled until the consent box is ticked (REQ-417)', true, await button(page, '繼續').isDisabled());
    await shot(page, 'welcome-first', `Code ${A.code}: 歡迎參與本實驗; 繼續 waits for the consent box`);
    await page.getByLabel('我已閱讀並同意參與本研究').check();
    await click(button(page, '繼續'));
    ec('EC-1');
    await intro(page, { record: true, wrongQuizFirst: true });
    ec(null);
    const outcome = await enterSurvey(page);
    if (outcome !== 'scenarios') throw new Error(`進入測驗 failed: ${outcome}`);
    // BUG-014: the first scenario URL must already carry the new session, not the invite's groupId
    const firstScenarioUrl = new URL(page.url()).searchParams;

    const sessionA = await col(SessionModel).findOne({ groupId: run.groupId });
    run.sessionIdA = sessionA?._id;
    run.participantIdA = sessionA?.metadata?.participantId;
    check(`Personal session created with ${STUDY.scenariosPerSession} scenarios after the intro`, STUDY.scenariosPerSession, sessionA?.scenarioIds?.length);
    check('Scenario 1 URL carries the session right after 進入測驗 (BUG-014)', sessionA?._id, firstScenarioUrl.get('sessionId'));
    check('Visit 1 session: the code, visit 1, bound to this device (REQ-420.16)', `${normalizeCode(A.code)}/1/${run.participantIdA}`,
      `${sessionA?.metadata?.code}/${sessionA?.metadata?.visit}/${sessionA?.metadata?.deviceIds?.join(',')}`);

    // BUG-013 / REQ-402.6: the first answer's save is lost — A must stay on scenario 1, then the retry saves it
    let dropped = 0;
    const dropAnswer = (route) => (dropped === 0 && (route.request().postData() ?? '').includes('saveSurveyAnswer') ? (dropped++, route.abort()) : route.fallback());
    await page.route('**/graphql', dropAnswer);
    await answerScenario(page, 0, A.sliders[0], A.sliders.length, true);
    await page.getByText('儲存失敗，請再按一次。').first().waitFor({ timeout: 10_000 }).catch(() => {});
    check('Failed answer save: 「儲存失敗，請再按一次。」 shown (REQ-402.6)', true, await page.getByText('儲存失敗，請再按一次。').first().isVisible());
    check('Failed answer save: stays on scenario 1', '/survey/scenarios/0', pathOf(page));
    check('Failed answer save: nothing stored yet', 0, (await col(SubmissionModel).findOne({ sessionId: run.sessionIdA }))?.results?.length ?? 0);
    await page.unroute('**/graphql', dropAnswer);
    await click(button(page, /^確認並(前往下一題|送出)$/)); // retry
    for (const [idx, value] of A.sliders.entries()) if (idx > 0) await answerScenario(page, idx, value, A.sliders.length, true);

    await page.waitForURL(/\/survey\/outro\/\d/);
    check('Last scenario goes straight to the debrief, no code step (REQ-420.32)', '/survey/outro/2', pathOf(page));
    await page.getByText('合計').first().waitFor({ timeout: 30_000 });
    await settle(page);
    check('Debrief URL keeps the session, so a reload can restore it (BUG-014)', run.sessionIdA, new URL(page.url()).searchParams.get('sessionId'));
    run.debriefZ = amountAfter(await bodyText(page), '合計');
    check('Debrief shows a total (合計 新台幣 Z 元)', true, Number.isFinite(run.debriefZ));
    await shot(page, 'debrief', `Outro 2: debrief — 合計 新台幣 ${run.debriefZ} 元`);

    await page.reload();
    await page.getByText('合計').first().waitFor({ timeout: 30_000 });
    await settle(page);
    run.debriefAfterReload = amountAfter(await bodyText(page), '合計');
    check('Debrief total unchanged after reload (REQ-408.5)', run.debriefZ, run.debriefAfterReload);
    await shot(page, 'debrief-reload', `Outro 2 after a page reload — 合計 新台幣 ${run.debriefAfterReload} 元`);
    await click(button(page, '繼續'));

    await answerQuestionnaire(page, A.answers, { prefix: 'a', record: true, full: true });
    await settle(page);
    run.emailZ = Number((await bodyText(page)).match(/把\s*新台幣\s*(\d+)\s*元/)?.[1] ?? NaN);
    check('Email step repeats the amount', run.debriefZ, run.emailZ);
    ec('EC-2');
    await page.locator('input[type="email"]').fill('not-an-email');
    check('Malformed email shows the format error', true, await page.getByText('請輸入正確的 Email 格式').isVisible());
    check('送出 disabled for a malformed email', true, await button(page, '送出').isDisabled());
    await shot(page, 'outro-email-invalid', 'Outro 4: malformed email — error shown, 送出 disabled (EC-2)');
    ec(null);
    await page.locator('input[type="email"]').fill(A.email);
    await shot(page, 'outro-email', `Outro 4: email ${A.email}`);

    // BUG-011 / REQ-403.2: the first 送出 loses its network request — nothing may be lost or "done"
    const dropSave = (route) => (route.request().postData() ?? '').includes('completeSurvey') ? route.abort() : route.continue();
    await page.route('**/graphql', dropSave);
    const dialog = page.waitForEvent('dialog');
    await click(button(page, '送出'));
    const failAlert = await dialog;
    check('Failed save: 「提交失敗，請稍後再試」 shown (REQ-403.2)', '提交失敗，請稍後再試', failAlert.message());
    await failAlert.accept();
    await page.unroute('**/graphql', dropSave);
    check('Failed save: stays on the email step', '/survey/outro/4', pathOf(page));
    check('Failed save: answers still kept in the tab', 8,
      Object.keys(JSON.parse(await page.evaluate(() => Object.entries(sessionStorage).find(([k]) => k.startsWith('survey_questionnaire_'))?.[1] ?? '{}'))).length);
    check('Failed save: submission not completed', false, Boolean((await col(SubmissionModel).findOne({ sessionId: run.sessionIdA }))?.isCompleted));
    check('Failed save: answers never left in localStorage', false,
      await page.evaluate(() => Object.keys(localStorage).some((k) => k.startsWith('survey_questionnaire_'))));

    await click(button(page, '送出')); // retry

    await page.waitForURL(/\/survey\/outro\/5\b/);
    await settle(page);
    check('Done screen shown', true, (await bodyText(page)).includes('表單已完成'));
    await shot(page, 'outro-done', 'Outro 5: done');
    await context.close();
  }, { needs: ['admin'] });

  await step('participantB', '3. Participant B starts the 國國 session but stops after 2 scenarios', async () => {
    const context = await newContext(DEVICES.B);
    const page = await openPage(context, run.inviteUrl);
    check('B\'s code → first visit', CODE_MESSAGES.FIRST, await startStudy(page, B.code));
    await intro(page);
    const outcome = await enterSurvey(page);
    if (outcome !== 'scenarios') throw new Error(`進入測驗 failed: ${outcome}`);
    for (const [idx, value] of B.sliders.entries()) await answerScenario(page, idx, value, STUDY.scenariosPerSession, false);
    await page.waitForURL(new RegExp(`/survey/scenarios/${B.sliders.length}\\b`));
    await settle(page);
    await shot(page, 'participant-b-stopped', `Participant B stops at scenario ${B.sliders.length + 1}/${STUDY.scenariosPerSession} and closes the tab`);
    await context.close();

    const sessionB = await col(SessionModel).findOne({ groupId: run.groupId, _id: { $ne: run.sessionIdA } });
    run.sessionIdB = sessionB?._id;
    check('B has a different participant ID from A', true, Boolean(sessionB?.metadata?.participantId) && sessionB.metadata.participantId !== run.participantIdA);
    check('B\'s session carries B\'s code', normalizeCode(B.code), sessionB?.metadata?.code);
    const subB = sessionB && (await col(SubmissionModel).findOne({ sessionId: sessionB._id }));
    check('B answered 2 scenarios', B.sliders.length, subB?.results?.length);
    check('B is not completed', false, Boolean(subB?.isCompleted));
  }, { needs: ['admin'] });

  await step('database', '4. Database matches what participant A did and saw', async () => {
    const sub = await col(SubmissionModel).findOne({ sessionId: run.sessionIdA });
    run.submissionIdA = String(sub?._id);
    check('Submission completed', true, sub?.isCompleted);
    check('Answers recorded (cooperationProbability)', A.sliders.map((v) => v / 100).join(', '),
      (sub?.results ?? []).map((r) => r.cooperationProbability).join(', '));
    check('Response time recorded for every answer, in ms (REQ-402.5)', true,
      (sub?.results ?? []).length === A.sliders.length && sub.results.every((r) => Number.isInteger(r.responseTime) && r.responseTime > 0));
    check('Registration code stored as XXXX-XXXX, taken on the welcome page (REQ-420.32)', A.code, sub?.registrationCode);
    check('Email stored (email, BUG-015)', A.email, sub?.email);
    check('No demographics field any more (BUG-015)', undefined, sub?.demographics);
    check('Questionnaire Q1–Q8 stored as the option text clicked (REQ-416)', JSON.stringify(expectedAnswers(A.answers)), JSON.stringify(sub?.questionnaire));
    check('Consent recorded: time and text version (REQ-417)', true,
      sub?.consentedAt instanceof Date && sub.consentedAt <= sub.createdAt && /^welcome-/.test(sub?.consentVersion ?? ''));
    check(`Device type recorded: ${MOBILE ? 'mobile' : 'desktop'} (REQ-418)`, MOBILE ? 'mobile' : 'desktop', sub?.deviceType);
    check('User agent recorded (REQ-418)', true, /Chrome\//.test(sub?.userAgent ?? ''));
    const q = 'query($id: ID!) { submission(id: $id) { questionnaire { questionId answer } } }';
    check('Questionnaire hidden from submission(id) without an admin login', null, (await gql(q, { id: run.submissionIdA })).submission?.questionnaire);
    check('Questionnaire readable with an admin login', 8, (await gql(q, { id: run.submissionIdA }, { token: run.adminToken })).submission?.questionnaire?.length);
    const d = 'query($id: ID!) { submission(id: $id) { registrationCode email consentedAt consentVersion deviceType userAgent } }';
    check('Code, email, consent and device hidden from submission(id) without an admin login (REQ-408.8, REQ-417, REQ-418)', 'null,null,null,null,null,null',
      Object.values((await gql(d, { id: run.submissionIdA })).submission ?? {}).map(String).join(','));
    check('Email readable with an admin login', A.email, (await gql(d, { id: run.submissionIdA }, { token: run.adminToken })).submission?.email);

    const r = sub?.realisedRoundIndex;
    run.draw = { round: r, my: sub?.myDecisions?.[r], opp: sub?.opponentDecisions?.[r], realisedPoints: sub?.realisedPoints, payoutNtd: sub?.payoutNtd };
    run.recomputedPoints = payoffPoints(run.draw.my, run.draw.opp);
    run.recomputedTotal = totalPayoutNtd(run.recomputedPoints);
    check('Realised round drawn and persisted', true, Number.isInteger(r) && r >= 0 && r < A.sliders.length);
    check('realisedPoints = payoffPoints(my, partner) of the realised round', run.recomputedPoints, sub?.realisedPoints);
    check('payoutNtd = totalPayoutNtd(realisedPoints)', run.recomputedTotal, sub?.payoutNtd);
    check('payoutNtd = amount shown on the debrief', run.debriefZ, sub?.payoutNtd);

    const answered = (sub?.results ?? []).map((x) => x.scenarioId);
    check(`Answered scenarios' responseCount = 1`, A.sliders.length,
      await col(ScenarioModel).countDocuments({ _id: { $in: answered }, responseCount: 1 }));
    const { session } = await gql('query($id: ID!) { session(id: $id) { submissionCount } }', { id: run.sessionIdA });
    check('Session submissionCount (GraphQL)', 1, session?.submissionCount);
  }, { needs: ['participantA'] });

  // Participant C uses one device throughout: each new page is "closed the tab and came back"
  const deviceC = await newContext(DEVICES.C);

  await step('participantC', '5. Participant C leaves, refreshes, returns and goes back (EC-3…EC-6)', async () => {
    ec('EC-3');
    const sessionsBefore = (await sessionsOf(run.groupId)).length;
    const submissionsBefore = await col(SubmissionModel).countDocuments({});
    const tab1 = await openPage(deviceC, run.inviteUrl);
    await startStudy(tab1, C.code);
    await intro(tab1, { stopAt: 4 });
    await shot(tab1, 'c-leaves-intro', 'C leaves on intro step 4 and closes the tab (EC-3)');
    await tab1.close();
    check('No session created for a participant who left during the intro', sessionsBefore, (await sessionsOf(run.groupId)).length);
    check('No submission created either', submissionsBefore, await col(SubmissionModel).countDocuments({}));

    ec('EC-4');
    const tab2 = await openPage(deviceC, run.inviteUrl);
    observe('Coming back after leaving the intro opens', `${pathOf(tab2)} — the code again, then the intro starts over (intro progress is not saved)`);
    await startStudy(tab2, C.code);
    await intro(tab2);
    const outcome = await enterSurvey(tab2);
    if (outcome !== 'scenarios') throw new Error(`進入測驗 failed: ${outcome}`);
    const sessionC = (await sessionsOf(run.groupId)).find((s) => ![run.sessionIdA, run.sessionIdB].includes(s._id));
    run.sessionIdC = sessionC?._id;
    run.participantIdC = sessionC?.metadata?.participantId;
    check('C has its own participant ID (different device)', true,
      Boolean(run.participantIdC) && ![run.participantIdA].includes(run.participantIdC));
    const subC = () => col(SubmissionModel).findOne({ sessionId: run.sessionIdC });
    run.submissionIdC = String((await subC())?._id);

    await answerScenario(tab2, 0, C.sliders[0], STUDY.scenariosPerSession, false);
    await answerScenario(tab2, 1, C.sliders[1], STUDY.scenariosPerSession, false);
    await tab2.waitForURL(/\/survey\/scenarios\/2\b/);
    await settle(tab2);
    await revealAll(tab2);
    await click(button(tab2, '開始決策'));
    await setSlider(tab2, C.sliders[2]);
    await shot(tab2, 'c-before-refresh', `C on scenario 3, slider moved to ${C.sliders[2]} but not confirmed — then refreshes (EC-4)`);
    await tab2.reload();
    await settle(tab2);
    check('After the refresh: still scenario 3', '/survey/scenarios/2', pathOf(tab2));
    check('The unconfirmed answer is not saved (2 answers)', 2, (await subC())?.results?.length);
    check('The decision step starts over (no confirm button)', false, await button(tab2, /^確認並/).isVisible());
    await shot(tab2, 'c-after-refresh', 'C after the refresh: scenario 3 again, edges hidden, no answer saved');
    await tab2.close();

    ec('EC-5');
    const tab3 = await openPage(deviceC, run.inviteUrl);
    await tab3.waitForURL(/\/survey\/scenarios\/\d+/, { timeout: 30_000 }).catch(() => {});
    await settle(tab3);
    check('Returning via the invite link resumes at scenario 3, no welcome page (REQ-420.15)', '/survey/scenarios/2', pathOf(tab3));
    check('No extra session for C', 1, (await sessionsOf(run.groupId)).filter((s) => s.metadata?.participantId === run.participantIdC).length);
    check('Same submission, still 2 answers', `${run.submissionIdC} / 2`, `${String((await subC())?._id)} / ${(await subC())?.results?.length}`);
    await shot(tab3, 'c-resumed', 'C closed the tab and opened the invite link again: resumed at scenario 3 (EC-5)');

    ec('EC-6');
    await answerScenario(tab3, 2, C.sliders[2], STUDY.scenariosPerSession, false);
    await tab3.waitForURL(/\/survey\/scenarios\/3\b/);
    const reansweredId = (await subC())?.results?.[2]?.scenarioId;
    const countBefore = (await col(ScenarioModel).findOne({ _id: reansweredId }))?.responseCount;
    await tab3.goBack();
    const toastShown = await tab3.getByText('已確認的答案無法修改').waitFor({ timeout: 5000 }).then(() => true, () => false);
    await tab3.waitForURL(/\/survey\/scenarios\/3\b/, { timeout: 5000 }).catch(() => {});
    check('Back keeps C on the next unanswered scenario (scenario 4)', '/survey/scenarios/3', pathOf(tab3));
    check('Toast 「已確認的答案無法修改」 shown', true, toastShown);
    await shot(tab3, 'c-after-back', 'C pressed Back after confirming scenario 3: stays on scenario 4, toast 「已確認的答案無法修改。」 (EC-6)');
    await tab3.getByText('已確認的答案無法修改').waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {}); // on a phone it covers the graph
    await settle(tab3);
    const before = (await subC())?.results?.find((x) => x.scenarioId === reansweredId)?.cooperationProbability;
    const changed = await gqlRaw('mutation($id: ID!, $sc: ID!, $v: Float!) { saveSurveyAnswer(submissionId: $id, scenarioId: $sc, cooperationProbability: $v, responseTime: 3000) { _id } }',
      { id: run.submissionIdC, sc: reansweredId, v: C.reanswer / 100 }, PARTICIPANT);
    check('Changing the confirmed answer through the API rejected', true, /ANSWER_LOCKED/.test(changed.error ?? ''));
    const retry = await gqlRaw('mutation($id: ID!, $sc: ID!, $v: Float!) { saveSurveyAnswer(submissionId: $id, scenarioId: $sc, cooperationProbability: $v, responseTime: 3000) { _id } }',
      { id: run.submissionIdC, sc: reansweredId, v: before }, PARTICIPANT);
    check('Re-sending the same answer (network retry) accepted', null, retry.error);
    const afterBack = await subC();
    check('Still 3 answers', 3, afterBack?.results?.length);
    check('Confirmed answer unchanged', C.sliders[2] / 100, afterBack?.results?.find((x) => x.scenarioId === reansweredId)?.cooperationProbability);
    check('responseCount not counted twice', countBefore, (await col(ScenarioModel).findOne({ _id: reansweredId }))?.responseCount);

    ec(null);
    for (let idx = 3; idx < STUDY.scenariosPerSession; idx++) await answerScenario(tab3, idx, C.sliders[idx], STUDY.scenariosPerSession, false);
    run.debriefC = await finishOutro(tab3, { email: C.email, answers: C.answers, prefix: 'c', record: true });
    const sub = await subC();
    check('C completed with 5 answers and C\'s code', `5 / true / ${C.code}`, `${sub?.results?.length} / ${sub?.isCompleted} / ${sub?.registrationCode}`);
    check('C payoutNtd = amount C saw', run.debriefC, sub?.payoutNtd);
    run.payoutC = sub?.payoutNtd;
    await shot(tab3, 'c-done', 'C finished');
    await tab3.close();
  }, { needs: ['admin'] });

  await step('returnC', '6. C opens the invite link again after completing (EC-7, EC-18)', async () => {
    ec('EC-7');
    const before = await col(SubmissionModel).findOne({ sessionId: run.sessionIdC });
    const page = await openPage(deviceC, run.inviteUrl);
    check('A finished paired session is not resumed: the welcome page asks for the code', true, await page.locator('#pair-code').isVisible());
    check('C\'s own code → 「您已參與本實驗」', CODE_MESSAGES.DONE, await enterCode(page, C.code));
    check('繼續 stays disabled', true, await button(page, '繼續').isDisabled());
    await shot(page, 'c-return-done', 'C returns after completing, own code: 您已參與本實驗 (EC-7)');
    ec('EC-18');
    check('Another code on the same device → 「此代碼無法再參與」', CODE_MESSAGES.DEVICE_USED, await enterCode(page, run.codes[3]));
    check('… because the device used another code', 'DEVICE_USED', await codeStatusOf(page));
    check('繼續 stays disabled', true, await button(page, '繼續').isDisabled());
    check('Nothing created for the other code', 0, await col(SessionModel).countDocuments({ 'metadata.code': normalizeCode(run.codes[3]) }));
    await shot(page, 'c-return-other-code', 'C\'s device with another code: 此代碼無法再參與 (EC-18)');
    ec('EC-7');
    const after = await col(SubmissionModel).findOne({ sessionId: run.sessionIdC });
    check('No new session for C', 1, (await sessionsOf(run.groupId)).filter((s) => s.metadata?.participantId === run.participantIdC).length);
    check('No new submission for C', 1, await col(SubmissionModel).countDocuments({ participantId: run.participantIdC }));
    check('Payout unchanged', before?.payoutNtd, after?.payoutNtd);
    check('Registration code unchanged', C.code, after?.registrationCode);
    check('Answers unchanged', JSON.stringify(before?.results?.map((r) => r.cooperationProbability)), JSON.stringify(after?.results?.map((r) => r.cooperationProbability)));
    await page.close();
  }, { needs: ['participantC'] });

  await step('secondVisit', '7. A comes back for the 國民 session on other devices (EC-8, EC-17, EC-20)', async () => {
    ec('EC-8');
    const deviceE = await newContext(DEVICES.E);
    const e = await openPage(deviceE, run.inviteUrl);
    check('A\'s code on the 國國 link from another device, after completing → 「您已參與本實驗」', CODE_MESSAGES.DONE, await enterCode(e, A.code));
    check('繼續 stays disabled', true, await button(e, '繼續').isDisabled());
    const refused = await gqlRaw('mutation($g: ID!, $p: String, $c: String) { startMixedSession(groupId: $g, participantId: $p, code: $c) { sessionId } }',
      { g: run.groupId, p: 'e2e-device-2', c: A.code }, PARTICIPANT);
    check('The server refuses that start too (CODE_REJECTED:DONE, REQ-420.14)', true, /CODE_REJECTED:DONE/.test(refused.error ?? ''));
    check('Nothing created: one 國國 session for A\'s code', 1, await col(SessionModel).countDocuments({ groupId: run.groupId, 'metadata.code': normalizeCode(A.code) }));
    await shot(e, 'a-other-device-done', 'A\'s code on the 國國 link from another device: 您已參與本實驗 (EC-8)');
    await deviceE.close();

    ec('EC-17');
    const order1 = await poolOrder(await col(SessionModel).findOne({ _id: run.sessionIdA }));
    const ctx2 = await newContext(DEVICES.P2);
    const p2 = await openPage(ctx2, run.otherUrl);
    check('A\'s code on the 國民 link, another device → 「歡迎回來本實驗」', CODE_MESSAGES.SECOND, await enterCode(p2, A.code));
    await shot(p2, 'a-second-visit', 'The 國民 link on a second device: 歡迎回來本實驗');
    await p2.getByLabel('我已閱讀並同意參與本研究').check();
    await click(button(p2, '繼續'));
    await intro(p2);
    const out2 = await enterSurvey(p2);
    if (out2 !== 'scenarios') throw new Error(`進入測驗 failed: ${out2}`);
    const s2 = await col(SessionModel).findOne({ groupId: run.otherGroupId, 'metadata.code': normalizeCode(A.code) });
    run.sessionIdA2 = s2?._id;
    const order2 = await poolOrder(s2);
    check('Visit 2 session: visit 2 (REQ-420.31)', 2, s2?.metadata?.visit);
    check('Visit 2 has visit 1\'s scenarios (same pool positions) (REQ-420.23)', [...order1].sort().join(','), [...order2].sort().join(','));
    observe('Pool positions in the order shown, visit 1 / visit 2 (reshuffled)', `${order1.join(',')} / ${order2.join(',')}`);
    for (let i = 0; i < 2; i++) await answerScenario(p2, i, A.visit2[i], STUDY.scenariosPerSession, false);
    await ctx2.close();

    const ctx3 = await newContext(DEVICES.P3);
    const p3 = await openPage(ctx3, run.otherUrl);
    check('A third device, same code → 「將從中斷處繼續實驗」', CODE_MESSAGES.RESUME, await enterCode(p3, A.code));
    await shot(p3, 'a-resume', 'A third device: 將從中斷處繼續實驗');
    await p3.getByLabel('我已閱讀並同意參與本研究').check();
    await click(button(p3, '繼續'));
    await p3.waitForURL(/\/survey\/(scenarios|intro)\//, { timeout: 30_000 });
    check('Continues at scenario 3 with no intro (REQ-420.15)', '/survey/scenarios/2', pathOf(p3));
    for (let i = 2; i < STUDY.scenariosPerSession; i++) await answerScenario(p3, i, A.visit2[i], STUDY.scenariosPerSession, false);
    await p3.waitForURL(/\/survey\/outro\/\d/);
    await finishOutro(p3, { email: A.email, answers: A.answers, prefix: 'a2', record: false });
    const visit2 = await col(SessionModel).find({ groupId: run.otherGroupId, 'metadata.code': normalizeCode(A.code) }).toArray();
    const subs2 = await col(SubmissionModel).find({ sessionId: s2._id }).toArray();
    run.submissionIdA2 = String(subs2[0]?._id);
    check('One session, one completed submission of 5 answers, two devices bound (REQ-420.15)', '1/1/true/5/2',
      `${visit2.length}/${subs2.length}/${subs2[0]?.isCompleted}/${subs2[0]?.results?.length}/${visit2[0]?.metadata?.deviceIds?.length}`);
    await ctx3.close();

    if (run.sessionIdB) {
      ec('EC-20');
      const deviceX = await newContext(DEVICES.X);
      const x = await openPage(deviceX, run.otherUrl);
      check('B is midway through 國國: B\'s code on the 國民 link → 「請先用原連結完成實驗」', CODE_MESSAGES.OTHER_IN_PROGRESS, await enterCode(x, B.code));
      check('繼續 stays disabled', true, await button(x, '繼續').isDisabled());
      check('Nothing created in the 國民 session for B\'s code', 0, await col(SessionModel).countDocuments({ groupId: run.otherGroupId, 'metadata.code': normalizeCode(B.code) }));
      await shot(x, 'b-other-in-progress', 'B\'s code on the 國民 link while B\'s 國國 visit is unfinished: 請先用原連結完成實驗 (EC-20)');
      await deviceX.close();
    }
  }, { needs: ['participantA'] });

  await step('ledger', '8. Admin: payment ledger, codes panel, an invalid visit, CSV exports (EC-22)', async () => {
    run.activePage = adminPage;
    await adminPage.goto(`${BASE_URL}/admin/view/batch/${run.groupId}`);
    await settle(adminPage);
    const panel = adminPage.getByRole('region', { name: 'Paired codes' });
    await panel.waitFor({ timeout: 15_000 });
    await shot(adminPage, 'admin-before-export', '國國 session page after the participants — before Export Payments');

    const order1 = await poolOrder(await col(SessionModel).findOne({ _id: run.sessionIdA }));
    const first = await exportPayments(adminPage, 'payments-1-before-invalidation.csv');
    run.ledgerFile = first.file;
    check('Filename {session}_payments_YYYYMMDD_HHmmss.csv', true, /_payments_\d{8}_\d{6}\.csv$/.test(first.file));
    check('UTF-8 BOM', 'efbbbf', first.raw.subarray(0, 3).toString('hex'));
    const payable = await col(SubmissionModel).find({ sessionId: { $in: (await sessionsOf(run.groupId)).map((s) => s._id) }, isCompleted: true, isInvalid: { $ne: true } }).toArray();
    check('One row per completed, valid submission (B excluded)', payable.map((s) => String(s._id)).sort().join(','), first.rows.map((r) => r[0]).sort().join(','));
    const a = first.byId[run.submissionIdA] ?? {};
    run.ledgerTotal = Number(a['Total Payout (NTD)']);
    check('A: Registration Code', A.code, a['Registration Code']);
    check('A: Email', A.email, a.Email);
    check('A: Realised Round (1-based)', String(run.draw?.round + 1), a['Realised Round']);
    check('A: Points', String(run.draw?.realisedPoints), a.Points);
    check('A: Participation Fee (NTD)', String(PARTICIPATION_FEE_NTD), a['Participation Fee (NTD)']);
    check('A: Total Payout = debrief amount', run.debriefZ, run.ledgerTotal);
    check('A: Visit 1, Pool Indexes in the order shown (REQ-420.36)', `1/${order1.join(';')}`, `${a.Visit}/${a['Pool Indexes']}`);
    if (run.submissionIdC) check('C: Total Payout = amount C saw', run.debriefC, Number(first.byId[run.submissionIdC]?.['Total Payout (NTD)']));
    await checkPayoutCard(adminPage, first, 'before invalidation');

    // A figure's text, without its tooltip (hidden until hover / focus)
    const figure = (name) => panel.getByRole('group', { name, exact: true });
    const tile = async (name) => Number((await figure(name).innerText()).match(/\d+/)?.[0]);
    check(`Panel: 1 paired (A), 2 waiting (B, C), ${STUDY.codes - 3} unused (REQ-420.29)`, `1/2/${STUDY.codes - 3}`,
      `${await tile('Paired')}/${await tile('Waiting')}/${await tile('Unused')}`);
    const progressDb = `國國 ${await progressOf(run.groupId)}% 國民 ${await progressOf(run.otherGroupId)}%`;
    check('Panel: progress per session = the completed answers in the DB — 國國 has A and C, 國民 only A (REQ-420.37)', progressDb,
      (await figure('Progress').innerText()).replace(/\s+/g, ' ').match(/國國 \d+% 國民 \d+%/)?.[0]);
    check('… and a single visit counts: 國國 is ahead of 國民 (REQ-420.24)', true, (await progressOf(run.groupId)) > (await progressOf(run.otherGroupId)));
    // REQ-420.40: this session's refusals are a tab of「All Submission」, not part of the codes panel
    const attemptsHere = await col(CodeAttemptModel).countDocuments({ groupId: run.groupId });
    const attemptsTab = button(adminPage, /^Failed attempts \(/);
    check('「All Submission」has a Failed attempts tab counting this session\'s refusals (REQ-420.19, .40)', `Failed attempts (${attemptsHere})`, (await attemptsTab.innerText()).trim());
    check('The codes panel no longer lists failed attempts', 0, await panel.getByText('Failed attempts').count());
    await click(attemptsTab);
    const attemptsTable = adminPage.locator('table', { has: adminPage.getByRole('columnheader', { name: 'Code entered' }) });
    await attemptsTable.waitFor({ timeout: 5000 });
    check('One row per refusal of this session', attemptsHere, await attemptsTable.locator('tbody tr').count());
    check('A\'s wrong code ZZZZ-ZZZZ listed with reason INVALID', 1, await attemptsTable.locator('tr', { hasText: 'ZZZZ-ZZZZ' }).filter({ hasText: 'INVALID' }).count());
    await shot(adminPage, 'admin-failed-attempts', `「All Submission」→「Failed attempts (${attemptsHere})」: the 國國 session's refused code entries (REQ-420.40)`);
    await click(button(adminPage, /^Valid \(/));
    const mixedTable = adminPage.locator('table', { has: adminPage.getByRole('columnheader', { name: 'Participant ID' }) });
    check('Submission table shows each code (REQ-420.35)', '1/1', `${await mixedTable.locator('td', { hasText: A.code }).count()}/${await mixedTable.locator('td', { hasText: C.code }).count()}`);

    // REQ-420.42: each submission's failed attempts, linked by device or by the code entered, in both sessions
    const linkedA = await linkedInDb(A.code);
    const cellA = mixedTable.getByRole('button', { name: `Failed attempts ${A.code}`, exact: true });
    check('A\'s Failed attempts = the DB count by device or code entered (REQ-420.42)', String(linkedA.length), (await cellA.innerText()).trim());
    check('… and amber: a typo and a return, nothing alarming', 'some', await cellA.getAttribute('data-flag'));
    if (run.submissionIdC) check('C\'s is red: C\'s device tried another code (DEVICE_USED)', 'high', await mixedTable.getByRole('button', { name: `Failed attempts ${C.code}`, exact: true }).getAttribute('data-flag'));
    await click(cellA);
    const listA = adminPage.locator('table:has(th:text-is("Session"))').last();
    await listA.waitFor({ timeout: 5000 });
    check('Opening it lists one row per linked attempt', linkedA.length, await listA.locator('tbody tr').count());
    check('… ZZZZ-ZZZZ (INVALID) from A\'s device, and A\'s code (DONE) from the other device', 'true/true',
      `${(await listA.locator('tr', { hasText: 'ZZZZ-ZZZZ' }).filter({ hasText: 'INVALID' }).count()) > 0}/${(await listA.locator('tr', { hasText: A.code }).filter({ hasText: 'DONE' }).count()) > 0}`);
    await shot(adminPage, 'admin-linked-attempts', `Valid tab: A's ${linkedA.length} failed attempts listed under A's row (amber); C's red (another code on C's device)`);
    await click(cellA);
    check(`Budget = ${STUDY.codes} codes × NT$ ${MAX_TOTAL_NTD} (REQ-420.37)`, true, (await bodyText(adminPage)).includes(`NT$ ${(STUDY.codes * MAX_TOTAL_NTD).toLocaleString()} (${STUDY.codes} codes)`));
    await shot(adminPage, 'admin-panel', `國國 page: codes panel 1 paired / 2 waiting / ${STUDY.codes - 3} unused, progress per session, code column, failed attempts`);

    // REQ-420.39: the page describes the pair
    const roles = adminPage.locator('div', { has: adminPage.getByText('Role Assignment', { exact: true }) }).last();
    check('Role Assignment shows both sessions of the pair (REQ-420.39)', 'Role Assignment Participants: 國民黨 Partner in 國國 (this session): 國民黨 Partner in 國民: 民進黨',
      (await roles.innerText()).replace(/\s+/g, ' ').trim());
    check('No single-session Public URL card on a paired page (REQ-420.39)', '0/0',
      `${await adminPage.getByText('Public URL', { exact: true }).count()}/${await adminPage.getByText('Share this URL with all participants').count()}`);
    // REQ-420.34: every figure has a tooltip, shown on hover and on keyboard focus
    const tips = panel.getByRole('tooltip', { includeHidden: true }); // getByRole skips hidden ones by default
    check('Every figure has a tooltip (7), hidden until asked for', '7/0', `${await tips.count()}/${(await Promise.all((await tips.all()).map((t) => t.isVisible()))).filter(Boolean).length}`);
    await figure('Lapsed').hover();
    const lapsedTip = panel.getByRole('tooltip').filter({ hasText: 'return window' }).first();
    check('Hovering「Lapsed」shows what it counts', true, await lapsedTip.waitFor({ timeout: 5000 }).then(() => true, () => false));
    check('The tooltip names the 14-day window and the anchor', true, /14-day return window.*first completion/.test(await lapsedTip.innerText()));
    await shot(adminPage, 'admin-panel-tooltip', 'Codes panel: hovering「Lapsed」shows its tooltip (REQ-420.34)');
    await adminPage.mouse.move(0, 0);
    await figure('Progress').focus();
    check('Keyboard focus on「Progress」shows its tooltip', true, await panel.getByRole('tooltip').filter({ hasText: 'marked completed at 100%' }).isVisible());
    await figure('Progress').blur();

    if (run.participantIdC) {
      ec('EC-22');
      // The codes panel also lists C's code: take the submission row, the one with the button
      const row = adminPage.locator('tr', { hasText: C.code, has: adminPage.locator('button[title="Mark as invalid"]') }).first();
      await click(row.locator('button[title="Mark as invalid"]'));
      await click(button(adminPage, 'Mark Invalid'));
      // The dialog closes only after the list reloads (slower on production); until then it covers Export Payments
      await button(adminPage, 'Mark Invalid').waitFor({ state: 'hidden', timeout: 30_000 });
      await adminPage.waitForTimeout(500);
      await settle(adminPage);
      check('Admin marked C\'s visit invalid (DB)', true, (await col(SubmissionModel).findOne({ sessionId: run.sessionIdC }))?.isInvalid);
      const second = await exportPayments(adminPage, 'payments.csv');
      check('After invalidation C is gone from the ledger', false, Boolean(second.byId[run.submissionIdC]));
      check('A is still listed with the same total', run.debriefZ, Number(second.byId[run.submissionIdA]?.['Total Payout (NTD)']));
      await checkPayoutCard(adminPage, second, 'after invalidation, no reload');
      run.ledger = second;
      await adminPage.waitForFunction((el) => /\b1\b/.test(el.innerText), await figure('Voided').elementHandle(), { timeout: 15_000 }).catch(() => {});
      check('Panel: C\'s code voided, B still waiting (REQ-420.8)', '1/1', `${await tile('Voided')}/${await tile('Waiting')}`);
      await shot(adminPage, 'admin-invalidated', 'C\'s visit marked invalid: gone from the ledger, its code voided');
      const deviceE = await newContext(DEVICES.E);
      const e = await openPage(deviceE, run.otherUrl);
      check('C\'s code on the 國民 link → 「此代碼無法再參與」', CODE_MESSAGES.VOIDED, await enterCode(e, C.code));
      check('… because the code is voided', 'VOIDED', await codeStatusOf(e));
      check('繼續 stays disabled', true, await button(e, '繼續').isDisabled());
      await shot(e, 'c-voided', 'C\'s code on the 國民 link after the invalidation: 此代碼無法再參與 (EC-22)');
      await deviceE.close();
      run.activePage = adminPage;
      ec(null);
    } else {
      run.ledger = first;
      await fs.copyFile(path.join(OUT_DIR, 'payments-1-before-invalidation.csv'), path.join(OUT_DIR, 'payments.csv'));
    }

    // Adding codes sits inside the folded Codes list (REQ-420.6, .34)
    check('「Codes to add」hidden until the Codes list is opened (REQ-420.34)', false, await panel.getByLabel('Codes to add').isVisible());
    await click(panel.locator('summary', { hasText: 'Codes (' }));
    await adminPage.getByLabel('Codes to add').fill('2');
    await click(button(adminPage, 'Add Codes'));
    await panel.getByText(`${STUDY.codes + 2} codes`).first().waitFor({ timeout: 15_000 });
    check('Add Codes: 2 more codes stored and listed (REQ-420.6)', `${STUDY.codes + 2}/${STUDY.codes + 2}`,
      `${await col(CodeModel).countDocuments({ pairId: run.pairId })}/${(await panel.locator('summary', { hasText: 'Codes (' }).innerText()).match(/\d+/)?.[0]}`);

    // The assistant's email and notes per code (REQ-420.41): saved on leaving the field or Enter
    const NOTE = { email: 'a.participant@example.com', notes: '電話聯絡過，週五回訪' };
    const codeDoc = () => col(CodeModel).findOne({ _id: normalizeCode(A.code) });
    await adminPage.getByLabel(`Email ${A.code}`).fill(NOTE.email);
    await adminPage.getByLabel(`Notes ${A.code}`).fill(NOTE.notes); // focusing Notes leaves Email → saved
    await adminPage.getByLabel(`Notes ${A.code}`).press('Enter');
    for (let i = 0; i < 75 && (await codeDoc())?.notes !== NOTE.notes; i++) await adminPage.waitForTimeout(200);
    const savedNote = await codeDoc();
    check('Email and notes stored for A\'s code (REQ-420.41)', `${NOTE.email}/${NOTE.notes}`, `${savedNote?.email}/${savedNote?.notes}`);
    await adminPage.getByLabel(`Email ${B.code}`).fill('not-an-email');
    await adminPage.getByLabel(`Email ${B.code}`).press('Enter');
    await adminPage.getByText('Invalid email').first().waitFor({ timeout: 15_000 });
    check('A malformed email is refused and the field goes back to empty', '/', `${(await col(CodeModel).findOne({ _id: normalizeCode(B.code) }))?.email}/${await adminPage.getByLabel(`Email ${B.code}`).inputValue()}`);
    const notesCsv = await downloadCsv(adminPage, 'Download Codes', 'paired-codes-notes.csv');
    const noteRow = notesCsv.rows.find((r) => r[0] === A.code) ?? [];
    check('Codes CSV carries the email and notes', `${NOTE.email}/${NOTE.notes}`, `${noteRow[notesCsv.header.indexOf('Email')]}/${noteRow[notesCsv.header.indexOf('Notes')]}`);
    await shot(adminPage, 'admin-code-notes', 'Codes list: the assistant\'s email and notes for A\'s code; a malformed email refused');
    check('Return window fixed: panel shows 14 days, no input or Save (REQ-420.25)', 'true/0/0',
      `${await panel.getByText('return window 14 days').isVisible()}/${await panel.getByLabel('Return window (days)').count()}/${await panel.getByRole('button', { name: 'Save', exact: true }).count()}`);
    await settle(adminPage);
    await shot(adminPage, 'admin-after-export', `Codes panel after Add Codes (2), return window fixed at 14 days; Export Payments downloaded ${run.ledger.file}`);

    // Research CSV: the questionnaire (REQ-416) and the paired columns (REQ-420.36)
    const csv = await downloadCsv(adminPage, 'Export CSV', 'submissions.csv');
    const { header, rows } = csv;
    const rowsA = rows.filter((r) => r[header.indexOf('Submission ID')] === run.submissionIdA);
    const rowA = rowsA[0];
    check('Submissions CSV has columns Q1–Q8', true, QUESTIONNAIRE.every((x) => header.includes(x.id)));
    check('A\'s CSV row has the questionnaire answers as the option text (REQ-416)', expectedAnswers(A.answers).map((x) => x.answer).join(','),
      rowA && QUESTIONNAIRE.map((x) => rowA[header.indexOf(x.id)]).join(','));
    const subA = await col(SubmissionModel).findOne({ _id: new mongoose.Types.ObjectId(run.submissionIdA) });
    check('A\'s 「Answered At」 cells are ISO 8601 and equal the DB times (BUG-017)', (subA?.results ?? []).map((r) => r.answeredAt?.toISOString()).join(','),
      rowsA.map((r) => r[header.indexOf('Answered At')]).join(','));
    check('Submissions CSV has the consent and device columns (REQ-417, REQ-418)', true,
      ['Consented At', 'Consent Version', 'Device Type', 'User Agent'].every((h) => header.includes(h)));
    check('A\'s CSV row: device type and consent filled', `${MOBILE ? 'mobile' : 'desktop'},true`,
      rowA && `${rowA[header.indexOf('Device Type')]},${Boolean(rowA[header.indexOf('Consented At')])}`);
    check('Submissions CSV: Registration Code column, no Age/Gender/Education (REQ-362)', 'true,false',
      [header.includes('Registration Code'), ['Age', 'Gender', 'Education'].some((h) => header.includes(h))].join(','));
    check('A\'s CSV row has the registration code and the email (REQ-362, 2026-11-19)', `${A.code},${A.email}`, rowA && `${rowA[header.indexOf('Registration Code')]},${rowA[header.indexOf('Email')]}`);
    check('A\'s CSV rows carry the response time (REQ-402.5)', true, rowsA.length > 0 && rowsA.every((r) => Number(r[header.indexOf('Response Time (ms)')]) > 0));
    check('Submissions CSV ends with Visit, Visit Started At, Pool Index, Failed Attempts, Failed Attempt Reasons (REQ-420.36, .42)', 'Visit,Visit Started At,Pool Index,Failed Attempts,Failed Attempt Reasons', header.slice(-5).join(','));
    const linkedNow = await linkedInDb(A.code);
    check('A\'s rows: Failed Attempts and Reasons = the DB (REQ-420.42)', `${linkedNow.length}/${reasonsOf(linkedNow)}`,
      [...new Set(rowsA.map((r) => `${r[header.indexOf('Failed Attempts')]}/${reasonSet(r[header.indexOf('Failed Attempt Reasons')])}`))].join('|'));
    const sessionA = await col(SessionModel).findOne({ _id: run.sessionIdA });
    check('A\'s rows: visit 1, started when the session was created, pool positions = the session\'s', `1/${sessionA?.createdAt?.toISOString()}/${[...order1].sort().join(',')}`,
      `${[...new Set(rowsA.map((r) => r[header.indexOf('Visit')]))].join('|')}/${[...new Set(rowsA.map((r) => r[header.indexOf('Visit Started At')]))].join('|')}/${rowsA.map((r) => r[header.indexOf('Pool Index')]).sort().join(',')}`);

    if (run.submissionIdA2) {
      // A's second visit, on the 國民 session's page
      await adminPage.goto(`${BASE_URL}/admin/view/batch/${run.otherGroupId}`);
      await settle(adminPage);
      await panel.waitFor({ timeout: 15_000 });
      const order2 = await poolOrder(await col(SessionModel).findOne({ _id: run.sessionIdA2 }));
      const csv2 = await downloadCsv(adminPage, 'Export CSV', 'submissions-國民.csv');
      const rowsA2 = csv2.rows.filter((r) => r[csv2.header.indexOf('Submission ID')] === run.submissionIdA2);
      check('國民 CSV: A\'s rows are visit 2 with visit 1\'s pool positions (REQ-420.23, .36)', `2/${[...order1].sort().join(',')}`,
        `${[...new Set(rowsA2.map((r) => r[csv2.header.indexOf('Visit')]))].join('|')}/${rowsA2.map((r) => r[csv2.header.indexOf('Pool Index')]).sort().join(',')}`);
      const ledger2 = await exportPayments(adminPage, 'payments-國民.csv');
      const rowA2 = ledger2.byId[run.submissionIdA2] ?? {};
      check('國民 ledger: A\'s own row — code, visit 2, pool positions in the order shown (REQ-420.33, .36)', `${A.code}/2/${order2.join(';')}`,
        `${rowA2['Registration Code']}/${rowA2.Visit}/${rowA2['Pool Indexes']}`);
      await shot(adminPage, 'admin-other-session', '國民 session page: A\'s second visit, the same codes panel');
    }
  }, { needs: ['participantA', 'database'] });

  await step('dppPair', '9. A 民進黨 pair: 民民 + 民國 (EC-21)', async () => {
    const DPP_NAME = 'E2E DPP pair';
    const page = adminPage;
    run.activePage = page;
    await page.goto(`${BASE_URL}/admin/setup/mixed`);
    await settle(page);
    await click(page.locator('button', { hasText: '民進黨' }).first()); // participant party
    for (const handle of await page.locator('[role="slider"]').all()) {
      await handle.focus();
      await handle.press('Home');
    }
    await page.locator('input[placeholder*="配對"]').fill(DPP_NAME);
    await settle(page);
    const dppSetup = await bodyText(page);
    const dppN = systemCodes(1); // target 1 → ⌈18 ÷ 5⌉ = 4
    check('民進黨 setup: the preview names 民民 + 民國', true, await page.getByText('民民 + 民國', { exact: true }).isVisible());
    check(`Est. cost = ${dppN} codes (given by the system) × 2 × NT$ ${MAX_TOTAL_NTD}`, true, dppSetup.includes(`NT$ ${(dppN * 2 * MAX_TOTAL_NTD).toLocaleString()}`));
    await shot(page, 'dpp-setup', `Paired setup, participants 民進黨: creates 民民 + 民國, ${dppN} codes given by the system`);
    await click(button(page, 'Launch Paired Sessions'));
    await click(button(page, 'Yes, Launch'));
    await page.waitForURL(/\/admin\/view\/batch\/[^/?]+/, { timeout: 60_000 });
    await settle(page);
    const dppPair = await col(PairModel).findOne({ name: DPP_NAME });
    const dppGroups = await col(SessionGroupModel).find({ pairId: dppPair?._id ?? '-' }).toArray();
    const d = Object.fromEntries(dppGroups.map((x) => [pairLabel(x.config.focalNode, x.config.opponentNode), x]));
    check('民進黨 pair: party DPP, 民民 = DPP3 vs DPP4, 民國 = DPP3 vs KMT2', 'DPP / DPP3-DPP4 / DPP3-KMT2',
      `${dppPair?.party} / ${d['民民']?.config.focalNode}-${d['民民']?.config.opponentNode} / ${d['民國']?.config.focalNode}-${d['民國']?.config.opponentNode}`);
    check('Opens the same-party session\'s page (民民)', `/admin/view/batch/${d['民民']?._id}`, pathOf(page));
    check('Both pools hold the same scenario at each pool position', JSON.stringify(await poolOf(d['民民']._id)), JSON.stringify(await poolOf(d['民國']._id)));
    const dppCodes = (await col(CodeModel).find({ pairId: dppPair._id }).toArray()).map((c) => formatCode(c._id));
    check(`The system created ${dppN} codes for the 民進黨 pair (REQ-420.1)`, dppN, dppCodes.length);
    const dppLink = await page.getByLabel('民國 link').inputValue();

    const ctx4 = await newContext(DEVICES.P4);
    const p4 = await openPage(ctx4, dppLink);
    ec('EC-21');
    check('A 國民黨 pair\'s code on a 民進黨 link → 「代碼不正確」', CODE_MESSAGES.INVALID, await enterCode(p4, A.code));
    await shot(p4, 'dpp-other-pair-code', 'A 國民黨 code on the 民國 link: 代碼不正確 (EC-21)');
    ec(null);
    check('The cross-party session may come first → 「歡迎參與本實驗」 (REQ-420.13)', CODE_MESSAGES.FIRST, await enterCode(p4, dppCodes[0]));
    await p4.getByLabel('我已閱讀並同意參與本研究').check();
    await click(button(p4, '繼續'));
    await intro(p4);
    const out4 = await enterSurvey(p4);
    if (out4 !== 'scenarios') throw new Error(`進入測驗 failed: ${out4}`);
    await settle(p4);
    const s4 = await col(SessionModel).findOne({ groupId: d['民國']._id });
    check('民國 visit 1: 民進黨 participant vs 國民黨 partner, 5 scenarios', `DPP3/KMT2/1/${STUDY.scenariosPerSession}`,
      `${s4?.focalNode}/${s4?.opponentNode}/${s4?.metadata?.visit}/${s4?.scenarioIds?.length}`);
    await shot(p4, 'dpp-scenario', '民國 session, scenario 1: 民進黨 participant, 國民黨 partner');
    await ctx4.close();
    run.activePage = page;
  }, { needs: ['admin'] });

  await step('entryPoints', '10. Non-Chrome browser and an unknown invite link (EC-10, EC-11)', async () => {
    ec('EC-10');
    const firefox = await newContext(DEVICES.firefox);
    const ff = await openPage(firefox, run.inviteUrl);
    check('Chrome notice shown', true, (await bodyText(ff)).includes('請使用 Google Chrome 瀏覽器'));
    check('繼續 disabled', true, await button(ff, '繼續').isDisabled());
    await shot(ff, 'non-chrome', 'Firefox user agent: Chrome notice, 繼續 disabled (EC-10)');
    await firefox.close();

    ec('EC-11');
    const deviceX = await newContext(DEVICES.X);
    const page = await openPage(deviceX, `${BASE_URL}/survey/welcome?groupId=does-not-exist&mode=mixed`);
    const text = await bodyText(page);
    check('「找不到此實驗」 shown on arrival (REQ-405.2)', true, text.includes('找不到此實驗'));
    check('Tells the participant to check the link with the researcher', true, text.includes('請向研究人員確認連結'));
    check('No code field and no start button', 'false/false', `${await page.locator('#pair-code').isVisible()}/${await button(page, /^(開始實驗|繼續)$/).isVisible()}`);
    check('No session created', 0, (await sessionsOf('does-not-exist')).length);
    await shot(page, 'unknown-link-arrival', 'Invite link with an unknown group — on arrival (EC-11)');
    await deviceX.close();
  }, { needs: ['admin'] });

  await step('apiGuards', '11. Direct API misuse (EC-12)', async () => {
    ec('EC-12');
    const start = 'mutation($g: ID!, $p: String, $c: String) { startMixedSession(groupId: $g, participantId: $p, code: $c) { sessionId } }';
    const scenarioId = (await col(SessionModel).findOne({ _id: run.sessionIdA }))?.scenarioIds?.[0];
    const outOfRange = await gqlRaw('mutation($id: ID!, $sc: ID!) { saveSurveyAnswer(submissionId: $id, scenarioId: $sc, cooperationProbability: 1.5, responseTime: 3000) { _id } }',
      { id: run.submissionIdA, sc: scenarioId }, PARTICIPANT);
    check('Answer 1.5 rejected (REQ-402)', 'cooperationProbability must be between 0 and 1', outOfRange.error);
    const noTurnstile = await gqlRaw(start, { g: run.groupId, p: 'e2e-bot', c: run.codes[5] });
    check('Starting without Turnstile rejected (REQ-100)', true, /Turnstile verification required/.test(noTurnstile.error ?? ''));
    // BUG-016: a hand-written cookie used to pass the bot check
    const FORGED = { cookie: 'turnstile_verified=true' };
    const forgedStatus = await (await fetch(`${BASE_URL}/api/turnstile/status`, { headers: FORGED })).json();
    check('Forged turnstile_verified=true cookie not verified (REQ-102.1)', false, forgedStatus.verified);
    const forged = await gqlRaw(start, { g: run.groupId, p: 'e2e-forger', c: run.codes[5] }, FORGED);
    check('Starting with a forged Turnstile cookie rejected (REQ-102.1)', true, /Turnstile verification required/.test(forged.error ?? ''));
    // REQ-420.14: the server checks the code again when the first scenario is entered
    const noCode = await gqlRaw(start, { g: run.groupId, p: 'e2e-no-code' }, PARTICIPANT);
    check('Starting a paired session without a code rejected (CODE_REJECTED:INVALID)', true, /CODE_REJECTED:INVALID/.test(noCode.error ?? ''));
    const unknown = await gqlRaw(start, { g: run.groupId, p: 'e2e-unknown-code', c: 'ZZZZ-ZZZZ' }, PARTICIPANT);
    check('Starting with an unknown code rejected (CODE_REJECTED:INVALID)', true, /CODE_REJECTED:INVALID/.test(unknown.error ?? ''));
    check('Nothing created for those starts', 0, await col(SessionModel).countDocuments({ 'metadata.participantId': { $in: ['e2e-bot', 'e2e-forger', 'e2e-no-code', 'e2e-unknown-code'] } }));
    const noAdmin = await gqlRaw('query($g: ID!) { submissionsByGroup(groupId: $g) { _id email } }', { g: run.groupId });
    check('Participant emails without admin login rejected (REQ-408.8)', 'Unauthorized', noAdmin.error);
    const reanswer = await gqlRaw('mutation($id: ID!, $sc: ID!) { saveSurveyAnswer(submissionId: $id, scenarioId: $sc, cooperationProbability: 0.9, responseTime: 3000) { _id } }',
      { id: run.submissionIdA, sc: (await col(SubmissionModel).findOne({ sessionId: run.sessionIdA }))?.results?.[0]?.scenarioId }, PARTICIPANT);
    check('Changing an answer of a completed submission rejected (REQ-402.4)', true, /ANSWER_LOCKED/.test(reanswer.error ?? ''));
    // BUG-012: a completed submission cannot be completed again (would redirect the payment email)
    const complete = 'mutation($id: ID!, $q: [QuestionnaireAnswerInput!]!) { completeSurvey(submissionId: $id, registrationCode: "X", email: "attacker@example.com", questionnaire: $q) { _id } }';
    const before = await col(SubmissionModel).findOne({ sessionId: run.sessionIdA });
    const again = await gqlRaw(complete, { id: run.submissionIdA, q: expectedAnswers(QUESTIONNAIRE.map(() => 1)) }, PARTICIPANT);
    check('Completing a completed submission rejected (REQ-402.4, BUG-012)', true, /ALREADY_COMPLETED/.test(again.error ?? ''));
    const after = await col(SubmissionModel).findOne({ sessionId: run.sessionIdA });
    check('A\'s email, code, answers and completedAt unchanged', JSON.stringify([before?.email, before?.registrationCode, before?.questionnaire, before?.completedAt]),
      JSON.stringify([after?.email, after?.registrationCode, after?.questionnaire, after?.completedAt]));
    const noAnswers = await gqlRaw('mutation($id: ID!) { completeSurvey(submissionId: $id, email: "x@example.com") { _id } }',
      { id: run.submissionIdA }, PARTICIPANT);
    check('Completing without the questionnaire rejected (REQ-416)', true, Boolean(noAnswers.error));
    const pid = 'e2e-no-consent';
    const { startMixedSession: ns } = await gql(start, { g: run.groupId, p: pid, c: run.codes[4] }, PARTICIPANT).catch(() => ({ startMixedSession: null }));
    check('A valid unused code starts a session', true, Boolean(ns?.sessionId));
    if (ns) {
      const noConsent = await gqlRaw('mutation($s: ID!, $p: String) { startSurvey(sessionId: $s, participantId: $p) { _id } }', { s: ns.sessionId, p: pid }, PARTICIPANT);
      check('Starting a submission without consent rejected (REQ-417)', true, /CONSENT_REQUIRED/.test(noConsent.error ?? ''));
    }
  }, { needs: ['participantA'] });

  await step('deletePair', '12. Admin deletes a paired session from the list and from its page (EC-15)', async () => {
    ec('EC-15');
    const createPairApi = async (name, party) => (await gql('mutation($i: PairInput!) { createPair(input: $i) { pairId groupIds } }',
      { i: { name, party, maxK: 1, scenariosPerSession: STUDY.scenariosPerSession, targetSizePerScenario: 1, codeCount: 2 } }, { token: run.adminToken })).createPair;
    // One participant and one refused attempt, so every collection of the pair has rows to delete
    const fill = async (p, key) => {
      const code = formatCode((await col(CodeModel).findOne({ pairId: p.pairId }))._id);
      await apiParticipant(p.groupIds[0], `e2e-delete-${key}`, { code, email: `del-${key}@example.com` });
      await gql('mutation($g: ID!, $c: String!, $p: String) { checkCode(groupId: $g, code: $c, participantId: $p) }', { g: p.groupIds[0], c: 'ZZZZ-ZZZZ', p: `e2e-delete-${key}` }, PARTICIPANT);
    };
    // Counted through the ids read before deleting: submissions carry no groupId
    const snapshot = async ({ pairId, groupIds }) => {
      const ids = (await col(SessionModel).find({ groupId: { $in: groupIds } }).toArray()).map((s) => s._id);
      return async () => [
        await col(PairModel).countDocuments({ _id: pairId }),
        await col(SessionGroupModel).countDocuments({ _id: { $in: groupIds } }),
        await col(SessionModel).countDocuments({ groupId: { $in: groupIds } }),
        await col(SubmissionModel).countDocuments({ sessionId: { $in: ids } }),
        await col(ScenarioModel).countDocuments({ groupId: { $in: groupIds } }),
        await col(CodeModel).countDocuments({ pairId }),
        await col(CodeAttemptModel).countDocuments({ groupId: { $in: groupIds } }),
      ].join('/');
    };
    const SURVIVOR = 'E2E delete survivor';
    const survivor = await createPairApi(SURVIVOR, 'KMT');
    await fill(survivor, 'survivor');
    const survivorData = await snapshot(survivor);

    const targets = [];
    for (const [key, where, name, party] of [['list', 'List', 'E2E delete from list', 'KMT'], ['page', 'Session page', 'E2E delete from page', 'DPP']]) {
      const p = await createPairApi(name, party);
      await fill(p, key);
      const data = await snapshot(p);
      targets.push({ key, where, name, ...p, labels: party === 'KMT' ? ['國國', '國民'] : ['民民', '民國'], data, before: await data() });
    }

    const [first] = targets;
    for (const [who, auth] of [['no login', {}], ['a participant cookie only', PARTICIPANT], ['a forged admin token', { token: jwt.sign({ role: 'admin' }, 'not-the-server-secret') }]]) {
      const refused = await gqlRaw('mutation($g: ID!) { deleteSessionGroup(groupId: $g) }', { g: first.groupIds[0] }, auth);
      check(`API delete with ${who} refused`, 'Unauthorized', refused.error);
    }
    check('Data intact after the refused API calls (pairs/groups/sessions/submissions/scenarios/codes/attempts)', first.before, await first.data());

    const page = adminPage;
    run.activePage = page;
    const toasted = (text) => page.getByText(text).first().waitFor({ timeout: 15_000 }).then(() => true, () => false);
    for (const t of targets) {
      const url = `${BASE_URL}/admin/view/batch${t.key === 'page' ? `/${t.groupIds[0]}` : ''}`;
      const names = t.labels.map((l) => `${t.name}・${l}`);
      const open = async () => {
        await page.goto(url);
        await settle(page);
        // The session page names both sessions once the codes panel has loaded
        if (t.key === 'page') await page.getByRole('region', { name: 'Paired codes' }).waitFor({ timeout: 15_000 });
      };
      await open();
      const rows = page.locator('tr', { hasText: t.name });
      const trigger = t.key === 'list' ? rows.getByRole('button', { name: 'Delete', exact: true }) : button(page, 'Delete Session');
      /** Click the delete button and answer its window.confirm; returns the dialog text. */
      const press = async (accept) => {
        let message = '';
        page.once('dialog', (dialog) => { message = dialog.message(); return accept ? dialog.accept() : dialog.dismiss(); });
        await click(trigger);
        await page.waitForTimeout(700);
        return message;
      };
      check(`${t.where}: filled pair ready to delete (pairs/groups/sessions/submissions/scenarios/codes/attempts)`, true, /^1\/2\/1\/1\/[1-9]\d*\/2\/1$/.test(t.before));
      if (t.key === 'list') {
        // REQ-420.3: one row per pair — badge, a partner per session, a View per session, one Delete
        const text = (await rows.innerText()).replace(/\s+/g, ' ');
        check('List: the pair is one row', 1, await rows.count());
        check('List row: 配對 國國 + 國民, partners 國國 國民黨 and 國民 民進黨', 'true/true/true',
          `${text.includes('配對 國國 + 國民')}/${text.includes('國國 國民黨')}/${text.includes('國民 民進黨')}`);
        check('List row: View 國國, View 國民, one Delete', '1/1/1',
          `${await rows.getByRole('button', { name: 'View 國國' }).count()}/${await rows.getByRole('button', { name: 'View 國民' }).count()}/${await rows.getByRole('button', { name: 'Delete', exact: true }).count()}`);
        check('List row: the pair\'s name without the session suffix', false, text.includes(`${t.name}・`));
      }

      await page.evaluate(() => localStorage.setItem('token', 'invalid-token'));
      await press(true);
      check(`${t.where}: invalid login opens the login page (REQ-101.1)`, true, await page.waitForURL(`${BASE_URL}/login`, { timeout: 15_000 }).then(() => true, () => false));
      check(`${t.where}: the invalid login is removed`, null, await page.evaluate(() => localStorage.getItem('token')));
      check(`${t.where}: invalid login changes nothing`, t.before, await t.data());
      await shot(page, `delete-${t.key}-refused`, `${t.where}: delete with an invalid admin token — login page, nothing deleted`);
      await page.evaluate((token) => localStorage.setItem('token', token), run.adminToken);
      await open();

      const message = await press(false);
      check(`${t.where}: the confirmation names both sessions of the pair and warns it cannot be undone (REQ-420.4)`, true,
        names.every((n) => message.includes(n)) && message.includes('cannot be undone'));
      check(`${t.where}: Cancel changes nothing`, t.before, await t.data());
      check(`${t.where}: Cancel stays on the page`, url, page.url());
      await shot(page, `delete-${t.key}-before`, `${t.where}: the delete button (after Cancel, nothing changed)`);

      const others = await survivorData();
      await press(true);
      check(`${t.where}: 「Group deleted」 shown`, true, await toasted('Group deleted'));
      if (t.key === 'page') await page.waitForURL(`${BASE_URL}/admin/view/batch`);
      await settle(page);
      check(`${t.where}: ends on the session list`, '/admin/view/batch', pathOf(page));
      check(`${t.where}: the pair's row left the list`, 0, await rows.count());
      check(`${t.where}: the other pair is still listed, one row`, 1, await page.locator('tr', { hasText: SURVIVOR }).count());
      check(`${t.where}: pair, sessions, submissions, scenarios, codes and attempts removed`, '0/0/0/0/0/0/0', await t.data());
      check(`${t.where}: the other pair's data untouched`, others, await survivorData());
      await shot(page, `delete-${t.key}-after`, `${t.where}: after confirming — success toast, both sessions of the pair are gone`);
    }
  }, { needs: ['participantA'] });

  await step('ownTarget', '13. Each session of a pair collects its own target (EC-23…EC-25)', async () => {
    // A throwaway pair small enough that four visits fill a session: 18 scenarios, 5 per participant, target 1
    const NAME = 'E2E own target';
    const TOTAL = STUDY.expectedScenarios;
    const pair = (await gql('mutation($i: PairInput!) { createPair(input: $i) { pairId groupIds } }',
      { i: { name: NAME, party: 'KMT', maxK: 1, scenariosPerSession: STUDY.scenariosPerSession, targetSizePerScenario: 1, codeCount: 6 } }, { token: run.adminToken })).createPair;
    const [gg, gm] = pair.groupIds; // 國國, 國民
    const codes = (await col(CodeModel).find({ pairId: pair.pairId }).sort({ _id: 1 }).toArray()).map((c) => formatCode(c._id));
    const device = (i) => `e2e-own-${i + 1}`;
    const take = (groupId, i) => apiParticipant(groupId, device(i), { code: codes[i], email: `own-${i + 1}@example.com` });
    const statusOf = async (groupId, i) => (await gql('mutation($g: ID!, $c: String!, $p: String) { checkCode(groupId: $g, code: $c, participantId: $p) }', { g: groupId, c: codes[i], p: device(i) }, PARTICIPANT)).checkCode;
    const sessionOf = (groupId, i) => col(SessionModel).findOne({ groupId, 'metadata.code': normalizeCode(codes[i]) });
    const positions = async (groupId, i) => poolOrder(await sessionOf(groupId, i));
    const statuses = async () => (await Promise.all([gg, gm].map((_id) => col(SessionGroupModel).findOne({ _id })))).map((g) => g?.status).join('/');
    const progressDb = async () => `國國 ${await progressOf(gg, 1, TOTAL)}% 國民 ${await progressOf(gm, 1, TOTAL)}%`;

    const page = adminPage;
    run.activePage = page;
    const panel = page.getByRole('region', { name: 'Paired codes' });
    const figure = (name) => panel.getByRole('group', { name, exact: true });
    const tile = async (name) => Number((await figure(name).innerText()).match(/\d+/)?.[0]);
    const figures = async (...names) => { const out = []; for (const name of names) out.push(await tile(name)); return out.join('/'); };
    const bars = (text) => text.replace(/\s+/g, ' ').match(/國國 \d+% 國民 \d+%/)?.[0];
    const progressShown = async () => bars(await figure('Progress').innerText());
    const openPanel = async () => {
      await page.goto(`${BASE_URL}/admin/view/batch/${gg}`);
      await settle(page);
      await panel.waitFor({ timeout: 15_000 });
    };

    ec('EC-23');
    const first = [];
    for (let i = 0; i < 4; i++) first.push(await take(gg, i));
    await openPanel();
    check('Codes 1–4 completed 國國 only. Panel: paired 0 / waiting 4 / unused 2 / suggested 0 (REQ-420.29)', '0/4/2/0', await figures('Paired', 'Waiting', 'Unused', 'Suggested'));
    check('Panel: 國國 is full on its own, 國民 has nothing (REQ-420.24, .37)', '國國 100% 國民 0%', await progressShown());
    check('… the same counted from the database', '國國 100% 國民 0%', await progressDb());
    const answers = (await col(ScenarioModel).find({ groupId: gg }).toArray()).map((x) => x.responseCount);
    check('國國 holds 20 answers on 18 scenarios — 2 above target — and progress is still 100% (capped per scenario)', '20/2',
      `${answers.reduce((a, k) => a + k, 0)}/${answers.filter((k) => k > 1).length}`);
    check('DB: 國國 completed, 國民 still active — each session on its own (REQ-420.37)', 'completed/active', await statuses());
    check('The completed 國國 still takes a new code: code 5 → FIRST (REQ-420.18)', 'FIRST', await statusOf(gg, 4));
    await shot(page, 'own-target-one-session', 'Every code holder took only 國國: 國國 100% and completed, 國民 0%; 4 waiting, nothing suggested (EC-23)');
    await page.goto(`${BASE_URL}/admin/view/batch`);
    await settle(page);
    const row = page.locator('tr', { hasText: NAME });
    await row.first().waitFor({ timeout: 15_000 });
    check('Session list: the pair\'s row has one bar per session (REQ-420.3)', '國國 100% 國民 0%', bars(await row.first().innerText()));
    await shot(page, 'own-target-list', 'Session list: 「E2E own target」 shows 國國 100% and 國民 0% (EC-23)');

    ec('EC-25');
    check('Code 1 comes back for 國民 → SECOND', 'SECOND', await statusOf(gm, 0));
    await take(gm, 0);
    // The button is EC-22's; here the admin API marks code 1's 國國 visit invalid
    await gql('mutation($id: ID!) { invalidateSubmission(submissionId: $id, isInvalid: true) { _id } }', { id: first[0].submissionId }, { token: run.adminToken });
    const answered = new Set((await Promise.all([1, 2, 3].map((i) => positions(gg, i)))).flat());
    const short = [...Array(TOTAL).keys()].filter((i) => !answered.has(i));
    await openPanel();
    check('Panel: code 1 is voided and no longer paired (REQ-420.8)', '1/0', await figures('Voided', 'Paired'));
    check('國民 keeps the voided code\'s valid visit — 5 of 18 = 27%; 國國 = the database (REQ-420.27)', `國國 ${await progressOf(gg, 1, TOTAL)}% 國民 27%`, await progressShown());
    check(`國國 lost the voided answers: ${short.length} pool positions without an answer, below 100%`, true, short.length >= 3 && short.length <= 5 && (await progressOf(gg, 1, TOTAL)) < 100);
    check('DB: 國國 is active again (REQ-420.37)', 'active/active', await statuses());
    await shot(page, 'own-target-voided', 'Code 1\'s 國國 visit marked invalid after it completed both: voided, 國民 keeps its 27%, 國國 below 100% and active again (EC-25)');
    await take(gg, 4);
    const refill = await positions(gg, 4);
    check(`Code 5's first visit gets every position that became short in 國國 (REQ-420.22)`, short.join(','), short.filter((i) => refill.includes(i)).join(','));
    await openPanel();
    check('國國 is full again; 國民 unchanged', '國國 100% 國民 27%', await progressShown());
    check('DB: 國國 completed again', 'completed/active', await statuses());

    ec('EC-24');
    if (REMOTE) {
      observe('Not run on a remote server', 'the run would have to move completion times in the remote database');
      ec(null);
      return;
    }
    // Time passes: codes 2–5 completed 國國 only; their completion moves 15 days back (the return window is 14)
    const once = (await Promise.all([1, 2, 3, 4].map((i) => sessionOf(gg, i)))).map((x) => String(x._id));
    await col(SubmissionModel).updateMany({ sessionId: { $in: once } }, { $set: { completedAt: new Date(Date.now() - 15 * 24 * 60 * 60 * 1000) } });
    await openPanel();
    check('15 days later, codes 2–5 never came back. Panel: lapsed 4 / waiting 0 (REQ-420.26)', '4/0', await figures('Lapsed', 'Waiting'));
    check('The 國國 they completed still counts; 國民 unchanged (REQ-420.24, .27)', '國國 100% 國民 27%', await progressShown());
    check('Suggested: 13 positions short in 國民 → ⌈13 ÷ 5⌉ = 3 codes, minus 1 unused = 2 (REQ-420.29)', 2, await tile('Suggested'));
    await click(panel.locator('summary', { hasText: 'Codes (' }));
    check('「Codes to add」starts at the suggestion', '2', await page.getByLabel('Codes to add').inputValue());
    await shot(page, 'own-target-lapsed', '15 days later: 4 lapsed, 國國 still 100%, 國民 27%, 2 codes suggested and pre-filled (EC-24)');
    await click(button(page, 'Add Codes'));
    await panel.getByText('8 codes').first().waitFor({ timeout: 15_000 });
    check('After adding them: 8 codes stored, nothing more suggested', '8/0', `${await col(CodeModel).countDocuments({ pairId: pair.pairId })}/${await tile('Suggested')}`);
    check('A lapsed code may still come back: code 2 on 國民 → SECOND (REQ-420.28)', 'SECOND', await statusOf(gm, 1));
    await take(gm, 1);
    const have = new Set([...await positions(gm, 0), ...await positions(gm, 1)]);
    check('Code 6, a replacement, starts with 國民 → FIRST', 'FIRST', await statusOf(gm, 5));
    await take(gm, 5);
    const replacement = await positions(gm, 5);
    check(`The replacement's first visit gets only positions 國民 does not have yet (${have.size} taken)`, '5/0', `${replacement.length}/${replacement.filter((i) => have.has(i)).length}`);
    await take(gg, 5);
    await openPanel();
    check('Panel: codes 2 and 6 paired, 3 still lapsed, 1 voided', '2/3/1', await figures('Paired', 'Lapsed', 'Voided'));
    check('國民 has 15 of 18 = 83%; 國國 stays 100% (REQ-420.37)', '國國 100% 國民 83%', await progressShown());
    check('… the same counted from the database', '國國 100% 國民 83%', await progressDb());
    const extra = (await col(ScenarioModel).find({ _id: { $in: (await sessionOf(gg, 5)).scenarioIds } }).toArray()).map((x) => x.responseCount);
    check('The replacement also took 國國, which was full: each of its 5 scenarios there now has ≥ 2 answers, above target', true, extra.length === 5 && extra.every((k) => k >= 2));
    check('DB: 國國 completed, 國民 still active', 'completed/active', await statuses());
    await shot(page, 'own-target-topped-up', 'A lapsed code returned and a replacement took both sessions: 2 paired, 國民 83%, 國國 still 100% (EC-24)');
    ec(null);
  }, { needs: ['participantA'] });

  await deviceC.close();
  await admin.close();
}

// ── Report ───────────────────────────────────────────────────────────────────
const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function fmt(v) { return v === undefined ? 'undefined' : typeof v === 'string' ? `"${v}"` : JSON.stringify(v); }
const mark = (c) => (c.kind === 'note' ? '<span class="info">ℹ</span>' : c.pass ? '<span class="ok">✓</span>' : '<span class="bad">✗</span>');
const git = (...args) => { try { return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim(); } catch { return '?'; } };

function edgeCaseResult(id) {
  const checks = steps.flatMap((s) => s.checks).filter((c) => c.ec === id);
  const ran = steps.filter((s) => s.checks.some((c) => c.ec === id));
  const stepTitles = [...new Set(ran.map((s) => s.title.split(' ')[0]))].join(' ');
  const stepId = ran[0]?.id;
  if (!checks.length) return { result: 'not run', stepTitles, stepId };
  if (checks.some((c) => c.kind === 'check' && !c.pass)) return { result: 'fail', stepTitles, stepId };
  return { result: checks.every((c) => c.kind === 'note') ? 'observed' : 'pass', stepTitles, stepId, notes: checks.filter((c) => c.kind === 'note') };
}

async function writeReport() {
  const realChecks = steps.flatMap((s) => s.checks).filter((c) => c.kind === 'check');
  const passed = steps.length > 0 && steps.every((s) => s.status === 'pass');
  const serverLog = existsSync(path.join(OUT_DIR, 'server.log')) ? await fs.readFile(path.join(OUT_DIR, 'server.log'), 'utf8') : '';
  const pairingLine = serverLog.split('\n').find((l) => l.includes('opponentProbs matched=')) ?? (REMOTE ? '(server log not collected on a remote run)' : '(not found in server.log)');
  const z = run.debriefZ;
  const trail = [
    ['Debrief 合計 (participant sees)', run.debriefZ],
    ['Debrief after reload', run.debriefAfterReload],
    ['Email step text', run.emailZ],
    ['DB Submission.payoutNtd', run.draw?.payoutNtd],
    [`Recomputed: totalPayoutNtd(payoffPoints(${run.draw?.my}, ${run.draw?.opp})) = ${run.recomputedPoints} pt × ${POINT_TO_NTD} + ${PARTICIPATION_FEE_NTD}`, run.recomputedTotal],
    ['Ledger Total Payout (researcher pays)', run.ledgerTotal],
  ];
  const badge = {
    pass: '<span class="ok">PASS</span>', fail: '<span class="bad">FAIL</span>', broken: '<span class="bad">BROKEN</span>',
    'not run': '<span class="muted">NOT RUN</span>', observed: '<span class="info">OBSERVED</span>',
  };
  const observations = steps.flatMap((s) => s.checks.filter((c) => c.kind === 'note').map((c) => ({ ...c, step: s.title })));
  const ecTitle = Object.fromEntries(EDGE_CASES.map(([id, title, expected]) => [id, { title, expected }]));
  const ecResults = Object.fromEntries(EDGE_CASES.map(([id]) => [id, edgeCaseResult(id)]));
  const counts = ['pass', 'observed', 'fail', 'not run'].map((r) => `${Object.values(ecResults).filter((x) => x.result === r).length} ${r}`).join(' · ');
  const roadmap = ROADMAP.map(([stage, happyId, ids], i) => {
    const happy = steps.find((s) => s.id === happyId);
    const dot = happy ? (happy.status === 'pass' ? 'pass' : happy.status === 'not run' ? 'not run' : 'fail') : 'none';
    const chips = ids.map((id) => {
      const r = ecResults[id];
      return `<a class="chip r-${r.result.replace(' ', '-')}" href="${r.stepId ? `#step-${r.stepId}` : '#'}" title="Expected: ${esc(ecTitle[id].expected)}"><b>${id}</b> ${esc(ecTitle[id].title)} <i>${r.result.toUpperCase()}</i></a>`;
    }).join('');
    return `<div class="stage"><div class="dot r-${dot.replace(' ', '-')}">${i + 1}</div><div class="stage-body">
      <div class="stage-name">${esc(stage)} ${happy ? `<span class="happy">happy path ${badge[happy.status]}</span>` : ''}</div>
      <div class="chips">${chips || '<span class="muted">no edge cases at this stage</span>'}</div></div></div>`;
  }).join('');

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>E2E full-flow report${MOBILE ? ' — phone' : ''}</title><style>
  body{font:14px/1.5 -apple-system,"PingFang TC","Noto Sans TC",sans-serif;margin:0 auto;max-width:1100px;padding:24px;color:#111;background:#fff}
  h1{margin:0 0 4px} h2{margin-top:36px;border-bottom:2px solid #eee;padding-bottom:4px} h3{margin:24px 0 8px}
  table{border-collapse:collapse;width:100%;margin:8px 0} td,th{border:1px solid #ddd;padding:5px 8px;text-align:left;vertical-align:top} th{background:#f6f6f6}
  .banner{padding:14px 18px;border-radius:8px;font-size:20px;font-weight:700;color:#fff;margin:12px 0} .pass{background:#15803d} .failb{background:#b91c1c}
  .ok{color:#15803d;font-weight:700} .bad{color:#b91c1c;font-weight:700} .muted{color:#888} .info{color:#1d4ed8;font-weight:700}
  figure{margin:12px 0 20px;break-inside:avoid} figure img{width:100%;border:1px solid #ccc;border-radius:6px} figcaption{color:#444;font-size:13px;margin-top:4px}
  figure.phone{display:inline-block;vertical-align:top;width:300px;margin-right:14px} figure.phone img{width:300px}
  pre{background:#f6f6f6;padding:8px;overflow-x:auto;white-space:pre-wrap;font-size:12px} code{font-size:12px}
  .step{break-before:page} .ledger td,.ledger th{font-size:11px;word-break:break-all}
  .roadmap{position:relative;margin:12px 0} .roadmap:before{content:"";position:absolute;left:15px;top:16px;bottom:16px;width:2px;background:#ddd}
  .stage{display:flex;gap:14px;margin:0 0 14px;break-inside:avoid;position:relative} .stage-name{font-weight:700;margin:5px 0 6px}
  .dot{flex:none;width:32px;height:32px;border-radius:50%;color:#fff;font-weight:700;display:flex;align-items:center;justify-content:center;background:#9ca3af}
  .happy{font-weight:400;font-size:12px;color:#555;margin-left:8px} .chips{display:flex;flex-wrap:wrap;gap:6px}
  .chip{display:inline-block;padding:4px 10px;border-radius:14px;border:1px solid;font-size:12.5px;text-decoration:none;color:#111} .chip i{font-style:normal;font-size:10.5px;font-weight:700;margin-left:4px}
  .dot.r-pass{background:#15803d} .dot.r-fail{background:#b91c1c}
  .chip.r-pass{background:#ecfdf3;border-color:#86efac} .chip.r-pass i{color:#15803d}
  .chip.r-fail{background:#fef2f2;border-color:#fca5a5} .chip.r-fail i{color:#b91c1c}
  .chip.r-observed{background:#eff6ff;border-color:#93c5fd} .chip.r-observed i{color:#1d4ed8}
  .chip.r-not-run{background:#f6f6f6;border-color:#ddd} .chip.r-not-run i{color:#888}
  </style></head><body>
  <h1>E2E full-flow report${MOBILE ? ' — phone (390×844)' : ''}</h1>
  ${MOBILE ? '<div class="muted">Participants on an emulated phone: 390×844, touch, Android Chrome. The admin console stays on desktop (NFR-8.3).</div>' : ''}
  <div class="muted">Admin creates a pair → invite link and code → survey → debrief → second visit → payment ledger, plus edge cases (NFR-8, NFR-8.1)</div>
  <div class="banner ${passed ? 'pass' : 'failb'}">${passed ? 'PASS' : 'FAIL'} — ${realChecks.filter((c) => c.pass).length}/${realChecks.length} checks passed · ${observations.length} observations</div>

  <h2>Roadmap</h2>
  <p class="muted">The participant journey, stage by stage. Each chip is one edge case; hover for the expected behaviour, click to jump to its step. Edge cases: ${counts}.
  <span class="chip r-pass"><i>PASS</i></span> <span class="chip r-fail"><i>FAIL</i></span> <span class="chip r-observed"><i>OBSERVED</i> needs a decision</span> <span class="chip r-not-run"><i>NOT RUN</i></span></p>
  <div class="roadmap">${roadmap}</div>

  <h2>Summary</h2>
  <table>
  <tr><th>Run</th><td>${esc(run.startedAt.toLocaleString('zh-TW', { hour12: false }))} · ${((Date.now() - run.startedAt) / 1000).toFixed(0)} s</td></tr>
  <tr><th>Code</th><td>${esc(git('rev-parse', '--short', 'HEAD'))}${git('status', '--porcelain') ? ' (uncommitted changes)' : ''}</td></tr>
  <tr><th>Payment settings</th><td>1 點 = NT$${POINT_TO_NTD} · participation fee NT$${PARTICIPATION_FEE_NTD} · range NT$${MIN_TOTAL_NTD}–${MAX_TOTAL_NTD}</td></tr>
  <tr><th>Study</th><td>paired study: participants 國民黨 (sessions 國國 + 國民), ${STUDY.codes} codes, max k ${STUDY.maxK}, ${STUDY.scenariosPerSession} scenarios/participant, target ${STUDY.targetSizePerScenario}/scenario → ${STUDY.expectedScenarios} scenarios</td></tr>
  <tr><th>Sessions</th><td>國國 <code>${esc(run.groupId)}</code> · 國民 <code>${esc(run.otherGroupId)}</code></td></tr>
  <tr><th>Participant A</th><td>submission <code>${esc(run.submissionIdA)}</code> · code ${A.code} · ${A.email} · answers ${A.sliders.join('/')}%</td></tr>
  <tr><th>Payout</th><td><strong>NT$${esc(z)}</strong> (round ${run.draw ? run.draw.round + 1 : '?'}, ${esc(run.draw?.realisedPoints)} 點)</td></tr>
  <tr><th>Steps</th><td>${steps.map((s) => `${badge[s.status]} ${esc(s.title)}`).join('<br>')}</td></tr>
  </table>

  <h2>Edge cases</h2>
  <table><tr><th>ID</th><th>Case</th><th>Expected</th><th>Step</th><th>Result</th></tr>
  ${EDGE_CASES.map(([id, title, expected]) => { const r = edgeCaseResult(id); return `<tr><td>${id}</td><td>${esc(title)}</td><td>${esc(expected)}</td><td>${esc(r.stepTitles)}</td><td>${badge[r.result]}</td></tr>`; }).join('')}
  </table>

  <h2>Observations</h2>
  <p>Behaviour no requirement defines yet. These never fail the run; they need a decision.</p>
  ${observations.length ? `<table><tr><th>Case</th><th>Observation</th><th>What happened</th></tr>${observations.map((o) => `<tr><td>${esc(o.ec ?? '')}</td><td>${esc(o.label)}</td><td>${esc(o.actual)}</td></tr>`).join('')}</table>` : '<p class="muted">None.</p>'}

  <h2>Money trail (participant A)</h2>
  <p>Every amount must equal what the participant was shown on the debrief (NT$${esc(z)}).</p>
  <table><tr><th>Where</th><th>Amount (NT$)</th><th></th></tr>
  ${trail.map(([where, amount]) => `<tr><td>${esc(where)}</td><td>${esc(amount)}</td><td>${mark({ pass: amount !== undefined && amount === z })}</td></tr>`).join('')}
  </table>
  ${run.draw ? `<p>Realised round ${run.draw.round + 1}: participant ${run.draw.my ? '給' : '不給'}, partner ${run.draw.opp ? '給' : '不給'} → ${run.recomputedPoints} 點.</p>` : ''}

  <h2>Steps</h2>
  ${steps.map((s) => `<section class="step" id="step-${esc(s.id)}"><h3>${badge[s.status]} ${esc(s.title)}</h3>
    ${s.error ? `<pre class="${s.status === 'broken' ? 'bad' : 'muted'}">${esc(s.error)}</pre>` : ''}
    ${s.checks.length ? `<table><tr><th>Case</th><th>Check</th><th>Expected</th><th>Actual</th><th></th></tr>${s.checks.map((c) => `<tr><td>${esc(c.ec ?? '')}</td><td>${esc(c.label)}</td><td>${c.kind === 'note' ? '<span class="muted">(observation)</span>' : esc(fmt(c.expected))}</td><td>${esc(c.kind === 'note' ? c.actual : fmt(c.actual))}</td><td>${mark(c)}</td></tr>`).join('')}</table>` : ''}
    ${s.shots.map((sh) => `<figure${sh.phone ? ' class="phone"' : ''}><img src="${esc(sh.file)}" alt="${esc(sh.caption)}"><figcaption>${esc(sh.file.replace('shots/', ''))} — ${esc(sh.caption)}</figcaption></figure>`).join('')}
  </section>`).join('')}

  <h2 class="step">Payment ledger (final export)</h2>
  ${run.ledger ? `<p>${esc(run.ledger.file)} · ${run.ledger.rows.length} row(s). Participant B (incomplete) and C (marked invalid, EC-22) are not listed. The export before invalidation is kept as <code>payments-1-before-invalidation.csv</code>.</p>
  <table class="ledger"><tr>${run.ledger.header.map((h) => `<th>${esc(h)}</th>`).join('')}</tr>${run.ledger.rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</table>` : '<p class="muted">Not exported.</p>'}

  <h2>Known issues</h2>
  <p><strong>BUG-008 — partner pairing never matches a real participant.</strong> The 搭檔 decision on the debrief is a 50/50 draw, not another participant's answer, so this test checks the payout against the persisted draws only. Server log:</p>
  <pre>${esc(pairingLine.trim())}</pre>
  </body></html>`;

  const reportPath = path.join(OUT_DIR, 'report.html');
  await fs.writeFile(reportPath, html);
  // Data for the combined PC + phone report (scripts/e2e/run-both.mjs, NFR-8.3)
  await fs.writeFile(path.join(OUT_DIR, 'results.json'), JSON.stringify({
    device: MOBILE ? 'phone' : 'pc', passed, startedAt: run.startedAt, durationS: Math.round((Date.now() - run.startedAt) / 1000),
    steps: steps.map(({ id, title, status, error, checks, shots }) => ({ id, title, status, error, checks, shots })),
    edgeCases: EDGE_CASES.map(([id, title, expected]) => ({ id, title, expected, ...edgeCaseResult(id) })),
    roadmap: ROADMAP, trail, debriefZ: z, draw: run.draw ?? null, recomputedPoints: run.recomputedPoints ?? null,
    groupId: run.groupId, otherGroupId: run.otherGroupId, submissionIdA: run.submissionIdA, target: REMOTE ? BASE_URL : null, signedCookie: Boolean(SIGNED_COOKIE),
    ledger: run.ledger ? { file: run.ledger.file, header: run.ledger.header, rows: run.ledger.rows } : null,
    pairingLine: pairingLine.trim(),
  }, null, 1));
  if (browser) {
    const page = await browser.newPage();
    await page.goto(pathToFileURL(reportPath).href, { waitUntil: 'load' });
    await page.pdf({ path: path.join(OUT_DIR, 'report.pdf'), format: 'A4', printBackground: true, margin: { top: '12mm', bottom: '12mm', left: '10mm', right: '10mm' } });
    await page.close();
  }
  return { reportPath, passed };
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  if (!REMOTE && !existsSync(path.join(ROOT, 'dist/index.html'))) throw new Error('dist/ is missing — run `npm run test:e2e` (it builds first)');
  if (REMOTE && !(process.env.E2E_MONGODB_URI && ADMIN_PASSWORD)) throw new Error('A remote run needs E2E_MONGODB_URI and E2E_ADMIN_PASSWORD');
  await fs.mkdir(SHOTS_DIR, { recursive: true });

  const mongo = REMOTE ? null : await MongoMemoryServer.create();
  const mongoUri = REMOTE ? process.env.E2E_MONGODB_URI : mongo.getUri('e2e');
  db = (await mongoose.createConnection(mongoUri).asPromise()).db;
  if (REMOTE && process.env.E2E_WIPE_DB) {
    if (process.env.E2E_WIPE_DB !== db.databaseName) throw new Error(`E2E_WIPE_DB=${process.env.E2E_WIPE_DB} does not name this database (${db.databaseName})`);
    for (const Model of [SubmissionModel, SessionModel, ScenarioModel, SessionGroupModel]) await col(Model).deleteMany({});
    console.log(`Emptied ${db.databaseName} for the run`);
  }

  const serverLog = REMOTE ? null : createWriteStream(path.join(OUT_DIR, 'server.log'));
  const server = REMOTE ? null : spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), MONGODB_URI: mongoUri, ADMIN_PASSWORD, JWT_SECRET: 'e2e-secret', NODE_ENV: 'development', CLIENT_ORIGIN: BASE_URL },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server?.stdout.pipe(serverLog);
  server?.stderr.pipe(serverLog);

  let result;
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: !process.env.E2E_HEADED });
    await waitForServer(`${BASE_URL}/api/turnstile/status`);
    tailwind = await loadTailwindRuntime();
    await journey();
  } catch (error) {
    // Setup failures (before any step) still produce a report
    steps.push({ id: 'setup', title: 'Setup', shots: [], checks: [], status: 'broken', error: String(error?.stack || error) });
    console.error(error);
  } finally {
    server?.kill();
    await new Promise((r) => setTimeout(r, 300)); // let the last log lines flush
    try { result = await writeReport(); } catch (error) { console.error('Report failed:', error); }
    await browser?.close();
    await mongoose.disconnect();
    await mongo?.stop();
  }

  console.log(`\n${result?.passed ? 'E2E PASSED' : 'E2E FAILED'} — report: ${result?.reportPath ?? '(not written)'}`);
  process.exitCode = result?.passed ? 0 : 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
