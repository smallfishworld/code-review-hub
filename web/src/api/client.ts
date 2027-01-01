import { translate } from '../i18n';

/**
 * Minimal API client. Auth is pluggable: the token is supplied by the
 * AuthProvider through `setAuthToken`, so swapping the auth layer (e.g. OA /
 * LDAP session cookie) does not touch page code.
 */

export interface ApiError extends Error {
  status: number;
  body: unknown;
}

let authToken: string | null = null;
let onUnauthorized: (() => void) | null = null;

export function setAuthToken(token: string | null): void {
  authToken = token;
}

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  onUnauthorized = handler;
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown
): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (authToken) headers.authorization = `Bearer ${authToken}`;

  const res = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (res.status === 401) {
    onUnauthorized?.();
  }

  if (res.status === 204) return undefined as T;

  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  if (!res.ok) {
    const message =
      parsed && typeof parsed === 'object' && 'message' in parsed
        ? String((parsed as { message: unknown }).message)
        : translate('common.requestFailed', { status: res.status });
    const err = new Error(message) as ApiError;
    err.status = res.status;
    err.body = parsed;
    throw err;
  }
  return parsed as T;
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body),
  put: <T>(path: string, body?: unknown) => request<T>('PUT', path, body),
  del: <T>(path: string) => request<T>('DELETE', path),
};

// --- domain types ----------------------------------------------------------

export type RepoVerifyOverride = 'off' | 'auto' | 'context' | 'agent' | null;

export type VerifyStatus = 'kept' | 'downgraded' | 'rejected' | 'restored' | 'error';

export interface VerifyStats {
  enabled: boolean;
  mode: 'auto' | 'context' | 'agent';
  providerLabel: string | null;
  inputCount: number;
  keptCount: number;
  downgradedCount: number;
  rejectedCount: number;
  deepCheckedCount: number;
  rewrittenCount: number;
  elapsedMs: number;
  inputTokens?: number;
  outputTokens?: number;
  toolCalls?: number;
  skippedReason?: string;
  error?: string;
}

export interface VerifierConfig {
  enabled: boolean;
  mode: 'auto' | 'context' | 'agent';
  providerId: number | null;
  allowDowngrade: boolean;
  allowRewrite: boolean;
  minRejectConfidence: number;
  highRiskRejectConfidence: number;
  contextTimeoutSec: number;
  agentTimeoutSec: number;
  maxAgentTurns: number;
}

