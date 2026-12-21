export interface PiTotals {
  tokens: number
  cost: number
  turns: number
  sessions: number
  input: number
  output: number
  cacheRead: number
  reasoning: number
  costIn: number
  costOut: number
  costCache: number
  cacheRate: number
}

export interface HerdrTotals {
  calls: number
  cost: number
  errors: number
  sessions: number
  teamRuns: number
  teamActive: number
  avgDurationSec: number
  errorRate: number
}

export interface DailyEntry {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning: number
  tokens: number
  cost: number
  costIn: number
  costOut: number
  costCache: number
  turns: number
  cacheRate: number
}

export interface ClaudeTotals {
  tokens: number
  turns: number
  sessions: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  cacheRate: number
}

export interface ClaudeDailyEntry {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  tokens: number
  turns: number
  cacheRate: number
}

export interface ModelEntry {
  tokens: number
  cost: number
  calls: number
  cacheRead: number
  input: number
  cacheRate: number
}

export type ClaudeModelEntry = Omit<ModelEntry, 'cost'>

export interface HerdrDailyEntry {
  calls: number
  cost: number
  errors: number
  duration_ms: number
}

export interface HerdrBotEntry {
  calls: number
  cost: number
  errors: number
}

export interface Recap {
  date: string
  text: string
}

export interface Dashboard {
  generatedAt: string
  totals: {
    pi: PiTotals
    claude: ClaudeTotals
    mem0: { entries: number }
    memoryMd: { lines: number; chars: number }
    herdr: HerdrTotals
  }
  daily: Record<string, DailyEntry>
  claudeDaily: Record<string, ClaudeDailyEntry>
  models: Record<string, ModelEntry>
  claudeModels: Record<string, ClaudeModelEntry>
  recaps: Recap[]
  mem0Ops: Record<string, number>
  herdrDaily: Record<string, HerdrDailyEntry>
  herdrBots: Record<string, HerdrBotEntry>
}

export type RangeKey = '7' | '30' | 'all'

export interface AttentionGoal {
  goalId: string
  goalIdShort: string
  title: string
  goalStage: string
  runStage: string
  updatedAt: string
  bottleneck: string
  bottleneckLabel: string
  severity: 'critical' | 'warn' | 'info'
  deliveryLatest: string
  deliveryAttempts: number
  eventsTotal: number
  toolsSummary: { calls: number; errors: number } | null
  runnerFailure: string | null
  recordedAsIncident: boolean
}

export interface EvalSuiteSummary {
  suite: string
  label: string
  totalCases: number
  evaluatedCases: number
  passedCases: number | null
  failedCases: number
  errorCases: number
  reviewCases: number
  lastRunAt: string | null
  source: 'baseline' | 'run' | null
  note: string
}

export interface OpsCandidateItem {
  caseId: string
  source: string
  sourceLabel: string
  track: 'workbench' | 'delivery' | 'memory' | 'content'
  reason: string
  count: number
}

export interface OpsArmView {
  caseId: string
  round: number
  arm: 'control' | 'trial'
  call: number
  hardPass: boolean
  failedChecks: string[]
  toolsUsed: string[]
  answer: string
}

export interface OpsComparisonView {
  caseId: string
  round: number
  winner: 'control' | 'trial' | 'tie' | 'uncertain'
  reason: string
}

export interface RecentFailureDigest {
  runDirName: string
  startedAt: string
  failedChecks: string[]
  actions: string[]
  uploadsCount: number
  answerPreview: string
}

export interface OpsExperimentSummaryVerdict {
  level: 'gain' | 'regression' | 'neutral' | 'incomplete'
  title: string
  detail: string
}

export interface OpsExperimentItem {
  id: string
  state: 'incomplete' | 'awaiting_review' | 'no_candidates' | 'interrupted'
  startedAt: string
  model: string
  judgeModel: string
  calls: number
  maxCalls: number
  seconds: number
  maxTurns: number | null
  stop?: string
  plan?: {
    caseId: string
    rootCause?: string
    hypothesis: string
    prediction: string
    method: string
    instruction: string
  }
  recentFailure: RecentFailureDigest | null
  autoVerdict: OpsExperimentSummaryVerdict
  guard?: string
  arms: OpsArmView[]
  comparisons: OpsComparisonView[]
  decision: {
    verdict: 'accept' | 'reject'
    note: string
    at: string
  } | null
  hasPrototype: boolean
}

export interface RunningJobState {
  id: string
  kind: 'explore'
  track: string
  caseId: string | null
  model: string
  startedAt: string
}

export interface LastJobOutcome {
  id: string
  ok: boolean
  summary: string
  finishedAt: string
}

export interface AgentOpsSnapshot {
  defaultModel: string
  goalStatusCounts: { status: string; label: string; count: number }[]
  totalGoals: number
  deliveredGoals: number
  attentionGoals: AttentionGoal[]
  evalTotalCases: number
  baselinePassed: number
  baselineTotal: number
  baselineAcceptedAt: string | null
  suites: EvalSuiteSummary[]
  candidates: OpsCandidateItem[]
  experiments: OpsExperimentItem[]
  runningJob: RunningJobState | null
  lastJob: LastJobOutcome | null
}

export interface FullDashboardPayload {
  usage: Dashboard
  ops: AgentOpsSnapshot
}
