// Pure workflow engine. Given a work item (its workflow snapshot and the state
// of each step) and an event, return the new step states, an item patch and
// the side effects to run. No I/O.
//
// Scheduling: a pending step starts when every step pointing at it is done.
// Several ready steps start together (parallel); a step with several inputs
// waits for all of them (join). A failing verdict, check or CI resets the
// step's `onFail` target and everything downstream of it, and the work re-runs
// from there with the failure as feedback, up to the step's limit, then waits
// on a person. The item is done when every final step is done.
import { ALREADY_RESOLVED, MARKED_DONE, MARKED_FAILED, PR_CLOSED_ERROR } from "./outcome";
import type { WaitingKind, WorkItem } from "./state";
import { agentWork, chosenModel, descendants, finalSteps, isWriter, pickedModel, predecessors, stepById, topoOrder, type ModelPick, type Step, type Workflow } from "./workflow";

/** "resolved": the task is already done on the default branch; `resolvedBy` names the evidence Chief of Staff verifies. */
export type ReportOutcome = "done" | "failed" | "needs_input" | "resolved";

/** What already resolved a task: a merged pull request (preferred) or a commit on the default branch. */
export interface ResolvedBy {
  pr?: number | null;
  commit?: string | null;
}

export interface StepReport {
  delivery?: string;
  outcome: ReportOutcome;
  summary: string;
  question?: string | null;
  /** On a step with model choices: the id of the one the agent picked. */
  choice?: string | null;
  /** On an automatic model step: the provider, model and reasoning level the agent picked. */
  pick?: ModelPick | null;
  /** With outcome "resolved": the evidence. */
  resolvedBy?: ResolvedBy | null;
  at: string;
  via: "tool" | "text";
}

export type NodeStatus = "pending" | "running" | "waiting" | "done";
/**
 * Where a running step is beyond its status. Ship steps: pushing → ci → ready → merging.
 * Agent steps with a "resolved" report: "resolving" verifies the evidence only (the step's
 * approval gate comes next), "closing" verifies it again and closes the issue.
 */
export type NodePhase = "pushing" | "ci" | "ready" | "merging" | "resolving" | "closing";

/** The step's agents reported the task already resolved and Chief of Staff is on it (verifying, or closing). */
export function isResolving(phase: NodePhase | null | undefined): phase is "resolving" | "closing" {
  return phase === "resolving" || phase === "closing";
}

export interface AgentDelivery {
  id: string;
  round: number;
  threadId: string | null;
  state: "sending" | "accepted" | "uncertain";
  sentAt: number;
}

export interface InfraRetry {
  cause?: "prompt_delivery" | "thread_failure";
  effect: Effect;
  at: string | null;
  count: number;
  uncertain?: boolean;
  /** Times the effect was put off for a rate limit (these do not count as retries). */
  deferrals?: number;
}

/** Old thread-failure retries are distinguished by fresh:true; they predate cause. */
export function isPromptDeliveryRetry(retry: InfraRetry | null | undefined): boolean {
  return retry?.effect.type === "agent" && (retry.cause === "prompt_delivery" || (retry.cause === undefined && !retry.effect.fresh));
}

/**
 * An agent's turn failed on the provider's usage limit (a Claude or Codex
 * subscription window). The step keeps running: BB retries the failed turn
 * once the window resets, and the agent carries on where it stopped.
 */
export interface UsageLimit {
  /** When the provider said the limit resets (ISO). */
  until: string;
  threadId: string;
}