export interface Repo {
  id: number;
  type: 'svn' | 'git';
  name: string;
  url: string;
  username?: string;
  branch?: string;
  reviewConcurrency: number;
  preReviewCommand?: string;
  postReviewCommand?: string;
  verifyOverride?: RepoVerifyOverride;
  /** Ordered model pool; empty = inherit the global default provider. */
  providerIds: number[];
  providerLabels: string[];
  engineId: number | null;
  enabled: boolean;
  hasCredential: boolean;
  /** Workspace prewarm state: pending/preparing = download in flight. */
  initStatus: 'pending' | 'preparing' | 'ready' | 'failed';
  initError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Task {
  id: number;
  repoId: number;
  node: string;
  trigger: 'manual' | 'auto';
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  author?: string;
  /** Model bound at enqueue time ("name · model"); undefined for legacy rows. */
  providerLabel?: string;
  engineName?: string;
  piStats?: {
    mode?: 'legacy-chunk' | 'autonomous' | 'pi-cli';
    turns: number; llmRequests?: number; toolCalls: number; inputTokens: number; outputTokens: number; files: number;
    maxTurns?: number; modelLabel?: string; chunk?: number; chunks?: number; rejected?: number;
    repeated?: number; truncated?: number; compactions?: number; inSessionRetries?: number;
    draftIssues?: number; coverage?: { readHunks: number; totalHunks: number };
    finalStopReason?: string; lastError?: string; exhausted?: boolean; toolCounts?: Record<string, number>;
  };
  error?: string;
  ocrExitCode?: number;
  startedAt?: string;
  finishedAt?: string;
  createdAt: string;
}

/** One selectable revision/commit in the trigger page's node picker. */
export interface RepoNode {
  /** SVN revision number or full git SHA. */
  node: string;
  author: string;
  date: string;
  message: string;
  files: string[];
}

/** One page of the node picker's history (cursor pagination, newest-first). */
export interface RepoNodePage {
  items: RepoNode[];
  /** Opaque cursor for the next (older) page; undefined when exhausted. */
  nextCursor?: string;
}

export interface TaskList {
  total: number;
  items: Task[];
}

export type ReviewVerdict = 'false_positive' | 'fixed' | 'wont_fix';

export interface ReportIssue {
  id: number;
  defectId?: string;
  fingerprint?: string | null;
  file: string | null;
  line: number | null;
  endLine?: number | null;
  severity: string | null;
  category?: string | null;
  description: string;
  suggestion?: string | null;
  suppressed?: boolean;
  suppressedBy?: number | null;
  verifyStatus?: VerifyStatus | null;
  verifyReason?: string | null;
  verifyConfidence?: number | null;
  originalSeverity?: string | null;
  feedback?: {
    verdict: ReviewVerdict;
    note: string | null;
    operatorName?: string | null;
    clientIp?: string | null;
    clientInfo?: string | null;
  };
}

export interface ReportDetail {
  report: {
    taskId: number;
    summary: string | null;
    issueCount: number;
    rawPath: string;
    parsedOk: boolean;
    engine?: string | null;
    verifyStats?: VerifyStats | null;
    createdAt: string;
  };
  issues: ReportIssue[];
  suppressedIssues?: ReportIssue[];
  rejectedIssues?: ReportIssue[];
  raw?: string;
}

export interface TaskMemoryAudit {
  count: number;
  entries: { id: number; kind: string; title: string; scope: string | null; confidence: number }[];
}

export interface MonitorStatus {
  ruleId: number;
  repoId: number;
  enabled: boolean;
  intervalSeconds: number;
  lastNode: string | null;
  headNode: string | null;
  lastPollAt: string | null;
  lastPollError: string | null;
  initStatus: string;
  recentLog: {
    id: number;
    node: string;
    action: 'triggered' | 'skipped';
    reason: string | null;
    author: string | null;
    created_at: string;
  }[];
}

export interface MonitorRule {
  id: number;
  repoId: number;
  intervalSeconds: number;
  authorWhitelist: string[];
  pathPrefixes: string[];
  backtrackNodes: number;
  engineId: number | null;
  enabled: boolean;
  status: MonitorStatus | null;
}

export interface Provider {
  id: number;
  name: string;
  apiBase: string;
  model: string;
  protocol: string;
  hasApiKey: boolean;
  apiKey: string;
  isDefault: boolean;
  contextWindow?: number | null;
  maxOutputTokens?: number | null;
  reasoning?: 'auto' | 'supported' | 'none' | null;
  maxTokensField?: 'default' | 'max_tokens' | null;
  createdAt: string;
  updatedAt: string;
}

export interface Channel {
  id: number;
  type: 'email' | 'chat' | 'gateway';
  name: string;
  enabled: boolean;
  template: string | null;
  config: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface NotificationLog {
  id: number;
  taskId: number | null;
  channelId: number;
  channelName: string | null;
  channelType: string | null;
  status: 'sent' | 'failed';
  detail: string | null;
  createdAt: string;
}

export interface ManualPushChannelResult {
  channelId: number;
  channelName: string;
  channelType: string;
  ok: boolean;
  error?: string;
}

export interface ManualPushResult {
  taskId: number;
  ok: boolean;
  sent: number;
  failed: number;
  results: ManualPushChannelResult[];
}

export type Permission =
  | 'repo:edit'
  | 'monitor:edit'
  | 'review:trigger'
  | 'feedback:write'
  | 'memory:edit'
  | 'provider:edit'
  | 'engine:edit'
  | 'mcp:edit'
  | 'notification:edit'
  | 'log:manage'
  | 'user:manage';

export interface PermissionMeta {
  id: Permission;
  label: string;
  description: string;
  group: 'workspace' | 'models' | 'ops' | 'admin';
}

export interface AuthUserInfo {
  id: number;
  username: string;
  displayName: string;
  email: string | null;
  vcsAuthors?: string[];
  roleId: number | null;
  roleName: string | null;
  isSuperAdmin: boolean;
  permissions: Permission[];
  mustChangePassword: boolean;
}

export interface AuthStatus {
  mode: string;
  loginRequired: boolean;
  registrationEnabled: boolean;
  authenticated: boolean;
  username: string | null;
  displayName: string | null;
  pendingRegistrations: number;
  user: AuthUserInfo | null;
}

export interface RoleDto {
  id: number;
  name: string;
  description: string;
  permissions: Permission[];
  builtin: boolean;
  userCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface UserDto {
  id: number;
  username: string;
  displayName: string;
  email: string | null;
  vcsAuthors?: string[];
  roleId: number | null;
  roleName: string | null;
  isSuperAdmin: boolean;
  status: 'active' | 'disabled';
  mustChangePassword: boolean;
  lastLoginAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RegistrationDto {
  id: number;
  username: string;
  displayName: string;
  email: string | null;
  reason: string;
  status: 'pending' | 'approved' | 'rejected';
  roleId: number | null;
  roleName: string | null;
  reviewedBy: number | null;
  reviewedByName: string | null;
  reviewedAt: string | null;
  rejectReason: string | null;
  ip: string | null;
  createdAt: string;
}

export type AuditModule =
  | 'auth'
  | 'user'
  | 'repo'
  | 'task'
  | 'verifier'
  | 'feedback'
  | 'share'
  | 'monitor'
  | 'memory'
  | 'provider'
  | 'engine'
  | 'mcp'
  | 'notification'
  | 'settings'
  | 'logs'
  | 'system';

export type AuditStatus = 'success' | 'failure' | 'denied';

export interface AuditLogDto {
  id: number;
  userId: number | null;
  username: string;
  module: AuditModule;
  action: string;
  target: string | null;
  targetType: string | null;
  targetId: string | null;
  status: AuditStatus;
  detail: string | null;
  ip: string | null;
  userAgent: string | null;
  httpMethod: string | null;
  httpPath: string | null;
  statusCode: number | null;
  durationMs: number | null;
  meta: Record<string, unknown> | null;
  createdAt: string;
}

export interface AuditLogPageDto {
  items: AuditLogDto[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface AuditStatsDto {
  days: number;
  total: number;
  inRangeTotal: number;
  last24h: number;
  failures: number;
  denied: number;
  activeUsers: number;
  byModule: { module: string; count: number }[];
  topActors: { username: string; count: number }[];
}

export type AuditAlertRuleKey =
  | 'access_denied'
  | 'login_brute_force'
  | 'destructive_change'
  | 'privilege_change';

export interface AuditAlertConfigDto {
  enabled: boolean;
  rules: AuditAlertRuleKey[];
  loginFailThreshold: number;
  cooldownSeconds: number;
}

export interface AuditAlertTestResultDto {
  channelCount: number;
  sent: number;
  failed: number;
}

export interface AuditRetentionConfigDto {
  retentionDays: number;
  minDays: number;
  maxDays: number;
  alerts?: AuditAlertConfigDto;
}

export interface AuditPruneResultDto {
  deleted: number;
  retentionDays: number;
  cutoff: string;
}

export interface DepInfo {
  command: string;
  found: boolean;
  executable: boolean;
  version?: string;
  error?: string;
  conditional: boolean;
  minVersion?: string;
  note?: string;
  officialUrl?: string;
}

export interface DepRepairResult {
  ok: boolean;
  command: string;
  method?: string;
  officialUrl: string;
  manualCommand: string;
  output: string;
  error?: string;
  report: { results: DepInfo[]; ok: boolean };
}

export interface BaseUrlSetting {
  /** DB-configured value; null when unset (env var / default applies). */
  value: string | null;
  /** Prefix actually used to build report / share links right now. */
  effective: string;
  source: 'setting' | 'env' | 'default';
}

export interface NetworkInfo {
  hostname: string;
  addresses: { name: string; address: string }[];
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogLine {
  /** ISO timestamp. */
  t: string;
  level: LogLevel;
  /** Short source tag: server / ocr / task / monitor / notify ... */
  src: string;
  msg: string;
}

export interface LogQueryResult {
  total: number;
  items: LogLine[];
}

export interface LogFile {
  name: string;
  size: number;
  modified: string;
}

// --- engines / MCP / memory --------------------------------------------------

export interface EngineCapabilitiesDto {
  vcs: string[];
  revisionMode: 'single' | 'range';
  fullFileScan: boolean;
  mcp: 'config-inject' | 'none';
  memoryInjection: 'requirement' | 'prompt' | 'none';
  resume: boolean;
  streaming: boolean;
  minVersion?: string;
}

export interface Engine {
  id: number;
  name: string;
  kind: string;
  enabled: boolean;
  isDefault: boolean;
  capabilities: EngineCapabilitiesDto | null;
  /** Kind-specific: PiConfig for `pi`, PiCliConfig for `pi-cli`, OcrConfig for `ocr`. */
  config?: PiConfig | PiCliConfig | OcrConfig;
  createdAt: string;
  updatedAt: string;
}

export interface PiConfig {
  mode: 'legacy-chunk' | 'autonomous';
  language: string;
  thinkingLevel: 'off' | 'low' | 'medium' | 'high';
  maxTurns: number;
  tokenBudget: number;
  timeoutSec: number;
  useMemory: boolean;
  instructions: string;
  reasoning: 'auto' | 'supported' | 'none';
  contextWindow: number;
  maxOutputTokens: number;
  unreviewable: 'fail' | 'skip';
  largeHunks: 'fail' | 'split';
  maxChunks: number;
  maxPatchKiB: number;
  chunkKiB: number;
  maxTokensField: 'default' | 'max_tokens';
  ignorePatterns: string[];
}

export interface PiCliConfig {
  language: string;
  thinkingLevel: 'off' | 'low' | 'medium' | 'high';
  timeoutSec: number;
  useMemory: boolean;
  instructions: string;
  unreviewable: 'fail' | 'skip';
  maxPatchKiB: number;
  credentialMode: 'hub-provider' | 'local-pi';
  piBin: string;
  ignorePatterns: string[];
}

/** Settings the hub passes to the `ocr` CLI as review flags and isolated rule.json. */
export interface OcrConfig {
  /** `--concurrency`: concurrent file-group subtasks (default 8). */
  concurrency: number;
  /** `--llm-max-concurrency`: in-flight model requests per review; 0 = unlimited (default 4). */
  llmMaxConcurrency: number;
  /** `focused` replaces ocr's noisy built-in rules; `builtin` keeps them. */
  ruleMode: 'focused' | 'builtin';
  /** `--effort`: review effort preset; empty string leaves ocr's default. */
  effort: '' | 'low' | 'medium' | 'high';
  /** Optional custom review instructions appended to the isolated rule.json. */
  instructions: string;
}

export interface McpServer {
  id: number;
  name: string;
  transport: 'stdio' | 'http';
  config: Record<string, unknown>;
  enabled: boolean;
  scope: 'global' | 'repo';
  repoId: number | null;
  toolAllowlist: string[] | null;
  timeoutSec: number;
  createdAt: string;
  updatedAt: string;
}

export interface McpProbeResult {
  ok: boolean;
  stage?: 'start' | 'timeout' | 'protocol';
  error?: string;
  tools: string[];
}

export interface MemoryEntry {
  id: number;
  repoId: number;
  kind: 'architecture' | 'convention' | 'pitfall' | 'suppression' | 'history' | 'glossary';
  scope: string | null;
  title: string;
  body: string;
  confidence: number;
  hits: number;
  feedbackCount: number;
  status: 'active' | 'archived' | 'rejected';
  tier?: 'candidate' | 'verified';
  pinned?: boolean;
  exposures?: number;
  stale?: boolean;
  symbol?: string | null;
  sourceTaskId: number | null;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
}

export interface MemoryList {
  ftsAvailable: boolean;
  items: MemoryEntry[];
}

export interface WikiPage {
  id: number;
  repoId: number;
  slug: string;
  pageKind: 'index' | 'invariants' | 'module';
  scope: string | null;
  title: string;
  body: string;
  pinned: boolean;
  stale: boolean;
  tokenCost: number;
  version: number;
  exposures: number;
  usefulHits: number;
  sourceCommit: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryHealth {
  staleEntries: number;
  staleWikiPages: number;
  candidateEntries: number;
  highExposureZeroHit: number;
  overflowModules: { scope: string; slug: string; count: number }[];
}

export interface MemoryEvolutionLog {
  id: number;
  repoId: number;
  action: string;
  targetType: 'wiki' | 'entry';
  targetId: number;
  taskId: number | null;
  detail: string;
  createdAt: string;
}

export interface MemoryPreview {
  text: string;
  tokens: number;
  budget: number;
  count: number;
  wikiCount?: number;
}

export interface TaskMcpAudit {
  servers: {
    serverId: number;
    serverName: string;
    allowlistEnforced: boolean;
    toolStats: Record<string, { calls: number; failures: number }> | null;
  }[];
  statsReported: boolean;
}

export interface FeedbackOutcome {
  feedbackId: number;
  memoryId: number | null;
  memoryAction: 'created' | 'reinforced' | 'none';
}

// --- quality dashboard -------------------------------------------------------

export type DefectVerdict = 'pending' | 'fixed' | 'false_positive' | 'wont_fix';

export interface DashboardFilterParams {
  repoIds?: number[];
  authors?: string[];
  engines?: string[];
  severities?: string[];
  categories?: string[];
  verdicts?: DefectVerdict[];
  days?: number;
  from?: string;
  to?: string;
  fromNode?: string;
  toNode?: string;
  q?: string;
  mine?: boolean;
}

export interface DashboardNodeFilterInfo {
  mode: 'svn' | 'git' | 'mixed';
  resolved: boolean;
  fromNode: string | null;
  toNode: string | null;
  warning?: string;
}

export interface DashboardMyMatchInfo {
  aliases: string[];
  configured: boolean;
}

export interface DashboardLiveStatus {
  runningTasks: number;
  runningItems: {
    id: number;
    repoId: number;
    repoName: string;
    node: string;
    author: string | null;
    engineName: string;
    startedAt: string | null;
  }[];
  queuedTasks: number;
  todayCompleted: number;
  recentFailures24h: number;
  activeRepos: number;
  totalRepos: number;
  activeMonitors: number;
  serverTime: string;
}

export interface DashboardBreakdownRow {
  key: string;
  count: number;
}

export interface DashboardRepoRow {
  repoId: number;
  repoName: string;
  repoType: string;
  tasks: number;
  issues: number;
  pending: number;
  fixed: number;
  falsePositive: number;
  wontFix: number;
  critical: number;
  high: number;
  fixRate: number;
  falsePositiveRate: number;
}

export interface DashboardAuthorRow {
  author: string;
  tasks: number;
  issues: number;
  pending: number;
  fixed: number;
  falsePositive: number;
  wontFix: number;
  critical: number;
  high: number;
  fixRate: number;
  falsePositiveRate: number;
}

export interface DashboardEngineRow {
  engine: string;
  tasks: number;
  issues: number;
  pending: number;
  fixed: number;
  falsePositive: number;
  wontFix: number;
  fixRate: number;
  falsePositiveRate: number;
}

export interface DashboardTrendRow {
  date: string;
  total: number;
  pending: number;
  fixed: number;
  falsePositive: number;
  wontFix: number;
}

export interface DashboardOverview {
  kpi: {
    totalTasks: number;
    succeededTasks: number;
    failedTasks: number;
    totalIssues: number;
    uniqueFingerprints: number;
    fixedCount: number;
    falsePositiveCount: number;
    wontFixCount: number;
    pendingCount: number;
    criticalCount: number;
    highCount: number;
    mediumCount: number;
    lowCount: number;
    fixRate: number;
    falsePositiveRate: number;
    resolutionRate: number;
    verifyRejectedCount: number;
    verifyDowngradedCount: number;
    verifyRestoredCount: number;
    verifyInterceptRate: number;
  };
  bySeverity: DashboardBreakdownRow[];
  byCategory: DashboardBreakdownRow[];
  byVerdict: DashboardBreakdownRow[];
  byEngine: DashboardEngineRow[];
  byRepo: DashboardRepoRow[];
  byAuthor: DashboardAuthorRow[];
  trend: DashboardTrendRow[];
  filterOptions: {
    repos: { id: number; name: string; type: string }[];
    authors: string[];
    engines: string[];
    categories: string[];
    severities: string[];
  };
  myMatchInfo: DashboardMyMatchInfo | null;
  nodeFilterInfo: DashboardNodeFilterInfo | null;
}

export interface DashboardIssueItem {
  id: number;
  defectId: string;
  fingerprint: string | null;
  taskId: number;
  repoId: number;
  repoName: string;
  repoType: string;
  node: string;
  author: string | null;
  engineName: string;
  commitDate: string;
  commitMessage: string | null;
  file: string | null;
  line: number | null;
  endLine: number | null;
  severity: string | null;
  category: string | null;
  description: string;
  suggestion: string | null;
  verdict: DefectVerdict;
  feedbackNote: string | null;
  feedbackOperator: string | null;
  feedbackAt: string | null;
  suppressed: boolean;
}

export interface DashboardIssueList {
  total: number;
  items: DashboardIssueItem[];
  myMatchInfo: DashboardMyMatchInfo | null;
  nodeFilterInfo: DashboardNodeFilterInfo | null;
}

export interface DashboardNodeOption {
  node: string;
  repoId: number;
  repoName: string;
  repoType: string;
  author: string | null;
  commitDate: string;
  commitMessage: string | null;
  issueCount: number;
}

export async function downloadAuthorizedCsv(path: string, fallbackName: string): Promise<string> {
  const headers: Record<string, string> = {};
  if (authToken) headers.authorization = `Bearer ${authToken}`;
  const res = await fetch(path, { method: 'GET', headers });
  if (res.status === 401) {
    onUnauthorized?.();
  }
  if (!res.ok) {
    throw new Error(translate('common.requestFailed', { status: res.status }));
  }
  const cd = res.headers.get('content-disposition') ?? '';
  const nameMatch = /filename="([^"]+)"/i.exec(cd);
  const filename = nameMatch ? nameMatch[1] : fallbackName;
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return filename;
}
