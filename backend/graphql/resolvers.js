import { connectToDatabase, isDbConfigured } from '../db.js';
import { SubmissionModel } from '../models/Submission.js';
import { ScenarioModel } from '../models/Scenario.js';
import { SessionModel } from '../models/Session.js';
import { SessionGroupModel } from '../models/SessionGroup.js';
import GraphQLJSON from 'graphql-type-json';
import { randomUUID } from 'crypto';
import { generateEdgeCombinations } from '../../utils/combinations.js';
import { generateDesignMatrix } from '../../utils/mathBackend.js';
import { balancedSelect } from '../../utils/scenarioSelection.js';
import { payoffPoints, totalPayoutNtd } from '../../utils/payment.js';
import { questionnaireError } from '../../utils/questionnaire.js';
import { deviceTypeOf } from '../../utils/device.js';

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
    scenarios = await Promise.all(scenarioDocs.map(s => toScenarioGraph(s)));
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
      
      const doc = await SessionModel.findOne({
        groupId,
        'metadata.participantId': participantId,
      }).lean();
      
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
      
      // 驗證參數
      if (!maxK || maxK < 1 || maxK > 12) {
        throw new Error('maxK must be between 1 and 12');
      }
      
      if (!scenariosPerSession || scenariosPerSession < 1) {
        throw new Error('scenariosPerSession must be at least 1');
      }
      
      if (!targetSizePerScenario || targetSizePerScenario < 1) {
        throw new Error('targetSizePerScenario must be at least 1');
      }
      
      console.log(`[createMixedGroup] Creating Mixed Mode group: maxK=${maxK}, scenariosPerSession=${scenariosPerSession}, targetSize=${targetSizePerScenario}`);
      
      // 1. 建立 SessionGroup
      const group = await SessionGroupModel.create({
        _id: randomUUID(),
        name,
        description: description || null,
        config: {
          maxK,
          scenariosPerSession,
          targetSizePerScenario,
          focalNode,
          opponentNode,
          sampleSize: 1, // Mixed mode: 每個 session 一個參與者
        },
        totalSessions: 0, // 動態創建，初始為 0
        totalScenarios: 0, // 稍後更新
      });
      
      const groupId = String(group._id);
      
      // 2. 生成 scenario pool: 所有 k=1..maxK 的組合
        const baseEdges = [
          { id: 'KMT1-KMT2' }, { id: 'KMT1-DPP3' }, { id: 'KMT1-DPP4' },
          { id: 'KMT2-KMT1' }, { id: 'KMT2-DPP3' }, { id: 'KMT2-DPP4' },
          { id: 'DPP3-KMT1' }, { id: 'DPP3-KMT2' }, { id: 'DPP3-DPP4' },
          { id: 'DPP4-KMT1' }, { id: 'DPP4-KMT2' }, { id: 'DPP4-DPP3' },
        ];
        
        // 移除從 focal node 向外的邊 (source = focalNode)
        const allEdges = baseEdges.filter(e => !e.id.startsWith(focalNode + '-'));
      const scenariosPool = [];
      
      for (let k = 1; k <= maxK; k++) {
        const combinations = generateEdgeCombinations(allEdges, k);
        console.log(`[createMixedGroup] k=${k}: ${combinations.length} combinations`);
        
        for (const combo of combinations) {
          const designMatrix = generateDesignMatrix(combo);
          
          for (let index = 0; index < designMatrix.length; index++) {
            const scenario = designMatrix[index];
            scenariosPool.push({
              _id: randomUUID(),
              focalNode,
              opponentNode,
              activeEdgeIds: combo,
              edgeStates: scenario.edgeStates,
              scenarioIndex: index,
              groupId,
              targetSize: targetSizePerScenario,
              responseCount: 0,
              status: 'active',
            });
          }
        }
      }
      
      console.log(`[createMixedGroup] Generated ${scenariosPool.length} scenarios`);
      
      // 3. 批量插入 scenarios
      await ScenarioModel.insertMany(scenariosPool);
      console.log(`[createMixedGroup] ✓ Inserted ${scenariosPool.length} Scenario documents`);
      
      // 4. 更新 group 統計
      await SessionGroupModel.updateOne(
        { _id: groupId },
        {
          $set: {
            totalScenarios: scenariosPool.length
          }
        }
      );
      
      // 5. 估算需要多少參與者
      const estimatedSessions = Math.ceil(
        (scenariosPool.length * targetSizePerScenario) / scenariosPerSession
      );
      
      // 6. 生成 master URL
      const origin = process.env.CLIENT_ORIGIN || 'http://localhost:5173';
      const masterUrl = `${origin}/survey/welcome?groupId=${groupId}&mode=mixed`;
      
      console.log(`[createMixedGroup] ✓ Group created: ${groupId}`);
      console.log(`[createMixedGroup] Total scenarios: ${scenariosPool.length}`);
      console.log(`[createMixedGroup] Estimated sessions: ${estimatedSessions}`);
      console.log(`[createMixedGroup] Master URL: ${masterUrl}`);
      
      return {
        groupId,
        totalScenarios: scenariosPool.length,
        estimatedSessions,
        masterUrl,
      };
    },
    
    startMixedSession: async (_, { groupId, participantId }, context) => {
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

      // REQ-313: 同一參與者不能對同一 session 重複提交 — 返回既有記錄以支援 resume
      if (participantId) {
        const existing = await SubmissionModel.findOne({ sessionId, participantId });
        if (existing) {
          return toSubmissionGraph(existing);
        }
      }

      // REQ-313.1: also covers single-session links, which never call startMixedSession
      if (await tookPartElsewhere(participantId, sessionId)) {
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
      if (!code || !EMAIL_RE.test(mail ?? '')) throw new Error('INVALID_CONTACT: registration code and a valid email are required');

      // REQ-416: all eight answers are required; validate them before any write
      const problem = questionnaireError(questionnaire);
      if (problem) throw new Error(`INVALID_QUESTIONNAIRE: ${problem}`);

      requireDb();
      await connectToDatabase();
      
      // REQ-402.4 / BUG-012: a completed submission is final. The not-completed condition is part of
      // the update, so two simultaneous calls cannot both succeed (and count twice).
      const submission = await SubmissionModel.findOneAndUpdate(
        { _id: submissionId, isCompleted: { $ne: true } },
        {
          $set: {
            registrationCode: code,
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
      
      // 刪除群組關聯的所有 sessions
      const sessions = await SessionModel.find({ groupId });
      const sessionIds = sessions.map(s => String(s._id));
      
      await SessionModel.deleteMany({ groupId });
      
      // 刪除所有關聯的 submissions
      await SubmissionModel.deleteMany({ sessionId: { $in: sessionIds } });
      
      // 刪除所有關聯的 scenarios
      await ScenarioModel.deleteMany({ groupId });
      
      // 刪除群組
      const result = await SessionGroupModel.deleteOne({ _id: groupId });
      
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
        return true;
      } catch (error) {
        console.error("Failed to clean database:", error);
        return false;
      }
    },
    
    // saveSessionEvents removed per REQ-413
    
  },
};