export interface NodeState {
  agentRetries?: Record<number, InfraRetry>;
  /** Agents waiting out a usage limit, by agent index. */
  limits?: Record<number, UsageLimit>;
  /** Usage-limit waits this round (each failed turn counts once). */
  limitCount?: number;
  deliveries?: Record<number, AgentDelivery>;
  status: NodeStatus;
  /** Incremented every time the step starts; work from an older round is ignored. */
  round: number;
  /** Failures charged to this step (verdict, check or CI) across rounds. */
  attempts: number;
  /** One slot per agent working on the step, for the current round. */
  reports: (StepReport | null)[];
  nudges: number[];
  /**
   * `question`: the full text of a question longer than `reason` keeps, for the answer sheet.
   * `interaction`: the wait is on a BB interaction (its summary is the reason), not a question the agent wrote.
   */
  waiting: { kind: WaitingKind; reason: string; agent?: number; question?: string; interaction?: true } | null;
  /** Why the step is running again (failure output, review findings, operator feedback). */
  feedback: string | null;
  /** Ship only. */
  phase: NodePhase | null;
  /** Check output or CI log of the latest run. */
  output: string | null;
  /** Infrastructure retry of the step's last effect. */
  retry: InfraRetry | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export type Nodes = Record<string, NodeState>;

export type Effect =
  /** Send an agent working on `step` its prompt (spawning its thread when needed). */
  | { type: "agent"; step: string; agent: number; kind: "start" | "nudge"; fresh?: boolean }
  /** Run a check step's command in the worktree (detached job). */
  | { type: "check"; step: string }
  /** Commit leftovers, push, open/find the PR (detached job). */
  | { type: "ship"; step: string }
  /** Merge the PR (detached job). */
  | { type: "merge"; step: string }
  /** Verify a "resolved" report on GitHub; in phase "closing", then close the issue (runs inside the dispatch, not as a detached job). */
  | { type: "resolve"; step: string }
  | { type: "notify"; title: string; body: string };

export type MachineEvent =
  | { type: "start" }
  | { type: "turn_started"; step: string; agent: number }
  | { type: "turn_ended"; step: string; agent: number; round: number; report: StepReport | null; question: string | null }
  | { type: "interaction_pending"; step: string; agent: number; reason: string | null }
  /** `step` null: the builder thread itself is gone. */
  | { type: "thread_failed"; step: string | null; agent: number; error: string }
  /** An agent's turn failed on the provider's usage limit, which resets at `until`; BB retries the turn then. */
  | { type: "usage_limited"; step: string; agent: number; until: string; threadId: string }
  | { type: "check_result"; step: string; ok: boolean; output: string }
  /** The resolve effect's verdict: `ok` with what it verified (and did to the issue), or why the evidence does not hold. */
  | { type: "resolve_result"; step: string; ok: boolean; detail: string }
  | { type: "pushed"; step: string }
  | { type: "pr_opened"; step: string; prNumber: number; prUrl: string }
  | { type: "ship_refused"; step: string; reason: string }
  | { type: "ci_passing" }
  | { type: "ci_failing"; log: string }
  | { type: "merge_waiting"; reason: string }
  | { type: "pr_merged" }
  | { type: "pr_closed" }
  /** `retryAt`: the effect was refused for a rate limit; run it again then, without counting a retry. */
  | { type: "effect_error"; step: string; effect: Effect; message: string; uncertain?: boolean; retryAt?: string }
  | { type: "delivery_ack"; step: string; agent: number; round: number }
  | { type: "retry_due"; step: string }
  /** Jobs this process is not running (restart): start them again. */
  | { type: "resume_job" }
  /** A "resolved" report whose verification never finished (restart): verify it again. */
  | { type: "resume_resolve" }
  /** `reason`: why it counts as stalled (default: no activity past the threshold). */
  | { type: "stalled"; step: string; agent: number; reason?: string }
  // Operator decisions. `step` defaults to the step waiting on them.
  | { type: "approve"; step?: string }
  | { type: "revise"; step?: string; feedback: string }
  | { type: "retry"; step?: string }
  /** A failed item's builder thread was resumed in BB: un-fail it, no new prompts. */
  | { type: "revive" }
  /** Run a step again from scratch (and everything after it). */
  | { type: "rerun"; step: string; feedback?: string }
  /** The operator closed the task by hand (Mark done / Mark failed). */
  | { type: "close"; outcome: "done" | "failed" };

/** lastError of a task closed by hand (defined in ./outcome, which the dashboard also reads). */
export { ALREADY_RESOLVED, MARKED_DONE, MARKED_FAILED };

/**
 * The only events a closed task takes. A done task can be closed as failed or
 * run again; a failed one also takes the operator's decisions. Everything from
 * threads, jobs, CI and the sweep is ignored, so a closed task stays closed.
 */
const CLOSED_EVENTS: Record<"done" | "failed", readonly MachineEvent["type"][]> = {
  done: ["close", "rerun"],
  // usage_limited: a builder failure recorded just before BB reported a usage limit is taken back (not after Mark failed).
  failed: ["close", "retry", "revive", "rerun", "approve", "revise", "usage_limited"],
};

export interface MachinePolicy {
  maxNudges: number;
  maxInfraRetries: number;
}

export const DEFAULT_POLICY: MachinePolicy = { maxNudges: 2, maxInfraRetries: 3 };

export type JournalKind = "started" | "reported" | "passed" | "failed" | "waiting" | "revised" | "rerun" | "interrupted" | "stopped";

/** One thing that happened to a step, kept after the step's state is reset (see the step_journal table). */
export interface JournalEntry {
  kind: JournalKind;
  step: string;
  round: number;
  /** "reported": which agent. */
  agent?: number;
  /** The step that sent work back ("failed", "revised"), or whose loop-back cut this run short ("interrupted"). */
  from?: string;
  /** Where the work goes back to ("failed" within budget, "revised", "rerun"). */
  to?: string;
  /** Feedback, report summary, output or reason, clipped. */
  detail: string | null;
}

export const JOURNAL_DETAIL_MAX = 4_000;
/** Longest question text a waiting step keeps in full. */
export const QUESTION_MAX = 8_000;
/** Failures and check output keep their end (where the error is); the rest keeps its start. */
const clipDetail = (text: string | null | undefined, keepEnd: boolean) => {
  if (!text || text.length <= JOURNAL_DETAIL_MAX) return text || null;
  return keepEnd ? `…${text.slice(-JOURNAL_DETAIL_MAX)}` : `${text.slice(0, JOURNAL_DETAIL_MAX)}…`;
};

export interface Transition {
  nodes: Nodes;
  patch: Partial<WorkItem>;
  effects: Effect[];
  /** What happened, for the task's history. */
  journal: JournalEntry[];
}

/**
 * Rate-limit deferrals of one step's effect (until it succeeds) before they
 * count as ordinary retries, so an effect that keeps drawing a limit ends up
 * in front of a person.
 */
export const MAX_RATE_LIMIT_DEFERRALS = 10;

/** Backoff before infrastructure retry n (1-based): 1, 4, 9 minutes. */
export function infraBackoffMs(attempt: number): number {
  return Math.max(1, attempt) ** 2 * 60_000;
}

/** Every agent of the step still owing a report is waiting out a usage limit. */
export function limitedNode(n: Pick<NodeState, "limits" | "reports">): boolean {
  const limits = n.limits ?? {};
  return Object.keys(limits).length > 0 && n.reports.every((r, i) => r || limits[i]);
}

/** "14:05 UTC": when a usage limit resets, for notifications and the roster. */
export function resetTime(iso: string): string {
  return `${iso.slice(11, 16)} UTC`;
}

export function freshNode(): NodeState {
  return { agentRetries: {}, deliveries: {}, status: "pending", round: 0, attempts: 0, reports: [], nudges: [], waiting: null, feedback: null, phase: null, output: null, retry: null, startedAt: null, finishedAt: null };
}

export function initialNodes(wf: Workflow): Nodes {
  return Object.fromEntries(wf.steps.map((s) => [s.id, freshNode()]));
}

const agentsOf = (step: Step) => agentWork(step)?.agents ?? 1;
const limitOf = (step: Step) => agentWork(step)?.maxRounds ?? (step.type === "check" || step.type === "ship" ? step.maxAttempts : 0);
/** How notifications and warnings name a task: `owner/repo#N`, or `owner/repo: title`. */
export const label = (item: Pick<WorkItem, "repo" | "issueNumber" | "issueTitle" | "id">) => (item.issueNumber ? `${item.repo}#${item.issueNumber}` : `${item.repo}: ${item.issueTitle || item.id.slice(0, 8)}`);

const WAIT_TITLE: Record<WaitingKind, string> = {
  question: "Agent needs input",
  approval: "Ready for your approval",
  escalation: "Needs your decision",
  no_report: "Agent stopped without reporting",
  cos_error: "Chief of Staff needs help",
  stalled: "Agent stalled",
};

/** lastError of a task failed because its pull request was closed without merging (defined in ./outcome). */
export { PR_CLOSED_ERROR };

/**
 * One call of `transition`: the item, the step states, patch, effects and
 * journal it builds, and the primitives that change them. Built once per call.
 * `nodes`, `patch` and `effects` stay the same objects for the whole call: the
 * passes test which keys the patch holds (`"status" in patch`), and `retry`
 * marks the effects `start` has just pushed.
 */
class TransitionContext {
  readonly wf: Workflow;
  readonly nodes: Nodes;
  readonly effects: Effect[] = [];
  readonly journal: JournalEntry[] = [];
  readonly patch: Partial<WorkItem> = {};
  readonly iso: string;

