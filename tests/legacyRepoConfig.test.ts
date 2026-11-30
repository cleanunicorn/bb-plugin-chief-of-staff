// What a 0.4.2 repos document runs. 0.4.2 had no workflows: `checkCommand`,
// `mergeFilter.requireApproval` and `allow.intake` were the repo's only say in
// how a task is delivered. These tests pin the workflow such a repo gets, so
// changing how it is built cannot change what it does.
import { describe, expect, it } from "vitest";
import { parseRepos, type RepoConfig } from "../src/config";
import { workflowForRepo } from "../src/context";
import { stepForStage } from "../src/roster";
import { DEFAULT_INSTRUCTIONS, addWorkflows, parseWorkflows, type Workflow } from "../src/workflow";

/** The repo `acme/app` from a repos document, and the workflow it runs. */
function load(entry: Record<string, unknown>, workflowSetting = ""): { repo: RepoConfig; workflow: Workflow } {
  const repos = parseRepos(JSON.stringify({ repos: [{ owner: "acme", repo: "app", projectId: "proj_1", ...entry }] }));
  if (!repos.ok) throw new Error(repos.error);
  const workflows = parseWorkflows(workflowSetting);
  if (!workflows.ok) throw new Error(workflows.error);
  const repo = repos.value[0]!;
  return { repo, workflow: workflowForRepo({ workflows: addWorkflows(workflows.value, repos.workflows) }, repo) };
}

const plan = { id: "plan", name: "Plan", type: "agent", instructions: DEFAULT_INSTRUCTIONS.plan, next: ["build"], writes: false, agents: 1, approval: true, verdict: false, maxRounds: 2, chooses: [] };
const build = (next: string) => ({ id: "build", name: "Build", type: "agent", instructions: DEFAULT_INSTRUCTIONS.build, next: [next], writes: true, agents: 1, approval: false, verdict: false, maxRounds: 2, chooses: [] });
const verify = (command: string) => ({ id: "verify", name: "Verify", type: "check", instructions: "", next: ["review"], command, timeoutMinutes: 30, onFail: "build", maxAttempts: 2 });
const review = { id: "review", name: "Review", type: "agent", instructions: DEFAULT_INSTRUCTIONS.review, next: ["ship"], writes: false, agents: 1, approval: false, verdict: true, onFail: "build", maxRounds: 2, chooses: [] };
const ship = (requireApproval: boolean) => ({ id: "ship", name: "Ship", type: "ship", instructions: "", next: [], action: "pr", draft: false, watchCi: false, requireApproval, onFail: "build", maxAttempts: 2 });

const legacy = { checkCommand: "npm test", mergeFilter: { requireApproval: false, onlyOwnBranches: true }, allow: { intake: false, openPr: true, merge: true } };

describe("a 0.4.2 repos document", () => {
  it("runs its check command, without the merge approval, and keeps intake off", () => {
    const { repo, workflow } = load(legacy);
    expect(repo.intake).toBe(false);
    expect(workflow.id).toBe("repo-acme-app");
    expect(workflow.name).toBe("acme/app (converted)");
    expect(workflow.steps).toEqual([plan, build("verify"), verify("npm test"), review, ship(false)]);
  });

  it("lifts the merge approval in a workflow of its own when there is no check command", () => {
    const { repo, workflow } = load({ mergeFilter: { requireApproval: false } });
    expect(repo.intake).toBe(true);
    expect(workflow.id).toBe("repo-acme-app");
    expect(workflow.steps).toEqual([plan, build("review"), review, ship(false)]);
  });

  it("keeps the merge approval when only the check command is set", () => {
    const { repo, workflow } = load({ checkCommand: "  make test " });
    expect(repo.intake).toBe(true);
    expect(workflow.id).toBe("repo-acme-app");
    expect(workflow.steps).toEqual([plan, build("verify"), verify("make test"), review, ship(true)]);
  });

  it("reads the check command and merge approval of per-repo stage settings the same way", () => {
    const { workflow } = load({ workflow: { verify: { command: "npm test" }, ship: { requireApproval: false } } });
    expect(workflow.id).toBe("repo-acme-app");
    expect(workflow.steps).toEqual([plan, build("verify"), verify("npm test"), review, ship(false)]);
  });

  it("is not built from a customised default workflow", () => {
    const custom = JSON.stringify({ default: "mine", workflows: [{ id: "mine", name: "Mine", steps: [{ id: "write", name: "Write", type: "agent", writes: true, instructions: "Just do it" }] }] });
    const { repo, workflow } = load(legacy, custom);
    expect(repo.intake).toBe(false);
    expect(workflow.id).toBe("repo-acme-app");
    expect(workflow.steps).toEqual([plan, build("verify"), verify("npm test"), review, ship(false)]);
  });

  it("runs the default workflow when it sets neither a check command nor the merge approval", () => {
    const { repo, workflow } = load({ allow: { intake: false }, mergeFilter: { requireApproval: true } });
    expect(repo.intake).toBe(false);
    expect(workflow.id).toBe("default");
  });

  it("prefers per-repo stage settings over 0.4.2 keys, and an explicit intake over allow.intake", () => {
    const { repo, workflow } = load({ ...legacy, intake: true, workflow: { verify: { command: "make check" }, ship: { requireApproval: true } } });
    expect(repo.intake).toBe(true);
    expect(workflow.steps).toEqual([plan, build("verify"), verify("make check"), review, ship(true)]);
  });

  // Such an entry is never from 0.4.2 itself; its old keys, allow.intake included, are dropped.
  it("runs the workflow a repo names, ignoring its 0.4.2 keys", () => {
    const { repo, workflow } = load({ ...legacy, workflow: "default" });
    expect(repo.intake).toBe(true);
    expect(workflow.id).toBe("default");
  });

  it("names the workflow after the repository, read from the project when the entry has none", () => {
    const idOf = (entry: Record<string, unknown>, projects?: Map<string, string>) => {
      const repos = parseRepos(JSON.stringify({ repos: [{ projectId: "proj_1", checkCommand: "npm test", ...entry }] }), projects);
      if (!repos.ok) throw new Error(repos.error);
      const workflows = parseWorkflows("");
      if (!workflows.ok) throw new Error(workflows.error);
      const workflow = workflowForRepo({ workflows: addWorkflows(workflows.value, repos.workflows) }, repos.value[0]!);
      return [workflow.id, workflow.name];
    };
    expect(idOf({ owner: "Acme_Corp", repo: "My.App" })).toEqual(["repo-acme_corp-my-app", "Acme_Corp/My.App (converted)"]);
    expect(idOf({ owner: "a-very-long-organisation-name", repo: "and-a-long-repository-name" })).toEqual(["repo-a-very-long-organisation-name-and-", "a-very-long-organisation-name/and-a-long-repository-name (converted)"]);
    expect(idOf({}, new Map([["proj_1", "git@github.com:Acme/App.git"]]))).toEqual(["repo-acme-app", "Acme/App (converted)"]);
  });

  it("still holds the steps that tasks in flight from 0.4.2 resume at", () => {
    const { workflow } = load(legacy);
    expect(["plan", "build", "verify", "review", "ship"].map((stage) => stepForStage(workflow, stage))).toEqual(["plan", "build", "verify", "review", "ship"]);
  });
});
