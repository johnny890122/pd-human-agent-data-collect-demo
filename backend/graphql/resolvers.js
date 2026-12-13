import { connectToDatabase, isDbConfigured } from '../db.js';
import { SubmissionModel } from '../models/Submission.js';
import { ScenarioModel } from '../models/Scenario.js';
import { SessionModel } from '../models/Session.js';
import { SessionGroupModel } from '../models/SessionGroup.js';
import { PairModel, CodeModel, CodeAttemptModel } from '../models/Pair.js';
import GraphQLJSON from 'graphql-type-json';
import { randomUUID, randomInt } from 'crypto';
import { generateEdgeCombinations } from '../../utils/combinations.js';
import { generateDesignMatrix } from '../../utils/mathBackend.js';
import { balancedSelect } from '../../utils/scenarioSelection.js';
import { payoffPoints, totalPayoutNtd } from '../../utils/payment.js';
import { questionnaireError } from '../../utils/questionnaire.js';
import { deviceTypeOf } from '../../utils/device.js';
import { CODE_ALPHABET, CODE_LENGTH, CODE_OK, PAIR_NODES, RETURN_WINDOW_DAYS, formatCode, normalizeCode, pairLabel } from '../../utils/pairCodes.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const iso = (d) => (d instanceof Date ? d.toISOString() : d ?? null);

// REQ-313.1: one device takes part once, whichever invite link it comes through
// ponytail: check-then-create; two links started in the same instant both pass. Unique index if seen.
async function tookPartElsewhere(participantId, sessionId = null) {
  if (!participantId) return false;
  return Boolean(
    (await SubmissionModel.exists({ participantId })) ||
    (await SessionModel.exists({ 'metadata.participantId': participantId, _id: { $ne: sessionId } }))
  );
}

const ALREADY_PARTICIPATED = 'ALREADY_PARTICIPATED: this device has already taken part through another link';

function requireDb() {
  if (!isDbConfigured()) {
    throw new Error('MONGODB_URI is not configured. Set it in your environment to enable persistence.');
  }
}

// Participant contact data (email) is admin-only (REQ-408.8). Other admin resolvers are
// still unguarded — see BUG-006.
function requireAdmin(context) {
  if (!context?.isAdmin) {
    throw new Error('Unauthorized');
  }
}

// ============================================================================
// Helper Functions - New Data Model
// ============================================================================

async function toScenarioGraph(doc) {
  if (!doc) return null;
  return {
    _id: String(doc._id),
    focalNode: doc.focalNode,
    opponentNode: doc.opponentNode,
    activeEdgeIds: doc.activeEdgeIds || [],
    edgeStates: doc.edgeStates || {},
    scenarioIndex: doc.scenarioIndex,
    poolIndex: doc.poolIndex ?? null,
    groupId: doc.groupId || null,
    targetSize: doc.targetSize || 0,
    responseCount: doc.responseCount || 0,
    status: doc.status || 'active',
    completionRate: doc.completionRate || 0,
    createdAt: (doc.createdAt instanceof Date) ? doc.createdAt.toISOString() : null,
    updatedAt: (doc.updatedAt instanceof Date) ? doc.updatedAt.toISOString() : null,
  };
}

async function toSessionGraph(doc, populateScenarios = true) {
  if (!doc) return null;
  
  // 如果需要 populate scenarios
  let scenarios = [];
  if (populateScenarios && doc.scenarioIds && doc.scenarioIds.length > 0) {
    const scenarioDocs = await ScenarioModel.find({ _id: { $in: doc.scenarioIds } }).lean();
    // REQ-420.23: a paired session shows its own (shuffled) order; others keep the order they always had
    scenarios = await Promise.all((doc.metadata?.code ? inOrder(scenarioDocs, doc.scenarioIds) : scenarioDocs).map(s => toScenarioGraph(s)));
  }
  
  const submissionCount = await SubmissionModel.countDocuments({
    sessionId: String(doc._id),
    isCompleted: true,
    isInvalid: { $ne: true },
  });
  
  let activeEdgeIds = [];
  if (scenarios.length > 0) {
    activeEdgeIds = scenarios[0].activeEdgeIds || [];
  } else if (doc.scenarioIds && doc.scenarioIds.length > 0) {
    // If scenarios not populated, fetch just the first one's activeEdgeIds
    const firstScenario = await ScenarioModel.findById(doc.scenarioIds[0]).select('activeEdgeIds').lean();
    if (firstScenario) {
      activeEdgeIds = firstScenario.activeEdgeIds || [];
    }
  }
  
  return {
    _id: String(doc._id),
    scenarioIds: doc.scenarioIds || [],
    scenarios,
    activeEdgeIds, // Virtual field derived from scenarios for UI compatibility
    focalNode: doc.focalNode,
    opponentNode: doc.opponentNode,
    sampleSize: doc.sampleSize || 20,
    groupId: doc.groupId || null,
    submissionCount,
    metadata: doc.metadata || null,
    createdAt: (doc.createdAt instanceof Date) ? doc.createdAt.toISOString() : null,
    updatedAt: (doc.updatedAt instanceof Date) ? doc.updatedAt.toISOString() : null,
  };
}

/** REQ-309: a Mixed group is completed while no scenario is below its target; invalidation can re-open it. */
async function refreshGroupStatus(groupId) {
  if (!groupId) return;
  const group = await SessionGroupModel.findById(groupId).lean();
  // REQ-420.37: each session of a pair is completed on its own, by its completed answers
  if (group?.pairId) {
    const pair = await PairModel.findById(group.pairId).lean();
    if (!pair) return;
    const { progress } = (await pairState(pair)).stats;
    await Promise.all(pair.groupIds.map((_id, g) => SessionGroupModel.updateOne({ _id }, { $set: { status: progress[g] >= 100 ? 'completed' : 'active' } })));
    return;
  }
  const target = group?.config?.targetSizePerScenario;
  if (!target) return;
  const below = await ScenarioModel.countDocuments({ groupId, responseCount: { $lt: target } });
  const status = below === 0 ? 'completed' : 'active';
  if ((group.status || 'active') !== status) {
    await SessionGroupModel.updateOne({ _id: groupId }, { $set: { status } });
    console.log(`[refreshGroupStatus] group ${groupId} → ${status}`);
  }
}

function toGroupGraph(doc) {
  if (!doc) return null;
  
  // Mode 偵測
  let mode = 'manual';
  if (doc.config) {
    if (doc.config.maxK) mode = 'mixed';
    else if (doc.config.edgeCount) mode = 'batch';
  }
  
  return {
    _id: String(doc._id),
    name: doc.name,
    description: doc.description || null,
    config: doc.config || {},
    totalSessions: doc.totalSessions || 0,
    totalScenarios: doc.totalScenarios || 0,
    mode,
    status: doc.status || 'active',
    pairId: doc.pairId ?? null,
    createdAt: (doc.createdAt instanceof Date) ? doc.createdAt.toISOString() : null,
    updatedAt: (doc.updatedAt instanceof Date) ? doc.updatedAt.toISOString() : null,
  };
}

