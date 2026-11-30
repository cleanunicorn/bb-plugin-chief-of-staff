// How a finished task ended, derived when the roster is read. Nothing here is
// stored: the signals are the item's status, step states and PR fields (which
// survive retention), with the newest manual log row as a tiebreaker (it can
// be pruned, so every fallback reads true without it). Pure; the dashboard
// imports the labels and icons too.
import type { WorkItem } from "./state";
import { finalSteps } from "./workflow";

/** Why a task failed when its pull request was closed without merging (set by the engine on pr_closed). */
export const PR_CLOSED_ERROR = "PR closed without merge";

/** lastError of a task closed by hand: tells it apart from a thread failure or a shipped task. */
export const MARKED_DONE = "Marked done";
export const MARKED_FAILED = "Marked failed";

/** lastError of a task an agent found already done on the default branch, and Chief of Staff verified. */
export const ALREADY_RESOLVED = "Already resolved";

export const OUTCOMES = ["merged", "pr_opened", "completed", "already_resolved", "marked_done", "failed", "marked_failed", "pr_closed"] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** A roster entry whose task has ended (done or failed). Work items use `!isActiveStatus(status)` instead. */
export const isFinished = (entry: { detail: string }): boolean => entry.detail === "done" || entry.detail === "failed";

/** Outcomes that did not deliver: their cards show why the task ended. */
export const FAILED_OUTCOMES: readonly Outcome[] = ["failed", "marked_failed", "pr_closed"];

/**
 * Why a task ended, for one that did not deliver: its stored error. A delivered task's stale error is not a reason,
 * and MARKED_FAILED only repeats the outcome label. The task card and the "since you were here" header (#110) share it.
 */
export function endReason(outcome: Outcome | null, lastError: string | null): string | null {
  return outcome && FAILED_OUTCOMES.includes(outcome) && lastError !== MARKED_FAILED ? lastError : null;
}

/** Label, icon and tone per outcome. Text and icon differ for every outcome, so none is told apart by colour alone. */
export const OUTCOME_META: Record<Outcome, { label: string; icon: string; tone: "good" | "neutral" }> = {
  merged: { label: "Merged", icon: "GitMerge", tone: "good" },
  pr_opened: { label: "PR opened", icon: "GitPullRequest", tone: "good" },
  completed: { label: "Completed", icon: "CircleCheck", tone: "good" },
  already_resolved: { label: "Already resolved", icon: "SecurityCheck", tone: "good" },
  marked_done: { label: "Marked done", icon: "UserCheck", tone: "neutral" },
  failed: { label: "Failed", icon: "CircleX", tone: "neutral" },
  marked_failed: { label: "Marked failed", icon: "UserX", tone: "neutral" },
  pr_closed: { label: "PR closed", icon: "GitPullRequestClosed", tone: "neutral" },
};

/** The newest manual action logged for an item ("marked done", "marked failed"). */
export type ManualMarker = { message: string; at: string };

/** `mark_*` logs its row, then sets finishedAt in the same call: the row lands just before the finish. */
const MARKER_WINDOW_MS = 60_000;

function markerFor(item: Pick<WorkItem, "finishedAt">, manual: ManualMarker | null): string | null {
  if (!manual || !item.finishedAt) return null;
  const gap = Date.parse(item.finishedAt) - Date.parse(manual.at);
  // A marker from before the task was reopened does not explain a later finish.
  return gap >= 0 && gap <= MARKER_WINDOW_MS ? manual.message : null;
}

export function finishedOutcome(item: Pick<WorkItem, "status" | "lastError" | "prNumber" | "finishedAt" | "workflow" | "nodes">, manual: ManualMarker | null): Outcome | null {
  const marked = markerFor(item, manual);
  if (item.status === "done") {
    // Before every other test: the engine leaves never-run steps pending, which would read as marked done.
    if (item.lastError === ALREADY_RESOLVED) return "already_resolved";
    // The engine writes MARKED_DONE on a close; the log row is the fallback for rows closed before it did.
    if (item.lastError === MARKED_DONE || marked === "marked done") return "marked_done";
    // The engine finishes only when every final step is done; mark_done is the
    // only other writer of "done". Legacy rows without step state are skipped.
    if (Object.keys(item.nodes).length && finalSteps(item.workflow).some((id) => item.nodes[id]?.status !== "done")) return "marked_done";
    // A merge step completes on pr_merged; approved past a refusal it has no PR.
    if (item.prNumber && item.workflow.steps.some((s) => s.type === "ship" && s.action === "merge" && item.nodes[s.id]?.status === "done")) return "merged";
    // Known limit: a PR-action workflow finishes when the PR opens, and a merge
    // seen later leaves no durable trace (complete() clears the phase), so it
    // reads "PR opened". Live PR state is #114's.
    if (item.prNumber) return "pr_opened";
    return "completed";
  }
  if (item.status === "failed") {
    if (item.lastError === PR_CLOSED_ERROR) return "pr_closed";
    if (item.lastError === MARKED_FAILED || marked === "marked failed") return "marked_failed";
    // Every engine failure (a dead builder thread, a closed PR) sets lastError.
    if (item.lastError === null) return "marked_failed";
    return "failed";
  }
  return null;
}

/**
 * How a finished task ended, split for display: a headline, and why when it did not deliver. A delivered task's stale
 * error is not a reason; MARKED_FAILED only repeats the label; any other error on a task failed by hand is only the
 * last one seen, not the cause; and the engine's pr_closed reason, which already says the label ("PR closed without merge"), is the headline.
 */
export function endSummary(outcome: Outcome, lastError: string | null): { headline: string; reason: { lead: "Why it ended" | "Last error"; text: string } | null } {
  const label = OUTCOME_META[outcome].label;
  if (!FAILED_OUTCOMES.includes(outcome) || !lastError) return { headline: label, reason: null };
  if (outcome === "marked_failed") return { headline: label, reason: lastError === MARKED_FAILED ? null : { lead: "Last error", text: lastError } };
  // Only the engine's own pr_closed reason: any other error that happens to start with the label keeps it ("Failed: Failed to push").
  if (outcome === "pr_closed" && lastError === PR_CLOSED_ERROR) return { headline: lastError, reason: null };
  return { headline: label, reason: { lead: "Why it ended", text: lastError } };
}

/** How a finished task ended, on one line, with why when it did not deliver ("Failed: thread archived"). */
export function describeOutcome(outcome: Outcome, lastError: string | null): string {
  const { headline, reason } = endSummary(outcome, lastError);
  if (!reason) return headline;
  return reason.lead === "Last error" ? `${headline} (last error: ${reason.text})` : `${headline}: ${reason.text}`;
}
