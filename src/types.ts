export const states = [
  'queued',
  'clarifying',
  'designing',
  'design_reviewing',
  'awaiting_design_approval',
  'design_merging',
  'implementing',
  'verifying',
  'implementation_reviewing',
  'awaiting_implementation_approval',
  'ready_to_merge',
  'merging',
  'completed',
  'paused',
  'blocked',
  'rejected',
  'cancelled',
] as const;
export type State = (typeof states)[number];
export type Phase = 'design' | 'implementation';
export const terminal = new Set<State>(['completed', 'rejected', 'cancelled']);
export interface Issue {
  id: number;
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  state: 'open' | 'closed';
  labels: { name: string }[];
  updated_at: string;
  user: { login: string; type?: string };
  pull_request?: unknown;
}
export interface Comment {
  id: number;
  body: string;
  updated_at: string;
  user: { login: string; type?: string };
}
export interface DesignFeedback {
  id: string;
  author: string;
  body: string;
  path?: string;
  line?: number;
  changeRequest?: string;
}
export interface Pull {
  number: number;
  node_id?: string;
  html_url: string;
  state: 'open' | 'closed';
  merged: boolean;
  draft: boolean;
  mergeable: boolean | null;
  mergeable_state: string;
  head: { sha: string; ref: string };
  base: { sha: string; ref: string };
  merge_commit_sha: string | null;
}
export interface Finding {
  severity: 'critical' | 'high' | 'medium' | 'low' | 'informational';
  file: string;
  line: number;
  message: string;
}
export interface AgentResult {
  summary: string;
  questions: string[];
  findings: Finding[];
  resolved_blockers?: { id: number; evidence: string }[];
  risk: 'low' | 'medium' | 'high' | 'unknown';
  design_changed: boolean;
  acceptance: { criterion: string; evidence: string; passed: boolean }[];
}
export interface ReviewResult extends AgentResult {
  sha: string;
  inputHash: string;
  baseSha: string;
}
export interface Verification {
  sha: string;
  baseSha: string;
  environment: string;
  passed: boolean;
  results: { name: string; code: number; log: string }[];
}
export interface Revision {
  number: number;
  branch: string;
  workspace: string;
  baseSha: string;
  sha?: string;
  pr?: number;
  url?: string;
  mergedSha?: string;
  review?: ReviewResult;
  approval?: { sha: string; inputHash: string; actor: string; source: string; at: string };
  feedback?: string;
  authorQuestions?: { sha: string; inputHash: string; items: string[] };
  reviewRepair?: {
    sha: string;
    tree: string;
    inputHash: string;
    blockers: string[];
    stalled: number;
  };
  iterations: number;
  approvalAfter?: string;
  handledReviews?: string[];
  exception?: { sha: string; reviewHash: string; actor: string; reason: string; at: string };
}
export interface Task {
  id: string;
  issueId: number;
  repo: string;
  issueNumber: number;
  issue: Issue;
  comments: Comment[];
  designFeedback?: { pr: number; comments: DesignFeedback[] }[];
  inputHash: string;
  state: State;
  previousState?: State;
  designClarificationAsked?: boolean;
  reason: string;
  createdAt: string;
  updatedAt: string;
  generation: number;
  config: import('./config.js').RepoConfig;
  configHash: string;
  runtimeHash?: string;
  design: Revision;
  implementation: Revision;
  verification?: Verification;
  activeMilliseconds: number;
  /** Reservation total saved by versions that enforced an internal budget. */
  costUsd?: number;
  runs: number;
  discordThread?: string;
  discordMessage?: string;
  discordVersion?: string;
  syncError?: string;
  progressComment?: number;
  publishedState?: string;
  progressCommentId?: number;
  recovery?: boolean;
  retry?: { attempts: number; due: number };
  waitingChecksSince?: number;
}
export interface FileChange {
  filename: string;
  previous_filename?: string;
  status: string;
  additions: number;
  deletions: number;
  binary?: boolean;
  patch?: string;
  mode?: string;
  previousMode?: string;
}
export interface Gate {
  allowed: boolean;
  reasons: string[];
  strict: boolean;
}
export interface Event {
  id: number;
  task_id: string | null;
  kind: string;
  message: string;
  created_at: string;
}
