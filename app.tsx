// Chief of Staff — BB plugin frontend entry: dashboard nav panel + settings section.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { definePluginApp, useBbNavigate, useRealtime } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { PaletteProvider, STATUS } from "@/components/cos/viz";
import { useFinishedView } from "@/components/cos/finished";
import { Configurator } from "@/components/cos/configurator";
import { configSectionFromSubPath, configSubPath } from "@/components/cos/configRoute";
import type { ConfigSection } from "@/components/cos/configRoute";
import { useConfigDrafts } from "@/components/cos/configDrafts";
import { type ActivityTask } from "./components/cos/dashboardModel";
import { ActivityFeed } from "@/components/cos/activityFeed";
import { ReposTab } from "@/components/cos/reposTab";
import { PipelineTab } from "@/components/cos/pipelineTab";

const TABS = [
  { id: "agents", label: "Pipeline", icon: "Workflow" },
  { id: "issues", label: "Repos & PRs", icon: "GitPullRequest" },
  { id: "config", label: "Configure", icon: "SlidersHorizontal" },
] as const;
type Tab = (typeof TABS)[number]["id"];

// ---------- shell ----------

export function Dashboard({ subPath }: { subPath: string }) {
  const navigate = useBbNavigate();
  // Held here, above the tab switch, so unsaved configuration survives leaving Configure.
  const configDrafts = useConfigDrafts();
  const tab = useMemo<Tab>(() => {
    const first = decodeURIComponent(subPath.split("/")[0] ?? "");
    return TABS.some((t) => t.id === first) ? (first as Tab) : "agents";
  }, [subPath]);
  const goTab = useCallback((t: Tab) => navigate.toPluginPanel("cos", { subPath: t }), [navigate]);
  // The address is the only record of Configure's section: picking one pushes it, so Back, reload and links follow.
  const configSection = useMemo(() => configSectionFromSubPath(subPath), [subPath]);
  const goConfigSection = useCallback((s: ConfigSection) => navigate.toPluginPanel("cos", { subPath: configSubPath(s) }), [navigate]);
  const [alert, setAlert] = useState<{ title: string; body: string } | null>(null);
  // Held here so a task card's "Show activity" can narrow the feed, and the choice survives switching tabs.
  const [activityTask, setActivityTask] = useState<ActivityTask | null>(null);
  // Held here too: the Pipeline tab unmounts on every switch, and its Finished view should not reset.
  const finishedView = useFinishedView();
  const activityHeading = useRef<HTMLHeadingElement | null>(null);
  const showActivity = useCallback((task: ActivityTask) => {
    setActivityTask(task);
    const heading = activityHeading.current;
    heading?.scrollIntoView?.({ block: "start", behavior: "smooth" });
    heading?.focus({ preventScroll: true });
  }, []);
  useRealtime("cos-alert", (payload) => {
    const p = payload as { title?: string; body?: string };
    if (p?.title) setAlert({ title: p.title, body: p.body ?? "" });
  });
  useEffect(() => {
    if (!alert) return;
    const timer = setTimeout(() => setAlert(null), 15_000);
    return () => clearTimeout(timer);
  }, [alert]);
  return (
    <PaletteProvider className="h-full overflow-auto bg-background">
      <div className="mx-auto flex max-w-7xl flex-col gap-4 p-4 md:p-6">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="flex size-9 items-center justify-center rounded-lg border border-border bg-card">
              <Icon name="ChefHat" fallback="Circle" className="size-5 text-foreground" aria-hidden />
            </span>
            <div>
              <h1 className="text-lg leading-tight font-semibold text-foreground">Chief of Staff</h1>
              <p className="text-xs text-muted-foreground">Plan, build, verify, review, ship. Live view of every agent.</p>
            </div>
          </div>
          <nav className="flex w-full min-w-0 overflow-x-auto rounded-lg border border-border bg-card p-1 sm:w-auto" aria-label="Dashboard tabs">
            {TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                aria-pressed={tab === t.id}
                onClick={() => goTab(t.id)}
                className={cn("flex flex-auto shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1.5 text-sm font-medium transition-colors sm:flex-none sm:px-3", tab === t.id ? "bg-state-active text-foreground" : "text-muted-foreground hover:text-foreground")}
              >
                <Icon name={t.icon} fallback="Circle" className="hidden size-4 sm:block" aria-hidden />
                {t.label}
                {t.id === "config" && configDrafts.dirty ? <span aria-label="unsaved" className="size-1.5 shrink-0 rounded-full" style={{ background: STATUS.warning }} /> : null}
              </button>
            ))}
          </nav>
        </header>
        {alert ? (
          <div role="status" className="flex items-start gap-2 rounded-lg border border-border bg-card px-3 py-2 text-sm">
            <Icon name="BellRing" fallback="Bell" className="mt-0.5 size-4 shrink-0" style={{ color: STATUS.warning }} aria-hidden />
            <span>
              <strong className="text-foreground">{alert.title}</strong> <span className="text-muted-foreground">{alert.body}</span>
            </span>
            <button type="button" className="ml-auto text-muted-foreground hover:text-foreground" aria-label="Dismiss" onClick={() => setAlert(null)}>
              <Icon name="X" fallback="Circle" className="size-4" aria-hidden />
            </button>
          </div>
        ) : null}
        {tab === "agents" ? <PipelineTab onShowActivity={showActivity} finishedView={finishedView} /> : tab === "issues" ? <ReposTab /> : <Configurator drafts={configDrafts} section={configSection} onSectionChange={goConfigSection} />}
        {tab === "config" ? null : <ActivityFeed task={activityTask} onTaskChange={setActivityTask} headingRef={activityHeading} />}
      </div>
    </PaletteProvider>
  );
}

function SettingsSection() {
  const navigate = useBbNavigate();
  return (
    <PaletteProvider className="flex flex-col gap-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 flex-1 basis-60 text-xs text-muted-foreground">Everything below saves to this plugin's settings. The dashboard has the same editor under Configure.</p>
        <Button size="sm" variant="outline" onClick={() => navigate.toPluginPanel("cos", { subPath: "config" })}>
          Open dashboard
        </Button>
      </div>
      <Configurator compact />
    </PaletteProvider>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({ id: "cos-dashboard", title: "Chief of Staff", icon: "chief-of-staff/chef-hat", path: "cos", component: Dashboard });
  app.slots.settingsSection({ id: "cos-config", title: "Configure Chief of Staff", description: "Workflows, repositories, limits and GitHub access, edited visually and validated before saving.", component: SettingsSection });
});
