// Typed configuration parsed from plugin settings. Repos are stored as a JSON
// document in a multiline string setting (validated here).
import { z } from "zod";
import { CHECK_COMMAND_MAX, fromLegacyRepo, type LegacyDelivery, type Workflow } from "./workflow";

export const issueFilterSchema = z.object({
  labels: z.array(z.string()).default([]),
  /** GitHub login the issue must be assigned to (e.g. a bot account). */
  assignee: z.string().optional(),
});

export const repoConfigSchema = z.object({
  /** GitHub owner. Optional: inferred from the BB project's git remote. */
  owner: z.string().min(1).optional(),
  /** GitHub repository name. Optional: inferred from the BB project's git remote. */
  repo: z.string().min(1).optional(),
  /** BB project id whose checkout hosts the work (see `bb project list`). */
  projectId: z.string().min(1),
  /** Host that owns the checkout. Defaults to the project's default source host. */
  hostId: z.string().optional(),
  /** Pick up matching issues automatically. Off: only tasks you start. */
  intake: z.boolean().default(true),
  issueFilter: issueFilterSchema.default({ labels: ["agent-ready"] }),
  /**
   * Which matching issues intake takes first, by when they were opened:
   * "oldest" (a first-in, first-out queue) or "newest".
   */
  issueOrder: z.enum(["oldest", "newest"]).default("oldest"),
  /** Comment on the GitHub issue when an agent starts and when a PR opens. Off: no issue comments. */
  issueComments: z.boolean().default(true),
  /**
   * Which issue comments the agent's brief quotes: "trusted" only the
   * repository's owner, members and collaborators; "all" everyone's; "none" no
   * comments. Separate from issueComments, which is about what Chief of Staff posts.
   */
  briefComments: z.enum(["trusted", "all", "none"]).default("trusted"),
  maxConcurrent: z.number().int().min(0).default(2),
  providerId: z.string().optional(),
  model: z.string().optional(),
  reasoningLevel: z.string().optional(),
  permissionMode: z.enum(["accept-edits", "auto", "full"]).default("auto"),
  /** GitHub logins asked to review the pull requests Chief of Staff opens. */
  reviewers: z.array(z.string()).default([]),
  /** How Ship merges when its action is "merge". */
  mergeStrategy: z.enum(["merge", "squash", "rebase"]).default("squash"),
  /**
   * The workflow this repository runs (an id from the workflow setting; empty
   * = the default). A repository from 0.4.2 gets a workflow of its own, built
   * from its old keys when the settings are read (see `legacyDelivery`).
   */
  workflow: z.string().min(1).optional(),
});
/** A repo entry with owner/repo resolved (explicitly or from the project remote). */
export type RepoConfig = z.output<typeof repoConfigSchema> & { owner: string; repo: string };
export type IssueFilter = z.output<typeof issueFilterSchema>;

/** Branches Chief of Staff names start with this. */
export const BRANCH_PREFIX = "cos/";

/**
 * Fold the keys of a 0.4.2 repo entry that are not about delivery into the
 * current shape: `allow.intake: false` pauses intake (an explicit `intake`
 * wins) and `issueFilter` keeps only labels and assignee. The delivery keys
 * (`checkCommand`, `mergeFilter`, and per-repo stage settings in `workflow`)
 * are read by `legacyDelivery` and dropped here, like every other legacy key
 * (deploy, release, routines-only options). An entry that names a workflow
 * is current: only its stray `checkCommand` is dropped.
 */
