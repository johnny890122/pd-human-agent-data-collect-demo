/**
 * Paired sessions and registration codes (REQ-420; docs/prd-paired-sessions.md P-n = REQ-420.n).
 * Runs against its own in-memory MongoDB, so no local database is needed.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { SessionModel } from '../models/Session.js';
import { SessionGroupModel } from '../models/SessionGroup.js';
import { ScenarioModel } from '../models/Scenario.js';
import { SubmissionModel } from '../models/Submission.js';
import { PairModel, CodeModel, CodeAttemptModel } from '../models/Pair.js';
import { resolvers } from '../graphql/resolvers.js';
import { connectToDatabase } from '../db.js';
import { QUESTIONNAIRE } from '../../utils/questionnaire.js';
import { buildSchema, parse, validate } from 'graphql';
import { typeDefs } from '../graphql/typeDefs.js';
import { RETURN_WINDOW_DAYS, formatCode } from '../../utils/pairCodes.js';

const M = resolvers.Mutation;
const Q = resolvers.Query;
const admin = { isAdmin: true };
const ctx = { isTurnstileVerified: true, userAgent: 'Chrome/130' };
const consent = { consentedAt: '2026-12-06T10:00:00.000Z', version: 'paired-test' };
const answers = QUESTIONNAIRE.map((q) => ({ questionId: q.id, answer: q.options[0] }));
const DAY = 24 * 60 * 60 * 1000;
let mongo;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri('paired-test');
  await connectToDatabase();
  for (const Model of [SessionModel, CodeModel, CodeAttemptModel, SubmissionModel]) await Model.syncIndexes();
}, 120_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  for (const Model of [SessionModel, SessionGroupModel, ScenarioModel, SubmissionModel, PairModel, CodeModel, CodeAttemptModel]) {
    await Model.deleteMany({});
  }
});

// maxK 1 → 18 scenarios per session; 5 per participant; target 1
async function newPair(extra = {}) {
  const { pairId, groupIds } = await M.createPair(null, {
    input: { party: 'KMT', maxK: 1, scenariosPerSession: 5, targetSizePerScenario: 1, codeCount: 6, ...extra },
  }, admin);
  const codes = (await CodeModel.find({ pairId }).sort({ _id: 1 }).lean()).map((c) => c._id);
  return { pairId, groupIds, codes };
}
const check = (groupId, code, device) => M.checkCode(null, { groupId, code, participantId: device }, ctx);
async function start(groupId, code, device) {
  const { sessionId } = await M.startMixedSession(null, { groupId, participantId: device, code }, ctx);
  const sub = await M.startSurvey(null, { sessionId, participantId: device, consent }, ctx);
  return { sessionId, submissionId: sub._id };
}
async function answer(sessionId, submissionId, count = Infinity) {
  const session = await SessionModel.findById(sessionId).lean();
  for (const scenarioId of session.scenarioIds.slice(0, count)) {
    await M.saveSurveyAnswer(null, { submissionId, scenarioId, cooperationProbability: 0.5, responseTime: 1000 });
  }
}
async function visit(groupId, code, device) {
  const { sessionId, submissionId } = await start(groupId, code, device);
  await answer(sessionId, submissionId);
  await M.completeSurvey(null, { submissionId, email: 'p@example.com', questionnaire: answers });
  return { sessionId, submissionId };
}
const poolIndexes = async (sessionId) => {
  const { scenarioIds } = await SessionModel.findById(sessionId).lean();
  return (await ScenarioModel.find({ _id: { $in: scenarioIds } }).lean()).map((s) => s.poolIndex).sort((a, b) => a - b);
};
const ago = (sessionId, days) => SessionModel.collection.updateOne({ _id: sessionId }, { $set: { createdAt: new Date(Date.now() - days * DAY) } });

describe('creating a pair (REQ-420.1, .2, .5, .6)', () => {
  it('creates both sessions of the party with the same parameters and the code list', async () => {
    const { pairId, groupIds, codes } = await newPair();
    const groups = await Promise.all(groupIds.map((id) => SessionGroupModel.findById(id).lean()));
    expect(groups.map((g) => g.name)).toEqual(['國民黨配對・國國', '國民黨配對・國民']);
    expect(groups.map((g) => [g.config.focalNode, g.config.opponentNode])).toEqual([['KMT1', 'KMT2'], ['KMT1', 'DPP4']]);
    expect(groups.every((g) => g.pairId === pairId && g.totalScenarios === 18 && g.config.scenariosPerSession === 5)).toBe(true);
    expect(codes).toHaveLength(6);
    expect(codes.every((c) => /^[A-HJKMNP-Z2-9]{8}$/.test(c))).toBe(true);
    expect(await M.addCodes(null, { pairId, count: 3 }, admin)).toBe(3);
    expect(await CodeModel.countDocuments({ pairId })).toBe(9);
  });

  it('gives as many codes as estimated participants when no number is sent (REQ-420.1)', async () => {
    const { codes } = await newPair({ codeCount: undefined, targetSizePerScenario: 2 });
    expect(codes).toHaveLength(Math.ceil((18 * 2) / 5)); // 8
  });

  it('gives the same scenario the same poolIndex in both sessions', async () => {
    const { groupIds } = await newPair();
    const [a, b] = await Promise.all(groupIds.map((groupId) => ScenarioModel.find({ groupId }).sort({ poolIndex: 1 }).lean()));
    expect(a.map((s) => s.poolIndex)).toEqual([...Array(18).keys()]);
    const shape = (s) => JSON.stringify([s.activeEdgeIds, s.edgeStates]);
    expect(a.map(shape)).toEqual(b.map(shape));
  });

  it('is admin-only, like the other code operations', async () => {
    await expect(M.createPair(null, { input: { party: 'KMT', maxK: 1, scenariosPerSession: 5, targetSizePerScenario: 1, codeCount: 1 } }, {})).rejects.toThrow('Unauthorized');
    const { pairId } = await newPair();
    await expect(M.addCodes(null, { pairId, count: 1 }, {})).rejects.toThrow('Unauthorized');
    await expect(Q.pairCodes(null, { pairId }, {})).rejects.toThrow('Unauthorized');
  });

  it('links failed attempts to a code by its devices and by the code entered (REQ-420.42)', async () => {
    const { pairId, groupIds: [g0, g1], codes: [x, y, z] } = await newPair();
    await check(g0, 'ZZZZ-ZZZZ', 'd1'); // a typo, then x on the same device
    await visit(g0, x, 'd1');
    await check(g0, y, 'd1'); // DEVICE_USED: x's device tries y
    await check(g0, x, 'd9'); // DONE: x entered on a device x never used
    await check(g1, 'YYYY-YYYY', 'd5'); // an unrelated device
    const { codes, attempts } = await Q.pairCodes(null, { pairId }, admin);
    const row = (c) => codes.find((r) => r.code === formatCode(c)).failedAttempts.map((a) => `${a.codeEntered}:${a.reason}`).sort();
    expect(row(x)).toEqual(['ZZZZ-ZZZZ:INVALID', `${x}:DONE`, `${y}:DEVICE_USED`].sort());
    expect(row(y)).toEqual([`${y}:DEVICE_USED`]); // by the code entered
    expect(row(z)).toEqual([]);
    expect(attempts).toHaveLength(4); // the tab still has every attempt, the unrelated one included
  });

  it('keeps the assistant\'s email and notes per code (REQ-420.41)', async () => {
    const { pairId, codes: [code, other] } = await newPair();
    const row = async (c) => (await Q.pairCodes(null, { pairId }, admin)).codes.find((r) => r.code === formatCode(c));
    expect(await row(code)).toMatchObject({ email: '', notes: '' });
    expect(await M.updateCode(null, { code: formatCode(code).toLowerCase(), email: ' a@example.com ', notes: '電話聯絡過' }, admin)).toBe(true);
    await M.updateCode(null, { code, notes: '改約週五' }, admin); // only the field sent changes
    expect(await row(code)).toMatchObject({ email: 'a@example.com', notes: '改約週五' });
    expect(await row(other)).toMatchObject({ email: '', notes: '' });
    await M.updateCode(null, { code, email: '' }, admin);
    expect((await row(code)).email).toBe('');
    await expect(M.updateCode(null, { code, email: 'not-an-email' }, admin)).rejects.toThrow('Invalid email');
    await expect(M.updateCode(null, { code, notes: 'x'.repeat(1001) }, admin)).rejects.toThrow('at most 1000');
    await expect(M.updateCode(null, { code: 'ZZZZZZZZ', notes: 'x' }, admin)).rejects.toThrow('Code not found');
    await expect(M.updateCode(null, { code, notes: 'x' }, {})).rejects.toThrow('Unauthorized');
  });
});

describe('code status (REQ-420.7, .10–.13, .19)', () => {
  it('walks FIRST → RESUME / OTHER_IN_PROGRESS → DONE / SECOND', async () => {
    const { groupIds: [g1, g2], codes: [code] } = await newPair();
    expect(await check(g1, code, 'd1')).toBe('FIRST');
    expect(await check(g2, code, 'd1')).toBe('FIRST');
    const { sessionId, submissionId } = await start(g1, code, 'd1');
    expect(await check(g1, code, 'd1')).toBe('RESUME');
    expect(await check(g2, code, 'd1')).toBe('OTHER_IN_PROGRESS');
    await answer(sessionId, submissionId);
    await M.completeSurvey(null, { submissionId, email: 'p@example.com', questionnaire: answers });
    expect(await check(g1, code, 'd1')).toBe('DONE');
    expect(await check(g2, code, 'd1')).toBe('SECOND');
  });

  it('ignores case, spaces and hyphens', async () => {
    const { groupIds: [g1], codes: [code] } = await newPair();
    expect(await check(g1, ` ${formatCode(code).toLowerCase()} `, 'd1')).toBe('FIRST');
    expect(await check(g1, `${code.slice(0, 2)} ${code.slice(2)}`, 'd1')).toBe('FIRST');
  });

  it('says INVALID for an unknown code and for a code of another pair, and logs both', async () => {
    const { groupIds: [g1] } = await newPair();
    const { codes: [foreign] } = await newPair({ party: 'DPP' });
    expect(await check(g1, 'ZZZZ-ZZZZ', 'd1')).toBe('INVALID');
    expect(await check(g1, foreign, 'd1')).toBe('INVALID');
    const logged = await CodeAttemptModel.find({ groupId: g1 }).lean();
    expect(logged.map((a) => [a.codeEntered, a.participantId, a.reason])).toEqual([['ZZZZ-ZZZZ', 'd1', 'INVALID'], [foreign, 'd1', 'INVALID']]);
    expect(logged.every((a) => a.at instanceof Date)).toBe(true);
  });

  it('needs Turnstile first, and logs nothing without it', async () => {
    const { groupIds: [g1], codes: [code] } = await newPair();
    await expect(M.checkCode(null, { groupId: g1, code, participantId: 'd1' }, {})).rejects.toThrow(/Turnstile/);
    expect(await CodeAttemptModel.countDocuments({})).toBe(0);
  });

  it('refuses a code on a single-session link', async () => {
    const { groupId } = await M.createMixedGroup(null, { input: { maxK: 1, scenariosPerSession: 5, targetSizePerScenario: 1, focalNode: 'KMT1', opponentNode: 'DPP4', sampleSize: 1 }, name: 'single' });
    await expect(check(groupId, 'ABCD-EFGH', 'd1')).rejects.toThrow(/NOT_PAIRED/);
  });

  it('re-checks when the first scenario is entered, logging the refusal (REQ-420.14)', async () => {
    const { groupIds: [g1] } = await newPair();
    await expect(M.startMixedSession(null, { groupId: g1, participantId: 'd1', code: 'WRONG' }, ctx)).rejects.toThrow('CODE_REJECTED:INVALID');
    expect(await SessionModel.countDocuments({})).toBe(0);
    expect((await CodeAttemptModel.findOne({}).lean()).reason).toBe('INVALID');
  });

  it('VOIDED in both sessions once a submission is invalid; the other completed one stays (REQ-420.8)', async () => {
    const { groupIds: [g1, g2], codes: [code] } = await newPair();
    const first = await visit(g1, code, 'd1');
    const second = await start(g2, code, 'd2');
    await M.invalidateSubmission(null, { submissionId: second.submissionId, isInvalid: true });
    expect(await check(g1, code, 'd1')).toBe('VOIDED');
    expect(await check(g2, code, 'd2')).toBe('VOIDED');
    await expect(M.startMixedSession(null, { groupId: g2, participantId: 'd2', code }, ctx)).rejects.toThrow('CODE_REJECTED:VOIDED');
    const kept = await SubmissionModel.findById(first.submissionId).lean();
    expect([kept.isCompleted, kept.isInvalid]).toEqual([true, false]);
  });
});

describe('devices (REQ-420.15–.18)', () => {
  it('binds a device to one code per session, not across sessions', async () => {
    const { groupIds: [g1, g2], codes: [a, b] } = await newPair();
    expect(await check(g1, b, 'shared')).toBe('FIRST'); // not bound before the first scenario
    await start(g1, a, 'shared');
    expect(await check(g1, b, 'shared')).toBe('DEVICE_USED');
    expect(await check(g2, b, 'shared')).toBe('FIRST');
    expect((await CodeAttemptModel.findOne({ reason: 'DEVICE_USED' }).lean()).participantId).toBe('shared');
  });

  it('continues the same session and submission on another device by code', async () => {
    const { groupIds: [g1], codes: [code] } = await newPair();
    const { sessionId, submissionId } = await start(g1, code, 'd1');
    await answer(sessionId, submissionId, 2);
    expect(await check(g1, code, 'd2')).toBe('RESUME');
    const again = await start(g1, code, 'd2');
    expect(again).toEqual({ sessionId, submissionId });
    expect((await SubmissionModel.findById(submissionId).lean()).results).toHaveLength(2);
    expect((await SessionModel.findById(sessionId).lean()).metadata.deviceIds).toEqual(['d1', 'd2']);
    expect((await Q.findUserSession(null, { groupId: g1, participantId: 'd2' }))?._id).toBe(sessionId);
  });

  it('lets the same device take the second session (no REQ-313.1, no group-full)', async () => {
    const { groupIds: [g1, g2], codes: [code] } = await newPair();
    await visit(g1, code, 'd1');
    await SessionGroupModel.updateMany({}, { $set: { status: 'completed' } });
    expect(await check(g2, code, 'd1')).toBe('SECOND');
    const { submissionId } = await start(g2, code, 'd1');
    expect(submissionId).toBeTruthy();
  });

  it('does not resume a finished paired session by device, so the welcome page explains', async () => {
    const { groupIds: [g1], codes: [code] } = await newPair();
    await visit(g1, code, 'd1');
    expect(await Q.findUserSession(null, { groupId: g1, participantId: 'd1' })).toBeNull();
  });

  it('a double start creates one session (partial unique index)', async () => {
    const { groupIds: [g1], codes: [code] } = await newPair();
    const [x, y] = await Promise.all([1, 2].map(() => M.startMixedSession(null, { groupId: g1, participantId: 'd1', code }, ctx)));
    expect(x.sessionId).toBe(y.sessionId);
    expect(await SessionModel.countDocuments({ groupId: g1 })).toBe(1);
  });

  it('sessions without a code never collide on that index', async () => {
    await SessionModel.create({ scenarioIds: ['s'], focalNode: 'KMT1', opponentNode: 'DPP4', sampleSize: 1, groupId: 'g' });
    await SessionModel.create({ scenarioIds: ['s'], focalNode: 'KMT1', opponentNode: 'DPP4', sampleSize: 1, groupId: 'g' });
    expect(await SessionModel.countDocuments({ groupId: 'g' })).toBe(2);
  });
});

describe('scenario assignment (REQ-420.22–.28)', () => {
  it('gives the second visit the same scenarios in a new order', async () => {
    const { groupIds: [g1, g2], codes: [code] } = await newPair();
    const first = await visit(g1, code, 'd1');
    const second = await start(g2, code, 'd2');
    expect(await poolIndexes(second.sessionId)).toEqual(await poolIndexes(first.sessionId));
    const session = await SessionModel.findById(second.sessionId).lean();
    expect(session.metadata.visit).toBe(2);
    const graph = await Q.session(null, { id: second.sessionId });
    expect(graph.scenarios.map((s) => s._id)).toEqual(session.scenarioIds); // shown in the stored (shuffled) order
  });

  it('assigns the scenarios with the fewest expected answers first', async () => {
    const { groupIds: [g1, g2], codes } = await newPair();
    const sets = [];
    for (const [i, code] of codes.slice(0, 4).entries()) sets.push(await poolIndexes((await start(i % 2 ? g2 : g1, code, `d${i}`)).sessionId));
    const seen = sets.slice(0, 3).flat();
    expect(new Set(seen).size).toBe(15); // the first three never overlap
    const untouched = [...Array(18).keys()].filter((i) => !seen.includes(i));
    expect(untouched.every((i) => sets[3].includes(i))).toBe(true); // the fourth takes the 3 left first
  });

  it('reassigns a lapsed code\'s scenarios first; the lapsed code may still return', async () => {
    const { pairId, groupIds: [g1, g2], codes: [a, b, c, d] } = await newPair();
    const lapsedVisit = await visit(g1, a, 'da');
    const taken = [...await poolIndexes((await start(g1, b, 'db')).sessionId), ...await poolIndexes((await start(g2, c, 'dc')).sessionId)];
    // a, b, c hold 15 of 18 scenarios; a's first visit now ended 15 days ago (window 14)
    await SubmissionModel.updateOne({ _id: lapsedVisit.submissionId }, { $set: { completedAt: new Date(Date.now() - 15 * DAY) } });
    const next = await poolIndexes((await start(g1, d, 'dd')).sessionId);
    expect(next.some((i) => taken.includes(i))).toBe(false); // only the 3 untouched and a's 5 (short in 國民) have 0 expected answers

    const { stats } = await Q.pairCodes(null, { pairId }, admin);
    expect([stats.lapsed, stats.waiting]).toEqual([1, 3]);
    expect(stats.progress).toEqual([(5 * 100) / 18, 0]); // REQ-420.27: the session a completed still counts
    expect(await check(g2, a, 'da')).toBe('SECOND'); // REQ-420.28
  });

  it('has a fixed 14-day return window that the API cannot set (REQ-420.25)', async () => {
    expect(RETURN_WINDOW_DAYS).toBe(14);
    expect(M.setReturnWindow).toBeUndefined();
    const sent = parse('mutation { createPair(input: { party: "KMT", maxK: 1, scenariosPerSession: 5, targetSizePerScenario: 1, codeCount: 1, returnWindowDays: 30 }) { pairId } }');
    expect(validate(buildSchema(typeDefs), sent).map((e) => e.message).join()).toMatch(/returnWindowDays/);

    const { pairId, groupIds: [g1], codes: [a, b] } = await newPair();
    for (const [code, days] of [[a, 13], [b, 15]]) {
      const { submissionId } = await visit(g1, code, `d-${days}`);
      await SubmissionModel.updateOne({ _id: submissionId }, { $set: { completedAt: new Date(Date.now() - days * DAY) } });
    }
    const { codes } = await Q.pairCodes(null, { pairId }, admin);
    expect([a, b].map((code) => codes.find((row) => row.code === formatCode(code)).lapsed)).toEqual([false, true]);
  });

  it('a first visit still unfinished lapses from its start', async () => {
    const { pairId, groupIds: [g1], codes: [a] } = await newPair();
    const { sessionId } = await start(g1, a, 'd1');
    await ago(sessionId, 15);
    const { stats, codes } = await Q.pairCodes(null, { pairId }, admin);
    expect(stats.lapsed).toBe(1);
    expect(codes.find((row) => row.code === formatCode(a)).lapsed).toBe(true);
  });

  it('reassigns a voided code\'s scenarios first', async () => {
    const { groupIds: [g1], codes: [a, b, c, d] } = await newPair();
    const voided = await start(g1, a, 'da');
    const taken = [...await poolIndexes((await start(g1, b, 'db')).sessionId), ...await poolIndexes((await start(g1, c, 'dc')).sessionId)];
    await M.invalidateSubmission(null, { submissionId: voided.submissionId, isInvalid: true });
    const next = await poolIndexes((await start(g1, d, 'dd')).sessionId);
    expect(next.some((i) => taken.includes(i))).toBe(false); // only the 3 untouched and a's 5 have 0 expected answers
  });

  it('counts each session on its own: a single visit counts, the other session is topped up (REQ-420.24, .27, .29, .37)', async () => {
    const { pairId, groupIds: [g1, g2], codes } = await newPair();
    const state = async () => (await Q.pairCodes(null, { pairId }, admin)).stats;
    const status = async () => Promise.all([g1, g2].map(async (id) => (await SessionGroupModel.findById(id).lean()).status));
    const once = [];
    for (const [i, code] of codes.slice(0, 4).entries()) once.push(await visit(g1, code, `d${i}`)); // 20 answers over 18 scenarios, 國國 only
    expect((await state()).progress).toEqual([100, 0]); // capped per scenario: two scenarios have 2 answers
    expect(await status()).toEqual(['completed', 'active']);
    expect((await state()).suggested).toBe(0); // all four may still come back for 國民

    // none comes back: their 國國 answers stay, 國民 is short on all 18 scenarios → ⌈18 / 5⌉ = 4 codes, 2 unused
    await SubmissionModel.updateMany({ _id: { $in: once.map((v) => v.submissionId) } }, { $set: { completedAt: new Date(Date.now() - 15 * DAY) } });
    expect(await state()).toMatchObject({ paired: 0, lapsed: 4, unused: 2, suggested: 2, progress: [100, 0] });

    // a lapsed code that returns counts; a replacement then takes scenarios still short in 國民
    await visit(g2, codes[0], 'd0');
    await visit(g2, codes[4], 'd4');
    expect((await state()).progress).toEqual([100, (10 * 100) / 18]);
    expect(await status()).toEqual(['completed', 'active']);
    expect(await resolvers.SessionGroup.completionPercentage(await Q.sessionGroup(null, { id: g2 }))).toBe((10 * 100) / 18);
  });

  it('a voided code still counts in the other session it completed (REQ-420.27)', async () => {
    const { pairId, groupIds: [g1, g2], codes: [a] } = await newPair();
    await visit(g1, a, 'da');
    const second = await visit(g2, a, 'da');
    await M.invalidateSubmission(null, { submissionId: second.submissionId, isInvalid: true });
    const { stats } = await Q.pairCodes(null, { pairId }, admin);
    expect(stats).toMatchObject({ paired: 0, voided: 1, progress: [(5 * 100) / 18, 0] });
    // 國民 is short on all 18 again: ⌈18 / 5⌉ = 4, minus 5 unused → 0
    expect(stats.suggested).toBe(0);
  });
});

describe('outro and export inputs (REQ-420.32, .36)', () => {
  it('writes the code when the submission starts and completes without asking for it', async () => {
    const { groupIds: [g1], codes: [code] } = await newPair();
    const { sessionId, submissionId } = await start(g1, code, 'd1');
    expect((await SubmissionModel.findById(submissionId).lean()).registrationCode).toBe(formatCode(code));
    await answer(sessionId, submissionId);
    await M.completeSurvey(null, { submissionId, registrationCode: 'OTHER', email: 'p@example.com', questionnaire: answers });
    const done = await SubmissionModel.findById(submissionId).lean();
    expect([done.isCompleted, done.registrationCode, done.email]).toEqual([true, formatCode(code), 'p@example.com']);
  });

  it('still requires the code in a single session', async () => {
    const submissionId = String((await SubmissionModel.create({ sessionId: 'single', results: [] }))._id);
    await expect(M.completeSurvey(null, { submissionId, email: 'p@example.com', questionnaire: answers })).rejects.toThrow(/INVALID_CONTACT/);
  });
});

describe('admin figures and deletion (REQ-420.4, .21, .29, .34, .37)', () => {
  it('counts paired, waiting, unused and the suggested number of codes', async () => {
    const { pairId, groupIds: [g1, g2], codes: [a, b] } = await newPair();
    await visit(g1, a, 'da');
    await visit(g2, a, 'da');
    await start(g2, b, 'db');
    const { stats, codes, groups } = await Q.pairCodes(null, { pairId }, admin);
    // 18 scenarios × target 1 − 10 expected = 8 short → ⌈8 / 5⌉ = 2, minus 4 unused → 0
    expect(stats).toEqual({ total: 6, paired: 1, waiting: 1, lapsed: 0, voided: 0, unused: 4, suggested: 0, progress: [(5 * 100) / 18, (5 * 100) / 18] });
    const rowA = codes.find((row) => row.code === formatCode(a));
    expect(rowA.visits.map((v) => v.status)).toEqual(['completed', 'completed']);
    expect(rowA.visits.every((v) => v.completedAt)).toBe(true);
    expect(codes.find((row) => row.code === formatCode(b)).visits.map((v) => v.status)).toEqual(['not_started', 'in_progress']);
    expect(groups.map((g) => g._id)).toEqual([g1, g2]);
    expect((await Q.sessionGroup(null, { id: g1 })).pairId).toBe(pairId);
    expect(await resolvers.SessionGroup.completionPercentage(await Q.sessionGroup(null, { id: g2 }))).toBe((5 * 100) / 18);
  });

  it('suggests codes once the unused ones cannot fill the gap', async () => {
    const { pairId } = await newPair({ codeCount: 1 });
    expect((await Q.pairCodes(null, { pairId }, admin)).stats.suggested).toBe(Math.ceil(18 / 5) - 1);
  });

  it('marks both sessions completed once each has its answers, and keeps taking codes (REQ-420.18)', async () => {
    const { groupIds: [g1, g2], codes } = await newPair();
    for (const [i, code] of codes.slice(0, 4).entries()) {
      await visit(g1, code, `d${i}`);
      await visit(g2, code, `d${i}`);
    }
    expect((await SessionGroupModel.find({}).lean()).map((g) => g.status)).toEqual(['completed', 'completed']);
    expect(await check(g1, codes[4], 'late')).toBe('FIRST');
    await start(g1, codes[4], 'late');
  });

  it('deletes the whole pair from either session', async () => {
    const { pairId, groupIds: [g1, g2], codes: [a] } = await newPair();
    await visit(g1, a, 'd1');
    await check(g2, 'NOPE', 'd1');
    const { groupId: other } = await M.createMixedGroup(null, { input: { maxK: 1, scenariosPerSession: 5, targetSizePerScenario: 1, focalNode: 'DPP3', opponentNode: 'KMT2', sampleSize: 1 }, name: 'keep' });
    expect(await M.deleteSessionGroup(null, { groupId: g2 }, admin)).toBe(true);
    expect(await SessionGroupModel.countDocuments({ _id: { $in: [g1, g2] } })).toBe(0);
    expect(await ScenarioModel.countDocuments({ groupId: { $in: [g1, g2] } })).toBe(0);
    expect([await SessionModel.countDocuments({}), await SubmissionModel.countDocuments({})]).toEqual([0, 0]);
    expect([await CodeModel.countDocuments({ pairId }), await CodeAttemptModel.countDocuments({}), await PairModel.countDocuments({})]).toEqual([0, 0, 0]);
    expect(await ScenarioModel.countDocuments({ groupId: other })).toBe(18);
  });

  it('expires attempt records after 90 days', async () => {
    const ttl = (await CodeAttemptModel.collection.indexes()).find((i) => i.key.at === 1);
    expect(ttl.expireAfterSeconds).toBe(90 * 24 * 60 * 60);
  });
});
