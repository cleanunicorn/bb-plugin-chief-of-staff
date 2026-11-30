// Visual configurator: the delivery workflow, repositories, general settings
// and GitHub access. Edits drafts locally, then saves through cos_set_config (the same
// JSON documents the server parses) and cos_set_settings (scalar settings).
import { useEffect, useMemo, useRef, useState } from "react";
import { experimental_useRpcQuery, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { PluginRpcResult } from "@get-bb/plugin-sdk/app";
import { rpcContract } from "../../rpcContract";
import type { GeneralSettings } from "../../rpcContract";
import type { RepoConfig } from "../../src/config";
import { isPlaceholderRepo, repoKey } from "../../src/config";
import { blankRepo, saveWarnings, detachWorkflow, generalSettingsProblems, inferIdentity, intakeHasNoFilter, loadRepos, parseRepoSlug, selectProject, serializeRepos, validateRepos } from "../../src/configModel";
import { DEFAULT_DOCUMENT, addWorkflows, parseWorkflows, problemKey, serializeWorkflows, workflowProblems } from "../../src/workflow";
import type { WorkflowsDocument } from "../../src/workflow";
import { WorkflowsEditor, type WorkflowReveal } from "./workflowEditor";
import { ModelInput } from "./modelFields";
import { useConfigDrafts } from "./configDrafts";
import type { ConfigSection } from "./configRoute";
import type { ConfigDrafts } from "./configDrafts";
import { useRowKeys } from "./rowKeys";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { Field, TextInput, NumberInput, ListInput, Select, ToggleRow, Group, Problems, ConfirmRemove, inputClass } from "./fields";
import { Icon } from "../ui/icon";
import { cn } from "../../lib/utils";
import { STATUS, StatusPill } from "./viz";

type Contract = typeof rpcContract;
type SettingsData = PluginRpcResult<Contract["cos_get_settings"]>;
type Project = SettingsData["projects"][number];
type Provider = SettingsData["providers"][number];

export const SECTIONS = [
  { id: "workflow", label: "Workflows", icon: "Workflow" },
  { id: "repos", label: "Repositories", icon: "FolderGit2" },
  { id: "general", label: "General", icon: "SlidersHorizontal" },
  { id: "access", label: "GitHub access", icon: "KeyRound" },
  { id: "advanced", label: "Advanced JSON", icon: "Braces" },
] as const satisfies readonly { id: ConfigSection; label: string; icon: string }[];
type Section = ConfigSection;

/** "A", "A and B", "A, B and C". */
function joinNames(names: readonly string[]): string {
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : (names[0] ?? "");
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------- repositories ----------

/** What each permission mode lets the agent do (README, "What the agent can do"). */
const PERMISSION_HINTS: Record<RepoConfig["permissionMode"], string> = {
  "accept-edits": "Works in a workspace sandbox; anything beyond it waits for you to approve.",
  auto: "Works in a workspace sandbox; the provider reviews escalations automatically.",
  full: "Bypasses the sandbox and approvals. Avoid it for repositories that accept outside issues.",
};

function RepoSlugInput({ id, repo, onChange }: { id: string; repo: RepoConfig; onChange: (owner: string, name: string) => void }) {
  const current = repo.owner || repo.repo ? `${repo.owner}/${repo.repo}` : "";
  const [text, setText] = useState(current);
  useEffect(() => {
    if (parseRepoSlug(text)?.owner !== repo.owner || parseRepoSlug(text)?.repo !== repo.repo) setText(current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current]);
  const parsed = parseRepoSlug(text);
  return (
    <>
      <input
        id={id}
        className={cn(inputClass, "font-mono text-xs")}
        value={text}
        placeholder="owner/repo or GitHub URL"
        spellCheck={false}
        onChange={(e) => {
          setText(e.target.value);
          const p = parseRepoSlug(e.target.value);
          if (p) onChange(p.owner, p.repo);
          else onChange("", "");
        }}
      />
      {text && !parsed ? <span className="text-[11px]" style={{ color: STATUS.critical }}>Use owner/repo, e.g. acme/app</span> : null}
    </>
  );
}

function ProjectPicker({ id, value, projects, onChange, repo }: { id: string; value: string; projects: Project[]; onChange: (v: string) => void; repo: RepoConfig }) {
  const known = projects.some((p) => p.id === value);
  const [manual, setManual] = useState(Boolean(value) && !known && projects.length > 0);
  const suggestion = useMemo(() => {
    if (value || !repo.owner || !repo.repo) return null;
    const slug = `${repo.owner}/${repo.repo}`.toLowerCase();
    return projects.find((p) => (p.remote ?? "").toLowerCase().replace(/\.git$/, "").endsWith(slug)) ?? null;
  }, [projects, repo.owner, repo.repo, value]);
  if (!projects.length || manual)
    return (
      <div className="flex gap-1.5">
        <TextInput id={id} value={value} onChange={onChange} placeholder="proj_…" mono />
        {projects.length ? (
          <Button size="sm" variant="outline" className="h-8 shrink-0 px-2" onClick={() => setManual(false)}>
            Pick
          </Button>
        ) : null}
      </div>
    );
  return (
    <div className="flex flex-col gap-1">
      <select
        id={id}
        className={cn(inputClass, "pr-7")}
        value={known ? value : ""}
        onChange={(e) => {
          if (e.target.value === "__manual") setManual(true);
          else onChange(e.target.value);
        }}
      >
        <option value="">Choose a BB project…</option>
        {projects.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
            {p.remote ? ` (${p.remote.replace(/^https?:\/\/(www\.)?github\.com\//, "").replace(/\.git$/, "")})` : ""}
          </option>
        ))}
        <option value="__manual">Enter a project id…</option>
      </select>
      {suggestion ? (
        <button type="button" className="self-start text-[11px] text-foreground underline underline-offset-2" onClick={() => onChange(suggestion.id)}>
          Use {suggestion.name}, which points at this repository
        </button>
      ) : null}
    </div>
  );
}

function ProviderPicker({ id, value, providers, onChange, allowDefault }: { id: string; value: string; providers: Provider[]; onChange: (v: string) => void; allowDefault: string | null }) {
  const options = [
    ...(allowDefault !== null ? [{ value: "", label: allowDefault }] : []),
    ...providers.filter((p) => p.enabled || p.id === value).map((p) => ({ value: p.id, label: `${p.displayName}${p.available ? "" : " (unavailable)"}` })),
  ];
  if (value && !options.some((o) => o.value === value)) options.push({ value, label: value });
  if (!providers.length) return <TextInput id={id} value={value} onChange={onChange} placeholder="claude-code" mono />;
  return <Select id={id} value={value} onChange={onChange} options={options} />;
}

/** What intake takes, for a repository's collapsed row. */
function intakeSummary(repo: RepoConfig): string {
  if (!repo.intake) return "intake paused";
  if (intakeHasNoFilter(repo)) return "no issue filter, picks up nothing";
  const { labels, assignee } = repo.issueFilter;
  return [labels.length ? `issues labelled ${labels.join(", ")}` : "issues", assignee?.trim() ? `assigned to ${assignee.trim()}` : ""].filter(Boolean).join(" ");
}

function RepoEditor({ repo, index, problems, open, onToggle, onChange, onRemove, projects, providers, defaultProvider, workflows }: { repo: RepoConfig; index: number; problems: string[]; open: boolean; onToggle: () => void; onChange: (r: RepoConfig) => void; onRemove: () => void; projects: Project[]; providers: Provider[]; defaultProvider: string; /** Null while the stored workflow document fails to load. */ workflows: WorkflowsDocument | null }) {
  const set = <K extends keyof RepoConfig>(key: K, value: RepoConfig[K]) => onChange({ ...repo, [key]: value });
  const project = projects.find((p) => p.id === repo.projectId);
  const title = repo.owner && repo.repo ? repoKey(repo) : `Repository ${index + 1}`;
  const placeholder = isPlaceholderRepo(repo);
  const noFilter = !placeholder && intakeHasNoFilter(repo);
  const workflowValue = repo.workflow ?? "";
  // Without a loaded workflow document there is no default to name, so show only what is stored.
  const workflowOptions = workflows
    ? [
        { value: "", label: `Default (${workflows.workflows.find((w) => w.id === workflows.default)?.name ?? workflows.default})` },
        ...workflows.workflows.map((w) => ({ value: w.id, label: w.name })),
        ...(repo.workflow && !workflows.workflows.some((w) => w.id === repo.workflow) ? [{ value: repo.workflow, label: `Missing: ${repo.workflow} (runs the default)` }] : []),
      ]
    : [{ value: "", label: "Default" }, ...(repo.workflow ? [{ value: repo.workflow, label: repo.workflow }] : [])];
  return (
    <article className={cn("rounded-lg border bg-background", problems.length ? "border-destructive/60" : "border-border")}>
      <header className="flex flex-wrap items-center gap-2 px-3 py-2.5">
        <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-left" onClick={onToggle} aria-expanded={open}>
          <Icon name={open ? "ChevronDown" : "ChevronRight"} fallback="Circle" className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <Icon name="Github" fallback="FolderGit2" className="size-4 shrink-0 text-foreground" aria-hidden />
          <span className="min-w-0">
            <span className="block truncate text-sm font-semibold text-foreground">{title}</span>
            <span className="block truncate text-[11px] text-muted-foreground">
              {project ? `Project ${project.name}` : repo.projectId ? `Project ${repo.projectId}` : "No project selected"} · {intakeSummary(repo)} · up to {repo.maxConcurrent} tasks
            </span>
          </span>
        </button>
        {placeholder ? <StatusPill tone="warning" label="Placeholder, ignored" /> : problems.length ? <StatusPill tone="critical" label={`${problems.length} to fix`} /> : null}
        <ConfirmRemove label={`Remove ${title}`} onConfirm={onRemove} />
      </header>
      {open ? (
        <div className="flex flex-col gap-5 border-t border-border px-3 py-4">
          {problems.length ? (
            <div data-problem>
              <Problems items={problems} />
            </div>
          ) : null}
          <Group title="Source" icon="FolderGit2">
            <Field label="BB project" hint="The project whose checkout agents work in. Project ids are specific to this bb.">
              {(id) => <ProjectPicker id={id} value={repo.projectId} projects={projects} repo={repo} onChange={(v) => onChange(selectProject(repo, v, projects))} />}
            </Field>
            <Field label="GitHub repository" hint="Filled in from the project's GitHub remote. Change it only to target a different repository.">
              {(id) => <RepoSlugInput id={id} repo={repo} onChange={(owner, name) => onChange({ ...repo, owner, repo: name })} />}
            </Field>
          </Group>
          <Group title="Issue intake" icon="Inbox" cols={2}>
            <ToggleRow className="sm:col-span-2" label="Pick up issues" hint="Starts a task for each open issue that matches the filter below. Off: only tasks you start." checked={repo.intake} onChange={(v) => set("intake", v)} />
            {/* Kept editable while intake is off, so the filter can be set up before turning it on. Only the inputs dim: the hints stay readable. */}
            <Field label="Issue labels" hint={repo.intake ? "Issues must carry all of these. Comma separated." : "Not used while Pick up issues is off."} warning={noFilter ? "No label and no assignee: no issues are picked up. Add one of them." : null}>
              {(id) => <div className={cn(!repo.intake && "opacity-60")}><ListInput id={id} value={repo.issueFilter.labels} onChange={(v) => set("issueFilter", { ...repo.issueFilter, labels: v })} placeholder="agent-ready" /></div>}
            </Field>
            <Field label="Assignee" hint={repo.intake ? "Optional GitHub login: only issues assigned to them." : "Not used while Pick up issues is off."}>
              {(id) => <div className={cn(!repo.intake && "opacity-60")}><TextInput id={id} value={repo.issueFilter.assignee ?? ""} onChange={(v) => set("issueFilter", { ...repo.issueFilter, assignee: v })} placeholder="anyone" /></div>}
            </Field>
            <Field label="Pick up first" hint={repo.intake ? "Which matching issues get a free slot first, by when they were opened." : "Not used while Pick up issues is off."}>
              {(id) => (
                <div className={cn(!repo.intake && "opacity-60")}>
                  <Select
                    id={id}
                    value={repo.issueOrder}
                    onChange={(v) => set("issueOrder", v)}
                    options={[
                      { value: "oldest", label: "Oldest issues" },
                      { value: "newest", label: "Newest issues" },
                    ]}
                  />
                </div>
              )}
            </Field>
          </Group>
          <Group title="Agent and limits" icon="Bot" cols={2}>
            <Field label="Provider">{(id) => <ProviderPicker id={id} value={repo.providerId ?? ""} providers={providers} allowDefault={`Default (${defaultProvider || "bb default"})`} onChange={(v) => set("providerId", v)} />}</Field>
            <Field label="Model" hint="Empty uses the default model.">
              {(id) => <ModelInput id={id} value={repo.model ?? ""} onChange={(v) => set("model", v)} providerId={repo.providerId || defaultProvider} providers={providers} placeholder="default" />}
            </Field>
            <Field label="Permission mode" hint={PERMISSION_HINTS[repo.permissionMode]}>
              {(id) => (
                <Select
                  id={id}
                  value={repo.permissionMode}
                  onChange={(v) => set("permissionMode", v)}
                  options={[
                    { value: "accept-edits", label: "Accept edits" },
                    { value: "auto", label: "Auto" },
                    { value: "full", label: "Full access" },
                  ]}
                />
              )}
            </Field>
            <Field label="Max concurrent tasks" hint="Tasks running at once in this repository, picked up or started by you. 0 starts no new tasks here.">{(id) => <NumberInput id={id} value={repo.maxConcurrent} min={0} max={50} onChange={(v) => set("maxConcurrent", v)} />}</Field>
          </Group>
          <Group title="Workflow" icon="Workflow" cols={2}>
            <Field label="Workflow for this repository" hint={workflows ? "Edit workflows under Workflows. Tasks keep the workflow they started with." : "The stored workflows do not load, so this cannot be changed. Fix them in Advanced JSON."}>
              {(id) => <Select id={id} value={workflowValue} disabled={!workflows} onChange={(v) => set("workflow", v || undefined)} options={workflowOptions} />}
            </Field>
          </Group>
          <Group title="Pull requests" icon="GitPullRequest" cols={2}>
            <Field label="Reviewers" hint="GitHub logins asked to review Chief of Staff's PRs.">{(id) => <ListInput id={id} value={repo.reviewers} onChange={(v) => set("reviewers", v)} />}</Field>
            <Field label="Merge strategy" hint="Used when Ship merges.">
              {(id) => (
                <Select id={id} value={repo.mergeStrategy} onChange={(v) => set("mergeStrategy", v)} options={[{ value: "squash", label: "Squash" }, { value: "merge", label: "Merge commit" }, { value: "rebase", label: "Rebase" }]} />
              )}
            </Field>
          </Group>
          <Group title="Issue comments" icon="MessageSquare" cols={1}>
            <ToggleRow label="Comment on issues" hint="Off: no status or pull request comments on GitHub issues." checked={repo.issueComments} onChange={(v) => set("issueComments", v)} />
            <Field label="Comments in the agent's brief" hint="Issue comments quoted to the agent as untrusted content. Anyone can comment on a public issue.">
              {(id) => (
                <Select
                  id={id}
                  value={repo.briefComments}
                  onChange={(v) => set("briefComments", v)}
                  options={[
                    { value: "trusted", label: "Owners, members and collaborators" },
                    { value: "all", label: "Everyone" },
                    { value: "none", label: "None" },
                  ]}
                />
              )}
            </Field>
          </Group>
        </div>
      ) : null}
    </article>
  );
}

// ---------- general + access ----------

function GeneralEditor({ values, onChange, providers, errors = {} }: { values: GeneralSettings; onChange: (v: GeneralSettings) => void; providers: Provider[]; errors?: Partial<Record<keyof GeneralSettings, string>> }) {
  const set = <K extends keyof GeneralSettings>(key: K, value: GeneralSettings[K]) => onChange({ ...values, [key]: value });
  return (
    <div className="flex flex-col gap-5">
      <Group title="Capacity" icon="Gauge" cols={3}>
        <Field label="Max tasks across all repos" hint="Tasks running at once, across all repositories. 0 starts no new tasks." error={errors.maxConcurrentTotal}>{(id) => <NumberInput id={id} value={values.maxConcurrentTotal} min={0} max={100} onChange={(v) => set("maxConcurrentTotal", v)} />}</Field>
        <Field label="Intake every (minutes)" hint="How often each repository is checked for new matching issues." error={errors.intakeIntervalMinutes}>{(id) => <NumberInput id={id} value={values.intakeIntervalMinutes} min={1} max={1440} onChange={(v) => set("intakeIntervalMinutes", v)} />}</Field>
        <Field label="Stalled after (minutes)" hint="No activity for this long marks an agent stalled." error={errors.stallThresholdMinutes}>{(id) => <NumberInput id={id} value={values.stallThresholdMinutes} min={1} max={1440} onChange={(v) => set("stallThresholdMinutes", v)} />}</Field>
      </Group>
      <Group title="Default agent" icon="Bot" cols={2}>
        <Field label="Provider" error={errors.defaultProviderId}>{(id) => <ProviderPicker id={id} value={values.defaultProviderId} providers={providers} allowDefault="bb default" onChange={(v) => set("defaultProviderId", v)} />}</Field>
        <Field label="Model" hint="Empty uses the provider's default." error={errors.defaultModel}>{(id) => <ModelInput id={id} value={values.defaultModel} onChange={(v) => set("defaultModel", v)} providerId={values.defaultProviderId} providers={providers} placeholder="default" />}</Field>
      </Group>
      <Group title="Notifications" icon="Bell" cols={1}>
        <ToggleRow label="BB push notifications" hint="Questions, plans to approve, escalations and shipped work. Uses the push-notifications plugin when installed." checked={values.notifyPush} onChange={(v) => set("notifyPush", v)} />
      </Group>
      <Group title="Housekeeping" icon="Archive" cols={1}>
        <ToggleRow label="Archive threads when a task is done" hint="Once a task's workflow finishes, its builder and step threads are archived. Failed tasks keep theirs so you can look into them." checked={values.archiveThreadsOnDone} onChange={(v) => set("archiveThreadsOnDone", v)} />
      </Group>
    </div>
  );
}

function AccessEditor({ token, onSaved }: { token: SettingsData["token"]; onSaved: () => Promise<void> }) {
  const rpc = useRpc<Contract>();
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [removing, setRemoving] = useState(false);
  const removeButton = useRef<HTMLButtonElement>(null);
  const tokenInput = useRef<HTMLInputElement>(null);
  const source = token.source === "setting" ? { tone: "good" as const, label: "Using the stored token" } : token.source === "gh-cli" ? { tone: "good" as const, label: "Using gh auth on the server" } : { tone: "critical" as const, label: "No GitHub credentials" };
  const run = async (input: { githubToken: string } | { clearGithubToken: true }, done: string) => {
    setBusy(true);
    setStatus(null);
    try {
      await rpc.call("cos_set_settings", input);
      setValue("");
      setStatus({ ok: true, text: done });
      await onSaved();
    } catch (error) {
      setStatus({ ok: false, text: errorText(error) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <StatusPill tone={source.tone} label={source.label} />
        {token.stored ? <StatusPill tone="neutral" icon="Lock" label="Token stored (hidden)" /> : null}
      </div>
      <p className="max-w-2xl text-xs text-muted-foreground">
        Leave this empty to use <code className="font-mono">gh auth token</code> from the server host. A stored token is write-only: it is never shown, sent back to the browser, or logged. It needs repo and workflow scope on every configured repository.
      </p>
      <form
        className="flex max-w-xl flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (value.trim()) void run({ githubToken: value.trim() }, "Token saved.");
        }}
      >
        <Field label={token.stored ? "Replace token" : "GitHub token"} className="min-w-64 flex-1">
          {/* new-password: keeps password managers from offering a saved site password here. */}
          {(id) => <TextInput id={id} inputRef={tokenInput} type="password" autoComplete="new-password" value={value} onChange={setValue} placeholder="ghp_… or github_pat_…" mono />}
        </Field>
        <Button size="sm" type="submit" disabled={busy || !value.trim()}>
          <Icon name="Save" fallback="Circle" aria-hidden /> Save token
        </Button>
        {token.stored ? (
          <Button ref={removeButton} size="sm" type="button" variant="outline" disabled={busy} onClick={() => setRemoving(true)}>
            Remove stored token
          </Button>
        ) : null}
      </form>
      {/* Always mounted, so a screen reader announces the line when it appears. */}
      <p role="status" className="text-xs empty:hidden" style={{ color: status?.ok ? STATUS.good : STATUS.critical }}>{status?.text}</p>
      <ConfirmDialog
        open={removing}
        title="Remove the stored GitHub token?"
        description="The token is never shown again, so it cannot be copied back: you would have to paste it again. Chief of Staff falls back to gh auth on the server, or has no GitHub access if that is not set up."
        confirmLabel="Remove token"
        cancelLabel="Keep token"
        tone="destructive"
        onConfirm={() => {
          setRemoving(false);
          void run({ clearGithubToken: true }, "Stored token removed.");
        }}
        onCancel={() => setRemoving(false)}
        // Removing takes the button away with the stored token; the token field is what is left to act on.
        restoreFocus={() => (removeButton.current?.isConnected && !removeButton.current.disabled ? removeButton.current : tokenInput.current)?.focus()}
      />
    </div>
  );
}

/** The raw documents. Controlled: the drafts live with the other unsaved edits. */
/** `onRevert` gets the Revert button, to return focus to if the user keeps their edits. */
function AdvancedEditor({ repos, workflow, draftRepos, draftWorkflow, errors, onChange, locked, saving, onSave, onRevert }: { repos: string; workflow: string; draftRepos: string | null; draftWorkflow: string | null; /** Why the server would reject each edited document. */ errors: { repos: string | null; workflow: string | null }; onChange: (doc: "repos" | "workflow", text: string) => void; locked: boolean; saving: boolean; onSave: () => void; onRevert: (opener: HTMLElement) => void }) {
  const dirty = draftRepos !== null || draftWorkflow !== null;
  const invalid = errors.repos !== null || errors.workflow !== null;
  // Side by side (lg), tall enough to read a document without scrolling a small box inside a mostly empty page.
  // Stacked, they stay short, so the second document and Save JSON are not a screen away.
  const area = cn(inputClass, "h-72 resize-y p-2 font-mono text-xs lg:h-[60vh] lg:max-h-[40rem] lg:min-h-72");
  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-muted-foreground">The raw documents behind the visual editor. Useful for copying a setup to another bb or bulk edits. Each document is checked as you type, and again by the server on save.</p>
      {locked ? <Problems tone="warning" items={["You have unsaved visual changes. Save or discard them before editing the JSON."]} /> : null}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <Field label="Repositories" error={errors.repos}>{(id) => <textarea id={id} disabled={locked} aria-invalid={errors.repos ? true : undefined} className={area} value={draftRepos ?? repos} onChange={(e) => onChange("repos", e.target.value)} spellCheck={false} />}</Field>
        <Field label="Workflows" error={errors.workflow}>{(id) => <textarea id={id} disabled={locked} aria-invalid={errors.workflow ? true : undefined} className={area} value={draftWorkflow ?? workflow} onChange={(e) => onChange("workflow", e.target.value)} spellCheck={false} />}</Field>
      </div>
      <div className="flex items-center gap-2">
        <Button size="sm" disabled={locked || !dirty || saving || invalid} onClick={onSave}>
          {saving ? "Saving…" : "Save JSON"}
        </Button>
        <Button size="sm" variant="outline" disabled={!dirty || saving} onClick={(e) => onRevert(e.currentTarget)}>
          Revert
        </Button>
      </div>
    </div>
  );
}

/** Stands in for an editor whose stored document failed to load: showing a substitute would invite saving it over the real one. */
function BlockedDocument({ title, error, locked, onOpenAdvanced }: { title: string; error: string; locked: boolean; onOpenAdvanced: () => void }) {
  return (
    <div className="flex flex-col items-start gap-3">
      <Problems items={[`${title} JSON does not load: ${error}`]} />
      <p className="max-w-xl text-xs text-muted-foreground">
        The visual editor cannot show or save this document until it loads. The stored JSON is untouched. Repair it in Advanced JSON.
        {locked ? " Save or discard your other changes first; Advanced JSON is locked while there are unsaved changes." : ""}
      </p>
      <Button size="sm" variant="outline" onClick={onOpenAdvanced}>
        <Icon name="Braces" fallback="Circle" aria-hidden /> Open Advanced JSON
      </Button>
    </div>
  );
}

// ---------- root ----------

function generalDiff(a: GeneralSettings, b: GeneralSettings): Partial<GeneralSettings> {
  const out: Partial<GeneralSettings> = {};
  for (const k of Object.keys(b) as (keyof GeneralSettings)[]) if (a[k] !== b[k]) (out as Record<string, unknown>)[k] = b[k];
  return out;
}

/** A failed read with a Retry button. Shown over the editor when old data remains, or alone when none loaded. */
function LoadFailure({ messages, retrying, onRetry }: { messages: string[]; retrying: boolean; onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-background px-3 py-2 text-xs text-foreground">
      <Icon name="CircleX" fallback="Circle" className="size-3.5 shrink-0" style={{ color: STATUS.critical }} aria-hidden />
      <span className="min-w-0 flex-1">{messages.join(" ")}</span>
      <Button size="sm" variant="outline" disabled={retrying} onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

/**
 * Pass `drafts` to keep unsaved edits after the Configurator unmounts (the
 * dashboard does, so they survive tab switches); otherwise it keeps its own.
 * Pass `section` and `onSectionChange` to own the section (the dashboard keeps
 * it in the page address); otherwise it starts at `initialSection` and keeps its own.
 */
export function Configurator({
  initialSection = "workflow",
  section: controlledSection,
  onSectionChange,
  compact = false,
  drafts,
}: {
  initialSection?: Section;
  section?: Section;
  onSectionChange?: (section: Section) => void;
  compact?: boolean;
  drafts?: ConfigDrafts;
}) {
  const rpc = useRpc<Contract>();
  const own = useConfigDrafts();
  const { repos, setRepos, general, setGeneral, workflow, setWorkflow, advancedRepos, setAdvancedRepos, advancedWorkflow, setAdvancedWorkflow, saving, setSaving, status, setStatus, pendingConfig, setPendingConfig, savingRef, clear } = drafts ?? own;
  const config = experimental_useRpcQuery<Contract, "cos_get_config">({ contract: rpcContract, method: "cos_get_config", input: null });
  const settings = experimental_useRpcQuery<Contract, "cos_get_settings">({ contract: rpcContract, method: "cos_get_settings", input: null });
  const [ownSection, setOwnSection] = useState<Section>(initialSection);
  const controlled = controlledSection !== undefined && onSectionChange !== undefined;
  const section = controlled ? controlledSection : ownSection;
  /** Every section change goes through here; re-selecting the current section does nothing (no extra history entry). */
  const selectSection = (next: Section) => {
    if (next === section) return;
    if (controlled) onSectionChange(next);
    else setOwnSection(next);
  };
  const [openRepo, setOpenRepo] = useState<number | null>(null);
  // A "Saved." or error line belongs to this visit; don't show it again after a tab switch.
  useEffect(() => () => setStatus(null), [setStatus]);
  const [retrying, setRetrying] = useState(false);
  const repoKeys = useRowKeys<RepoConfig>();
  // What was asked outlives the opening: the dialog keeps naming the sections while it closes, after their drafts are gone.
  const [confirming, setConfirming] = useState<{ kind: "discard" | "revert"; sections: string[]; offScreen: boolean; open: boolean; confirmed: boolean }>({ kind: "discard", sections: [], offScreen: false, open: false, confirmed: false });
  /** The button that asked, where focus returns when the dialog is cancelled. */
  const confirmOpener = useRef<HTMLElement | null>(null);
  /** The nav button of the section on screen: where focus goes once a confirmed Discard or Revert has removed or disabled the button that asked. */
  const currentSectionButton = useRef<HTMLButtonElement>(null);

  // refetch() resolves on failure, so only returned data can confirm a saved document.
  // Compare the draft identity too: edits made while reloading must remain unsaved.
  useEffect(() => {
    if (!pendingConfig || !config.data || config.error || config.isFetching) return;
    const savedRepos = pendingConfig.repos;
    const savedWorkflow = pendingConfig.workflow;
    const reposConfirmed = savedRepos && config.data.repos === savedRepos.json;
    const workflowConfirmed = savedWorkflow && config.data.workflow === savedWorkflow.json;
    if (!reposConfirmed && !workflowConfirmed) return;
    if (reposConfirmed) setRepos((current) => current === savedRepos.draft ? null : current);
    if (workflowConfirmed) setWorkflow((current) => current === savedWorkflow.draft ? null : current);
    const remaining = {
      ...(!reposConfirmed && savedRepos ? { repos: savedRepos } : {}),
      ...(!workflowConfirmed && savedWorkflow ? { workflow: savedWorkflow } : {}),
    };
    setPendingConfig(Object.keys(remaining).length ? remaining : null);
  }, [config.data, config.error, config.isFetching, pendingConfig, setPendingConfig, setRepos, setWorkflow]);

  // Parsed per JSON text, not per query result: a refetch that returns the same text keeps the same row objects, and so the rows' keys.
  const reposJson = config.data?.repos;
  const workflowJson = config.data?.workflow;
  const projects = useMemo(() => settings.data?.projects ?? [], [settings.data]);
  // Keyed by content: a settings refetch with the same projects must keep the same row objects too.
  const projectsKey = JSON.stringify(projects.map((p) => [p.id, p.remote]));
  // eslint-disable-next-line react-hooks/exhaustive-deps -- projectsKey stands for projects
  const loadedRepos = useMemo(() => (reposJson === undefined ? null : loadRepos(reposJson, projects)), [reposJson, projectsKey]);
  const loadedGeneral = settings.data?.values ?? null;
  const loadedWorkflow = useMemo(() => (workflowJson === undefined ? null : parseWorkflows(workflowJson)), [workflowJson]);
  // A document that fails to load is never shown, edited or saved from here: the fallbacks below would
  // otherwise be written over the stored one.
  const reposError = loadedRepos && !loadedRepos.ok ? loadedRepos.error : null;
  const workflowError = loadedWorkflow && !loadedWorkflow.ok ? loadedWorkflow.error : null;
  const reposBlocked = reposError !== null;
  const workflowBlocked = workflowError !== null;
  // Repositories from 0.4.2 point at workflows built from their old keys; until saved, those are drafts in both documents.
  const converted = useMemo(() => (loadedRepos?.ok && loadedWorkflow?.ok ? loadedRepos.workflows : []), [loadedRepos, loadedWorkflow]);
  const workflowDraft: WorkflowsDocument = workflow ?? (loadedWorkflow?.ok ? addWorkflows(loadedWorkflow.value, converted) : DEFAULT_DOCUMENT);

  // Entries saved without owner/repo show the repository inferred from their project.
  const repoDraft = useMemo(() => repos ?? (loadedRepos?.ok ? loadedRepos.items.map((r) => repoKeys.carry(r, inferIdentity(r, projects))) : []), [repos, loadedRepos, projects, repoKeys]);
  const generalDraft = loadedGeneral ? { ...loadedGeneral, ...general } : null;
  const generalChanges = useMemo(() => general ?? {}, [general]);
  const edited = { repos: !reposBlocked && repos !== null, general: general !== null, workflow: !workflowBlocked && workflow !== null };
  // A conversion is unsaved but is no edit: Discard cannot drop it (every load makes it again), and it locks nothing.
  const dirty = { repos: edited.repos || converted.length > 0, general: edited.general, workflow: edited.workflow || converted.length > 0 };
  // The workflows built for 0.4.2 repositories are saved with the workflow document; while it does not load, an
  // edited repository pointing at one cannot be saved, or it would run the default.
  const unsavable = useMemo(() => new Set(workflowBlocked && repos !== null && loadedRepos?.ok ? loadedRepos.workflows.map((w) => w.id) : []), [workflowBlocked, repos, loadedRepos]);
  const conversionNote = converted.length
    ? `Converted from 0.4.2 settings: ${converted.map((w) => `“${w.name}”`).join(", ")} ${converted.length === 1 ? "is a workflow" : "are workflows"} built from the repository's check command and merge approval. Save to store ${converted.length === 1 ? "it" : "them"}.`
    : null;
  const visualDirty = dirty.repos || dirty.general || dirty.workflow;
  const visualEdited = edited.repos || edited.general || edited.workflow;
  const advancedDirty = advancedRepos !== null || advancedWorkflow !== null;
  // An edited JSON document is checked with the parsers the server uses (its repositories check is stricter
  // still), so what is flagged here is what a save would be refused for.
  const advancedErrors = useMemo(() => {
    const reposResult = advancedRepos === null ? null : loadRepos(advancedRepos);
    const workflowResult = advancedWorkflow === null ? null : parseWorkflows(advancedWorkflow);
    return { repos: reposResult && !reposResult.ok ? reposResult.error : null, workflow: workflowResult && !workflowResult.ok ? workflowResult.error : null };
  }, [advancedRepos, advancedWorkflow]);
  const advancedInvalid = advancedErrors.repos !== null || advancedErrors.workflow !== null;
  // The two editors lock each other, so at most one kind of draft is pending and Save has one meaning.
  const anyDirty = visualDirty || advancedDirty;
  const anyEdited = visualEdited || advancedDirty;
  // A draft made before its document broke must not come back over the repaired one.
  useEffect(() => {
    if (reposBlocked) setRepos(null);
  }, [reposBlocked, setRepos]);
  useEffect(() => {
    if (workflowBlocked) setWorkflow(null);
  }, [workflowBlocked, setWorkflow]);

  const repoIssues = useMemo(() => {
    const issues = validateRepos(repoDraft);
    repoDraft.forEach((r, i) => {
      if (r.workflow && unsavable.has(r.workflow)) (issues[i] ??= []).push("its workflow, built from its 0.4.2 settings, is saved with the workflows, which do not load: repair them in Advanced JSON first");
    });
    return issues;
  }, [repoDraft, unsavable]);
  const workflowIssues = useMemo(() => workflowProblems(workflowDraft), [workflowDraft]);
  // Only what would be sent: a loaded value out of range must not block other edits.
  const generalIssues = useMemo(() => generalSettingsProblems(generalChanges), [generalChanges]);
  const generalErrors = useMemo(() => Object.fromEntries(generalIssues.map((p) => [p.key, p.text])) as Partial<Record<keyof GeneralSettings, string>>, [generalIssues]);
  /**
   * Every blocking problem, by where it is, so the section badges and the save bar can count and point at
   * them; each section lists the problems themselves. `name` is the repository's. Workflow problems are
   * counted as the Workflows editor lists them.
   */
  const problems = useMemo(() => {
    const out: { section: Section; repo?: number; name?: string }[] = [];
    for (const [i, list] of Object.entries(repoIssues)) {
      const r = repoDraft[Number(i)];
      const name = r && r.owner && r.repo ? repoKey(r) : `Repository ${Number(i) + 1}`;
      for (const _ of list) out.push({ section: "repos", repo: Number(i), name });
    }
    for (const _ of new Set(workflowIssues.map(problemKey))) out.push({ section: "workflow" });
    for (const _ of generalIssues) out.push({ section: "general" });
    return out;
  }, [repoIssues, repoDraft, workflowIssues, generalIssues]);
  /** Valid but worth a second look (a limit of 0 starts no new tasks); never blocks saving. */
  const warnings = useMemo(() => saveWarnings(generalChanges, dirty.repos ? repoDraft : null), [generalChanges, dirty.repos, repoDraft]);
  const sectionProblems = (id: Section) => problems.filter((p) => p.section === id).length;
  // The save bar shows a count; expanded, the sections (and repositories) with problems that are not on screen.
  const [barOpen, setBarOpen] = useState(false);
  /** Set when a Workflows summary is used: the editor opens on that workflow and step. Cleared by ordinary navigation. */
  const [reveal, setReveal] = useState<WorkflowReveal | null>(null);
  /** Bumped to bring the first problem in the shown section into view, after it renders. */
  const [seek, setSeek] = useState(0);
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!seek) return;
    const target = content.current?.querySelector<HTMLElement>("[data-problem]");
    // jsdom has no scrollIntoView. Centered, so the sticky save bar does not cover it.
    target?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    target?.querySelector<HTMLElement>("input, select, textarea, button")?.focus({ preventScroll: true });
  }, [seek]);
  const usedBy = useMemo(() => {
    const out: Record<string, string[]> = {};
    for (const r of repoDraft) {
      (out[r.workflow || workflowDraft.default] ??= []).push(repoKey(r) || r.projectId);
    }
    return out;
  }, [repoDraft, workflowDraft]);

  const refetchAll = async () => {
    await Promise.all([config.refetch(), settings.refetch()]);
  };
  /** Refetch never rejects, it sets `error` instead; the catch guards a transport failure. Drafts are not touched. */
  const retry = async () => {
    setRetrying(true);
    try {
      await refetchAll();
    } catch {
      // The banner keeps showing the failed read.
    } finally {
      setRetrying(false);
    }
  };
  useRealtime("cos-changed", () => {
    if (!anyEdited) void refetchAll();
  });

  // Editor setters: an edit replaces the last save's status line.
  const editRepos = (next: RepoConfig[]) => {
    setStatus(null);
    setRepos(next);
  };
  const editWorkflow = (next: WorkflowsDocument) => {
    setStatus(null);
    setWorkflow(next);
  };
  /** Keeps only the settings that differ from the loaded ones; none left means clean. */
  const editGeneral = (next: GeneralSettings) => {
    setStatus(null);
    const diff = loadedGeneral ? generalDiff(loadedGeneral, next) : next;
    setGeneral(Object.keys(diff).length ? diff : null);
  };

  /** Text equal to the loaded document is no draft. */
  const editAdvanced = (doc: "repos" | "workflow", text: string) => {
    setStatus(null);
    if (doc === "repos") setAdvancedRepos(text === config.data?.repos ? null : text);
    else setAdvancedWorkflow(text === config.data?.workflow ? null : text);
  };
  const revertAdvanced = () => {
    setAdvancedRepos(null);
    setAdvancedWorkflow(null);
    setStatus(null);
  };

  /** A deleted workflow's repositories go back to the default, instead of keeping an id a new workflow could reuse. */
  const detachRepos = (id: string) => {
    const next = detachWorkflow(repoDraft, id).repos;
    // Unchanged when no repository used it; also keeps an unloadable repositories JSON from being replaced by [].
    if (next !== repoDraft) setRepos(next.map((r, i) => repoKeys.carry(repoDraft[i]!, r)));
  };

  const discard = () => {
    clear();
    setStatus(null);
  };

  const save = async () => {
    if (savingRef.current || problems.length) return;
    savingRef.current = true;
    setSaving(true);
    setStatus(null);
    try {
      const warnings: string[] = [];
      // The documents go first: the server can still reject them (repos are checked
      // against the project remotes), while validated general settings it cannot.
      let configSaved = false;
      if (dirty.repos || dirty.workflow) {
        const result = await rpc.call("cos_set_config", {
          ...(dirty.repos ? { repos: serializeRepos(repoDraft) } : {}),
          ...(dirty.workflow ? { workflow: serializeWorkflows(workflowDraft) } : {}),
        });
        warnings.push(...result.warnings);
        configSaved = true;
        setPendingConfig({
          ...(dirty.repos ? { repos: { draft: repoDraft, json: serializeRepos(repoDraft) } } : {}),
          ...(dirty.workflow ? { workflow: { draft: workflowDraft, json: serializeWorkflows(workflowDraft) } } : {}),
        });
      }
      if (dirty.general) {
        try {
          await rpc.call("cos_set_settings", generalChanges);
        } catch (error) {
          if (!configSaved) throw error;
          // Confirm written documents independently of whether General can be read or saved.
          await refetchAll().catch(() => {});
          const saved = dirty.repos && dirty.workflow ? "Repositories and workflows" : dirty.repos ? "Repositories" : "Workflows";
          setStatus({ ok: false, text: `${saved} saved${warnings.length ? ` (${warnings.join("; ")})` : ""}; general settings were not: ${errorText(error)}` });
          return;
        }
      }
      await refetchAll();
      // Document drafts are cleared by query confirmation, including on a retry of
      // a partial save. Never replace them with stale query data after a failed read.
      setGeneral((current) => current === general ? null : current);
      setStatus({ ok: true, text: warnings.length ? `Saved. ${warnings.join("; ")}` : "Saved. Changes apply on the next intake and sweep." });
    } catch (error) {
      setStatus({ ok: false, text: errorText(error) });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  /** Sends only the edited JSON documents; the server validates them. */
  const saveAdvanced = async () => {
    if (savingRef.current || advancedInvalid) return;
    savingRef.current = true;
    setSaving(true);
    setStatus(null);
    try {
      const result = await rpc.call("cos_set_config", { ...(advancedRepos !== null ? { repos: advancedRepos } : {}), ...(advancedWorkflow !== null ? { workflow: advancedWorkflow } : {}) });
      await refetchAll();
      setAdvancedRepos(null);
      setAdvancedWorkflow(null);
      setStatus({ ok: true, text: result.warnings.length ? `Saved. ${result.warnings.join("; ")}` : "Saved. Changes apply on the next intake and sweep." });
    } catch (error) {
      setStatus({ ok: false, text: errorText(error) });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const providers = settings.data?.providers ?? [];
  const counts: Record<Section, number | null> = { workflow: null, repos: reposBlocked ? null : repoDraft.length, general: null, access: null, advanced: null };
  const sectionDirty: Record<Section, boolean> = { workflow: dirty.workflow, repos: dirty.repos, general: dirty.general, access: false, advanced: advancedDirty };
  const sectionEdited: Record<Section, boolean> = { workflow: edited.workflow, repos: edited.repos, general: edited.general, access: false, advanced: advancedDirty };
  /** The labels behind the "unsaved" dots, in the section list's order. */
  const dirtySections = SECTIONS.filter((s) => sectionDirty[s.id]).map((s) => s.label);
  const editedSections = SECTIONS.filter((s) => sectionEdited[s.id]).map((s) => s.label);
  const loadErrors: { section: Section; title: string; error: string }[] = [
    ...(reposError !== null ? [{ section: "repos" as const, title: "Repositories", error: reposError }] : []),
    ...(workflowError !== null ? [{ section: "workflow" as const, title: "Workflows", error: workflowError }] : []),
  ];
  // The blocked section explains itself; other sections carry a banner.
  const banner = loadErrors
    .filter((e) => e.section !== section)
    .map((e) => `${e.title} JSON does not load: ${e.error}. ${section === "advanced" ? "Repair it below." : "Repair it in Advanced JSON; until then the visual editor leaves it unchanged and does not save it."}`);
  /** Discard (the save bar) and Revert (Advanced JSON) drop drafts that cannot be got back, so both ask first. */
  const ask = (kind: "discard" | "revert", opener: HTMLElement) => {
    confirmOpener.current = opener;
    // Revert names no sections: it only ever drops the Advanced JSON drafts.
    const sections = kind === "discard" ? editedSections : [];
    const onScreen = SECTIONS.find((s) => s.id === section)?.label;
    setConfirming({ kind, sections, offScreen: sections.some((label) => label !== onScreen), open: true, confirmed: false });
  };
  const confirmCopy = confirming.kind === "discard"
    ? { title: `Discard changes to ${joinNames(confirming.sections)}?`, description: `Your edits go back to the saved values${confirming.offScreen ? ", including in sections not on screen" : ""}. This cannot be undone.`, confirmLabel: "Discard" }
    : { title: "Revert your Advanced JSON edits?", description: "Both documents go back to the saved JSON. This cannot be undone.", confirmLabel: "Revert" };
  const openAdvanced = () => selectSection("advanced");
  const visualSection = section === "workflow" || section === "repos" || section === "general";
  // A JSON save sends only the JSON documents and the server validates them, so the visual
  // problems (which point into sections that are inert right now) don't block it.
  const blocking = advancedDirty ? [] : problems;
  const cautions = advancedDirty ? [] : warnings;
  /** The blocking problems per section, and per repository. */
  const summaries: { key: string; label: string; count: number; section: Section; repo?: number }[] = [];
  for (const p of blocking) {
    const key = p.repo === undefined ? p.section : `${p.section}/${p.repo}`;
    const found = summaries.find((x) => x.key === key);
    if (found) found.count++;
    else summaries.push({ key, label: [SECTIONS.find((x) => x.id === p.section)!.label, p.name].filter(Boolean).join(" · "), count: 1, section: p.section, repo: p.repo });
  }
  const order = (id: Section) => SECTIONS.findIndex((x) => x.id === id);
  summaries.sort((a, b) => order(a.section) - order(b.section));
  // What is on screen lists its own problems: the Workflows and General sections, and the open repository.
  const offScreen = summaries.filter((x) => x.section !== section || (x.section === "repos" && x.repo !== openRepo));
  // Once nothing is left to list, Show starts collapsed again rather than reopening unasked later.
  if (barOpen && !offScreen.length) setBarOpen(false);
  const goToSummary = (x: (typeof summaries)[number]) => {
    selectSection(x.section);
    if (x.section === "workflow") {
      const first = workflowIssues.find((p) => p.workflow !== undefined && p.step !== undefined) ?? workflowIssues.find((p) => p.workflow !== undefined);
      setReveal(first ? { workflow: first.workflow!, step: first.step } : null);
      if (first?.step === undefined) setSeek((n) => n + 1);
      return;
    }
    setReveal(null);
    if (x.repo !== undefined) setOpenRepo(x.repo);
    setSeek((n) => n + 1);
  };

  // A failed refresh keeps the loaded data, so the editor and its drafts stay and the error becomes a banner.
  const failures = Array.from(new Set([config.error, settings.error].filter((e) => e !== null && e !== undefined).map(errorText)));
  if (failures.length && (!config.data || !settings.data)) return <LoadFailure messages={failures} retrying={retrying} onRetry={() => void retry()} />;
  if (!config.data || !settings.data || !generalDraft) return <p className="text-sm text-muted-foreground">Loading configuration…</p>;

  return (
    <div className={cn("flex flex-col gap-4", compact ? "" : "lg:flex-row lg:items-start")}>
      <nav className={cn("flex flex-wrap gap-1", compact ? "flex-row" : "flex-row lg:w-52 lg:shrink-0 lg:flex-col lg:flex-nowrap")} aria-label="Configuration sections">
        {SECTIONS.map((s) => (
          <button
            key={s.id}
            ref={section === s.id ? currentSectionButton : undefined}
            type="button"
            aria-current={section === s.id ? "page" : undefined}
            onClick={() => {
              selectSection(s.id);
              setReveal(null);
            }}
            className={cn("flex shrink-0 items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-sm font-medium transition-colors", section === s.id ? "bg-state-active text-foreground" : "text-muted-foreground hover:bg-state-hover hover:text-foreground")}
          >
            <Icon name={s.icon} fallback="Circle" className="size-4" aria-hidden />
            <span className="flex-1">{s.label}</span>
            {counts[s.id] !== null ? <span className="rounded-full bg-muted px-1.5 text-[11px] tabular-nums text-muted-foreground">{counts[s.id]}</span> : null}
            {sectionProblems(s.id) ? (
              <span aria-label={`${sectionProblems(s.id)} to fix`} className="rounded-full px-1.5 text-[11px] font-semibold text-white tabular-nums" style={{ background: STATUS.critical }}>
                {sectionProblems(s.id)}
              </span>
            ) : sectionDirty[s.id] ? (
              <span aria-label="unsaved" className="size-1.5 rounded-full" style={{ background: STATUS.warning }} />
            ) : null}
          </button>
        ))}
      </nav>
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        {failures.length || pendingConfig ? <LoadFailure messages={[
          ...failures.map((m) => `Could not refresh the configuration: ${m}. Showing the last loaded values.`),
          ...(pendingConfig ? ["Saved configuration has not been confirmed by a successful reload. Your drafts are kept; retry to reload the saved values."] : []),
        ]} retrying={retrying} onRetry={() => void retry()} /> : null}
        <Problems items={banner} />
        {advancedDirty && visualSection ? <Problems tone="warning" items={["You have unsaved Advanced JSON edits. Save or discard them before editing here."]} /> : null}
        {visualSection ? (
          // Inert, not unmounted, so the editors keep their place while the JSON draft is pending.
          <div ref={content} className={cn("flex flex-col gap-3", advancedDirty && "opacity-50")} inert={advancedDirty}>
            {section === "workflow" && workflowBlocked ? <BlockedDocument title="Workflows" error={workflowError} locked={anyEdited} onOpenAdvanced={openAdvanced} /> : null}
            {(section === "workflow" && !workflowBlocked) || (section === "repos" && !reposBlocked) ? <Problems tone="warning" items={conversionNote ? [conversionNote] : []} /> : null}
            {section === "workflow" && !workflowBlocked ? <WorkflowsEditor doc={workflowDraft} onChange={editWorkflow} usedBy={usedBy} onDelete={detachRepos} problems={workflowIssues} reveal={reveal ?? undefined} /> : null}
            {section === "repos" && reposBlocked ? <BlockedDocument title="Repositories" error={reposError} locked={anyEdited} onOpenAdvanced={openAdvanced} /> : null}
            {section === "repos" && !reposBlocked ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs text-muted-foreground">Each repository has its own issue filter, agent and limits, and picks the workflow its tasks run.</p>
                  <Button
                    size="sm"
                    onClick={() => {
                      editRepos([...repoDraft, inferIdentity(blankRepo(projects.length === 1 ? projects[0]!.id : ""), projects)]);
                      setOpenRepo(repoDraft.length);
                    }}
                  >
                    <Icon name="Plus" fallback="Circle" aria-hidden /> Add repository
                  </Button>
                </div>
                {repoDraft.length ? (
                  repoDraft.map((repo, i) => (
                    <RepoEditor
                      key={repoKeys.key(repo)}
                      repo={repo}
                      index={i}
                      problems={repoIssues[i] ?? []}
                      open={openRepo === i}
                      onToggle={() => setOpenRepo(openRepo === i ? null : i)}
                      onChange={(r) => editRepos(repoDraft.map((x, j) => (j === i ? repoKeys.carry(x, r) : x)))}
                      onRemove={() => {
                        editRepos(repoDraft.filter((_, j) => j !== i));
                        setOpenRepo(null);
                      }}
                      projects={projects}
                      providers={providers}
                      defaultProvider={generalDraft.defaultProviderId}
                      workflows={workflowBlocked ? null : workflowDraft}
                    />
                  ))
                ) : (
                  <div className="flex flex-col items-center gap-1.5 rounded-lg border border-dashed border-border px-4 py-8 text-center">
                    <Icon name="FolderGit2" fallback="Circle" className="size-6 text-muted-foreground" aria-hidden />
                    <p className="text-sm font-medium text-foreground">No repositories yet</p>
                    <p className="max-w-md text-xs text-muted-foreground">Add a GitHub repository and the BB project that holds its checkout. Add as many as you like.</p>
                  </div>
                )}
              </>
            ) : null}
            {section === "general" ? <GeneralEditor values={generalDraft} onChange={editGeneral} providers={providers} errors={generalErrors} /> : null}
          </div>
        ) : null}
        {section === "access" ? <AccessEditor token={settings.data.token} onSaved={refetchAll} /> : null}
        {section === "advanced" ? (
          <AdvancedEditor
            repos={config.data.repos}
            workflow={config.data.workflow}
            draftRepos={advancedRepos}
            draftWorkflow={advancedWorkflow}
            errors={advancedErrors}
            onChange={editAdvanced}
            locked={visualEdited}
            saving={saving}
            onSave={() => void saveAdvanced()}
            onRevert={(opener) => ask("revert", opener)}
          />
        ) : null}

        {anyDirty || status ? (
          <div role="region" aria-label="Save bar" className="sticky bottom-0 z-10 flex flex-col gap-1.5 rounded-lg border border-border bg-card px-3 py-2 shadow-sm">
            {anyDirty ? (
              // One row from sm up. Below sm the label shortens to the count and truncates, and Discard and Save take their
              // own row, Discard at the left edge and Save at the right, so a thumb aimed at one does not land on the other.
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="flex min-w-0 items-center gap-1.5 text-sm text-foreground">
                  <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ background: STATUS.warning }} />
                  <span className={cn("truncate", (blocking.length || advancedInvalid) && "hidden sm:inline")}>Unsaved changes in {joinNames(dirtySections)}</span>
                  {blocking.length ? (
                    <span className="truncate text-xs" style={{ color: STATUS.critical }}>
                      <span className="hidden sm:inline">· </span>
                      {blocking.length} to fix<span className="hidden sm:inline"> before saving</span>
                    </span>
                  ) : advancedInvalid ? (
                    <span className="truncate text-xs" style={{ color: STATUS.critical }}>
                      <span className="hidden sm:inline">· </span>
                      JSON to fix<span className="hidden sm:inline"> before saving</span>
                    </span>
                  ) : null}
                </span>
                {blocking.length ? (
                  // With nothing off screen there is nothing to expand: Show brings the section's own list into view.
                  offScreen.length ? (
                    <Button size="sm" variant="ghost" className="shrink-0 px-2" aria-expanded={barOpen} onClick={() => setBarOpen(!barOpen)}>
                      {barOpen ? "Hide" : "Show"}
                    </Button>
                  ) : (
                    <Button size="sm" variant="ghost" className="shrink-0 px-2" onClick={() => setSeek((n) => n + 1)}>
                      Show
                    </Button>
                  )
                ) : null}
                <span className="flex shrink-0 basis-full justify-between gap-1.5 sm:ml-auto sm:basis-auto sm:justify-end">
                  {anyEdited ? (
                    <Button size="sm" variant="outline" disabled={saving} onClick={(e) => ask("discard", e.currentTarget)}>
                      Discard
                    </Button>
                  ) : <span />}
                  <Button size="sm" disabled={saving || blocking.length > 0 || advancedInvalid} onClick={() => void (advancedDirty ? saveAdvanced() : save())}>
                    <Icon name="Save" fallback="Circle" aria-hidden />
                    <span>{saving ? "Saving…" : <>Save<span className="hidden sm:inline"> changes</span></>}</span>
                  </Button>
                </span>
              </div>
            ) : null}
            {anyDirty && barOpen && offScreen.length ? (
              // About three rows, then it scrolls.
              <ul className="flex max-h-[4.5rem] flex-col gap-0.5 overflow-y-auto">
                {offScreen.map((x) => (
                  <li key={x.key}>
                    <button type="button" className="flex items-center gap-1.5 text-left text-xs hover:underline" style={{ color: STATUS.critical }} onClick={() => goToSummary(x)}>
                      <Icon name="CircleAlert" fallback="Circle" className="size-3 shrink-0" aria-hidden />
                      {x.label} · {x.count} to fix
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
            {anyDirty && cautions.length ? (
              <ul aria-label="Warnings" className="flex basis-full flex-col gap-0.5">
                {cautions.slice(0, 5).map((w, i) => (
                  <li key={i}>
                    <button
                      type="button"
                      className="flex items-start gap-1.5 text-left text-xs text-foreground hover:underline"
                      onClick={() => {
                        selectSection(w.section);
                        if (w.repo !== undefined) setOpenRepo(w.repo);
                      }}
                    >
                      <Icon name="TriangleAlert" fallback="Circle" className="mt-0.5 size-3 shrink-0" style={{ color: STATUS.warning }} aria-hidden />
                      <span>
                        <b>{SECTIONS.find((x) => x.id === w.section)?.label}</b> · {w.text}
                      </span>
                    </button>
                  </li>
                ))}
                {cautions.length > 5 ? <li className="text-xs text-muted-foreground">and {cautions.length - 5} more</li> : null}
              </ul>
            ) : null}
            {status ? (
              <span role="status" className="text-xs" style={{ color: status.ok ? STATUS.good : STATUS.critical }}>
                {status.text}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
      <ConfirmDialog
        open={confirming.open}
        title={confirmCopy.title}
        description={confirmCopy.description}
        confirmLabel={confirmCopy.confirmLabel}
        cancelLabel="Keep editing"
        tone="destructive"
        onConfirm={() => {
          setConfirming((c) => ({ ...c, open: false, confirmed: true }));
          if (confirming.kind === "discard") discard();
          else revertAdvanced();
        }}
        onCancel={() => setConfirming((c) => ({ ...c, open: false }))}
        // The dialog has no trigger to return focus to. Cancel returns it to the button that asked; a confirmed answer
        // removes Discard with the save bar, or disables Revert, so focus goes to the section's button instead. So does
        // a cancel after the drafts were cleared some other way while the dialog was open, taking the bar with them.
        restoreFocus={() => {
          const opener = confirmOpener.current;
          (!confirming.confirmed && opener?.isConnected ? opener : currentSectionButton.current)?.focus();
        }}
      />
    </div>
  );
}
