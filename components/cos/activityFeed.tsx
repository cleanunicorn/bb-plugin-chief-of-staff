import { useCallback, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { experimental_useRpcQuery, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { rpcContract } from "../../rpcContract";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { Panel, relative, toneColor, usePalette } from "@/components/cos/viz";
import type { Tone } from "@/components/cos/viz";
import { useSheetFocus } from "@/components/cos/sheet";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { recentTasks, splitThreadIds, taskLabel, type ActivityTask } from "./dashboardModel";
import { PANEL_ICON } from "@/components/cos/dashboardIcons";
import { useLiveRefresh } from "@/hooks/useLiveRefresh";
import { LoadingRegion, Skeleton } from "@/components/cos/skeleton";
import { useNow, ErrorLine } from "./dashboardShared";
import { WorkflowSheet } from "./workflowSheet";

type Contract = typeof rpcContract;

// ---------- activity feed ----------

const LEVEL: Record<string, { tone: Tone; icon: string; label: string }> = {
  info: { tone: "info", icon: "Info", label: "Info" },
  warn: { tone: "warning", icon: "TriangleAlert", label: "Warning" },
  error: { tone: "critical", icon: "CircleX", label: "Error" },
};

const MOBILE_ACTIVITY_ROWS = 12;

/** Activity text as written, with each thread id a link to its thread. */
function ThreadLinkedText({ text, onThread }: { text: string; onThread: (id: string) => void }) {
  return (
    <>
      {splitThreadIds(text).map((part, i) =>
        typeof part === "string" ? (
          part
        ) : (
          <button
            key={i}
            type="button"
            className="rounded underline decoration-muted-foreground/50 underline-offset-2 hover:decoration-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            aria-label={`Open thread ${part.thread}`}
            onClick={() => onThread(part.thread)}
          >
            {part.thread}
          </button>
        ),
      )}
    </>
  );
}

/**
 * The latest activity, newest first. It can be narrowed to one task: pass `task` and `onTaskChange` to hold that
 * choice outside (a card's "Show activity" sets it), or leave them out and the feed keeps it itself.
 */
export function ActivityFeed({ task: taskProp, onTaskChange, headingRef }: { task?: ActivityTask | null; onTaskChange?: (task: ActivityTask | null) => void; headingRef?: RefObject<HTMLHeadingElement | null> } = {}) {
  const palette = usePalette();
  const navigate = useBbNavigate();
  const toThread = useCallback((id: string) => navigate.toThread(id), [navigate]);
  const now = useNow();
  const [onlyProblems, setOnlyProblems] = useState(false);
  const [ownTask, setOwnTask] = useState<ActivityTask | null>(null);
  const task = onTaskChange ? (taskProp ?? null) : ownTask;
  const setTask = onTaskChange ?? setOwnTask;
  const taskTrigger = useRef<HTMLButtonElement>(null);
  // Set by the clear button: once the feed has re-rendered, focus the Task menu, or the heading when it is gone.
  const focusAfterClear = useRef(false);
  // Phones get no nested scroll box: show the latest rows and expand in place.
  const [showAll, setShowAll] = useState(false);
  // A cursor belongs to the task filter it was read under: choosing or clearing a task (here or from a card)
  // returns to that filter's newest page in the same render, so no request goes out with another filter's cursor.
  const taskId = task?.id ?? null;
  const [cursor, setCursor] = useState<{ taskId: string | null; before: number } | null>(null);
  const before = cursor && cursor.taskId === taskId ? cursor.before : undefined;
  const setBefore = (next: number | undefined) => setCursor(next === undefined ? null : { taskId, before: next });
  // A task's own rows come from the server, so its older rows are not lost behind the latest 60 of every task.
  const log = experimental_useRpcQuery<Contract, "cos_log">({ contract: rpcContract, method: "cos_log", input: { limit: 60, onlyProblems, ...(before === undefined ? {} : { before }), ...(task ? { workItemId: task.id } : {}) } });
  useEffect(() => setShowAll(false), [taskId]);
  useLiveRefresh(log.refetch);
  // With one repository its name on every row says nothing; rows of any other (removed) repository keep theirs.
  // Unknown or failed: keep every name (the tab beside the feed shows the error, and refreshes this query).
  const overview = experimental_useRpcQuery<Contract, "cos_overview">({ contract: rpcContract, method: "cos_overview", input: null });
  const onlyRepo = overview.data?.repos.length === 1 ? overview.data.repos[0]!.key : null;
  // The tasks to offer: every task seen while the feed is open, so the list survives narrowing.
  const [seen, setSeen] = useState<ActivityTask[]>([]);
  useEffect(() => {
    if (!log.data) return;
    setSeen((before) => {
      const next = recentTasks(log.data!.entries, before);
      return next.length === before.length && next.every((t, i) => t.id === before[i]!.id && t.label === before[i]!.label) ? before : next;
    });
  }, [log.data]);
  const taskOptions = task && !seen.some((t) => t.id === task.id) ? [task, ...seen] : seen;
  // The feed opens a task's workflow itself: it sits beside the tabs, not inside the Pipeline tab.
  const [viewing, setViewing] = useState<string | null>(null);
  const sheetFocus = useSheetFocus<HTMLHeadingElement>();
  const heading = useCallback(
    (element: HTMLHeadingElement | null) => {
      sheetFocus.fallback.current = element;
      if (headingRef) headingRef.current = element;
    },
    [sheetFocus.fallback, headingRef],
  );
  useEffect(() => {
    if (task || !focusAfterClear.current) return;
    focusAfterClear.current = false;
    (taskTrigger.current?.isConnected ? taskTrigger.current : sheetFocus.fallback.current)?.focus();
  }, [task, sheetFocus.fallback]);
  const entries = log.data?.entries ?? [];
  return (
    <Panel
      title="Activity"
      icon={PANEL_ICON.activity}
      headingRef={heading}
      dim={log.isFetching && !log.isLoading}
      actions={
        <>
          {taskOptions.length ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button ref={taskTrigger} size="sm" variant="ghost" className="max-w-full">
                  <Icon name="ListFilter" fallback="Filter" aria-hidden />
                  {task ? (
                    <span className="flex min-w-0">
                      Task:&nbsp;<span className="max-w-[12rem] truncate" title={task.label}>{task.label}</span>
                    </span>
                  ) : (
                    "Task"
                  )}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="max-w-[min(24rem,90vw)]">
                {taskOptions.map((t) => (
                  <DropdownMenuItem key={t.id} onSelect={() => setTask(t)}>
                    <span className="truncate" title={t.label}>{t.label}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          {task ? (
            <Button
              size="sm"
              variant="ghost"
              className="w-8 p-0"
              aria-label="Show all activity"
              onClick={() => {
                focusAfterClear.current = true;
                setTask(null);
              }}
            >
              <Icon name="X" fallback="Circle" aria-hidden />
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" aria-pressed={onlyProblems} onClick={() => { setOnlyProblems((v) => !v); setBefore(undefined); setShowAll(false); }}>
            <Icon name="TriangleAlert" fallback="Circle" aria-hidden /> Problems only
          </Button>
        </>
      }
    >
      <ErrorLine error={log.error} />
      {log.isLoading && !log.data ? (
        <LoadingRegion label="Loading activity…" className="flex flex-col gap-2.5">
          {["w-4/5", "w-3/5", "w-2/3"].map((w) => <Skeleton key={w} className={cn("h-3.5", w)} />)}
        </LoadingRegion>
      ) : null}
      {log.data && !entries.length ? <p className="text-sm text-muted-foreground">{before !== undefined ? "No older activity remains within retention." : onlyProblems ? "No warnings or errors within retention." : task ? "No activity for this task." : "No activity yet."}</p> : null}
      {entries.length > 0 ? <p className="mb-2 text-xs text-muted-foreground">
        {entries.length} entries · {new Date(entries.at(-1)!.at).toLocaleString()} – {new Date(entries[0]!.at).toLocaleString()}
      </p> : null}
      <ol className="sm:max-h-80 sm:overflow-auto">
        {entries.map((e, i) => {
          const l = LEVEL[e.level] ?? LEVEL.info!;
          const rowTask = taskLabel(e);
          return (
            <li key={e.id} className={cn("flex-wrap items-start gap-x-2.5 gap-y-0.5 py-1.5 text-xs sm:flex-nowrap", !showAll && i >= MOBILE_ACTIVITY_ROWS ? "hidden sm:flex" : "flex")}>
              <Icon name={l.icon} fallback="Circle" className="mt-0.5 size-3.5 shrink-0" style={{ color: toneColor(l.tone, palette) }} aria-label={l.label} />
              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">{e.kind}</span>
              <time className="ml-auto shrink-0 text-muted-foreground tabular-nums sm:order-last sm:ml-0" dateTime={e.at} title={new Date(e.at).toLocaleString()}>
                {relative(e.at, now)}
              </time>
              <span className="min-w-0 basis-full pl-6 text-foreground [overflow-wrap:anywhere] sm:flex-1 sm:basis-0 sm:pl-0">
                {e.repo && e.repo !== onlyRepo ? <span className="font-medium">{e.repo.split("/")[1] ?? e.repo} </span> : null}
                {rowTask && e.workItemId ? (
                  <>
                    <button
                      type="button"
                      className="inline-block max-w-[16rem] truncate rounded align-bottom font-medium text-foreground underline decoration-muted-foreground/50 underline-offset-2 hover:decoration-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      title={rowTask}
                      aria-label={`Open task ${rowTask}`}
                      onClick={(event) => {
                        sheetFocus.remember(event.currentTarget);
                        setViewing(e.workItemId);
                      }}
                    >
                      {rowTask}
                    </button>{" "}
                  </>
                ) : null}
                <ThreadLinkedText text={e.message} onThread={toThread} />
                <span className="text-muted-foreground"> · <ThreadLinkedText text={e.actor} onThread={toThread} /></span>
              </span>
            </li>
          );
        })}
      </ol>
      <div className="mt-2 flex gap-2">
        {before !== undefined ? <Button size="sm" variant="ghost" onClick={() => { setBefore(undefined); setShowAll(false); }}>Back to newest</Button> : null}
        {log.data?.nextCursor != null ? <Button size="sm" variant="ghost" disabled={log.isFetching} onClick={() => { setBefore(log.data!.nextCursor!); setShowAll(false); }}>Show older</Button> : null}
        {log.data && log.data.nextCursor === null && entries.length > 0 ? <span className="text-xs text-muted-foreground">End of retained activity</span> : null}
      </div>
      {!showAll && entries.length > MOBILE_ACTIVITY_ROWS ? (
        <Button size="sm" variant="ghost" className="mt-1 w-full sm:hidden" onClick={() => setShowAll(true)}>
          Show {entries.length - MOBILE_ACTIVITY_ROWS} more
        </Button>
      ) : null}
      {viewing ? <WorkflowSheet id={viewing} onClose={() => setViewing(null)} onChanged={() => void log.refetch()} restoreFocus={sheetFocus.restore} /> : null}
    </Panel>
  );
}
