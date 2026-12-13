export type AgentId = 'KMT1' | 'KMT2' | 'DPP3' | 'DPP4';
export type GroupId = 'KMT' | 'DPP';
export type EdgeState = 'not give' | 'give';
export type ScenarioStatus = 'active' | 'completed' | 'paused';
export type SessionMode = 'manual' | 'mixed';

export interface Agent {
  id: AgentId;
  label: string;
  group: GroupId;
}

export interface EdgeDef {
  id: string;
  source: AgentId;
  target: AgentId;
}

// NEW: Scenario 作為獨立的原子單元
export interface Scenario {
  _id: string;  // UUID，不再是 number
  focalNode: string;
  opponentNode: string;
  activeEdgeIds: string[];
  edgeStates: Record<string, EdgeState>;
  scenarioIndex?: number;
  poolIndex?: number | null;  // REQ-420.23: equal across the two sessions of a pair
  groupId?: string | null;
  targetSize: number;
  responseCount: number;
  status: ScenarioStatus;
  completionRate?: number;  // Virtual field
  createdAt: string;
  updatedAt: string;
}

// REFACTORED: Session 取代 SessionSetup（輕量容器）
export interface Session {
  _id: string;  // UUID
  scenarioIds: string[];  // 引用 Scenario._id 陣列
  scenarios?: Scenario[];  // Virtual populate
  activeEdgeIds?: string[];  // Frontend UI only / Legacy
  focalNode: string;
  opponentNode: string;
  sampleSize: number;
  groupId?: string | null;
  submissionCount: number;
  metadata?: {
    participantId?: string | null;
    createdFor?: SessionMode | null;
    visit?: number | null;  // REQ-420: 1 or 2 in a paired session
  };
  createdAt: string;
  updatedAt: string;
}

// Lightweight scenario preview for frontend (before server creation)
export interface ScenarioPreview {
  id: number;
  edgeStates: Record<string, EdgeState>;
}

// UPDATED: Submission
export interface Submission {
  _id: string;
  sessionId: string;  // 引用 Session._id
  participantId?: string | null;
  results: SurveyResult[];
  /** REQ-403 — returned to admins only */
  registrationCode?: string | null;
  email?: string | null;
  /** REQ-417 — returned to admins only */
  consentedAt?: string | null;
  consentVersion?: string | null;
  /** REQ-418 — returned to admins only */
  deviceType?: 'mobile' | 'desktop' | null;
  userAgent?: string | null;
  isCompleted: boolean;
  completedAt?: string | null;
  isInvalid?: boolean;
  realisedRoundIndex?: number | null;
  opponentProbs?: number[] | null;
  myDecisions?: boolean[] | null;
  opponentDecisions?: boolean[] | null;
  realisedPoints?: number | null;
  payoutNtd?: number | null;
  /** REQ-416 — returned to admins only */
  questionnaire?: QuestionnaireAnswer[] | null;
  createdAt: string;
  updatedAt: string;
}

/** One answer of the post-survey questionnaire (REQ-416) */
export interface QuestionnaireAnswer {
  questionId: string;
  /** the option text the participant chose (同意 / 不同意 / 好 / …) */
  answer: string;
}

// UPDATED: SurveyResult
export interface SurveyResult {
  scenarioId: string;  // UUID 引用，不再是 number
  cooperationProbability: number;  // 0.0 to 1.0
  responseTime?: number;  // milliseconds
  answeredAt?: string;
}

// NEW: SessionGroup with unified config
export interface SessionGroup {
  _id: string;
  name: string;
  description?: string | null;
  config: {
    maxK?: number | null;  // Mixed mode
    scenariosPerSession?: number | null;  // Mixed mode
    targetSizePerScenario?: number | null;  // Mixed mode
    focalNode: string;
    opponentNode: string;
    sampleSize: number;
  };
  totalSessions: number;
  totalScenarios: number;
  status?: 'active' | 'completed';  // REQ-309: completed once every scenario reached its target
  mode?: SessionMode;  // Virtual field
  completionPercentage?: number;  // Virtual field
  pairId?: string | null;  // REQ-420: set for both sessions of a pair
  createdAt: string;
  updatedAt: string;
}

// REQ-420.34: the codes panel of a pair
export type CodeVisitStatus = 'not_started' | 'in_progress' | 'completed' | 'voided';
export interface PairCodes {
  pair: { _id: string; name: string; party: 'KMT' | 'DPP'; groupIds: string[] };
  groups: { _id: string; name: string; focalNode: string | null; opponentNode: string | null }[];
  codes: {
    code: string;
    visits: { groupId: string; status: CodeVisitStatus; visit: number | null; startedAt: string | null; completedAt: string | null }[];
    paired: boolean;
    voided: boolean;
    lapsed: boolean;
    createdAt: string | null;
    email: string;
    notes: string;
    failedAttempts: PairCodes['attempts'];
  }[];
  stats: { total: number; paired: number; waiting: number; lapsed: number; voided: number; unused: number; suggested: number; progress: number[] }; // progress: per session, in the order of groups (REQ-420.37)
  attempts: { at: string; codeEntered: string; participantId: string | null; groupId: string; reason: string }[];
}