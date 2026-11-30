import { describe, expect, it } from "vitest";
import { parseRepos } from "../src/config";
import type { RepoConfig } from "../src/config";
import { workflowForRepo } from "../src/context";
import { addWorkflows, parseWorkflows, serializeWorkflows, type WorkflowsDocument } from "../src/workflow";
import { blankRepo, saveWarnings, detachWorkflow, generalSettingsProblems, inferIdentity, loadRepos, parseList, parseRepoSlug, selectProject, serializeRepos, validateRepos } from "../src/configModel";

const reposJson = JSON.stringify({
  repos: [
    { owner: "acme", repo: "app", projectId: "proj_1", issueFilter: { labels: ["agent-ready"] }, workflow: "careful" },
    { owner: "acme", repo: "api", projectId: "proj_2" },
  ],
});

describe("configModel", () => {
  it("loads several repos with defaults and round-trips through serialize", () => {
    const loaded = loadRepos(reposJson);
    if (!loaded.ok) throw new Error(loaded.error);
    expect(loaded.items).toHaveLength(2);
    expect(loaded.items[1]!.maxConcurrent).toBe(2);
    expect(loaded.items[1]!.intake).toBe(true);
    expect(loaded.items[0]!.workflow).toBe("careful");
    const again = loadRepos(serializeRepos(loaded.items));
    expect(again).toEqual(loaded);
    const server = parseRepos(serializeRepos(loaded.items));
    if (!server.ok) throw new Error(server.error);
    expect(server.value.map((r) => `${r.owner}/${r.repo}`)).toEqual(["acme/app", "acme/api"]);
  });

  // A repository limit of 0 is valid and starts no new tasks there (#125). The repos
  // document loads through this schema, so rejecting 0 would fail every repository.
  it("loads, validates and round-trips a repository limit of 0", () => {
    const loaded = loadRepos(JSON.stringify({ repos: [{ owner: "acme", repo: "app", projectId: "proj_1", maxConcurrent: 0 }, { owner: "acme", repo: "api", projectId: "proj_2" }] }));
    if (!loaded.ok) throw new Error(loaded.error);
    expect(loaded.items.map((r) => r.maxConcurrent)).toEqual([0, 2]);
    expect(validateRepos(loaded.items)).toEqual({});
    expect(loadRepos(serializeRepos(loaded.items))).toEqual(loaded);
  });

  it("keeps entries that only miss their identity so they can be fixed", () => {
    const loaded = loadRepos(JSON.stringify({ repos: [{ owner: "acme", repo: "app", projectId: "" }, { owner: "acme", repo: "api", projectId: "p" }] }));
    if (!loaded.ok) throw new Error(loaded.error);
    expect(loaded.items.map((r) => r.projectId)).toEqual(["", "p"]);
    expect(validateRepos(loaded.items)[0]!.join(" ")).toMatch(/BB project/);
    expect(loadRepos(JSON.stringify({ repos: [{ owner: "a", repo: "b", projectId: "p", maxConcurrent: "lots" }] })).ok).toBe(false);
  });

  it("reports load errors instead of throwing", () => {
    expect(loadRepos("{nope").ok).toBe(false);
    expect(loadRepos("").ok).toBe(true);
  });

  it("drops blank optional strings when serializing", () => {
    const repo = { ...blankRepo("proj_1"), owner: "acme", repo: "app", model: "  ", providerId: " codex " };
    const out = JSON.parse(serializeRepos([repo])).repos[0];
    expect(out.model).toBeUndefined();
    expect(out.providerId).toBe("codex");
  });

  it("round-trips a repository that turns issue comments off", () => {
    const repo = { ...blankRepo("proj_1"), owner: "acme", repo: "app", issueComments: false };
    expect(JSON.parse(serializeRepos([repo])).repos[0].issueComments).toBe(false);
    const loaded = loadRepos(serializeRepos([repo]));
    if (!loaded.ok) throw new Error(loaded.error);
    expect(loaded.items[0]!.issueComments).toBe(false);
  });

  it("round-trips a repository's issue order", () => {
    const repo = { ...blankRepo("proj_1"), owner: "acme", repo: "app", issueOrder: "newest" as const };
    const loaded = loadRepos(serializeRepos([repo]));
    if (!loaded.ok) throw new Error(loaded.error);
    expect(loaded.items[0]!.issueOrder).toBe("newest");
  });

  it("round-trips a repository's choice of brief comments", () => {
    const repo = { ...blankRepo("proj_1"), owner: "acme", repo: "app", briefComments: "none" as const };
    const loaded = loadRepos(serializeRepos([repo]));
    if (!loaded.ok) throw new Error(loaded.error);
    expect(loaded.items[0]!.briefComments).toBe("none");
  });

  it("starts new repos with defaults and a blank identity", () => {
    expect(blankRepo()).toMatchObject({ owner: "", repo: "", projectId: "", intake: true, issueComments: true, briefComments: "trusted", issueOrder: "oldest", maxConcurrent: 2 });
  });

  it("does not let the seeded placeholder entry block saving", () => {
    const loaded = loadRepos(JSON.stringify({ repos: [{ projectId: "proj_xxxxxxxxxx", issueFilter: { labels: ["agent-ready"] }, maxConcurrent: 2 }] }));
    if (!loaded.ok) throw new Error(loaded.error);
    expect(validateRepos(loaded.items)).toEqual({});
    expect(validateRepos([{ ...loaded.items[0]!, projectId: "" }])[0]).toBeTruthy();
  });

  it("loads 0.4.2 entries with their old keys folded in and a workflow of their own", () => {
    const loaded = loadRepos(JSON.stringify({ repos: [{ projectId: "p", checkCommand: "make test", allow: { intake: false } }, { owner: "acme", repo: "app", projectId: "q", mergeFilter: { requireApproval: false } }] }));
    if (!loaded.ok) throw new Error(loaded.error);
    expect(loaded.items[0]).toMatchObject({ intake: false, workflow: "repo-p" });
    expect(loaded.items[1]).toMatchObject({ intake: true, workflow: "repo-acme-app" });
    expect(loaded.workflows.map((w) => [w.id, w.name])).toEqual([["repo-p", "p (converted)"], ["repo-acme-app", "acme/app (converted)"]]);
    expect(loaded.workflows[0]!.steps.find((s) => s.type === "check")).toMatchObject({ command: "make test" });
  });

  it("names a converted entry after the repository its project points at, as the server does", () => {
    const raw = JSON.stringify({ repos: [{ projectId: "p", checkCommand: "make test" }, { projectId: "q", checkCommand: "make test" }] });
    const loaded = loadRepos(raw, [{ id: "p", remote: "git@github.com:Acme/App.git" }, { id: "q", remote: null }]);
    if (!loaded.ok) throw new Error(loaded.error);
    expect(loaded.workflows.map((w) => [w.id, w.name])).toEqual([["repo-acme-app", "Acme/App (converted)"], ["repo-q", "q (converted)"]]);
    expect(loaded.items.map((r) => [r.owner, r.repo, r.workflow])).toEqual([["", "", "repo-acme-app"], ["", "", "repo-q"]]);
    const server = parseRepos(raw, new Map([["p", "git@github.com:Acme/App.git"]]));
    expect(server.ok && server.value[0]!.workflow).toBe("repo-acme-app");
  });

  it("saves a 0.4.2 entry as a repository and a workflow that run the same, without the old keys", () => {
    const legacy = { owner: "acme", repo: "app", projectId: "p", checkCommand: "npm test", mergeFilter: { requireApproval: false }, allow: { intake: false, openPr: true } };
    const raw = JSON.stringify({ repos: [legacy] });
    const before = parseRepos(raw);
    if (!before.ok) throw new Error(before.error);
    const stored = parseWorkflows("");
    if (!stored.ok) throw new Error(stored.error);
    const effective = (repos: RepoConfig[], doc: WorkflowsDocument) => workflowForRepo({ workflows: doc }, repos[0]);

    const loaded = loadRepos(raw);
    if (!loaded.ok) throw new Error(loaded.error);
    const savedRepos = serializeRepos(loaded.items);
    const savedWorkflows = serializeWorkflows(addWorkflows(stored.value, loaded.workflows));
    for (const gone of ["checkCommand", "mergeFilter", "allow"]) expect(JSON.parse(savedRepos).repos[0]).not.toHaveProperty(gone);

    const after = parseRepos(savedRepos);
    const afterDoc = parseWorkflows(savedWorkflows);
    if (!after.ok || !afterDoc.ok) throw new Error("does not load");
    expect(after.workflows).toEqual([]);
    expect(after.warnings).toEqual([]);
    expect(after.value[0]!.intake).toBe(false);
    expect(effective(after.value, afterDoc.value)).toEqual(effective(before.value, addWorkflows(stored.value, before.workflows)));
    expect(effective(after.value, afterDoc.value).steps.find((s) => s.type === "check")).toMatchObject({ command: "npm test" });
  });

  it("validates missing identity, duplicates and project", () => {
    const loaded = loadRepos(reposJson);
    if (!loaded.ok) throw new Error();
    const issues = validateRepos([...loaded.items, { ...loaded.items[0]! }, blankRepo()]);
    expect(issues[0]).toBeUndefined();
    expect(issues[2]).toContain("duplicate of entry 1");
    expect(issues[3]!.join(" ")).toMatch(/owner\/repo/);
    expect(issues[3]!.join(" ")).toMatch(/BB project/);
  });

  it("parses repo slugs from several forms", () => {
    expect(parseRepoSlug("acme/app")).toEqual({ owner: "acme", repo: "app" });
    expect(parseRepoSlug("https://github.com/acme/app.git")).toEqual({ owner: "acme", repo: "app" });
    expect(parseRepoSlug("git@github.com:acme/app.git")).toEqual({ owner: "acme", repo: "app" });
    expect(parseRepoSlug("acme")).toBeNull();
    expect(parseList("a, b ,,c")).toEqual(["a", "b", "c"]);
  });

});

