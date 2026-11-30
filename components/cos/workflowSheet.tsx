import { useEffect, useMemo, useRef, useState } from "react";
import { experimental_useRpcQuery, useRpc } from "@get-bb/plugin-sdk/app";
import { rpcContract } from "../../rpcContract";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { STEP_TYPE_META, ShrinkGlyph, WorkflowCanvas, liveTone, type LiveStatus } from "@/components/cos/workflowCanvas";
import { descendants, topoOrder, type Workflow } from "../../src/workflow";
import { edgeCounts, loopBacks, taskEnd, type TaskUsage } from "@/components/cos/runModel";
import { StepPanel, TaskOverview, TaskSummary } from "@/components/cos/taskRunView";
import { Sheet } from "@/components/cos/sheet";
import { DialogClose, DialogTitle } from "@/components/ui/dialog";
import { ConfirmDialog, useFocusWhenEnabled } from "@/components/ui/confirm-dialog";
import { useMediaQuery } from "@/components/ui/hooks/use-media-query";
import { useLiveRefresh } from "@/hooks/useLiveRefresh";
import { useNow, errorText, ErrorLine } from "./dashboardShared";

type Contract = typeof rpcContract;

/**
 * What "Run again from here" resets: the step and every step reachable after it (the server's rerun does the same).
 * On a finished task the rerun also reopens it: the server clears its status, error and finish time.
 */
function rerunEffect(wf: Workflow, stepId: string, name: string, finished: boolean): string {
  const after = descendants(wf, stepId).size - 1;
  const resets = after <= 0 ? `This resets ${name} and runs it again.` : `This resets ${name} and the ${after === 1 ? "step" : `${after} steps`} after it, then runs ${name} again.`;
  return finished ? `${resets} This reopens the finished task, and agents start working on it again.` : resets;
}

/**
 * Phone landscape and other short, wide viewports. The workflow sheet then puts the canvas beside the details
 * and drops the canvas's 16rem floor, which would otherwise push it past the dialog's bottom edge (#98).
 * Narrow windows keep the stacked layout: side by side, neither half would be usable.
 */
export const SHORT_VIEWPORT_QUERY = "(max-height: 32rem) and (min-width: 40rem)";

/**
 * Portrait phones: narrower than Tailwind's `sm`. The exact complement of SHORT_VIEWPORT_QUERY's width condition,
 * so the two never match together. The workflow sheet then gives the task line its own row, shows the view switch
 * as icons, and scrolls the canvas and the overview as one column instead of squeezing the overview into a box (#118).
 */
export const PHONE_VIEWPORT_QUERY = "not all and (min-width: 40rem)";
export type SheetMode = "canvas" | "list";

/**
 * The task's usage over all its agent threads: a finished task's stored count
 * comes with the run view; an active task's is read once, when the sheet
 * opens (each read makes usage calls per thread), not on every refresh.
 */
function useTaskUsage(id: string, task: { status: string; usage?: TaskUsage | null } | undefined): TaskUsage | null {
  const rpc = useRpc<Contract>();
  // Read through a ref: the effect runs when the task opens or becomes active, not when the client object changes.
  const client = useRef(rpc);
  useEffect(() => { client.current = rpc; });
  const [live, setLive] = useState<TaskUsage | null>(null);
  const active = Boolean(task) && task!.status !== "done" && task!.status !== "failed";
  useEffect(() => {
    // Another task's figure must not stand in for this one's while it loads.
    setLive(null);
    if (!active) return;
    let current = true;
    client.current.call("cos_item_usage", { id }).then((r) => { if (current) setLive(r.usage); }, () => {});
    return () => { current = false; };
  }, [active, id]);
  return task?.usage ?? (active ? live : null);
}

/**
 * One task's run: the workflow coloured live (canvas or list), the task's details, loop-backs and history, and per step what it received and produced, with "run again from here".
 * A finished task's sheet reads as a record. `finishedHint`: the opener's view of whether the task has finished, used until the sheet's own data loads.
 * Without one (the Activity feed does not know) the sheet says nothing about the task's state until then.
 */