function toSubmissionGraph(doc) {
  if (!doc) return null;
  return {
    _id: String(doc._id),
    sessionId: doc.sessionId,
    participantId: doc.participantId || null,
    results: doc.results || [],
    registrationCode: doc.registrationCode ?? null,
    email: doc.email ?? null,
    consentedAt: iso(doc.consentedAt),
    consentVersion: doc.consentVersion ?? null,
    deviceType: doc.deviceType ?? null,
    userAgent: doc.userAgent ?? null,
    isCompleted: doc.isCompleted === true,
    completedAt: doc.completedAt ? (doc.completedAt instanceof Date ? doc.completedAt.toISOString() : doc.completedAt) : null,
    isInvalid: doc.isInvalid === true,
    realisedRoundIndex: doc.realisedRoundIndex ?? null,
    opponentProbs: doc.opponentProbs ?? null,
    myDecisions: doc.myDecisions ?? null,
    opponentDecisions: doc.opponentDecisions ?? null,
    realisedPoints: doc.realisedPoints ?? null,
    payoutNtd: doc.payoutNtd ?? null,
    questionnaire: doc.questionnaire ?? null,
    createdAt: (doc.createdAt instanceof Date) ? doc.createdAt.toISOString() : null,
    updatedAt: (doc.updatedAt instanceof Date) ? doc.updatedAt.toISOString() : null,
  };
}

const inOrder = (docs, ids) => {
  const byId = new Map(docs.map((d) => [String(d._id), d]));
  return ids.map((id) => byId.get(String(id))).filter(Boolean);
};

