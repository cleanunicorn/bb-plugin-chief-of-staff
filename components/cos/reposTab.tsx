import { useCallback, useState } from "react";
import { experimental_useRpcQuery, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import type { PluginRpcResult } from "@get-bb/plugin-sdk/app";
import { rpcContract } from "../../rpcContract";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Meter, Panel, STATUS, StatusPill } from "@/components/cos/viz";
import { useSheetFocus } from "@/components/cos/sheet";
import { configSubPath } from "@/components/cos/configRoute";
import { PullRequestList } from "@/components/cos/prState";
import { PANEL_ICON } from "@/components/cos/dashboardIcons";
import { useLiveRefresh } from "@/hooks/useLiveRefresh";
import { useNow, errorText, ErrorLine, QueryErrors, Empty } from "./dashboardShared";
import { WorkflowSheet } from "./workflowSheet";
import { StagePill } from "./agentCard";

type Contract = typeof rpcContract;
type IntakeResult = PluginRpcResult<Contract["cos_intake_now"]>["results"][number];

// ---------- repos & PRs tab ----------

function IntakeSummary({ results, dryRun }: { results: IntakeResult[]; dryRun: boolean }) {
  return (
    <div className="flex flex-col gap-3">
      {results.map((r) => (
        <div key={r.repo} className="flex flex-col gap-2 rounded-lg border border-border p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-foreground">{r.repo}</span>
            {r.error ? <StatusPill tone="critical" label="Error" /> : <StatusPill tone={dryRun ? "info" : "good"} label={dryRun ? "Dry run" : "Done"} icon={dryRun ? "Eye" : undefined} />}
          </div>
          {r.error ? <p className="text-xs text-foreground">{r.error}</p> : null}
          <div className="grid grid-cols-3 gap-2 text-center">
            {(
              [
                ["Matched", r.considered],
                [dryRun ? "Would start" : "Started", r.started.length],
                ["Skipped", r.skipped.length],
              ] as const
            ).map(([label, n]) => (
              <div key={label} className="rounded-md bg-muted px-2 py-1.5">
                <div className="text-xl font-semibold text-foreground tabular-nums">{n}</div>
                <div className="text-[11px] text-muted-foreground">{label}</div>
              </div>
            ))}
          </div>
          {r.started.length ? (
            <ul className="flex flex-wrap gap-1.5">
              {r.started.map((s) => (
                <li key={s.issue}>
                  <StatusPill tone="info" icon="Play" label={`#${s.issue}`} />
                </li>
              ))}
            </ul>
          ) : null}
          {r.skipped.length ? (
            <ul className="flex flex-col gap-1 text-xs">
              {r.skipped.map((s) => (
                <li key={s.issue} className="flex gap-2">
                  <span className="font-medium text-foreground tabular-nums">#{s.issue}</span>
                  <span className="text-muted-foreground">{s.reason}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ))}
    </div>
  );
}

export function ReposTab() {
  const rpc = useRpc<Contract>();
  const now = useNow();
  const overview = experimental_useRpcQuery<Contract, "cos_overview">({ contract: rpcContract, method: "cos_overview", input: null });
  const roster = experimental_useRpcQuery<Contract, "cos_roster">({ contract: rpcContract, method: "cos_roster", input: { includeDone: true, finishedLimit: 200, withUsage: false } });
  const refetchAll = useCallback(async () => {
    await Promise.all([overview.refetch(), roster.refetch()]);
  }, [overview, roster]);
  useLiveRefresh(refetchAll);
  const [intake, setIntake] = useState<{ results: IntakeResult[]; dryRun: boolean } | null>(null);
  const [viewing, setViewing] = useState<{ id: string; finished: boolean } | null>(null);
  // Closing the workflow sheet returns focus to the row's Workflow button, or to the panel heading when the row is gone.
  const sheetFocus = useSheetFocus<HTMLHeadingElement>();
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const runIntake = async (repo?: string, dryRun = false) => {
    setBusy(true);
    setMessage(null);
    try {
      const result = await rpc.call("cos_intake_now", repo ? { repo, dryRun } : { dryRun });
      setIntake({ results: result.results, dryRun });
      await refetchAll();
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  const setRepoPaused = async (repo: string, paused: boolean) => {
    setBusy(true);
    setMessage(null);
    try {
      await rpc.call("cos_set_repo_paused", { repo, paused });
      await refetchAll();
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  const prs = (roster.data?.entries ?? []).filter((e) => e.prNumber);
  const data = overview.data;
  const authOk = data?.tokenSource !== "none";
  return (
    <div className="flex flex-col gap-4">
      <QueryErrors errors={[overview.error, roster.error, message]} />
      {data?.errors.map((e) => <ErrorLine key={e} error={e} />)}
      {data?.warnings.length ? (
        <div className="flex flex-col gap-1 rounded-lg border border-border bg-card px-3 py-2">
          {data.warnings.map((w) => (
            <p key={w} className="flex items-start gap-2 text-xs text-foreground">
              <Icon name="TriangleAlert" fallback="Circle" className="mt-0.5 size-3.5 shrink-0" style={{ color: STATUS.warning }} aria-hidden />
              {w}
            </p>
          ))}
        </div>
      ) : null}
      <Panel
        title="Repositories"
        icon={PANEL_ICON.repositories}
        dim={overview.isFetching && !overview.isLoading}
        actions={
          <>
            {data ? <StatusPill tone={authOk ? "good" : "critical"} label={data.tokenSource === "setting" ? "GitHub token" : data.tokenSource === "gh-cli" ? "gh CLI auth" : "No GitHub auth"} icon={authOk ? "KeyRound" : "CircleX"} /> : null}
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void runIntake(undefined, true)}>
              <Icon name="Eye" fallback="Circle" aria-hidden /> Dry-run intake
            </Button>
            <Button size="sm" disabled={busy} onClick={() => void runIntake()}>
              <Icon name="Play" fallback="Circle" aria-hidden /> Run intake now
            </Button>
          </>
        }
      >
        {data && !data.repos.length ? <Empty icon="FolderGit2" title="No repositories configured">
            <ConfigureLink section="repos" label="Add a repository" />
          </Empty> : null}
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {(data?.repos ?? []).map((r) => (
            <article key={r.key} className="flex min-w-0 flex-col gap-3 rounded-lg border border-border p-3.5">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="truncate text-sm font-semibold text-foreground">{r.key}</h3>
                  <p className="flex flex-wrap gap-1 pt-1">
                    {r.labels.length ? (
                      r.labels.map((l) => (
                        <span key={l} className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-foreground">
                          <Icon name="Tag" fallback="Circle" className="size-3 text-muted-foreground" aria-hidden />
                          {l}
                        </span>
                      ))
                    ) : (
                      <span className="text-[11px] text-muted-foreground">no label filter</span>
                    )}
                  </p>
                </div>
                <div className="shrink-0 text-right">
                  <div className="text-2xl font-semibold leading-none text-foreground tabular-nums">
                    {r.active}
                    <span className="text-sm font-normal text-muted-foreground">/{r.maxConcurrent}</span>
                  </div>
                  <div className="text-[11px] whitespace-nowrap text-muted-foreground">tasks using capacity</div>
                </div>
              </div>
              <Meter size="sm" value={r.active} max={r.maxConcurrent} label={`${r.key} task slots`} />
              <ol className="flex flex-wrap items-center gap-1 text-[11px]" aria-label="Workflow">
                <li className="flex items-center gap-1 pr-1 font-medium text-foreground">
                  <Icon name="Workflow" fallback="Circle" className="size-3" aria-hidden /> {r.workflowName}:
                </li>
                {r.stepNames.map((st, i) => (
                  <li key={`${st}-${i}`} className="flex items-center gap-1">
                    <span className="rounded-md border border-border px-1.5 py-0.5 text-foreground">{st}</span>
                    {i < r.stepNames.length - 1 ? <Icon name="ChevronRight" fallback="Circle" className="size-3 text-muted-foreground" aria-hidden /> : null}
                  </li>
                ))}
              </ol>
              {r.paused ? <StatusPill tone="neutral" icon="Pause" label="Project paused" /> : null}
              {!r.intake ? <StatusPill tone="neutral" icon="Pause" label="Intake paused" /> : null}
              <div className="flex gap-1.5">
                <Button size="sm" variant="outline" className="h-7 px-2" disabled={busy || r.paused} onClick={() => void runIntake(r.key)}>
                  <Icon name="Inbox" fallback="Circle" aria-hidden /> Intake
                </Button>
                <Button size="sm" variant="outline" className="h-7 px-2" disabled={busy} aria-label={`${r.paused ? "Resume" : "Pause"} project ${r.key}`} onClick={() => void setRepoPaused(r.key, !r.paused)}>
                  <Icon name={r.paused ? "Play" : "Pause"} fallback="Circle" aria-hidden /> {r.paused ? "Resume" : "Pause"}
                </Button>
              </div>
            </article>
          ))}
        </div>
      </Panel>
      {intake ? (
        <Panel title={intake.dryRun ? "Intake preview" : "Intake result"} icon={PANEL_ICON.intake} actions={<Button size="sm" variant="ghost" onClick={() => setIntake(null)}><Icon name="X" fallback="Circle" aria-hidden /> Close</Button>}>
          <IntakeSummary results={intake.results} dryRun={intake.dryRun} />
        </Panel>
      ) : null}
      <Panel title="Pull requests" icon={PANEL_ICON.pullRequests} headingRef={sheetFocus.fallback} dim={roster.isFetching && !roster.isLoading}>
        <PullRequestList
          entries={prs}
          now={now}
          authOk={authOk}
          stage={(e) => <StagePill entry={e} />}
          action={(e) => (
            <Button size="sm" variant="outline" className="ml-auto h-7 px-2" onClick={(event) => { sheetFocus.remember(event.currentTarget); setViewing({ id: e.id, finished: e.detail === "done" || e.detail === "failed" }); }}>
              <Icon name="Network" fallback="Workflow" aria-hidden /> Workflow
            </Button>
          )}
          empty={roster.error && !roster.data ? null : <Empty icon="GitPullRequest" title="No pull requests yet">Pull requests opened by Chief of Staff agents show up here with their state, checks and review.</Empty>}
        />
      </Panel>
      {viewing ? <WorkflowSheet id={viewing.id} finishedHint={viewing.finished} onClose={() => setViewing(null)} onChanged={() => void refetchAll()} restoreFocus={sheetFocus.restore} /> : null}
    </div>
  );
}

function ConfigureLink({ section, label }: { section: "repos"; label: string }) {
  const navigate = useBbNavigate();
  return (
    <Button size="sm" className="mt-2" onClick={() => navigate.toPluginPanel("cos", { subPath: configSubPath(section) })}>
      <Icon name="Plus" fallback="Circle" aria-hidden /> {label}
    </Button>
  );
}