  constructor(readonly item: WorkItem, readonly policy: MachinePolicy, readonly now: Date) {
    this.wf = item.workflow;
    this.nodes = Object.fromEntries(Object.entries(item.nodes).map(([k, v]) => [k, { ...v, reports: [...v.reports], nudges: [...v.nudges] }]));
    for (const s of this.wf.steps) if (!this.nodes[s.id]) this.nodes[s.id] = freshNode();
    this.iso = now.toISOString();
  }

  result(): Transition {
    return { nodes: this.nodes, patch: this.patch, effects: this.effects, journal: this.journal };
  }

  step(id: string) {
    return stepById(this.wf, id);
  }

  node(id: string) {
    return this.nodes[id];
  }

  note(kind: JournalKind, id: string, detail: string | null | undefined, extra: Partial<Pick<JournalEntry, "agent" | "from" | "to">> = {}) {
    this.journal.push({ kind, step: id, round: this.node(id)?.round ?? 0, ...extra, detail: clipDetail(detail, kind === "failed" || kind === "passed") });
  }

  start(id: string) {
    const s = this.step(id);
    const n = this.node(id);
    if (!s || !n) return;
    const count = agentsOf(s);
    Object.assign(n, { agentRetries: {}, deliveries: {}, limits: undefined, limitCount: undefined, status: "running", round: n.round + 1, reports: Array(count).fill(null), nudges: Array(count).fill(0), waiting: null, phase: null, retry: null, startedAt: this.iso, finishedAt: null });
    this.note("started", id, n.feedback);
    if (agentWork(s)) for (let i = 0; i < count; i++) this.effects.push({ type: "agent", step: id, agent: i, kind: "start" });
    else if (s.type === "model") {
      // Fixed: nothing to run; agent steps after it read its settings when they spawn.
      Object.assign(n, { status: "done", finishedAt: this.iso });
      this.note("passed", id, null);
    } else if (s.type === "check") {
      this.patch.jobStartedAt = this.iso;
      this.effects.push({ type: "check", step: id });
    } else {
      n.phase = "pushing";
      this.patch.jobStartedAt = this.iso;
      this.effects.push({ type: "ship", step: id });
    }
  }

  complete(id: string, how: string | null = null) {
    const n = this.node(id);
    if (!n) return;
    this.note("passed", id, how ?? (this.step(id)?.type === "check" ? n.output : null));
    Object.assign(n, { status: "done", waiting: null, feedback: null, phase: null, retry: null, agentRetries: {}, limits: undefined, finishedAt: this.iso });
  }

  wait(id: string, kind: WaitingKind, reason: string, agent?: number) {
    const n = this.node(id);
    if (!n) return;
    n.status = "waiting";
    n.waiting = { kind, reason: reason.slice(0, 600), ...(agent !== undefined ? { agent } : {}), ...(kind === "question" && reason.length > 600 ? { question: reason.slice(0, QUESTION_MAX) } : {}) };
    this.note("waiting", id, reason);
    this.effects.push({ type: "notify", title: `${WAIT_TITLE[kind]}: ${label(this.item)}`, body: `${this.step(id)?.name ?? id}: ${reason}`.slice(0, 500) });
  }

  /**
   * Reset `target` and everything after it; `target` re-runs with `feedback`.
   * `by`: the step whose failure or revision caused the reset; null when you re-ran it.
   */
  resetFrom(target: string, feedback: string | null, by: string | null) {
    for (const d of descendants(this.wf, target)) {
      const n = this.node(d);
      if (!n) continue;
      // Work in progress downstream is thrown away: say so. The target re-runs and the step that caused the reset has its own entry.
      if ((n.status === "running" || n.status === "waiting") && d !== by && d !== target) this.note("interrupted", d, null, { ...(by ? { from: by } : {}), to: target });
      Object.assign(n, { ...freshNode(), round: n.round, attempts: n.attempts, output: n.output });
    }
    const t = this.node(target);
    if (t) t.feedback = feedback;
  }

  /** A step failed (verdict, check, CI): loop back on budget, else ask a person. */
  fail(id: string, detail: string) {
    const s = this.step(id);
    const n = this.node(id);
    if (!s || !n) return;
    n.attempts += 1;
    n.output = detail.slice(-12_000);
    const loops = Boolean(s.onFail && n.attempts <= limitOf(s));
    this.note("failed", id, detail, loops ? { from: id, to: s.onFail } : {});
    if (s.onFail && loops) {
      this.resetFrom(s.onFail, `${s.name} failed:\n\n${detail}`.slice(-12_000), id);
      return;
    }
    const why = s.onFail ? `failed ${n.attempts} time(s), past its limit of ${limitOf(s)}` : "failed";
    this.wait(id, "escalation", `${s.name} ${why}. Approve to continue anyway, or send instructions back.`);
  }

  /** The agent's turn is moving again (or over): it no longer waits out a usage limit. */
  clearLimit(n: NodeState, agent: number) {
    if (!n.limits?.[agent]) return;
    n.limits = { ...n.limits };
    delete n.limits[agent];
  }

  /** Every agent on an agent step has reported: pass it on, gate it, or fail it. */
  agentStepFinished(id: string) {
    const s = agentWork(this.step(id));
    const n = this.node(id);
    if (!s || !n) return;
    // Already done on the default branch: Chief of Staff checks the evidence before anything else happens.
    // A step with an approval gate only verifies first: nothing is closed until a person approves.
    const failed = n.reports.filter((r) => r?.outcome === "failed");
    if (n.reports.some((r) => r?.outcome === "resolved")) {
      // Agents disagree (another found it failing, or still to do): a person decides; nothing is closed.
      const other = n.reports.find((r) => r && r.outcome !== "resolved");
      if (other) return this.wait(id, "escalation", `Agents disagree: some reported the task already resolved, another reported "${other.outcome}". Approve to continue the workflow, or send the agents instructions. It said: ${other.summary}`);
      n.phase = s.approval ? "resolving" : "closing";
      this.effects.push({ type: "resolve", step: id });
      return;
    }
    if (failed.length) {
      if (s.verdict) return this.fail(id, failed.map((r) => r!.summary).join("\n\n---\n\n"));
      return this.wait(id, "escalation", `The agent reported it could not finish: ${failed[0]!.summary}`);
    }
    if (s.picksModel && !pickedModel(n)) return this.wait(id, "escalation", "The agent did not pick a model. Approve to continue with the current model, or send it instructions.");
    if (s.chooses.length && !chosenModel(s, n)) return this.wait(id, "escalation", `The agent did not pick one of the model choices (${s.chooses.map((c) => c.id).join(", ")}). Approve to continue with the current model, or send it instructions.`);
    if (s.approval) return this.wait(id, "approval", `${s.name} is ready for your approval.`);
    this.complete(id);
  }