describe("project-inferred repository", () => {
  const projects = [
    { id: "proj_a", remote: "git@github.com:acme/app.git" },
    { id: "proj_b", remote: "https://github.com/acme/api" },
    { id: "proj_gl", remote: "https://gitlab.com/acme/x.git" },
  ];

  it("loads a projectId-only entry and shows the inferred repository", () => {
    const loaded = loadRepos(JSON.stringify({ repos: [{ projectId: "proj_a" }] }));
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.items[0]).toMatchObject({ owner: "", repo: "" });
    const shown = inferIdentity(loaded.items[0]!, projects);
    expect(`${shown.owner}/${shown.repo}`).toBe("acme/app");
    expect(validateRepos([shown])).toEqual({});
  });

  it("fills the repository when a project is picked, and follows project changes", () => {
    const picked = selectProject(blankRepo(), "proj_a", projects);
    expect(`${picked.owner}/${picked.repo}`).toBe("acme/app");
    const moved = selectProject(picked, "proj_b", projects);
    expect(`${moved.owner}/${moved.repo}`).toBe("acme/api");
    const noRemote = selectProject(moved, "proj_gl", projects);
    expect(noRemote).toMatchObject({ projectId: "proj_gl", owner: "", repo: "" });
  });

  it("keeps a repository the user typed by hand", () => {
    const manual = { ...blankRepo("proj_a"), owner: "acme", repo: "fork" };
    expect(selectProject(manual, "proj_b", projects)).toMatchObject({ projectId: "proj_b", owner: "acme", repo: "fork" });
  });
});