export function WorkflowSheet({ id, initialMode = "canvas", finishedHint, onClose, onChanged, restoreFocus }: { id: string; initialMode?: SheetMode; finishedHint?: boolean; onClose: () => void; onChanged: () => void; restoreFocus: () => void }) {
  const rpc = useRpc<Contract>();
  const view = experimental_useRpcQuery<Contract, "cos_item_workflow">({ contract: rpcContract, method: "cos_item_workflow", input: { id } });
  useLiveRefresh(async () => void (await view.refetch()));
  const usage = useTaskUsage(id, view.data?.task);
  const [selected, setSelected] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [mode, setMode] = useState<SheetMode>(initialMode);
  const [busy, setBusy] = useState(false);
  // Whether the task had finished is kept from when the question opened, so its text holds while it animates closed after the rerun reopens the task.
  const [confirmRerun, setConfirmRerun] = useState<{ open: boolean; finished: boolean }>({ open: false, finished: false });
  const rerunButton = useRef<HTMLButtonElement>(null);
  const focusRerun = useFocusWhenEnabled(rerunButton, busy);
  const [error, setError] = useState<string | null>(null);
  // One class set or the other, never both: `md:` and a height query both match at 844×390.
  const short = useMediaQuery(SHORT_VIEWPORT_QUERY);
  const phone = useMediaQuery(PHONE_VIEWPORT_QUERY) && !short;
  // Full screen keeps the fill layout on a phone too: only the header (and the footer hint) differ there.
  const phoneColumn = phone && !expanded;
  const column = useRef<HTMLDivElement>(null);
  const aside = useRef<HTMLElement>(null);
  const data = view.data;
  // undefined: not known yet.
  const finished = data ? taskEnd(data.task).finished : finishedHint;
  const sheetTitle = finished === undefined ? "Task workflow" : finished ? "How this task went" : "Where this task is";
  const wf = data?.workflow as Workflow | undefined;
  const live = useMemo(() => (data?.live ?? {}) as Record<string, LiveStatus>, [data?.live]);
  const step = wf?.steps.find((s) => s.id === selected);
  const journal = useMemo(() => data?.journal ?? [], [data?.journal]);
  const loops = useMemo(() => (wf ? loopBacks(wf, journal, live) : { total: 0, loops: [], approximate: true }), [wf, journal, live]);
  const counts = useMemo(() => (wf ? edgeCounts(wf, journal, loops) : {}), [wf, journal, loops]);
  const now = useNow();
  const statusLabel = (stepId: string) => liveTone(live[stepId])?.label ?? "pending";
  const rerun = async () => {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      await rpc.call("cos_item_action", { id, action: "rerun_step", step: selected });
      onChanged();
      await view.refetch();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  // On a phone the step panel follows the canvas or a long list; bring its top into view when a selection puts it below the fold.
  useEffect(() => {
    if (!phoneColumn || !selected || !column.current || !aside.current) return;
    if (aside.current.getBoundingClientRect().top >= column.current.getBoundingClientRect().bottom) {
      aside.current.scrollIntoView?.({ block: "nearest" });
    }
  }, [phoneColumn, selected]);
  const taskLine = data ? `${data.title} · workflow “${wf?.name}”` : undefined;
  const controls = (
    <div className={cn("flex shrink-0 items-center gap-1.5", phone && "ml-auto")}>
      {expanded ? (
        <Button size="sm" variant="outline" className="h-7 gap-1.5 px-2" onClick={() => setExpanded(false)}>
          <ShrinkGlyph /> Exit full screen
        </Button>
      ) : null}
      <div role="group" aria-label="View" className="flex rounded-md border border-border p-0.5">
        {(["canvas", "list"] as const).map((v) => (
          <button
            key={v}
            type="button"
            aria-pressed={mode === v}
            onClick={() => {
              setMode(v);
              // The full-screen control lives on the canvas.
              if (v === "list") setExpanded(false);
            }}
            className={cn("flex items-center rounded text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring", phone ? "size-9 justify-center" : "gap-1 px-2 py-1", mode === v ? "bg-state-active text-foreground" : "text-muted-foreground")}
          >
            <Icon name={v === "canvas" ? "Network" : "List"} fallback="Circle" className="size-3.5" aria-hidden />
            {/* Icons only on a phone; the text stays as the button's name. */}
            <span className={phone ? "sr-only" : undefined}>{v === "canvas" ? "Canvas" : "List"}</span>
          </button>
        ))}
      </div>
      <DialogClose asChild>
        <Button size="sm" variant="ghost" className="size-9 shrink-0 p-0 sm:size-7" aria-label="Close">
          <Icon name="X" fallback="Circle" aria-hidden />
        </Button>
      </DialogClose>
    </div>
  );
  return (
    <Sheet
      onClose={onClose}
      restoreFocus={restoreFocus}
      // Escape undoes one thing at a time: full screen, then the selection of the focused step, then the sheet.
      // The dialog sees Escape first (capture phase on the document). Stopping it there keeps React Flow's own
      // Escape handling out: that blurs a selected step, and selects an unselected one.
      onEscapeKeyDown={(event) => {
        const step = document.activeElement?.closest(".react-flow__node");
        if (step) event.stopPropagation();
        if (expanded) {
          event.preventDefault();
          setExpanded(false);
        } else if (step?.classList.contains("selected")) {
          event.preventDefault();
          setSelected(null);
        }
      }}
      className={cn(
        short || phone ? "gap-2 p-3" : "gap-3 p-4",
        expanded
          ? "h-dvh max-w-none rounded-none sm:rounded-none"
          : cn(short ? "h-[calc(100dvh-1rem)] max-h-[calc(100dvh-1rem)]" : "h-[90dvh] max-h-[calc(100dvh-2rem)]", "w-[calc(100%-2rem)] max-w-[96rem] rounded-xl sm:rounded-xl"),
      )}
    >
      {phone ? (
        // The task line gets the full width: beside the controls it kept only part of the repository's name.
        <header className="flex shrink-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            {/* Basis auto, not 0: the controls drop to a second line before the title is squeezed. */}
            <DialogTitle className="min-w-0 flex-auto leading-normal tracking-normal text-foreground">{sheetTitle}</DialogTitle>
            {controls}
          </div>
          <p className="line-clamp-3 text-xs text-muted-foreground [overflow-wrap:anywhere]" title={taskLine}>{taskLine ?? "Loading…"}</p>
        </header>
      ) : (
        <header className="flex shrink-0 items-start justify-between gap-2">
          <div className="min-w-0">
            <p className={cn(short ? "line-clamp-1" : "line-clamp-2", "text-xs text-muted-foreground")} title={taskLine}>{taskLine ?? "Loading…"}</p>
            <DialogTitle className="leading-normal tracking-normal text-foreground">{sheetTitle}</DialogTitle>
          </div>
          {controls}
        </header>
      )}
      {wf ? <TaskSummary task={data?.task} workflow={wf} live={live} loops={loops} now={now} usage={usage} oneLine={short} /> : null}
      <ErrorLine error={view.error ?? error} />
      {/* On a phone the row is the one scroller: the canvas at a set height, then the list or overview at natural height. */}
      {wf && data ? <div ref={column} className={cn("flex min-h-0 flex-1", phoneColumn ? "flex-col gap-2 overflow-y-auto overscroll-contain" : short ? "flex-row gap-2" : "flex-col gap-3 md:flex-row")}>
        {mode === "canvas" ? (
          <WorkflowCanvas workflow={wf} live={live} edgeCounts={counts} selected={selected} onSelect={setSelected} expanded={expanded} onToggleExpanded={() => setExpanded((v) => !v)} className={phoneColumn ? "h-[min(45dvh,24rem)] min-h-[16rem] min-w-0 flex-none" : cn("h-auto min-w-0 flex-1", short ? "min-h-0" : "min-h-[16rem]")} />
        ) : (
          <ol aria-label="Workflow steps" className={cn("flex min-w-0 flex-col gap-1.5 p-px", phoneColumn ? "flex-none" : "min-h-0 flex-1 overflow-y-auto")}>
            {topoOrder(wf).map((stepId) => {
              const s = wf.steps.find((x) => x.id === stepId)!;
              const tone = liveTone(live[stepId]);
              return (
                <li key={stepId}>
                  <button
                    type="button"
                    aria-pressed={selected === stepId}
                    onClick={() => setSelected(selected === stepId ? null : stepId)}
                    className={cn("flex w-full items-center gap-2.5 rounded-md border px-3 py-2 text-left transition-colors hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring", selected === stepId ? "border-[color:var(--ring)] bg-muted" : "border-border")}
                  >
                    <Icon name={STEP_TYPE_META[s.type].icon} fallback="Circle" className="size-4 shrink-0 text-foreground" aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-foreground">{s.name}</span>
                      <span className="block text-xs text-muted-foreground">{STEP_TYPE_META[s.type].label}</span>
                    </span>
                    <span className="flex max-w-[45%] shrink-0 items-center gap-1.5 text-xs font-medium text-foreground">
                      <span aria-hidden className="size-1.5 shrink-0 rounded-full" style={{ background: tone?.color ?? "var(--border)" }} />
                      <span className="truncate">{statusLabel(stepId)}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        )}
        <aside ref={aside} aria-label={step ? "Step details" : "Task overview"} className={cn("rounded-lg border border-border text-sm", phoneColumn ? "shrink-0 p-3" : cn("min-h-0 overflow-y-auto", short ? "w-[min(20rem,42%)] shrink-0 p-2.5" : "max-h-[45%] p-3 md:max-h-none md:w-[26rem] md:shrink-0"))}>
          {step ? (
            <StepPanel itemId={id} workflow={wf} step={step} task={data.task} live={live[step.id]} detail={data.steps?.[step.id]} steps={data.steps} journal={journal} now={now} />
          ) : (
            <TaskOverview itemId={id} title={data.title} workflow={wf} task={data.task} loops={loops} journal={journal} now={now} />
          )}
        </aside>
      </div> : null}
      {/* On a phone the overview already says "Select a step…"; the hint would only take two more lines. */}
      {step || !phone ? <footer className="flex shrink-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {step ? (
          <>
            <span>
              <b className="text-foreground">{step.name}</b> · {statusLabel(step.id)}
            </span>
            <Button ref={rerunButton} size="sm" variant="outline" className="ml-auto" disabled={busy} onClick={() => setConfirmRerun({ open: true, finished: finished === true })}>
              <Icon name="RotateCcw" fallback="Circle" aria-hidden /> Run again from here
            </Button>
            <ConfirmDialog
              open={confirmRerun.open}
              title={`Run ‘${step.name}’ again?`}
              description={rerunEffect(wf!, step.id, step.name, confirmRerun.finished)}
              confirmLabel={confirmRerun.finished ? "Reopen and run again" : "Run again"}
              onConfirm={() => {
                setConfirmRerun((c) => ({ ...c, open: false }));
                void rerun();
              }}
              onCancel={() => setConfirmRerun((c) => ({ ...c, open: false }))}
              restoreFocus={focusRerun}
            />
          </>
        ) : (
          finished === undefined ? null : <span>{finished ? "Select a step to reopen this task and run it (and everything after it) again." : "Select a step to run it (and everything after it) again."}</span>
        )}
      </footer> : null}
    </Sheet>
  );
}