export function migrateLegacyRepo(entry: unknown): unknown {
  if (!entry || typeof entry !== "object") return entry;
  const e = { ...(entry as Record<string, unknown>) };
  if (typeof e.workflow === "string") {
    delete e.checkCommand;
    return e;
  }
  if (isRecord(e.workflow)) delete e.workflow;
  const allow = e.allow as { intake?: unknown } | undefined;
  if (allow?.intake === false && e.intake === undefined) e.intake = false;
  const filter = e.issueFilter as Record<string, unknown> | undefined;
  if (filter) e.issueFilter = { labels: filter.labels, ...(filter.assignee ? { assignee: filter.assignee } : {}) };
  return e;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * What a repo entry from before stored workflows says about delivery: 0.4.2's
 * `checkCommand` and `mergeFilter.requireApproval: false`, or the check command
 * (`verify.command`) and merge approval (`ship.requireApproval`) of per-repo
 * stage settings, which win. `delivery` is null when it says nothing, and
 * always for an entry that names a workflow. `ignored` lists the stage
 * settings that have no equivalent ("review.enabled"); `reenabled` is true
 * when one of them switched a stage off, which now runs. `error` is set when
 * they cannot make a workflow (a check command too long for a check step).
 */
export function legacyDelivery(entry: unknown): { delivery: LegacyDelivery | null; ignored: string[]; reenabled: boolean; error?: string } {
  if (!isRecord(entry) || typeof entry.workflow === "string") return { delivery: null, ignored: [], reenabled: false };
  const delivery: LegacyDelivery = {};
  const ignored: string[] = [];
  let reenabled = false;
  if (typeof entry.checkCommand === "string" && entry.checkCommand.trim()) delivery.checkCommand = entry.checkCommand.trim();
  if (isRecord(entry.mergeFilter) && entry.mergeFilter.requireApproval === false) delivery.requireApproval = false;
  if (isRecord(entry.workflow)) {
    for (const [stage, fields] of Object.entries(entry.workflow)) {
      if (!isRecord(fields)) {
        ignored.push(stage);
        continue;
      }
      for (const [field, value] of Object.entries(fields)) {
        if (stage === "verify" && field === "command" && typeof value === "string") {
          if (value.trim()) delivery.checkCommand = value.trim();
        } else if (stage === "ship" && field === "requireApproval" && typeof value === "boolean") {
          delivery.requireApproval = value;
        } else {
          ignored.push(`${stage}.${field}`);
          if (field === "enabled" && value === false) reenabled = true;
        }
      }
    }
  }
  if (delivery.checkCommand && delivery.checkCommand.length > CHECK_COMMAND_MAX) return { delivery: null, ignored, reenabled, error: `the check command is longer than ${CHECK_COMMAND_MAX} characters` };
  return { delivery: Object.keys(delivery).length ? delivery : null, ignored, reenabled };
}

/**
 * The id and workflow a repository from 0.4.2 runs, named after it (or, while
 * owner/repo are blank, after its project). An id in `taken` gets a numbered
 * suffix; the new id is added to `taken`.
 */
export function legacyWorkflow(delivery: LegacyDelivery, repo: { owner: string; repo: string; projectId: string }, taken: Set<string>): Workflow {
  const named = Boolean(repo.owner.trim() && repo.repo.trim());
  const slug = (named ? `${repo.owner}-${repo.repo}` : repo.projectId).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 34);
  const base = `repo-${slug}`;
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base.slice(0, 40 - String(n).length - 1)}-${n}`;
  taken.add(id);
  return fromLegacyRepo(delivery, id, `${named ? `${repo.owner}/${repo.repo}` : repo.projectId} (converted)`);
}

export const reposDocumentSchema = z.object({ repos: z.array(z.preprocess(migrateLegacyRepo, repoConfigSchema)).default([]) });

/** projectId of the seeded example entry; ignored until edited. */
export const PLACEHOLDER_PROJECT_ID = "proj_xxxxxxxxxx";

export const SEED_REPOS = {
  repos: [
    {
      projectId: PLACEHOLDER_PROJECT_ID,
      issueFilter: { labels: ["agent-ready"] },
      maxConcurrent: 2,
    },
  ],
};

export type ParseResult<T> = { ok: true; value: T; warnings: string[] } | { ok: false; error: string };

function parseJsonDocument<T>(raw: string, schema: z.ZodType<T>, emptyValue: T): ParseResult<T> {
  const text = raw.trim();
  if (!text) return { ok: true, value: emptyValue, warnings: [] };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) return { ok: false, error: parsed.error.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`).join("; ") };
  return { ok: true, value: parsed.data, warnings: [] };
}

/** True for the seeded example entry (old seeds used owner/repo "owner/repo"). */
export function isPlaceholderRepo(entry: { projectId: string; owner?: string; repo?: string }): boolean {
  return entry.projectId === PLACEHOLDER_PROJECT_ID || (entry.owner === "owner" && entry.repo === "repo");
}