  /** The waiting (or targeted) step for an operator decision. */
  target(id?: string) {
    return id ? (this.node(id) ? id : undefined) : topoOrder(this.wf).find((sid) => this.node(sid)?.status === "waiting");
  }

  /** The ship step currently tracking a PR. */
  shipNode() {
    return this.wf.steps.find((s) => s.type === "ship" && this.node(s.id)?.status === "running" && this.node(s.id)?.phase && this.node(s.id)!.phase !== "pushing")?.id;
  }

  selectAgentRetry(n: NodeState) {
    const retries = Object.values(n.agentRetries ?? {});
    const parked = retries.find((r) => !isPromptDeliveryRetry(r)) ?? retries.find((r) => r.uncertain || r.count > this.policy.maxInfraRetries);
    n.retry = parked ?? retries.sort((a, b) => (a.at ?? "~").localeCompare(b.at ?? "~"))[0] ?? null;
    if (parked && n.status === "running") {
      n.status = "waiting";
      n.waiting = { kind: "cos_error", reason: "Another agent's prompt delivery still needs reconciliation.", ...(parked.effect.type === "agent" ? { agent: parked.effect.agent } : {}) };
    }
    if (n.status === "waiting" && n.waiting?.kind === "cos_error") {
      if (!parked) { n.status = "running"; n.waiting = null; }
      else if (parked.effect.type === "agent") n.waiting = { ...n.waiting, agent: parked.effect.agent };
    }
  }
}

/** "stop": the handler ended the task, or left a closed task as it was; the passes do not run. */
type HandlerResult = void | "stop";

/** What each event does to the task. The mapped type makes a missing handler a type error. */
const HANDLERS: { [K in MachineEvent["type"]]: (ctx: TransitionContext, event: Extract<MachineEvent, { type: K }>) => HandlerResult } = {
  // ---- agent turns ----

  // Nothing to do: the schedule pass starts the entry steps.
  start: () => {},

  turn_started: (ctx, event) => {
    const n = ctx.node(event.step);
    if (n) ctx.clearLimit(n, event.agent);
    if (!n || n.status !== "waiting" || !n.waiting) return;
    if (["question", "no_report", "stalled"].includes(n.waiting.kind)) {
      n.status = "running";
      n.waiting = null;
      n.nudges = n.nudges.map(() => 0);
    }
  },

  turn_ended: (ctx, event) => {
    const s = agentWork(ctx.step(event.step));
    const n = ctx.node(event.step);
    if (!s || !n || (n.status !== "running" && !(event.report && n.status === "waiting" && n.waiting?.kind === "cos_error" && isPromptDeliveryRetry(n.retry))) || event.round !== n.round) return;
    ctx.clearLimit(n, event.agent);
    if (n.reports[event.agent]) return; // this agent already reported
    const report = event.report;
    if (report?.outcome === "needs_input") {
      ctx.wait(event.step, "question", report.question || report.summary, event.agent);
      return;
    }
    if (report) {
      n.reports[event.agent] = report;
      ctx.note("reported", event.step, report.summary, { agent: event.agent });
      if (n.agentRetries && Object.keys(n.agentRetries).length) {
        n.agentRetries = { ...n.agentRetries };
        delete n.agentRetries[event.agent];
        ctx.selectAgentRetry(n);
      } else if (n.retry?.effect.type === "agent" && n.retry.effect.agent === event.agent) n.retry = null;
      if (n.reports.every(Boolean)) ctx.agentStepFinished(event.step);
      return;
    }
    if (event.question) {
      ctx.wait(event.step, "question", event.question, event.agent);
      return;
    }
    const nudged = n.nudges[event.agent] ?? 0;
    if (nudged < ctx.policy.maxNudges) {
      n.nudges[event.agent] = nudged + 1;
      ctx.effects.push({ type: "agent", step: event.step, agent: event.agent, kind: "nudge" });
    } else {
      ctx.wait(event.step, "no_report", `The agent stopped ${ctx.policy.maxNudges + 1} times without reporting ${s.name}. Approve to treat it as done, or send it instructions.`, event.agent);
    }
  },

  interaction_pending: (ctx, event) => {
    const n = ctx.node(event.step);
    if (!n || (n.status !== "running" && !(n.status === "waiting" && n.waiting?.kind === "question"))) return;
    const reason = event.reason ?? "The agent is waiting for a human decision.";
    if (n.waiting?.kind === "question" && n.waiting.reason === reason.slice(0, 600)) return;
    ctx.wait(event.step, "question", reason, event.agent);
    if (n.waiting) n.waiting.interaction = true;
  },

  thread_failed: (ctx, event) => {
    if (event.step === null) {
      const writer = ctx.wf.steps.find((s) => agentWork(s)?.writes && (ctx.node(s.id)?.status === "running" || ctx.node(s.id)?.status === "waiting"));
      if (writer) ctx.note("stopped", writer.id, `The builder thread failed: ${event.error}`);
      ctx.patch.status = "failed";
      ctx.patch.lastError = event.error;
      ctx.patch.finishedAt = ctx.iso;
      ctx.effects.push({ type: "notify", title: `Agent failed: ${label(ctx.item)}`, body: event.error.slice(0, 500) });
      return "stop";
    }
    const n = ctx.node(event.step);
    if (!n || n.status === "done" || n.status === "pending") return;
    ctx.clearLimit(n, event.agent);
    n.retry = { cause: "thread_failure", effect: { type: "agent", step: event.step, agent: event.agent, kind: "start", fresh: true }, at: null, count: 0 };
    n.agentRetries = { ...n.agentRetries, [event.agent]: n.retry };
    ctx.wait(event.step, "cos_error", `The agent's thread failed (${event.error}). Retry starts a new one.`, event.agent);
  },

  usage_limited: (ctx, event) => {
    const s = agentWork(ctx.step(event.step));
    const n = ctx.node(event.step);
    if (!s || !n) return;
    if (ctx.item.status === "failed") {
      // The builder's failure was recorded first; a usage limit is not fatal.
      // Marked failed by hand: agent steps keep their state then, so the status alone does not tell it apart.
      if (!isWriter(s) || (n.status !== "running" && n.status !== "waiting") || ctx.item.lastError === PR_CLOSED_ERROR || ctx.item.lastError === MARKED_FAILED) return;
      ctx.patch.status = undefined;
      ctx.patch.lastError = null;
      ctx.patch.finishedAt = null;
    }
    // A step thread parked as dead a moment ago: it only waits out a limit.
    if (n.status === "waiting" && n.waiting?.kind === "cos_error" && n.agentRetries?.[event.agent]?.cause === "thread_failure") {
      n.agentRetries = { ...n.agentRetries };
      delete n.agentRetries[event.agent];
      ctx.selectAgentRetry(n);
    }
    if (n.status !== "running" || n.reports[event.agent]) return;
    const first = !n.limits?.[event.agent];
    n.limits = { ...n.limits, [event.agent]: { until: event.until, threadId: event.threadId } };
    if (first) {
      n.limitCount = (n.limitCount ?? 0) + 1;
      ctx.effects.push({ type: "notify", title: `Usage limit reached: ${label(ctx.item)}`, body: `${s.name} waits for the provider's usage limit to reset at ${resetTime(event.until)}, then continues on its own.` });
    }
  },

  stalled: (ctx, event) => {
    const n = ctx.node(event.step);
    // A step whose agents all reported waits on Chief of Staff's verification, not on an agent.
    if (n?.status !== "running" || !agentWork(ctx.step(event.step)) || isResolving(n.phase)) return;
    ctx.wait(event.step, "stalled", event.reason ?? "No activity past the stall threshold.", event.agent);
  },

  // ---- jobs, CI and the pull request ----

  check_result: (ctx, event) => {
    const n = ctx.node(event.step);
    if (!n || n.status !== "running" || ctx.step(event.step)?.type !== "check") return;
    ctx.patch.jobStartedAt = null;
    n.output = event.output.slice(-12_000);
    if (event.ok) ctx.complete(event.step);
    else ctx.fail(event.step, event.output);
  },

  resolve_result: (ctx, event) => {
    const n = ctx.node(event.step);
    if (!n || n.status !== "running" || !isResolving(n.phase)) return;
    n.retry = null;
    if (!event.ok) {
      n.phase = null;
      ctx.wait(event.step, "escalation", `The agent reported the task is already resolved, but Chief of Staff could not confirm it: ${event.detail} Approve to continue the workflow, or send the agent instructions.`);
      return;
    }
    if (n.phase === "resolving") {
      // Evidence holds; the step's gate decides. Approve closes the issue and the task, Revise sends the agent back.
      ctx.wait(event.step, "approval", `Already resolved by ${event.detail} Approve to ${ctx.item.issueNumber ? "close the issue and end the task" : "end the task"}, or send the agent back.`);
      return;
    }
    // Already done: every step that ran is over; the ones that never ran stay pending (as Mark done leaves them).
    for (const id of topoOrder(ctx.wf)) {
      const x = ctx.node(id);
      if (x?.status === "running" || x?.status === "waiting") ctx.complete(id, `${ALREADY_RESOLVED} by ${event.detail}`);
    }
    Object.assign(ctx.patch, { status: "done", lastError: ALREADY_RESOLVED, finishedAt: ctx.iso, jobStartedAt: null, queuedEvent: null });
    ctx.effects.push({ type: "notify", title: `${ALREADY_RESOLVED}: ${label(ctx.item)}`, body: `By ${event.detail}`.slice(0, 500) });
    return "stop";
  },

  pushed: (ctx, event) => {
    if (ctx.node(event.step)?.status !== "running") return;
    ctx.patch.jobStartedAt = null;
    ctx.complete(event.step, "Branch pushed");
  },

  pr_opened: (ctx, event) => {
    const n = ctx.node(event.step);
    ctx.patch.prNumber = event.prNumber;
    ctx.patch.prUrl = event.prUrl;
    if (!n || n.status !== "running") return;
    ctx.patch.jobStartedAt = null;
    n.retry = null;
    const s = ctx.step(event.step);
    if (s?.type === "ship" && s.action === "pr" && !s.watchCi) ctx.complete(event.step, `Opened pull request #${event.prNumber}`);
    else n.phase = "ci";
  },

  ship_refused: (ctx, event) => {
    if (ctx.node(event.step)?.status !== "running") return;
    ctx.patch.jobStartedAt = null;
    ctx.wait(event.step, "escalation", event.reason);
  },

  ci_passing: (ctx) => {
    const id = ctx.shipNode();
    const s = id ? ctx.step(id) : undefined;
    const n = id ? ctx.node(id) : undefined;
    if (!id || !s || s.type !== "ship" || !n || (n.phase !== "ci" && n.phase !== "ready")) return;
    if (s.action === "merge") {
      n.phase = "merging";
      ctx.patch.jobStartedAt = ctx.iso;
      ctx.effects.push({ type: "merge", step: id });
    } else if (s.action === "pr" && s.watchCi) {
      ctx.patch.jobStartedAt = null;
      ctx.complete(id, `CI green on pull request #${ctx.item.prNumber ?? "?"}`);
    } else if (n.phase === "ci") {
      n.phase = "ready";
      ctx.effects.push({ type: "notify", title: `PR ready to merge: ${label(ctx.item)}`, body: ctx.item.prUrl ?? "" });
    }
  },

  ci_failing: (ctx, event) => {
    const id = ctx.shipNode();
    const n = id ? ctx.node(id) : undefined;
    if (!id || !n || (n.phase !== "ci" && n.phase !== "ready")) return;
    ctx.fail(id, event.log);
  },

  merge_waiting: (ctx, event) => {
    const id = ctx.wf.steps.find((s) => ctx.node(s.id)?.phase === "merging")?.id;
    if (!id) return;
    ctx.node(id)!.phase = "ready";
    ctx.patch.jobStartedAt = null;
    ctx.patch.lastError = event.reason.slice(0, 500);
  },

  pr_merged: (ctx) => {
    // Confirm delivery and its prerequisites, then schedule successors normally.
    const ship = topoOrder(ctx.wf).find((id) => ctx.step(id)?.type === "ship" && ctx.node(id)?.status !== "done");
    if (!ship) return;
    ctx.patch.jobStartedAt = null;
    for (const s of ctx.wf.steps) {
      if (ctx.node(s.id)?.status !== "done" && (s.id === ship || descendants(ctx.wf, s.id).has(ship))) ctx.complete(s.id, s.id === ship ? "Pull request merged" : "Completed by the merge");
    }
  },

  pr_closed: (ctx) => {
    const ship = ctx.shipNode() ?? topoOrder(ctx.wf).find((id) => ctx.step(id)?.type === "ship" && ctx.node(id)?.status !== "done");
    if (ship) ctx.note("stopped", ship, `Pull request${ctx.item.prNumber ? ` #${ctx.item.prNumber}` : ""} was closed without merging`);
    ctx.patch.lastError = PR_CLOSED_ERROR;
    ctx.patch.jobStartedAt = null;
    ctx.patch.status = "failed";
    ctx.patch.finishedAt = ctx.iso;
    return "stop";
  },

  // ---- retries and restarts ----

  effect_error: (ctx, event) => {
    const n = ctx.node(event.step);
    if (!n || n.status === "done" || n.status === "pending") return;
    // Carry legacy node-level retries into the per-agent map before adding
    // a sibling's error, so its failed-thread wait cannot be overwritten.
    const agentRetries = { ...(n.retry?.effect.type === "agent" ? { [n.retry.effect.agent]: n.retry } : {}), ...n.agentRetries };
    const previous = event.effect.type === "agent" ? agentRetries[event.effect.agent] : n.retry;
    // An interrupted send must not reclassify a known dead thread as a
    // recoverable prompt error. Only an explicit retry replaces that thread.
    if (event.effect.type === "agent" && previous && !isPromptDeliveryRetry(previous)) return;
    const count = (previous?.count ?? 0) + 1;
    const deferrals = previous?.deferrals ?? 0;
    if (usesJobSlot(event.effect)) ctx.patch.jobStartedAt = null;
    ctx.patch.lastError = event.message.slice(0, 1000);
    if (event.uncertain) {
      if (event.effect.type === "agent" && n.deliveries?.[event.effect.agent]) {
        n.deliveries = { ...n.deliveries, [event.effect.agent]: { ...n.deliveries[event.effect.agent], state: "uncertain" } };
      }
      n.retry = { effect: event.effect, at: null, count, uncertain: true };
      ctx.wait(event.step, "cos_error", `Prompt delivery is uncertain; automatic resend is disabled. A matching agent report can recover it. ${event.message}`, event.effect.type === "agent" ? event.effect.agent : undefined);
    } else if (event.retryAt && deferrals < MAX_RATE_LIMIT_DEFERRALS) {
      // Waiting out a rate limit is not a failure: run again at the reset.
      n.retry = { effect: event.effect, at: event.retryAt, count: previous?.count ?? 0, uncertain: false, deferrals: deferrals + 1 };
    } else if (count <= ctx.policy.maxInfraRetries) {
      n.retry = { effect: event.effect, at: new Date(ctx.now.getTime() + infraBackoffMs(count)).toISOString(), count, uncertain: false, ...(deferrals ? { deferrals } : {}) };
    } else {
      n.retry = { effect: event.effect, at: null, count, uncertain: false, ...(deferrals ? { deferrals } : {}) };
      ctx.wait(event.step, "cos_error", `Chief of Staff could not ${EFFECT_LABEL[event.effect.type]} after ${ctx.policy.maxInfraRetries} retries (the agent is not asking anything): ${event.message}`);
    }
    if (event.effect.type === "agent" && n.retry) {
      n.retry.cause = "prompt_delivery";
      n.agentRetries = { ...agentRetries, [event.effect.agent]: n.retry };
      ctx.selectAgentRetry(n);
    }
  },

  delivery_ack: (ctx, event) => {
    const n = ctx.node(event.step);
    if (!n || n.round !== event.round) return;
    if (n.status === "waiting" && n.waiting?.kind === "cos_error" && !isPromptDeliveryRetry(n.retry)) return;
    if (n.agentRetries && Object.keys(n.agentRetries).length) {
      n.agentRetries = { ...n.agentRetries };
      if (!isPromptDeliveryRetry(n.agentRetries[event.agent])) return;
      delete n.agentRetries[event.agent];
      ctx.selectAgentRetry(n);
      return;
    }
    const retry = n.retry?.effect;
    if (!isPromptDeliveryRetry(n.retry) || retry?.type !== "agent" || retry.agent !== event.agent || retry.step !== event.step) return;
    n.retry = null;
    if (n.status === "waiting" && n.waiting?.kind === "cos_error") {
      n.status = "running";
      n.waiting = null;
    }
  },

  retry_due: (ctx, event) => {
    const n = ctx.node(event.step);
    if (!n || n.status === "pending" || n.status === "done" || (n.status === "waiting" && n.waiting?.kind !== "cos_error")) return;
    if (n?.agentRetries && Object.keys(n.agentRetries).length) {
      n.agentRetries = { ...n.agentRetries };
      for (const [agent, retry] of Object.entries(n.agentRetries)) {
        if (!retry.at || Date.parse(retry.at) > ctx.now.getTime() || retry.uncertain) continue;
        n.agentRetries[Number(agent)] = { ...retry, at: null };
        ctx.effects.push(retry.effect);
      }
      ctx.selectAgentRetry(n);
      return;
    }
    if (!n?.retry?.at || n.status === "waiting") return;
    const effect = n.retry.effect;
    n.retry = { ...n.retry, at: null };
    if (usesJobSlot(effect)) ctx.patch.jobStartedAt = ctx.iso;
    ctx.effects.push(effect);
  },

  resume_job: (ctx) => {
    for (const s of ctx.wf.steps) {
      const n = ctx.node(s.id);
      if (n?.status !== "running" || n.retry?.at) continue;
      if (s.type === "check") ctx.effects.push({ type: "check", step: s.id });
      else if (s.type === "ship" && n.phase === "pushing") ctx.effects.push({ type: "ship", step: s.id });
      else if (s.type === "ship" && n.phase === "merging") ctx.effects.push({ type: "merge", step: s.id });
      else continue;
      ctx.patch.jobStartedAt = ctx.iso;
    }
  },

  resume_resolve: (ctx) => {
    // Verification runs inside the dispatch that asked for it (no job slot, no jobStartedAt): only a restart leaves one behind.
    for (const s of ctx.wf.steps) {
      const n = ctx.node(s.id);
      if (n?.status === "running" && isResolving(n.phase) && !n.retry?.at) ctx.effects.push({ type: "resolve", step: s.id });
    }
  },

  // ---- operator decisions ----

  approve: (ctx, event) => {
    const id = ctx.target(event.step);
    const n = id ? ctx.node(id) : undefined;
    const s = id ? ctx.step(id) : undefined;
    if (!id || !n || !s || n.status !== "waiting" || !n.waiting) return;
    // An open question is answered, not approved; Chief of Staff's own failure is retried.
    if (n.waiting.kind === "question" || n.waiting.kind === "cos_error") return;
    if (n.waiting.kind === "approval" && n.phase === "resolving") {
      // Approved as already resolved: check the evidence again, then close the issue and the task.
      n.status = "running";
      n.waiting = null;
      n.phase = "closing";
      ctx.effects.push({ type: "resolve", step: id });
      return;
    }
    if (s.type === "ship" && s.action === "merge" && ctx.item.prNumber) {
      // Merging is not over while the PR is open: keep watching it.
      n.status = "running";
      n.waiting = null;
      n.phase = "ready";
      return;
    }
    ctx.complete(id, n.waiting.kind === "approval" ? "Approved" : "Approved to continue");
  },

  revise: (ctx, event) => {
    const id = ctx.target(event.step);
    const n = id ? ctx.node(id) : undefined;
    const s = id ? ctx.step(id) : undefined;
    const feedback = event.feedback.trim();
    if (!id || !n || !s || n.status !== "waiting" || !n.waiting || !feedback) return;
    if (n.waiting.kind === "question" || n.waiting.kind === "cos_error") return;
    const message = `Feedback from the operator:\n\n${feedback}`;
    const to = n.waiting.kind === "escalation" ? (s.onFail ?? id) : id;
    ctx.note("revised", id, feedback, { from: id, to });
    if (n.waiting.kind === "escalation") n.attempts = 0;
    ctx.resetFrom(to, message, id);
  },

  retry: (ctx, event) => {
    if (ctx.item.status === "failed") {
      // The builder died: restart the writing step that was running with a fresh thread.
      ctx.patch.status = undefined;
      ctx.patch.lastError = null;
      ctx.patch.finishedAt = null;
      const writer = ctx.wf.steps.find((s) => isWriter(s) && ctx.node(s.id)?.status !== "done" && ctx.node(s.id)?.status !== "pending");
      if (writer) {
        ctx.start(writer.id);
        for (const e of ctx.effects) if (e.type === "agent" && e.step === writer.id) e.fresh = true;
      }
      return;
    }
    const id = ctx.target(event.step);
    const n = id ? ctx.node(id) : undefined;
    if (!id || !n) return;
    if (n.retry) {
      const effect = n.retry.effect;
      if (effect.type === "agent" && n.agentRetries) {
        n.agentRetries = { ...n.agentRetries };
        delete n.agentRetries[effect.agent];
      }
      n.retry = null;
      if (n.status === "waiting") {
        n.status = "running";
        n.waiting = null;
      }
      if (effect.type === "agent" && n.agentRetries) ctx.selectAgentRetry(n);
      if (usesJobSlot(effect)) ctx.patch.jobStartedAt = ctx.iso;
      ctx.effects.push(effect);
    } else if (n.status !== "pending") {
      ctx.note("rerun", id, null, { to: id });
      ctx.resetFrom(id, n.feedback, null);
    }
  },

  revive: (ctx) => {
    if (ctx.item.status !== "failed") return;
    ctx.patch.status = undefined;
    ctx.patch.lastError = null;
    ctx.patch.finishedAt = null;
  },

  rerun: (ctx, event) => {
    if (!ctx.node(event.step)) return;
    ctx.note("rerun", event.step, event.feedback?.trim() || null, { to: event.step });
    ctx.resetFrom(event.step, event.feedback?.trim() ? `Feedback from the operator:\n\n${event.feedback.trim()}` : null, null);
    if (ctx.item.status === "failed" || ctx.item.status === "done") {
      ctx.patch.status = undefined;
      ctx.patch.lastError = null;
      ctx.patch.finishedAt = null;
    }
  },

  close: (ctx, event) => {
    if (ctx.item.status === event.outcome) return "stop";
    for (const s of topoOrder(ctx.wf).map((id) => ctx.step(id))) {
      const n = s && ctx.node(s.id);
      if (!s || !n || (n.status !== "running" && n.status !== "waiting")) continue;
      if (event.outcome === "done") {
        ctx.complete(s.id, MARKED_DONE);
        continue;
      }
      ctx.note("stopped", s.id, MARKED_FAILED);
      // A job in flight goes back to pending, so a retry or rerun runs it again; its late result is dropped.
      // Agent steps keep their state: retry restarts the writer that was working.
      const job = n.status === "running" && (s.type === "check" || (s.type === "ship" && (n.phase === "pushing" || n.phase === "merging")));
      if (job) Object.assign(n, { ...freshNode(), round: n.round, attempts: n.attempts, output: n.output });
    }
    // No notification: the operator did it.
    Object.assign(ctx.patch, { status: event.outcome, lastError: event.outcome === "done" ? MARKED_DONE : MARKED_FAILED, finishedAt: ctx.iso, jobStartedAt: null, queuedEvent: null });
    return "stop";
  },
};

export function transition(item: WorkItem, event: MachineEvent, policy: MachinePolicy = DEFAULT_POLICY, now: Date = new Date()): Transition {
  const ctx = new TransitionContext(item, policy, now);
  if ((item.status === "done" || item.status === "failed") && !CLOSED_EVENTS[item.status].includes(event.type)) return ctx.result();

  // TypeScript cannot tie HANDLERS[event.type] to the event's own type; the mapped type on HANDLERS makes the map complete.
  // A type the map lacks (a stored event from another version) changes nothing itself, and the passes still run.
  const handle = Object.hasOwn(HANDLERS, event.type) ? (HANDLERS[event.type] as (ctx: TransitionContext, event: MachineEvent) => HandlerResult) : undefined;
  if (handle?.(ctx, event) === "stop") return ctx.result();

  // ---- passes ----
  // The item's status after the event; no pass changes it.
  const status = "status" in ctx.patch ? ctx.patch.status : ctx.item.status;
  startReadySteps(ctx, status);
  finishIfDone(ctx, status);
  clearRecoveredError(ctx, status);
  return ctx.result();
}

/** Schedule: start every pending step whose inputs are all done. */
function startReadySteps(ctx: TransitionContext, status: ItemStatus | undefined): void {
  if (status === "failed") return;
  for (const id of topoOrder(ctx.wf)) {
    const n = ctx.node(id);
    if (n?.status !== "pending") continue;
    if (predecessors(ctx.wf, id).every((p) => ctx.node(p)?.status === "done")) ctx.start(id);
  }
}

/** Finished? Every final step is done: the task is over, and the operator hears it. */
function finishIfDone(ctx: TransitionContext, status: ItemStatus | undefined): void {
  const finals = finalSteps(ctx.wf);
  if (status === "done" || !finals.every((id) => ctx.node(id)?.status === "done")) return;
  ctx.patch.finishedAt = ctx.iso;
  ctx.patch.jobStartedAt = null;
  const shipped = ctx.wf.steps.some((s) => s.type === "ship");
  ctx.effects.push(shipped ? { type: "notify", title: `Shipped: ${label(ctx.item)}`, body: (ctx.patch.prUrl ?? ctx.item.prUrl) ? `Done: ${ctx.patch.prUrl ?? ctx.item.prUrl}` : "Workflow finished." } : { type: "notify", title: `Finished: ${label(ctx.item)}`, body: "Every step of the workflow is done." });
}

/**
 * Recovered? On a running item lastError holds an effect error, a merge wait
 * reason or an engine error. An effect error stays while its retry is pending;
 * once no step holds one (a delivery went through, a report arrived, the
 * operator retried, or it was resolved before this rule existed) the error is
 * history and must not stay on the card next to "agent working".
 */
function clearRecoveredError(ctx: TransitionContext, status: ItemStatus | undefined): void {
  if (status === "failed" || status === "done") return;
  const mergeWait = ctx.wf.steps.some((s) => s.type === "ship" && (ctx.node(s.id)?.phase === "ready" || ctx.node(s.id)?.phase === "merging"));
  if (!mergeWait && ctx.item.lastError && !ctx.item.lastError.startsWith(ENGINE_ERROR_PREFIX) && !("lastError" in ctx.patch) && !Object.values(ctx.nodes).some(holdsRetry)) {
    ctx.patch.lastError = null;
  }
}

/** Why a queued task waits while its repo and the global limit leave no free slot. */
export const CAPACITY_REASON = "Waiting for task capacity";

/** Why a queued task waits while its repository is missing from the `repos` setting. */
export function repoNotConfiguredReason(repo: string): string {
  return `Repository ${repo} is not in the repos setting (or the setting has an error). The task starts once ${repo} is configured again, or close the task.`;
}

/** How an error thrown by `transition` itself starts in lastError (see delivery). */
export const ENGINE_ERROR_PREFIX = "Chief of Staff could not handle ";

/** The step still has an effect error to retry or to show the operator. */
function holdsRetry(n: NodeState | undefined): boolean {
  return !!n && (!!n.retry || Object.keys(n.agentRetries ?? {}).length > 0 || n.waiting?.kind === "cos_error");
}

/** Effects run as detached jobs, tracked by the item's jobStartedAt (resolve runs inline; agent and notify are not jobs). */
export function usesJobSlot(effect: Effect): effect is Extract<Effect, { type: "check" | "ship" | "merge" }> {
  return effect.type === "check" || effect.type === "ship" || effect.type === "merge";
}

export const EFFECT_LABEL: Record<Effect["type"], string> = {
  agent: "send the agent its prompt",
  check: "run the check command",
  ship: "push the branch and open the pull request",
  merge: "merge the pull request",
  resolve: "verify that the task is already resolved",
  notify: "send a notification",
};

// ---------- derived item status ----------

export type ItemStatus = WorkItem["status"];

/** The item's coarse status, from its step states (who holds the ball). */
export function deriveStatus(item: Pick<WorkItem, "status" | "workflow">, nodes: Nodes): { status: ItemStatus; waitingKind: WaitingKind | null; waitingReason: string | null } {
  if (item.status === "failed") return { status: "failed", waitingKind: null, waitingReason: null };
  const wf = item.workflow;
  if (finalSteps(wf).every((id) => nodes[id]?.status === "done")) return { status: "done", waitingKind: null, waitingReason: null };
  const order = topoOrder(wf);
  const waiting = order.map((id) => ({ id, n: nodes[id] })).find((x) => x.n?.status === "waiting" && x.n.waiting);
  if (waiting) {
    const w = waiting.n!.waiting!;
    const name = stepById(wf, waiting.id)?.name ?? waiting.id;
    return { status: w.kind === "stalled" ? "blocked" : "waiting_on_human", waitingKind: w.kind, waitingReason: `${name}: ${w.reason}`.slice(0, 600) };
  }
  const running = order.map((id) => ({ s: stepById(wf, id)!, n: nodes[id] })).filter((x) => x.n?.status === "running");
  const active = running.filter((x) => !x.n!.retry?.at && !limitedNode(x.n!));
  if (active.some((x) => agentWork(x.s) && !isResolving(x.n!.phase))) return { status: "agent", waitingKind: null, waitingReason: null };
  if (active.some((x) => x.s.type === "check" || x.n!.phase === "pushing" || x.n!.phase === "merging" || isResolving(x.n!.phase))) return { status: "cos", waitingKind: null, waitingReason: null };
  if (active.some((x) => x.n!.phase === "ci")) return { status: "ci", waitingKind: null, waitingReason: null };
  if (active.some((x) => x.n!.phase === "ready")) return { status: "ready", waitingKind: null, waitingReason: null };
  if (running.length) return { status: "retrying", waitingKind: null, waitingReason: null };
  return { status: "queued", waitingKind: null, waitingReason: null };
}

export type Actor = "agent" | "cos" | "human" | "system" | "none";

/** Who holds the ball right now, for the dashboard. */
export function actorOf(item: Pick<WorkItem, "status">): Actor {
  switch (item.status) {
    case "agent":
      return "agent";
    case "cos":
    case "ci":
      return "cos";
    case "waiting_on_human":
    case "blocked":
    case "ready":
      return "human";
    case "retrying":
    case "queued":
      return "system";
    default:
      return "none";
  }
}

/** Map an item to the roster's coarse, human-facing status. */
export function rosterStatus(item: Pick<WorkItem, "status">): "queued" | "running" | "waiting on human" | "blocked" | "done" | "failed" {
  switch (item.status) {
    case "queued":
      return "queued";
    case "waiting_on_human":
      return "waiting on human";
    case "blocked":
      return "blocked";
    case "done":
      return "done";
    case "failed":
      return "failed";
    default:
      return "running";
  }
}