describe("generalSettingsProblems", () => {
  it("finds nothing in valid changes or none", () => {
    expect(generalSettingsProblems({})).toEqual([]);
    // A total of 0 is deliberate: it starts no new tasks, unlike Pause everything it holds no running step (#125).
    expect(generalSettingsProblems({ stallThresholdMinutes: 1440, maxConcurrentTotal: 0, defaultModel: "m".repeat(200), notifyPush: false })).toEqual([]);
  });

  it("words what cos_set_settings would reject, by setting", () => {
    expect(generalSettingsProblems({ maxConcurrentTotal: -1, stallThresholdMinutes: 5000, intakeIntervalMinutes: 2.5, defaultProviderId: "p".repeat(201), defaultModel: "m".repeat(201) })).toEqual([
      { key: "maxConcurrentTotal", text: "Max tasks across all repos must be between 0 and 100" },
      { key: "stallThresholdMinutes", text: "Stalled after (minutes) must be between 1 and 1440" },
      { key: "intakeIntervalMinutes", text: "Intake every (minutes) must be a whole number" },
      { key: "defaultProviderId", text: "Default provider is longer than 200 characters" },
      { key: "defaultModel", text: "Default model is longer than 200 characters" },
    ]);
  });
});

describe("saveWarnings (#125)", () => {
  const repo = (owner: string, maxConcurrent: number) => ({ ...blankRepo("proj"), owner, repo: "app", maxConcurrent });

  it("warns, without blocking, when the changes set the total to 0", () => {
    expect(saveWarnings({ maxConcurrentTotal: 0 }, null)).toEqual([{ section: "general", text: "Max tasks across all repos is 0: no new tasks will start until you raise it." }]);
  });

  it("warns for each repository in a pending draft whose limit is 0, naming it", () => {
    expect(saveWarnings({}, [repo("acme", 2), repo("beta", 0), { ...blankRepo("proj"), maxConcurrent: 0 }])).toEqual([
      { section: "repos", repo: 1, text: "beta/app: Max concurrent tasks is 0: no new tasks will start in this repository." },
      { section: "repos", repo: 2, text: "Repository 3: Max concurrent tasks is 0: no new tasks will start in this repository." },
    ]);
  });

  it("ignores the placeholder entry, which the server ignores too", () => {
    expect(saveWarnings({}, [{ ...repo("owner", 0), repo: "repo" }])).toEqual([]);
  });

  it("finds nothing for limits above 0, untouched settings, or no repository draft", () => {
    expect(saveWarnings({ maxConcurrentTotal: 4, stallThresholdMinutes: 10 }, [repo("acme", 1)])).toEqual([]);
    expect(saveWarnings({}, null)).toEqual([]);
  });
});

