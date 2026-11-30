import { useRef } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { UrlLink, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { STATUS, StatusPill, compact, duration, relative, toneColor, usePalette } from "@/components/cos/viz";
import type { Tone } from "@/components/cos/viz";
import { stageColor, stageOf } from "@/components/cos/stages";
import { OUTCOME_META } from "../../src/outcome";
import { TaskActionsMenu, taskTitle, type Confirmable, type ItemAction, type MenuTask } from "@/components/cos/taskActions";
import { StepFlow, StepProgress } from "@/components/cos/stepFlow";
import { StateMark } from "./taskVisuals";
import { usageNote, type ActivityTask } from "./dashboardModel";
import { PrStatePill } from "@/components/cos/prState";
import { CARD_ACTION_ICON, CARD_ICON, DETAIL_ICON, STALLED_ICON, WAITING_LABEL } from "@/components/cos/dashboardIcons";
import { CARD_ATTRIBUTE, ENTRY_ATTRIBUTE } from "@/components/cos/rovingCards";
import type { RosterEntry } from "./dashboardShared";
import type { SheetMode } from "./workflowSheet";

// ---------- status helpers ----------

/** "acme/app" → "app". */
function repoName(repo: string): string {
  return repo.split("/")[1] ?? repo;
}

function entryTone(e: RosterEntry): { tone: Tone; label: string; icon: string } {
  // A finished task reads by how it ended, never by whether an old error is still stored.
  if (e.outcome) return OUTCOME_META[e.outcome];
  if (e.detail === "done") return { tone: "good", label: "Done", icon: DETAIL_ICON.done };
  if (e.detail === "failed") return { tone: "neutral", label: "Failed", icon: DETAIL_ICON.failed };
  if (e.detail === "blocked") return { tone: "warning", label: "Stalled", icon: DETAIL_ICON.blocked };
  if (e.detail === "waiting_on_human") {
    const w = WAITING_LABEL[e.waitingKind ?? "question"] ?? WAITING_LABEL.question!;
    return { tone: e.waitingKind === "cos_error" ? "serious" : "warning", ...w };
  }
  if (e.detail === "retrying") return { tone: "serious", label: `${e.current[0] ?? "Step"} · retrying`, icon: DETAIL_ICON.retrying };
  if (e.detail === "agent" && e.current.length) return { tone: "info", label: e.current.join(" + "), icon: DETAIL_ICON.agent };
  if (e.detail === "ready") return { tone: "good", label: "Ready to merge", icon: DETAIL_ICON.ready };
  if (e.detail === "ci") return { tone: "info", label: "CI running", icon: DETAIL_ICON.ci };
  const stage = stageOf(e);
  if (!stage) return { tone: "neutral", label: e.detail, icon: DETAIL_ICON.unknown };
  return { tone: stage.tone ?? "info", label: stage.label, icon: stage.icon };
}

export function StagePill({ entry }: { entry: RosterEntry }) {
  const palette = usePalette();
  const t = entryTone(entry);
  const stage = stageOf(entry);
  const color = stage && !stage.tone && t.tone === "info" ? stageColor(stage, palette) : toneColor(t.tone, palette);
  const live = entry.actor === "agent" || entry.actor === "cos";
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-background px-2 py-0.5 text-xs font-medium text-foreground">
      <span className="relative inline-flex">
        {live ? <span aria-hidden className="absolute inset-0 animate-ping rounded-full opacity-40" style={{ background: color }} /> : null}
        <Icon name={t.icon} fallback="Circle" className="relative size-3.5" style={{ color }} aria-hidden />
      </span>
      {t.label}
    </span>
  );
}

/** Preserve useful progress detail without repeating the stage's generic working label. */
function ActivityLine({ entry }: { entry: RosterEntry }) {
  const generic = entry.current.map((name) => `${name}: agent working`).join(" · ");
  if (!entry.activity || entry.activity === generic || entry.activity === "Working" || entry.activity === entry.waitingReason) return null;
  return <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">{entry.activity}</p>;
}