/** Parse "owner/repo" out of a github.com remote URL (https, ssh, or scp-style). */
export function parseGitHubRemote(url: string | null | undefined): { owner: string; repo: string } | null {
  if (!url) return null;
  const match = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|[^@/\s]+@)?(?:www\.)?github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url.trim());
  if (!match) return null;
  return { owner: match[1], repo: match[2] };
}

/** BB project id -> git remote URL, used to infer owner/repo. */
export type ProjectRemotes = ReadonlyMap<string, string | null>;

/** Parsed repos, with the workflows built for repositories from 0.4.2 (which point at them by id). */
export type ReposResult = { ok: true; value: RepoConfig[]; workflows: Workflow[]; warnings: string[] } | { ok: false; error: string };

/**
 * Parse the repos document. Entries without `owner`/`repo` take them from the
 * BB project's GitHub remote. Without `projects` (synchronous settings
 * validation) such entries still validate but are left out of the result.
 * A repository from 0.4.2 gets a workflow built from its old keys
 * (`legacyWorkflow`), returned in `workflows`; the settings are never rewritten.
 */
export function parseRepos(raw: string, projects?: ProjectRemotes): ReposResult {
  const result = parseJsonDocument(raw, reposDocumentSchema, { repos: [] });
  if (!result.ok) return result;
  // The schema drops the old keys; read them from the raw entries (same order).
  const rawEntries = raw.trim() ? ((JSON.parse(raw) as { repos?: unknown }).repos as unknown[] | undefined) ?? [] : [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  const repos: RepoConfig[] = [];
  const workflows: Workflow[] = [];
  const taken = new Set<string>();
  for (const [i, entry] of result.value.repos.entries()) {
    // Placeholder entries from the seed are ignored until edited.
    if (isPlaceholderRepo(entry)) {
      warnings.push("placeholder repo entry ignored");
      continue;
    }
    const { delivery, ignored, reenabled, error } = legacyDelivery(rawEntries[i]);
    if (error) return { ok: false, error: `repos.${i}: ${error}` };
    const remote = projects?.has(entry.projectId) ? parseGitHubRemote(projects.get(entry.projectId)) : null;
    const owner = entry.owner ?? remote?.owner;
    const name = entry.repo ?? remote?.repo;
    if (!owner || !name) {
      if (!projects) continue; // resolved later, when the project list is available
      warnings.push(
        projects.has(entry.projectId)
          ? `project ${entry.projectId} has no GitHub remote; set owner and repo explicitly`
          : `project ${entry.projectId} not found; set owner and repo explicitly or fix projectId`,
      );
      continue;
    }
    if (remote && (remote.owner.toLowerCase() !== owner.toLowerCase() || remote.repo.toLowerCase() !== name.toLowerCase())) {
      warnings.push(`${owner}/${name} differs from project ${entry.projectId} remote ${remote.owner}/${remote.repo}`);
    }
    const repo: RepoConfig = { ...entry, owner, repo: name };
    const key = repoKey(repo);
    if (seen.has(key)) {
      warnings.push(`duplicate repo ${key} ignored`);
      continue;
    }
    seen.add(key);
    if (ignored.length) {
      warnings.push(`${key}: the old stage settings ${ignored.join(", ")} are ignored${reenabled ? " (a step they switched off runs again)" : ""}; only the check command and merge approval are kept`);
    }
    if (delivery) {
      // A stored workflow with the same id wins (addWorkflows), as it does once this one is saved.
      const workflow = legacyWorkflow(delivery, repo, taken);
      workflows.push(workflow);
      repo.workflow = workflow.id;
      warnings.push(`${key} runs workflow "${workflow.id}", built from its 0.4.2 settings; save the settings in Configure to store it`);
    }
    repos.push(repo);
  }
  return { ok: true, value: repos, workflows, warnings };
}

export function repoKey(repo: { owner: string; repo: string }): string {
  return `${repo.owner}/${repo.repo}`;
}

export function slugify(text: string, max = 40): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
  return slug || "issue";
}

export function issueBranchName(issueNumber: number, title: string): string {
  return `${BRANCH_PREFIX}issue-${issueNumber}-${slugify(title)}`;
}