const shuffle = (items) => {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

function validateMixedConfig({ maxK, scenariosPerSession, targetSizePerScenario }) {
  if (!maxK || maxK < 1 || maxK > 12) throw new Error('maxK must be between 1 and 12');
  if (!scenariosPerSession || scenariosPerSession < 1) throw new Error('scenariosPerSession must be at least 1');
  if (!targetSizePerScenario || targetSizePerScenario < 1) throw new Error('targetSizePerScenario must be at least 1');
}

/** The Mixed group and its scenario pool: every edge combination k = 1..maxK × its design matrix. */
async function createGroupWithPool({ name, description, config, pairId = null }) {
  const { maxK, focalNode, opponentNode, targetSizePerScenario } = config;
  const groupId = randomUUID();
  await SessionGroupModel.create({
    _id: groupId,
    name,
    description: description || null,
    config: { ...config, sampleSize: 1 }, // Mixed mode: 每個 session 一個參與者
    totalSessions: 0, // 動態創建，初始為 0
    totalScenarios: 0,
    pairId,
  });

  const baseEdges = [
    'KMT1-KMT2', 'KMT1-DPP3', 'KMT1-DPP4', 'KMT2-KMT1', 'KMT2-DPP3', 'KMT2-DPP4',
    'DPP3-KMT1', 'DPP3-KMT2', 'DPP3-DPP4', 'DPP4-KMT1', 'DPP4-KMT2', 'DPP4-DPP3',
  ].map((id) => ({ id }));
  // 移除從 focal node 向外的邊 (source = focalNode)
  const allEdges = baseEdges.filter((e) => !e.id.startsWith(focalNode + '-'));
  const pool = [];
  for (let k = 1; k <= maxK; k++) {
    for (const combo of generateEdgeCombinations(allEdges, k)) {
      const blockStart = pool.length;
      generateDesignMatrix(combo).forEach((scenario, index) => {
        // REQ-420.23: the matrix comes shuffled, so the index is the block start + the states' own
        // number (scenario.id, bit j = edge j gives): equal poolIndex = same edges and states in both sessions
        pool.push({
          _id: randomUUID(), focalNode, opponentNode, activeEdgeIds: combo, edgeStates: scenario.edgeStates,
          scenarioIndex: index, poolIndex: blockStart + scenario.id, groupId, targetSize: targetSizePerScenario, responseCount: 0, status: 'active',
        });
      });
    }
  }
  await ScenarioModel.insertMany(pool);
  await SessionGroupModel.updateOne({ _id: groupId }, { $set: { totalScenarios: pool.length } });
  console.log(`[createGroupWithPool] ${groupId}: ${pool.length} scenarios`);
  return { groupId, totalScenarios: pool.length };
}

// ── Paired sessions (REQ-420) ──────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;
const newCode = () => Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');

/** REQ-420.5/.6: `count` new codes, unique across the system (a taken one is drawn again). */
async function addCodesToPair(pairId, count) {
  if (!Number.isInteger(count) || count < 1 || count > 5000) throw new Error('count must be between 1 and 5000');
  let added = 0;
  while (added < count) {
    const batch = [...new Set(Array.from({ length: count - added }, newCode))];
    const taken = new Set((await CodeModel.find({ _id: { $in: batch } }, { _id: 1 }).lean()).map((c) => c._id));
    const fresh = batch.filter((c) => !taken.has(c));
    await CodeModel.insertMany(fresh.map((_id) => ({ _id, pairId })));
    added += fresh.length;
  }
  return added;
}

/** REQ-420.19: a refused entry, for the assistant who answers the participant. No IP (REQ-420.20). */
const logAttempt = (groupId, codeEntered, participantId, reason) =>
  CodeAttemptModel.create({ groupId, codeEntered: String(codeEntered ?? '').slice(0, 64), participantId: participantId || null, reason });

/**
 * REQ-420.11–13: the code's status for this session (design.md Phase 68, first match wins).
 * Also returns the normalized code, the pair and the code's session here / in the other session.
 */
async function codeStatus(group, rawCode, participantId) {
  const code = normalizeCode(rawCode);
  const pair = await PairModel.findById(group.pairId).lean();
  const codeDoc = code ? await CodeModel.findById(code).lean() : null;
  if (!pair || codeDoc?.pairId !== pair._id) return { status: 'INVALID', code, pair };

  const groupId = String(group._id);
  if (participantId && await SessionModel.exists({ groupId, 'metadata.deviceIds': participantId, 'metadata.code': { $ne: code } })) {
    return { status: 'DEVICE_USED', code, pair };
  }
  const sessions = await SessionModel.find({ groupId: { $in: pair.groupIds }, 'metadata.code': code }).lean();
  const subs = await SubmissionModel.find({ sessionId: { $in: sessions.map((x) => String(x._id)) } }).lean();
  const subOf = (session) => session && subs.find((x) => x.sessionId === String(session._id));
  const here = sessions.find((x) => x.groupId === groupId);
  const other = sessions.find((x) => x.groupId !== groupId);
  let status = 'FIRST';
  if (subs.some((x) => x.isInvalid)) status = 'VOIDED';
  else if (subOf(here)?.isCompleted) status = 'DONE';
  else if (here) status = 'RESUME';
  else if (other) status = subOf(other)?.isCompleted ? 'SECOND' : 'OTHER_IN_PROGRESS';
  return { status, code, pair, here, other };
}

/**
 * Codes, their visits and, per session, the expected and the completed answers per poolIndex
 * (REQ-420.22, .24, .26, .27, .29, .37), recomputed from the pair's sessions and submissions on every call,
 * so invalidation and lapse apply at once. `expected` is the lower figure of the two sessions.
 * ponytail: reads all of a pair's sessions per call (hundreds); keep a counter if this gets slow.
 */
async function pairState(pair, now = Date.now()) {
  const groups = await SessionGroupModel.find({ _id: { $in: pair.groupIds } }).lean();
  const sessions = await SessionModel.find({ groupId: { $in: pair.groupIds }, 'metadata.code': { $type: 'string' } }).lean();
  const subs = await SubmissionModel.find({ sessionId: { $in: sessions.map((x) => String(x._id)) } }).lean();
  const firstIds = sessions.filter((x) => x.metadata.visit === 1).flatMap((x) => x.scenarioIds);
  const poolIndexOf = new Map((await ScenarioModel.find({ _id: { $in: firstIds } }, { poolIndex: 1 }).lean()).map((x) => [String(x._id), x.poolIndex]));
  const codes = await CodeModel.find({ pairId: pair._id }).sort({ createdAt: 1, _id: 1 }).lean();

  const config = groups[0]?.config ?? {};
  const target = config.targetSizePerScenario || 1;
  const perSession = config.scenariosPerSession || 1;
  const totalScenarios = groups[0]?.totalScenarios || 0;
  // [session, in pair.groupIds order][poolIndex] — REQ-420.24: each session collects its own target
  const perSessionCounts = () => pair.groupIds.map(() => new Array(totalScenarios).fill(0));
  const bySession = perSessionCounts(); // codes that completed the session, or may still complete it
  const done = perSessionCounts(); // codes that completed it
  const sessionsOf = new Map();
  for (const x of sessions) sessionsOf.set(x.metadata.code, [...(sessionsOf.get(x.metadata.code) ?? []), x]);

  const rows = codes.map(({ _id: code, createdAt, email = '', notes = '' }) => {
    const mine = sessionsOf.get(code) ?? [];
    const subOf = (session) => session && subs.find((x) => x.sessionId === String(session._id));
    const visits = pair.groupIds.map((groupId) => {
      const session = mine.find((x) => x.groupId === groupId);
      const sub = subOf(session);
      const status = !session ? 'not_started' : sub?.isInvalid ? 'voided' : sub?.isCompleted ? 'completed' : 'in_progress';
      return { groupId, status, visit: session?.metadata.visit ?? null, startedAt: iso(session?.createdAt), completedAt: iso(sub?.completedAt) };
    });
    const first = mine.find((x) => x.metadata.visit === 1);
    const voided = visits.some((v) => v.status === 'voided');
    const paired = visits.every((v) => v.status === 'completed');
    // REQ-420.26: from the first completion, or from the first start while the first visit is unfinished
    const anchor = subOf(first)?.completedAt ?? first?.createdAt;
    const lapsed = Boolean(first) && !paired && !voided && now - new Date(anchor).getTime() > RETURN_WINDOW_DAYS * DAY_MS;
    // REQ-420.27: a completed session counts whatever became of the code; an open one only while the code may still come
    const live = !voided && !lapsed;
    const indexes = (first?.scenarioIds ?? []).map((id) => poolIndexOf.get(String(id))).filter((i) => i != null);
    visits.forEach((v, g) => {
      const completed = v.status === 'completed';
      if (!completed && !live) return;
      for (const i of indexes) {
        bySession[g][i]++;
        if (completed) done[g][i]++;
      }
    });
    const devices = new Set(mine.flatMap((x) => x.metadata.deviceIds ?? [])); // REQ-420.42
    return { code: formatCode(code), visits, paired, voided, lapsed, used: mine.length > 0, createdAt: iso(createdAt), email, notes, devices };
  });

  const count = (keep) => rows.filter(keep).length;
  const paired = count((r) => r.paired);
  const unused = count((r) => !r.used);
  // REQ-420.22, .29: a new code takes scenario i in both sessions, so the session with fewer decides
  const expected = bySession[0].map((_, i) => Math.min(...bySession.map((counts) => counts[i])));
  const gap = expected.reduce((sum, k) => sum + Math.max(0, target - k), 0);
  const stats = {
    total: rows.length,
    paired,
    waiting: count((r) => r.used && !r.paired && !r.lapsed && !r.voided),
    lapsed: count((r) => r.lapsed),
    voided: count((r) => r.voided),
    unused,
    suggested: Math.max(0, Math.ceil(gap / perSession) - unused),
    // REQ-420.37: per session, capped per scenario — 100 exactly when every scenario is at its target
    progress: done.map((counts) => (totalScenarios ? (counts.reduce((sum, k) => sum + Math.min(target, k), 0) * 100) / (totalScenarios * target) : 0)),
  };
  return { groups, rows, expected, stats };
}

async function resumePairedSession(session, participantId) {
  // REQ-420.16: the device that continues this session binds to its code here
  if (participantId) await SessionModel.updateOne({ _id: session._id }, { $addToSet: { 'metadata.deviceIds': participantId } });
  const docs = await ScenarioModel.find({ _id: { $in: session.scenarioIds } }).lean();
  return { sessionId: String(session._id), assignedScenarios: await Promise.all(inOrder(docs, session.scenarioIds).map(toScenarioGraph)) };
}

/** startMixedSession for a paired session (REQ-420.14–18, .22, .23). */
async function startPairedSession(group, participantId, rawCode) {
  const groupId = String(group._id);
  const { status, code, pair, here, other } = await codeStatus(group, rawCode, participantId);
  if (!CODE_OK.includes(status)) {
    await logAttempt(groupId, rawCode, participantId, status);
    throw new Error(`CODE_REJECTED:${status}`);
  }
  if (status === 'RESUME') return resumePairedSession(here, participantId);

  const { scenariosPerSession = 20, focalNode, opponentNode } = group.config;
  const pool = await ScenarioModel.find({ groupId, status: 'active' }).lean();
  let picked;
  if (status === 'SECOND') {
    // REQ-420.23: the first visit's scenarios (same poolIndex), in a new order
    const want = new Set((await ScenarioModel.find({ _id: { $in: other.scenarioIds } }, { poolIndex: 1 }).lean()).map((x) => x.poolIndex));
    picked = shuffle(pool.filter((x) => want.has(x.poolIndex)));
  } else {
    // REQ-420.22: fewest expected answers first, random among equals (not balancedSelect, which would
    // send half of a replacement's scenarios to scenarios that are not short)
    const { expected } = await pairState(pair);
    picked = shuffle(pool.map((x) => ({ x, k: expected[x.poolIndex] ?? 0, r: Math.random() }))
      .sort((a, b) => a.k - b.k || a.r - b.r).slice(0, scenariosPerSession).map(({ x }) => x));
  }
  if (picked.length === 0) throw new Error('No active scenarios available in this group');

  try {
    const session = await SessionModel.create({
      _id: randomUUID(), scenarioIds: picked.map((x) => x._id), focalNode, opponentNode, sampleSize: 1, groupId, submissionCount: 0,
      metadata: { participantId: participantId || null, createdFor: 'mixed', code, visit: status === 'SECOND' ? 2 : 1, deviceIds: participantId ? [participantId] : [] },
    });
    await SessionGroupModel.updateOne({ _id: groupId }, { $inc: { totalSessions: 1 } });
    return { sessionId: String(session._id), assignedScenarios: await Promise.all(picked.map(toScenarioGraph)) };
  } catch (error) {
    if (error?.code !== 11000) throw error;
    // A double click: the other request created this code's session first — continue that one
    return resumePairedSession(await SessionModel.findOne({ groupId, 'metadata.code': code }).lean(), participantId);
  }
}

// ============================================================================
// Resolvers
// ============================================================================

export const resolvers = {
  JSON: GraphQLJSON,

  // REQ-416 / REQ-408.8 / REQ-417 / REQ-418: political opinions, code, email, consent and device —
  // admins only, wherever a Submission is returned, even via submission(id) or the completeSurvey result
  // BUG-017: per-answer time as ISO 8601, like every other time field (GraphQL's String gave epoch ms)
  SurveyResult: {
    answeredAt: (result) => iso(result.answeredAt),
  },

  Submission: Object.fromEntries(
    ['questionnaire', 'registrationCode', 'email', 'consentedAt', 'consentVersion', 'deviceType', 'userAgent']
      .map((field) => [field, (submission, _, context) => (context?.isAdmin ? submission[field] : null)]),
  ),

  SessionGroup: {
    // REQ-309: share of scenarios that reached their target. A field resolver, so it is counted only when asked for.
    // ponytail: one count query per listed group; aggregate once if the list gets slow
    completionPercentage: async (group) => {
      // REQ-420.37: this session's own completed answers
      if (group.pairId) {
        const pair = await PairModel.findById(group.pairId).lean();
        return pair ? (await pairState(pair)).stats.progress[pair.groupIds.indexOf(String(group._id))] ?? 0 : 0;
      }
      const target = group.config?.targetSizePerScenario;
      if (!target || !group.totalScenarios) return 0;
      const met = await ScenarioModel.countDocuments({ groupId: group._id, responseCount: { $gte: target } });
      return (met * 100) / group.totalScenarios;
    },
  },

  Query: {
    health: () => 'ok',
    
    // ========================================================================
    // Session Queries (NEW)
    // ========================================================================
    
    session: async (_, { id }) => {
      requireDb();
      await connectToDatabase();
      const doc = await SessionModel.findById(id).lean();
      return await toSessionGraph(doc);
    },
    
    allSessions: async (_, { excludeGroupSessions = false }) => {
      requireDb();
      await connectToDatabase();
      
      const query = excludeGroupSessions ? { groupId: null } : {};
      const docs = await SessionModel.find(query).sort({ createdAt: -1 }).lean();
      return await Promise.all(docs.map(doc => toSessionGraph(doc)));
    },
    
    sessionsByGroup: async (_, { groupId }) => {
      requireDb();
      await connectToDatabase();
      const docs = await SessionModel.find({ groupId }).sort({ createdAt: 1 }).lean();
      return await Promise.all(docs.map(doc => toSessionGraph(doc)));
    },
    
    activeSession: async () => {
      requireDb();
      await connectToDatabase();
      const doc = await SessionModel.findOne().sort({ updatedAt: -1 }).lean();
      return await toSessionGraph(doc);
    },
    
    findUserSession: async (_, { groupId, participantId }) => {
      requireDb();
      await connectToDatabase();
      
      if (!participantId) {
        return null;
      }
      
      // REQ-420.16: a paired session also lists the devices that continued it
      const doc = await SessionModel.findOne({
        groupId,
        $or: [{ 'metadata.participantId': participantId }, { 'metadata.deviceIds': participantId }],
      }).lean();
      // REQ-420.15: only a paired session in progress resumes by itself; a finished or voided one goes to
      // the welcome page, where the code check says why the device cannot continue
      if (doc?.metadata?.code && await SubmissionModel.exists({ sessionId: String(doc._id), $or: [{ isCompleted: true }, { isInvalid: true }] })) {
        return null;
      }
      
      return doc ? await toSessionGraph(doc) : null;
    },
    
    participatedElsewhere: async (_, { groupId, participantId }) => {
      requireDb();
      await connectToDatabase();
      // A device with a session in this group resumes it instead
      if (await SessionModel.exists({ groupId, 'metadata.participantId': participantId })) return false;
      return tookPartElsewhere(participantId);
    },
    
    // ========================================================================
    // Scenario Queries (NEW)
    // ========================================================================
    
    scenario: async (_, { id }) => {
      requireDb();
      await connectToDatabase();
      const doc = await ScenarioModel.findById(id).lean();
      return await toScenarioGraph(doc);
    },
    
    scenarios: async (_, { groupId, status, limit, ids }) => {
      requireDb();
      await connectToDatabase();
      
      const query = {};
      
      // If ids provided, use $in query (takes precedence over other filters)
      if (ids && ids.length > 0) {
        query._id = { $in: ids };
      } else {
        // Otherwise apply standard filters
        if (groupId) query.groupId = groupId;
        if (status) query.status = status;
      }
      
      let queryBuilder = ScenarioModel.find(query).sort({ createdAt: 1 });
      if (limit) queryBuilder = queryBuilder.limit(limit);
      
      const docs = await queryBuilder.lean();
      return await Promise.all(docs.map(doc => toScenarioGraph(doc)));
    },
    
    // ========================================================================
    // SessionGroup Queries
    // ========================================================================
    
    sessionGroup: async (_, { id }) => {
      requireDb();
      await connectToDatabase();
      const doc = await SessionGroupModel.findById(id).lean();
      return toGroupGraph(doc);
    },
    
    allSessionGroups: async () => {
      requireDb();
      await connectToDatabase();
      const docs = await SessionGroupModel.find({}).sort({ createdAt: -1 }).lean();
      return docs.map(doc => toGroupGraph(doc));
    },
    
    // ========================================================================
    // Submission Queries
    // ========================================================================
    
    submission: async (_, { id }) => {
      requireDb();
      await connectToDatabase();
      const doc = await SubmissionModel.findById(id).lean();
      return toSubmissionGraph(doc);
    },

    recentSubmissions: async (_, { limit = 20 }, context) => {
      requireAdmin(context);
      requireDb();
      await connectToDatabase();
      const docs = await SubmissionModel.find({})
        .sort({ createdAt: -1 })
        .limit(limit)
        .lean();
      return docs.map(doc => toSubmissionGraph(doc));
    },

    // Every submission of a group, however many there are (REQ-408.7, fixes BUG-007)
    submissionsByGroup: async (_, { groupId }, context) => {
      requireAdmin(context);
      requireDb();
      await connectToDatabase();
      const sessions = await SessionModel.find({ groupId }, { _id: 1 }).lean();
      const docs = await SubmissionModel.find({ sessionId: { $in: sessions.map(s => String(s._id)) } })
        .sort({ createdAt: -1 })
        .lean();
      return docs.map(doc => toSubmissionGraph(doc));
    },
    
    // REQ-420.34: the codes panel of both session pages
    pairCodes: async (_, { pairId }, context) => {
      requireAdmin(context);
      requireDb();
      await connectToDatabase();
      const pair = await PairModel.findById(pairId).lean();
      if (!pair) throw new Error('Pair not found');
      const { groups, rows, stats } = await pairState(pair);
      // REQ-420.42: every attempt of the pair, linked to a code by the device or by the code entered
      // ponytail: reads all of them (the 90-day TTL bounds it); cap if a flood makes the panel slow
      const attempts = (await CodeAttemptModel.find({ groupId: { $in: pair.groupIds } }).sort({ at: -1 }).lean()).map((a) => ({ ...a, at: iso(a.at) }));
      const linked = (row) => attempts.filter((a) => row.devices.has(a.participantId) || formatCode(a.codeEntered) === row.code);
      return {
        pair,
        groups: pair.groupIds.map((id) => {
          const g = groups.find((x) => x._id === id);
          return { _id: id, name: g?.name ?? '', focalNode: g?.config?.focalNode ?? null, opponentNode: g?.config?.opponentNode ?? null };
        }),
        codes: rows.map((row) => ({ ...row, failedAttempts: linked(row) })),
        stats,
        attempts: attempts.slice(0, 500),
      };
    },

    // Session replay resolver removed per REQ-413
    
  },

  Mutation: {
    // ========================================================================
    // Mode 1: Manual Session (NEW)
    // ========================================================================
    
    createManualSession: async (_, { input }) => {
      requireDb();
      await connectToDatabase();
      
      const { activeEdgeIds, focalNode, opponentNode, sampleSize } = input;
      
      // Validation: activeEdgeIds must not be empty
      if (!activeEdgeIds || activeEdgeIds.length === 0) {
        throw new Error('activeEdgeIds cannot be empty. At least one edge must be selected.');
      }
      
      // Validation: basic field checks
      if (!focalNode || !opponentNode) {
        throw new Error('focalNode and opponentNode are required.');
      }
      
      if (!sampleSize || sampleSize < 1) {
        throw new Error('sampleSize must be at least 1.');
      }
      
      // 1. 生成 design matrix
      const designMatrix = generateDesignMatrix(activeEdgeIds);
      console.log(`[createManualSession] Generated ${designMatrix.length} scenarios`);
      
      // 2. 建立獨立的 Scenario documents
      const scenarioDocs = designMatrix.map((scenario, index) => ({
        _id: randomUUID(),
        focalNode,
        opponentNode,
        activeEdgeIds,
        edgeStates: scenario.edgeStates,
        scenarioIndex: index,
        groupId: null,
        targetSize: 0,  // Manual mode 不追蹤 scenario-level
        responseCount: 0,
        status: 'active',
      }));
      
      console.log(`[createManualSession] Inserting ${scenarioDocs.length} Scenario documents...`);
      const scenarios = await ScenarioModel.insertMany(scenarioDocs);
      console.log(`[createManualSession] ✓ Inserted ${scenarios.length} Scenarios`);
      console.log(`[createManualSession] Scenario IDs:`, scenarios.map(s => s._id));
      
      // 3. 建立 Session 引用 scenarios
      console.log(`[createManualSession] Creating Session document...`);
      const session = await SessionModel.create({
        _id: randomUUID(),
        scenarioIds: scenarios.map(s => s._id),
        focalNode,
        opponentNode,
        sampleSize,
        groupId: null,
        submissionCount: 0,
        metadata: { createdFor: 'manual' },
      });
      console.log(`[createManualSession] ✓ Created Session: ${session._id}`);
      
      const result = {
        session: await toSessionGraph(session.toObject()),
        scenariosCreated: scenarios.length,
      };
      console.log(`[createManualSession] Returning result with ${result.scenariosCreated} scenarios`);
      
      return result;
    },
    
    // ========================================================================
    // Mode 3: Mixed Mode (NEW)
    // ========================================================================
    
    createMixedGroup: async (_, { input, name, description }) => {
      requireDb();
      await connectToDatabase();
      
      const { maxK, scenariosPerSession, targetSizePerScenario, focalNode, opponentNode } = input;
      validateMixedConfig(input);
      const { groupId, totalScenarios } = await createGroupWithPool({
        name, description, config: { maxK, scenariosPerSession, targetSizePerScenario, focalNode, opponentNode },
      });
      
      // 估算需要多少參與者
      const estimatedSessions = Math.ceil((totalScenarios * targetSizePerScenario) / scenariosPerSession);
      const origin = process.env.CLIENT_ORIGIN || 'http://localhost:5173';
      const masterUrl = `${origin}/survey/welcome?groupId=${groupId}&mode=mixed`;
      
      return { groupId, totalScenarios, estimatedSessions, masterUrl };
    },

    // REQ-420.1/.2: both sessions of a party's pair, same parameters, plus the code list
    createPair: async (_, { input }, context) => {
      requireAdmin(context);
      requireDb();
      await connectToDatabase();
      const { party, maxK, scenariosPerSession, targetSizePerScenario, codeCount } = input;
      const nodes = PAIR_NODES[party];
      if (!nodes) throw new Error('party must be KMT or DPP');
      validateMixedConfig(input);
      if (codeCount != null && (!Number.isInteger(codeCount) || codeCount < 1 || codeCount > 5000)) throw new Error('codeCount must be between 1 and 5000');

      const name = input.name?.trim() || `${party === 'KMT' ? '國民黨' : '民進黨'}配對`;
      const pairId = randomUUID();
      const groupIds = [];
      let totalScenarios = 0;
      for (const opponentNode of nodes.opponents) {
        const config = { maxK, scenariosPerSession, targetSizePerScenario, focalNode: nodes.focalNode, opponentNode };
        const created = await createGroupWithPool({ name: `${name}・${pairLabel(nodes.focalNode, opponentNode)}`, description: input.description, config, pairId });
        groupIds.push(created.groupId);
        totalScenarios = created.totalScenarios;
      }
      await PairModel.create({ _id: pairId, name, party, groupIds });
      // REQ-420.1: the system gives the number of codes — the estimated participants, as the setup page shows
      await addCodesToPair(pairId, codeCount ?? Math.ceil((totalScenarios * targetSizePerScenario) / scenariosPerSession));
      return { pairId, groupIds };
    },

    addCodes: async (_, { pairId, count }, context) => {
      requireAdmin(context);
      requireDb();
      await connectToDatabase();
      if (!(await PairModel.exists({ _id: pairId }))) throw new Error('Pair not found');
      return addCodesToPair(pairId, count);
    },

    // REQ-420.41: the assistant's email and notes for one code
    updateCode: async (_, { code, email, notes }, context) => {
      requireAdmin(context);
      requireDb();
      await connectToDatabase();
      const set = {};
      if (email != null) {
        set.email = email.trim();
        if (set.email.length > 254 || (set.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(set.email))) throw new Error('Invalid email');
      }
      if (notes != null) {
        if (notes.length > 1000) throw new Error('Notes must be at most 1000 characters');
        set.notes = notes;
      }
      const { matchedCount } = await CodeModel.updateOne({ _id: normalizeCode(code) }, { $set: set });
      if (!matchedCount) throw new Error('Code not found');
      return true;
    },

    // REQ-420.9–13, .19: a mutation because a refusal is logged
    checkCode: async (_, { groupId, code, participantId }, context) => {
      if (!context?.isTurnstileVerified) {
        throw new Error('Turnstile verification required before starting survey.');
      }
      requireDb();
      await connectToDatabase();
      const group = await SessionGroupModel.findById(groupId).lean();
      if (!group?.pairId) throw new Error('NOT_PAIRED: this link takes no code');
      const { status } = await codeStatus(group, code, participantId);
      if (!CODE_OK.includes(status)) await logAttempt(groupId, code, participantId, status);
      return status;
    },
    
    startMixedSession: async (_, { groupId, participantId, code }, context) => {
      if (!context?.isTurnstileVerified) {
        throw new Error('Turnstile verification required before starting survey.');
      }
      
      requireDb();
      await connectToDatabase();
      
      console.log(`[startMixedSession] Starting session for participant: ${participantId || 'anonymous'}`);
      
      // 1. 檢查 group 是否存在
      const group = await SessionGroupModel.findById(groupId);
      if (!group) {
        throw new Error('Group not found');
      }
      
      // REQ-420: a paired session identifies the participant by code, not by device
      if (group.pairId) return startPairedSession(group, participantId, code);

      const config = group.config || {};
      const scenariosPerSession = config.scenariosPerSession || 20;
      
      // 2. 檢查是否已有該參與者的 session (resume capability)
      if (participantId) {
        const existingSession = await SessionModel.findOne({
          groupId,
          'metadata.participantId': participantId,
        });
        
        if (existingSession) {
          console.log(`[startMixedSession] Found existing session: ${existingSession._id}`);
          
          // 返回現有 session 的 scenarios
          const scenarioDocs = await ScenarioModel.find({
            _id: { $in: existingSession.scenarioIds }
          }).lean();
          const scenarios = await Promise.all(scenarioDocs.map(s => toScenarioGraph(s)));
          
          return {
            sessionId: String(existingSession._id),
            assignedScenarios: scenarios,
          };
        }
      }
      
      if (await tookPartElsewhere(participantId)) {
        throw new Error(ALREADY_PARTICIPATED);
      }

      // REQ-405.1: a full group takes no new participants (existing ones resumed above)
      if (group.status === 'completed') {
        throw new Error('GROUP_FULL: every scenario in this group has reached its target');
      }

      // 3. 使用 balanced selection 策略選擇 scenarios
      console.log(`[startMixedSession] Selecting ${scenariosPerSession} scenarios...`);
      
      const candidateScenarios = await ScenarioModel
        .find({
          groupId,
          status: 'active'
        })
        .lean();
      
      console.log(`[startMixedSession] Found ${candidateScenarios.length} active scenarios`);
      
      if (candidateScenarios.length === 0) {
        throw new Error('No active scenarios available in this group');
      }
      
      // 使用 balanced selection 策略
      const selectedScenarioIds = balancedSelect(candidateScenarios, scenariosPerSession);
      
      if (selectedScenarioIds.length === 0) {
        throw new Error('Failed to select scenarios');
      }
      
      console.log(`[startMixedSession] Selected ${selectedScenarioIds.length} scenarios`);
      
      // 4. 建立個人 session
      const session = await SessionModel.create({
        _id: randomUUID(),
        scenarioIds: selectedScenarioIds,
        focalNode: config.focalNode,
        opponentNode: config.opponentNode,
        sampleSize: 1, // Mixed mode: 每個 session 只有一個參與者
        groupId,
        submissionCount: 0,
        metadata: {
          participantId: participantId || null,
          createdFor: 'mixed',
        },
      });
      
      console.log(`[startMixedSession] ✓ Created session: ${session._id}`);
      
      // 5. 更新 group 的 totalSessions
      await SessionGroupModel.updateOne(
        { _id: groupId },
        { $inc: { totalSessions: 1 } }
      );
      
      // 6. 返回 session 和分配的 scenarios
      const scenarioDocs = await ScenarioModel.find({
        _id: { $in: selectedScenarioIds }
      }).lean();
      const scenarios = await Promise.all(scenarioDocs.map(s => toScenarioGraph(s)));
      
      return {
        sessionId: String(session._id),
        assignedScenarios: scenarios,
      };
    },
    
    // ========================================================================
    // Unified Survey Flow (REFACTORED)
    // ========================================================================
    
    startSurvey: async (_, { sessionId, participantId, consent }, context) => {
      if (!context?.isTurnstileVerified) {
        throw new Error('Turnstile verification required before starting survey.');
      }

      requireDb();
      await connectToDatabase();

      // 檢查 session 是否已滿
      const session = await SessionModel.findById(sessionId);
      if (!session) {
        throw new Error('Session not found');
      }

      const submissionCount = await SubmissionModel.countDocuments({
        sessionId,
        isCompleted: true,
        isInvalid: { $ne: true },
      });

      if (submissionCount >= session.sampleSize) {
        throw new Error('Session is full');
      }

      // REQ-420.15: a paired session's one submission continues on any device of its code
      const code = session.metadata?.code;
      if (code) {
        const existing = await SubmissionModel.findOne({ sessionId });
        if (existing) return toSubmissionGraph(existing);
      }

      // REQ-313: 同一參與者不能對同一 session 重複提交 — 返回既有記錄以支援 resume
      if (participantId && !code) {
        const existing = await SubmissionModel.findOne({ sessionId, participantId });
        if (existing) {
          return toSubmissionGraph(existing);
        }
      }

      // REQ-313.1: also covers single-session links, which never call startMixedSession.
      // Not for paired sessions (REQ-420.18): the same device takes both sessions of a pair.
      if (!code && await tookPartElsewhere(participantId, sessionId)) {
        throw new Error(ALREADY_PARTICIPATED);
      }

      // REQ-417: no new submission without the consent given on the welcome page
      const consentedAt = new Date(consent?.consentedAt ?? NaN);
      if (Number.isNaN(consentedAt.getTime()) || !consent?.version?.trim()) {
        throw new Error('CONSENT_REQUIRED: consent from the welcome page is missing');
      }

      // 建立 submission（記錄 participantId 供後續重複偵測使用）
      const doc = await SubmissionModel.create({
        sessionId,
        participantId: participantId || null,
        results: [],
        registrationCode: code ? formatCode(code) : null, // REQ-420.36: joins a person's two visits
        consentedAt,
        consentVersion: consent.version.trim(),
        // REQ-418: the device that starts the submission
        userAgent: context?.userAgent || null,
        deviceType: deviceTypeOf(context?.userAgent, context?.mobileHint),
        isCompleted: false,
      });

      return toSubmissionGraph(doc);
    },
    
    saveSurveyAnswer: async (_, { submissionId, scenarioId, cooperationProbability, responseTime }) => {
      requireDb();
      await connectToDatabase();
      
      // 驗證
      if (cooperationProbability < 0 || cooperationProbability > 1) {
        throw new Error('cooperationProbability must be between 0 and 1');
      }
      // REQ-402.5: ms from the scenario being shown to the confirm click (GraphQL Int: already an integer)
      if (!(responseTime >= 0)) {
        throw new Error('responseTime must be a non-negative integer');
      }
      
      // 更新 submission
      const submission = await SubmissionModel.findById(submissionId);
      if (!submission) {
        throw new Error('Submission not found');
      }
      
      // REQ-402.4: confirmed answers are final; a same-value retry is a harmless no-op
      if (submission.isCompleted) {
        throw new Error('ANSWER_LOCKED: this submission is already completed');
      }
      const existing = submission.results.find(r => r.scenarioId === scenarioId);
      if (existing) {
        if (existing.cooperationProbability === cooperationProbability) return toSubmissionGraph(submission);
        throw new Error('ANSWER_LOCKED: this scenario has already been answered');
      }

      submission.results.push({
        scenarioId,
        cooperationProbability,
        responseTime,
        answeredAt: new Date(),
      });

      // ** KEY: 更新 scenario 的 responseCount (原子操作) **
      await ScenarioModel.findByIdAndUpdate(scenarioId, { $inc: { responseCount: 1 } });
      
      await submission.save();
      return toSubmissionGraph(submission);
    },
    
    completeSurvey: async (_, { submissionId, registrationCode, email, questionnaire }) => {
      // REQ-403: the code matches the payment to the registered participant; the email is where it is paid
      const code = registrationCode?.trim();
      const mail = email?.trim();
      const INVALID_CONTACT = 'INVALID_CONTACT: registration code and a valid email are required';
      if (!EMAIL_RE.test(mail ?? '')) throw new Error(INVALID_CONTACT);

      // REQ-416: all eight answers are required; validate them before any write
      const problem = questionnaireError(questionnaire);
      if (problem) throw new Error(`INVALID_QUESTIONNAIRE: ${problem}`);

      requireDb();
      await connectToDatabase();

      // REQ-420.32: a paired session took its code at the start — not asked for, never overwritten
      const sessionId = (await SubmissionModel.findById(submissionId, { sessionId: 1 }).lean())?.sessionId;
      const paired = Boolean(sessionId && await SessionModel.exists({ _id: sessionId, 'metadata.code': { $type: 'string' } }));
      if (!paired && !code) throw new Error(INVALID_CONTACT);
      
      // REQ-402.4 / BUG-012: a completed submission is final. The not-completed condition is part of
      // the update, so two simultaneous calls cannot both succeed (and count twice).
      const submission = await SubmissionModel.findOneAndUpdate(
        { _id: submissionId, isCompleted: { $ne: true } },
        {
          $set: {
            ...(paired ? {} : { registrationCode: code }),
            email: mail,
            questionnaire: questionnaire.map(({ questionId, answer }) => ({ questionId, answer })),
            isCompleted: true,
            completedAt: new Date(),
          },
        },
        { new: true }
      );
      
      if (!submission) {
        if (await SubmissionModel.exists({ _id: submissionId })) {
          throw new Error('ALREADY_COMPLETED: this submission is already completed');
        }
        throw new Error('Submission not found');
      }
      
      // 更新 session 的 submissionCount
      await SessionModel.findByIdAndUpdate(
        submission.sessionId,
        { $inc: { submissionCount: 1 } }
      );
      
      // ** Mixed Mode: 檢查 group completion (REQ-309) **
      const session = await SessionModel.findById(submission.sessionId).lean();
      await refreshGroupStatus(session?.groupId);
      
      return toSubmissionGraph(submission);
    },
    
    // ========================================================================
    // Realised Round Draw
    // ========================================================================

    drawRealisedRound: async (_, { submissionId }) => {
      requireDb();
      await connectToDatabase();

      console.log(`[drawRealisedRound] called with submissionId=${submissionId}`);

      const submission = await SubmissionModel.findById(submissionId).lean();
      if (!submission) throw new Error('Submission not found');

      // Idempotent: if already drawn, return the persisted data
      if (submission.realisedRoundIndex !== null && submission.realisedRoundIndex !== undefined) {
        console.log(`[drawRealisedRound] idempotent hit: realisedRoundIndex=${submission.realisedRoundIndex}, returning cached data`);
        let opponentProbs = submission.opponentProbs;
        // Migrate old submissions that have realisedRoundIndex but no opponentProbs yet
        if (!opponentProbs?.length) {
          opponentProbs = submission.results.map(() => Math.random());
          await SubmissionModel.findByIdAndUpdate(submissionId, { $set: { opponentProbs } });
        }
        let myDecisions = submission.myDecisions;
        let opponentDecisions = submission.opponentDecisions;
        // Migrate old submissions that predate the persisted give/no-give draws
        if (!myDecisions?.length || !opponentDecisions?.length) {
          myDecisions = submission.results.map(r => Math.random() < r.cooperationProbability);
          opponentDecisions = opponentProbs.map(p => Math.random() < p);
          await SubmissionModel.findByIdAndUpdate(submissionId, { $set: { myDecisions, opponentDecisions } });
        }
        let { realisedPoints, payoutNtd } = submission;
        // Backfill submissions drawn before the payout was persisted (REQ-408.5). An existing
        // payout is never recomputed, so a later fee change can't alter what was shown.
        if (realisedPoints == null || payoutNtd == null) {
          const round = submission.realisedRoundIndex;
          realisedPoints = payoffPoints(myDecisions[round], opponentDecisions[round]);
          payoutNtd = totalPayoutNtd(realisedPoints);
          await SubmissionModel.findByIdAndUpdate(submissionId, { $set: { realisedPoints, payoutNtd } });
        }
        return { realisedRoundIndex: submission.realisedRoundIndex, opponentProbs, myDecisions, opponentDecisions, realisedPoints, payoutNtd };
      }

      const totalRounds = submission.results?.length ?? 0;
      if (totalRounds === 0) throw new Error('No results to draw from');

      const drawnIndex = Math.floor(Math.random() * totalRounds);

      // Partner matching: find opponent's decisions from the same group
      let opponentProbs;
      const session = await SessionModel.findById(submission.sessionId).lean();
      const groupId = session?.groupId;
      const opponentNode = session?.opponentNode;

      console.log(`[drawRealisedRound] submissionId=${submissionId} sessionId=${submission.sessionId} groupId=${groupId ?? 'none'} opponentNode=${opponentNode ?? 'none'} totalRounds=${totalRounds}`);

      if (groupId && opponentNode) {
        // Derive opponent group: 'KMT1'/'KMT2' → ['KMT1','KMT2'], 'DPP3'/'DPP4' → ['DPP3','DPP4']
        const GROUP_NODES = { KMT: ['KMT1', 'KMT2'], DPP: ['DPP3', 'DPP4'] };
        const opponentGroupKey = opponentNode.startsWith('KMT') ? 'KMT' : 'DPP';
        const partnerFocalNodes = GROUP_NODES[opponentGroupKey];
        console.log(`[drawRealisedRound] opponentNode=${opponentNode} → group=${opponentGroupKey} partnerFocalNodes=[${partnerFocalNodes.join(',')}]`);

        // Step 1: get scenarioIndex for each of this submission's scenarios (batch)
        const currentScenarioIds = submission.results.map(r => r.scenarioId);
        const currentScenarios = await ScenarioModel.find({ _id: { $in: currentScenarioIds } }).lean();
        const scenarioIdToIndex = Object.fromEntries(currentScenarios.map(s => [String(s._id), s.scenarioIndex]));
        console.log(`[drawRealisedRound] current scenarios found=${currentScenarios.length} indices=[${currentScenarios.map(s => s.scenarioIndex).join(',')}]`);

        // Step 2: find partner scenarios (same group, focalNode in opponent group, matching scenarioIndex)
        const scenarioIndices = currentScenarios.map(s => s.scenarioIndex);
        const partnerScenarios = await ScenarioModel.find({
          groupId,
          focalNode: { $in: partnerFocalNodes },
          scenarioIndex: { $in: scenarioIndices },
        }).lean();
        // Multiple partner nodes may have the same scenarioIndex; group by index → pick one randomly later
        const partnerIndexToIds = {};
        for (const s of partnerScenarios) {
          if (!partnerIndexToIds[s.scenarioIndex]) partnerIndexToIds[s.scenarioIndex] = [];
          partnerIndexToIds[s.scenarioIndex].push(String(s._id));
        }
        const partnerScenarioIds = partnerScenarios.map(s => String(s._id));
        console.log(`[drawRealisedRound] partner scenarios found=${partnerScenarios.length} ids=[${partnerScenarioIds.join(',')}]`);

        // Step 3: find completed valid submissions that answered any partner scenario
        const partnerSubmissions = partnerScenarioIds.length > 0
          ? await SubmissionModel.find({
              isCompleted: true,
              isInvalid: { $ne: true },
              'results.scenarioId': { $in: partnerScenarioIds },
            }).lean()
          : [];
        console.log(`[drawRealisedRound] partner submissions found=${partnerSubmissions.length}`);

        // Step 4: build lookup map partnerScenarioId → [cooperationProbability]
        const probsByPartnerScenarioId = {};
        for (const sub of partnerSubmissions) {
          for (const result of sub.results) {
            const sid = String(result.scenarioId);
            if (partnerScenarioIds.includes(sid)) {
              if (!probsByPartnerScenarioId[sid]) probsByPartnerScenarioId[sid] = [];
              probsByPartnerScenarioId[sid].push(result.cooperationProbability);
            }
          }
        }

        // Step 5: for each round, collect all probs across all partner nodes in the group, then random pick
        opponentProbs = submission.results.map(r => {
          const si = scenarioIdToIndex[String(r.scenarioId)];
          const pids = partnerIndexToIds[si] ?? [];
          const allProbs = pids.flatMap(pid => probsByPartnerScenarioId[pid] ?? []);
          if (allProbs.length > 0) {
            return allProbs[Math.floor(Math.random() * allProbs.length)];
          }
          return Math.random();
        });

        const matchedCount = opponentProbs.filter((_, i) => {
          const si = scenarioIdToIndex[String(submission.results[i].scenarioId)];
          const pids = partnerIndexToIds[si] ?? [];
          return pids.some(pid => probsByPartnerScenarioId[pid]?.length > 0);
        }).length;
        console.log(`[drawRealisedRound] opponentProbs matched=${matchedCount}/${totalRounds} fallback=${totalRounds - matchedCount}`);
      } else {
        console.log(`[drawRealisedRound] no groupId or opponentNode, using random for all rounds`);
        opponentProbs = submission.results.map(() => Math.random());
      }

      // Draw each round's give/no-give outcome as a Bernoulli trial on the cooperation
      // probability itself (not a >50% threshold), once, and persist it — so a page
      // refresh on the debrief screen can't change the participant's realised payout.
      const myDecisions = submission.results.map(r => Math.random() < r.cooperationProbability);
      const opponentDecisions = opponentProbs.map(p => Math.random() < p);

      // The amount shown on the debrief and paid out (REQ-408.5)
      const realisedPoints = payoffPoints(myDecisions[drawnIndex], opponentDecisions[drawnIndex]);
      const payoutNtd = totalPayoutNtd(realisedPoints);

      await SubmissionModel.findByIdAndUpdate(submissionId, {
        $set: { realisedRoundIndex: drawnIndex, opponentProbs, myDecisions, opponentDecisions, realisedPoints, payoutNtd }
      });

      return { realisedRoundIndex: drawnIndex, opponentProbs, myDecisions, opponentDecisions, realisedPoints, payoutNtd };
    },

    // ========================================================================
    // Admin Controls
    // ========================================================================

    deleteSessionGroup: async (_, { groupId }, context) => {
      requireAdmin(context);
      requireDb();
      await connectToDatabase();
      
      // REQ-420.4: a session of a pair takes the whole pair with it
      const group = await SessionGroupModel.findById(groupId).lean();
      const pair = group?.pairId ? await PairModel.findById(group.pairId).lean() : null;
      const groupIds = pair ? pair.groupIds : [groupId];

      // 刪除群組關聯的所有 sessions
      const sessions = await SessionModel.find({ groupId: { $in: groupIds } }, { _id: 1 }).lean();
      const sessionIds = sessions.map(s => String(s._id));
      
      await SessionModel.deleteMany({ groupId: { $in: groupIds } });
      
      // 刪除所有關聯的 submissions
      await SubmissionModel.deleteMany({ sessionId: { $in: sessionIds } });
      
      // 刪除所有關聯的 scenarios
      await ScenarioModel.deleteMany({ groupId: { $in: groupIds } });

      if (pair) {
        await CodeModel.deleteMany({ pairId: pair._id });
        await CodeAttemptModel.deleteMany({ groupId: { $in: groupIds } });
        await PairModel.deleteOne({ _id: pair._id });
      }
      
      // 刪除群組
      const result = await SessionGroupModel.deleteMany({ _id: { $in: groupIds } });
      
      return result.deletedCount > 0;
    },
    
    invalidateSubmission: async (_, { submissionId, isInvalid }) => {
      requireDb();
      await connectToDatabase();

      const submission = await SubmissionModel.findById(submissionId);
      if (!submission) {
        throw new Error('Submission not found');
      }

      // Idempotency: skip if already in desired state
      if (submission.isInvalid === isInvalid) {
        return toSubmissionGraph(submission);
      }

      const delta = isInvalid ? -1 : 1;

      submission.isInvalid = isInvalid;
      await submission.save();

      // Adjust submissionCount on Session (only completed submissions contributed)
      if (submission.isCompleted) {
        await SessionModel.findByIdAndUpdate(
          submission.sessionId,
          { $inc: { submissionCount: delta } }
        );
      }

      // Adjust responseCount on each answered Scenario (floor at 0 on decrement)
      if (submission.results && submission.results.length > 0) {
        for (const result of submission.results) {
          if (delta < 0) {
            await ScenarioModel.updateOne(
              { _id: result.scenarioId, responseCount: { $gt: 0 } },
              { $inc: { responseCount: -1 } }
            );
          } else {
            await ScenarioModel.findByIdAndUpdate(
              result.scenarioId,
              { $inc: { responseCount: 1 } }
            );
          }
        }
      }

      // REQ-309: invalidating can drop a scenario below target and re-open the group
      const session = await SessionModel.findById(submission.sessionId).lean();
      await refreshGroupStatus(session?.groupId);

      return toSubmissionGraph(submission);
    },

    clearDatabase: async () => {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('Action denied: You cannot clear the database in production.');
      }
      requireDb();
      await connectToDatabase();
      try {
        await SessionModel.deleteMany({});
        await ScenarioModel.deleteMany({});
        await SubmissionModel.deleteMany({});
        await SessionGroupModel.deleteMany({});
        await PairModel.deleteMany({});
        await CodeModel.deleteMany({});
        await CodeAttemptModel.deleteMany({});
        return true;
      } catch (error) {
        console.error("Failed to clean database:", error);
        return false;
      }
    },
    
    // saveSessionEvents removed per REQ-413
    
  },
};