// ---------- agent card ----------

/** An active card counts the task's age. */
function cardTimer(entry: RosterEntry, now: number): { text: string; label: string; title: string } {
  const age = duration((now - Date.parse(entry.startedAt)) / 60_000);
  return { text: age, label: `Task age ${age}`, title: `Task started ${new Date(entry.startedAt).toLocaleString()}` };
}

/** Whether a click on a card should open its question: not on a control, a menu or a dialog, and not the end of a text selection. */
function opensQuestion(event: ReactMouseEvent<HTMLElement>): boolean {
  const target = event.target;
  if (!(target instanceof Element) || !event.currentTarget.contains(target)) return false;
  if (target.closest("a, button, summary, input, textarea, select, label, [role^='menu'], [role='dialog'], [role='alertdialog']")) return false;
  const selection = window.getSelection();
  return !selection || selection.isCollapsed || !event.currentTarget.contains(selection.anchorNode);
}

/** `tabbable`: this card's controls are in the tab order. Only the current card in the task group is. Active tasks only: finished ones are rows in the Finished section. */
export function AgentCard({ entry, busy, tabbable, onAction, onAsk, onAnswer, onWorkflow, onShowActivity, now }: { entry: RosterEntry; busy: boolean; tabbable: boolean; onAction: (id: string, action: ItemAction) => void; onAsk: (task: MenuTask, kind: Confirmable, trigger: HTMLButtonElement) => void; onAnswer: (id: string, opener: HTMLElement) => void; onWorkflow: (id: string, opener: HTMLElement, mode?: SheetMode) => void; onShowActivity?: (task: ActivityTask) => void; now: number }) {
  const navigate = useBbNavigate();
  const title = taskTitle(entry);
  const usage = entry.usage;
  const needsHuman = entry.status === "waiting on human" || entry.status === "blocked";
  const visual = entryTone(entry);
  const tabIndex = tabbable ? undefined : -1;
  const timer = cardTimer(entry, now);
  const answerable = Boolean((entry.waitingReason || entry.status === "waiting on human") && entry.threadId);
  const answerRef = useRef<HTMLButtonElement>(null);
  return (
    <article
      {...{ [CARD_ATTRIBUTE]: entry.id }}
      // A card waiting on you opens its question from anywhere on it. Keyboard and screen readers use the
      // question button inside; clicks on the card's own controls (and menus portalled out of it) do their own thing.
      onClick={answerable ? (event) => { if (answerRef.current && opensQuestion(event)) onAnswer(entry.id, answerRef.current); } : undefined}
      className={cn("flex min-w-0 flex-col gap-2 rounded-lg border bg-card p-3", entry.stalled || needsHuman ? "border-[color:var(--cos-attn)]" : "border-border", answerable && "group/card cursor-pointer")}
      style={{ ["--cos-attn" as string]: entry.stalled ? STATUS.serious : STATUS.warning }}
    >
      <header className="flex items-start gap-2">
        <StateMark icon={entry.stalled ? STALLED_ICON : visual.icon} tone={entry.stalled ? "serious" : visual.tone} />
        <div className="min-w-0">
          <h3 className="text-sm font-semibold leading-snug text-foreground [overflow-wrap:anywhere]">{title}</h3>
          <p className="mt-0.5 flex items-start gap-1.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
            <Icon name="FolderGit2" className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <span title={entry.repo}>
              {entry.issueUrl ? (
                // The sr-only word tells this link apart from the PR chip: "app issue #12".
                <UrlLink href={entry.issueUrl} tabIndex={tabIndex}>{repoName(entry.repo)}<span className="sr-only"> issue</span> #{entry.issueNumber}</UrlLink>
              ) : (
                repoName(entry.repo)
              )}
            </span>
          </p>
        </div>
      </header>
      <div className="flex items-start justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <StagePill entry={entry} />
          {entry.stalled ? <StatusPill tone="serious" label="Stalled" icon={STALLED_ICON} /> : null}
        </div>
        <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground tabular-nums" title={timer.title} aria-label={timer.label}>
          <Icon name={CARD_ICON.age} fallback="Clock" className="size-3.5 shrink-0" aria-hidden />
          {timer.text}
        </span>
      </div>
      <ActivityLine entry={entry} />
      {entry.steps.length ? <details className="group text-xs">
        <summary {...{ [ENTRY_ATTRIBUTE]: "" }} tabIndex={tabIndex} className="flex cursor-pointer list-none items-center gap-2 rounded py-0.5 pointer-coarse:py-2 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
          <Icon name="ChevronRight" fallback="Circle" className="size-3.5 shrink-0 transition-transform group-open:rotate-90" aria-hidden />
          {/* The sr-only text keeps the accessible name spaced: "Workflow progress: 3/6 steps complete". */}
          <span className="shrink-0">Workflow<span className="sr-only"> progress: </span></span>
          <StepProgress steps={entry.steps} />
          <span className="shrink-0 tabular-nums">
            {entry.steps.filter((step) => step.status === "done").length}/{entry.steps.length}
            <span className="sr-only"> steps complete</span>
          </span>
        </summary>
        <div className="pt-2 pb-1"><StepFlow entry={entry} /></div>
      </details> : null}
      {answerable ? (
        <button
          ref={answerRef}
          type="button"
          tabIndex={tabIndex}
          onClick={(event) => onAnswer(entry.id, event.currentTarget)}
          className="group flex items-start gap-1.5 rounded-md bg-muted px-2 py-1.5 text-left text-sm text-foreground transition-colors hover:bg-state-hover group-hover/card:bg-state-hover focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
          aria-label={entry.waitingKind === "approval" ? "Open the report to approve it" : "Open the question to answer it"}
        >
          <Icon name="MessageCircleQuestion" fallback="MessageSquare" className="mt-0.5 size-3.5 shrink-0" style={{ color: STATUS.warning }} aria-hidden />
          <span className="min-w-0 flex-1">
            <span className="line-clamp-3" title={entry.waitingReason ?? undefined}>{entry.waitingReason ?? "Waiting on you"}</span>
            <span className="mt-1 inline-flex items-center gap-1 font-medium text-muted-foreground group-hover:text-foreground">
              {entry.waitingKind === "approval" ? "Review & approve" : entry.waitingKind === "escalation" || entry.waitingKind === "no_report" || entry.waitingKind === "stalled" ? "Decide" : entry.waitingKind === "cos_error" ? "Details" : "Answer here"} <Icon name="ChevronRight" fallback="Circle" className="size-3" aria-hidden />
            </span>
          </span>
        </button>
      ) : null}
      {entry.lastError && entry.detail !== "retrying" && entry.detail !== "ready" && entry.waitingKind !== "cos_error" ? (
        <p className="flex items-start gap-1.5 text-sm text-foreground">
          <Icon name={CARD_ICON.error} fallback="Circle" className="mt-0.5 size-3.5 shrink-0" style={{ color: STATUS.serious }} aria-hidden />
          <span className="line-clamp-2">{entry.lastError}</span>
        </p>
      ) : null}
      <dl className="mt-auto flex flex-wrap gap-x-3 gap-y-1 text-xs [&>div]:flex [&>div]:items-center [&>div]:gap-1.5">
        <div className="min-w-0">
          <dt className="flex items-center gap-1.5 text-muted-foreground"><Icon name={CARD_ICON.lastActivity} className="size-3.5" aria-hidden />Last activity</dt>
          <dd className="font-medium text-foreground">{relative(entry.lastActivityAt ?? entry.startedAt, now)}</dd>
        </div>
        {/* Usage covers every agent thread of the task (planner, reviewers, replaced builders), and says so. */}
        {usage && (!usage.counted || usage.totalTokens != null) ? <div title={usageNote(usage)}>
          <dt className="flex items-center gap-1.5 text-muted-foreground"><Icon name={CARD_ICON.tokens} className="size-3.5" aria-hidden />Tokens so far · all threads</dt>
          <dd className="font-medium text-foreground tabular-nums">{usage.totalTokens != null ? compact(usage.totalTokens) : "counting…"}</dd>
        </div> : null}
        {usage?.cost != null ? <div title={usageNote(usage)}>
          <dt className="flex items-center gap-1.5 text-muted-foreground"><Icon name={CARD_ICON.cost} className="size-3.5" aria-hidden />Cost</dt>
          <dd className="font-medium text-foreground tabular-nums">{usage.cost.amount.toFixed(2)} {usage.cost.currency}</dd>
        </div> : null}
        {entry.fixAttempts > 0 ? <div>
          <dt className="flex items-center gap-1.5 text-muted-foreground"><Icon name={CARD_ICON.fixCycles} className="size-3.5" aria-hidden />Fix cycles</dt>
          <dd className="font-medium text-foreground tabular-nums">{entry.fixAttempts}</dd>
        </div> : null}
      </dl>
      {/* More actions sits outside the wrapping group, so it stays at the end of the first row instead of wrapping onto a line of its own. */}
      <div className="flex items-start gap-1.5 border-t border-border pt-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          {entry.threadId ? (
            <Button size="sm" className="h-7 px-2 pointer-coarse:h-10" tabIndex={tabIndex} onClick={() => navigate.toThread(entry.threadId!)}>
              <Icon name={CARD_ACTION_ICON.openThread} fallback="Circle" aria-hidden /> Open thread
            </Button>
          ) : null}
          {/* Without a Workflow progress row, the arrow keys land here rather than on the issue link, which leaves the plugin. */}
          <Button {...(entry.steps.length ? {} : { [ENTRY_ATTRIBUTE]: "" })} size="sm" variant="outline" className="h-7 px-2 pointer-coarse:h-10" tabIndex={tabIndex} onClick={(event) => onWorkflow(entry.id, event.currentTarget)}>
            <Icon name={CARD_ACTION_ICON.workflow} fallback="Workflow" aria-hidden /> Workflow
          </Button>
          {entry.prUrl ? (
            <UrlLink href={entry.prUrl} tabIndex={tabIndex} className="inline-flex h-7 items-center gap-1 rounded-md border border-input px-2 text-sm font-medium focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring pointer-coarse:h-10">
              <Icon name="GitPullRequest" fallback="Circle" className="size-3.5" aria-hidden />
              PR #{entry.prNumber}
            </UrlLink>
          ) : null}
          {entry.prUrl && entry.pr ? <PrStatePill pr={entry.pr} compact /> : null}
          {entry.waitingKind === "approval" ? (
            <Button size="sm" className="h-7 px-2 pointer-coarse:h-10" tabIndex={tabIndex} disabled={busy} onClick={() => onAction(entry.id, "approve")}>
              <Icon name="Check" fallback="Circle" aria-hidden /> Approve
            </Button>
          ) : needsHuman && entry.waitingKind !== "question" ? (
            <Button size="sm" className="h-7 px-2 pointer-coarse:h-10" tabIndex={tabIndex} disabled={busy} onClick={() => onAction(entry.id, "retry")}>
              <Icon name={entry.waitingKind === "cos_error" ? "RotateCcw" : "Play"} fallback="Circle" aria-hidden /> {entry.waitingKind === "cos_error" ? "Retry step" : "Resume"}
            </Button>
          ) : null}
        </div>
        <TaskActionsMenu task={entry} busy={busy} tabIndex={tabIndex} onAction={onAction} onAsk={onAsk} onRerun={(id, trigger) => onWorkflow(id, trigger, "list")} onShowActivity={onShowActivity} />
      </div>
    </article>
  );
}