describe("detachWorkflow", () => {
  const repo = (owner: string, workflow?: RepoConfig["workflow"]) => ({ ...blankRepo("proj"), owner, repo: "app", ...(workflow !== undefined ? { workflow } : {}) });

  it("clears only repositories set to the deleted workflow", () => {
    const repos = [repo("a", "gone"), repo("b", "other"), repo("c")];
    const { repos: next, detached } = detachWorkflow(repos, "gone");
    expect(next[0]!.workflow).toBeUndefined();
    expect(next.slice(1)).toEqual(repos.slice(1));
    expect(next[1]).toBe(repos[1]);
    expect(detached.map((r) => r.owner)).toEqual(["a"]);
    expect(JSON.parse(serializeRepos(next)).repos[0]).not.toHaveProperty("workflow");
  });

  it("returns the same array when no repository uses it", () => {
    const repos = [repo("a", "other"), repo("b")];
    const result = detachWorkflow(repos, "gone");
    expect(result.repos).toBe(repos);
    expect(result.detached).toEqual([]);
  });
});

describe("loadRepos against the server's parseRepos", () => {
  // Advanced JSON keeps Save off while loadRepos fails, so it must never fail on a document the server accepts.
  it("loads every repositories document the server accepts", async () => {
    const { parseRepos } = await import("../src/config");
    const accepted = [
      "",
      "  \n",
      "{}",
      '{"repos": []}',
      '{"repos": [{"projectId": "proj_1"}]}',
      '{"repos": [{"owner": "acme", "repo": "app", "projectId": "proj_1", "issueFilter": {"labels": []}}]}',
      '{"repos": [{"owner": "owner", "repo": "repo", "projectId": "proj_xxxxxxxxxx"}]}',
      '{"repos": [{"owner": "acme", "repo": "app", "projectId": "p"}, {"owner": "acme", "repo": "app", "projectId": "p"}]}',
      // Settings from 0.4.2 and per-repo stage settings from unreleased versions, converted on load.
      '{"repos": [{"owner": "acme", "repo": "app", "projectId": "p", "checkCommand": "npm test", "allow": {"intake": true, "openPr": true, "merge": false}}]}',
      '{"repos": [{"owner": "acme", "repo": "app", "projectId": "p", "workflow": {"verify": {"command": "npm test", "maxAttempts": 3}, "review": {"enabled": false}}}]}',
      '{"repos": [{"owner": "acme", "repo": "app", "projectId": "p", "issueFilter": {"labels": ["a"], "assignee": ""}}]}',
    ];
    for (const raw of accepted) {
      expect(parseRepos(raw).ok, raw).toBe(true);
      expect(loadRepos(raw).ok, raw).toBe(true);
    }
  });

  it("fails on what the server rejects outright", () => {
    const longCheck = JSON.stringify({ repos: [{ owner: "acme", repo: "app", projectId: "p", checkCommand: "x".repeat(2001) }] });
    for (const raw of ["{", "[]", '{"repos": "none"}', '{"repos": [{"owner": "acme", "repo": "app", "projectId": "p", "maxConcurrent": -1}]}', longCheck]) expect(loadRepos(raw).ok, raw).toBe(false);
  });
});
