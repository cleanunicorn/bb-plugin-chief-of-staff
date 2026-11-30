// Direct tests for engine events the workflow walks in machine.test.ts do not
// reach: a push-only ship step (`pushed`), a refused push (`ship_refused`),
// jobs a restart left behind (`resume_job`), and an event type the engine does
// not know.
import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY, freshNode, initialNodes, transition, type MachineEvent, type NodeState, type Nodes, type StepReport, type Transition } from "../src/machine";
import type { WorkItem } from "../src/state";
import { workflowSchema, type Workflow } from "../src/workflow";
import { applyTransition } from "../src/delivery";

const NOW = new Date("2026-11-07T10:00:00.000Z");
const EARLIER = "2026-11-07T09:00:00.000Z";

const wf = (steps: unknown[]) => workflowSchema.parse({ id: "t", name: "Test", steps });

function itemFor(workflow: Workflow, over: Partial<WorkItem> = {}): WorkItem {
  return {
    id: "w1",
    repo: "acme/app",
    issueNumber: 12,
    issueTitle: "Fix login",
    threadId: null,
    environmentId: null,
    branch: "cos/issue-12-fix-login",
    prNumber: null,
    prUrl: null,
    status: "queued",
    providerId: null,
    model: null,
    fixAttempts: 0,
    retryCount: 0,
    lastError: null,
    source: "intake",
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    lastActivityAt: null,
    finishedAt: null,
    waitingReason: null,
    waitingKind: null,
    jobStartedAt: null,
    taskBody: null,
    workflow,
    nodes: initialNodes(workflow),
    prState: null,
    ...over,
  };
}

/** Apply an event the way the dispatcher does; returns the new item and the raw transition. */
function run(item: WorkItem, event: MachineEvent): [WorkItem, Transition] {
  const t = transition(item, event, DEFAULT_POLICY, NOW);
  return [{ ...item, ...applyTransition(item, t.nodes, t.patch) }, t];
}

const done = (): StepReport => ({ outcome: "done", summary: "ok", at: NOW.toISOString(), via: "tool" });
const ended = (step: string, item: WorkItem): MachineEvent => ({ type: "turn_ended", step, agent: 0, round: item.nodes[step]!.round, report: done(), question: null });

/** A step in the given state, as a restart finds it. */
const at = (status: NodeState["status"], over: Partial<NodeState> = {}): NodeState => ({ ...freshNode(), status, round: status === "pending" ? 0 : 1, startedAt: status === "pending" ? null : EARLIER, ...over });

/** The engine did nothing: no effects, no journal, no patch, the same step states. */
function expectIgnored(item: WorkItem, t: Transition) {
  expect(t.effects).toEqual([]);
  expect(t.journal).toEqual([]);
  expect(t.patch).toEqual({});
  expect(t.nodes).toEqual(item.nodes);
}

describe("pushed: a push-only ship step", () => {
  const w = wf([
    { id: "build", name: "Build", type: "agent", writes: true, next: ["ship"] },
    { id: "ship", name: "Ship", type: "ship", action: "push" },
  ]);

  it("completes the ship step and finishes the task, with no pull request to name", () => {
    let item = itemFor(w);
    let t: Transition;
    [item] = run(item, { type: "start" });
    [item, t] = run(item, ended("build", item));
    expect(t.effects).toEqual([{ type: "ship", step: "ship" }]);
    expect([item.nodes.ship!.status, item.nodes.ship!.phase, item.jobStartedAt]).toEqual(["running", "pushing", NOW.toISOString()]);

    [item, t] = run(item, { type: "pushed", step: "ship" });
    expect(t.journal).toEqual([{ kind: "passed", step: "ship", round: 1, detail: "Branch pushed" }]);
    expect(t.patch).toHaveProperty("jobStartedAt", null);
    expect(item.nodes.ship).toMatchObject({ status: "done", phase: null, finishedAt: NOW.toISOString() });
    expect([item.status, item.finishedAt, item.jobStartedAt]).toEqual(["done", NOW.toISOString(), null]);
    expect(t.effects).toEqual([{ type: "notify", title: "Shipped: acme/app#12", body: "Workflow finished." }]);
  });

  it("frees the job slot and starts the next step when the push is not the last step", () => {
    const followed = wf([
      { id: "build", name: "Build", type: "agent", writes: true, next: ["ship"] },
      { id: "ship", name: "Ship", type: "ship", action: "push", next: ["notes"] },
      { id: "notes", name: "Release notes", type: "agent" },
    ]);
    let item = itemFor(followed);
    let t: Transition;
    [item] = run(item, { type: "start" });
    [item] = run(item, ended("build", item));
    expect(item.jobStartedAt).toBe(NOW.toISOString());
    [item, t] = run(item, { type: "pushed", step: "ship" });
    expect(t.patch).toEqual({ jobStartedAt: null });
    expect(t.effects).toEqual([{ type: "agent", step: "notes", agent: 0, kind: "start" }]);
    expect([item.nodes.ship!.status, item.nodes.notes!.status, item.status, item.jobStartedAt]).toEqual(["done", "running", "agent", null]);
  });

  it("is ignored while the ship step is not running", () => {
    let item = itemFor(w);
    [item] = run(item, { type: "start" });
    expect(item.nodes.ship!.status).toBe("pending");
    const [after, t] = run(item, { type: "pushed", step: "ship" });
    expectIgnored(item, t);
    expect(after.status).toBe("agent");
  });
});

describe("ship_refused: the push or the pull request was refused", () => {
  const w = wf([
    { id: "build", name: "Build", type: "agent", writes: true, next: ["ship"] },
    { id: "ship", name: "Ship", type: "ship", action: "pr" },
  ]);
  const reason = "The branch has no commits ahead of main.";

  it("waits on a person with the reason, frees the job slot and sends one notification", () => {
    let item = itemFor(w);
    let t: Transition;
    [item] = run(item, { type: "start" });
    [item] = run(item, ended("build", item));
    expect([item.nodes.ship!.status, item.nodes.ship!.phase, item.jobStartedAt]).toEqual(["running", "pushing", NOW.toISOString()]);

    [item, t] = run(item, { type: "ship_refused", step: "ship", reason });
    expect(item.nodes.ship).toMatchObject({ status: "waiting", waiting: { kind: "escalation", reason } });
    expect(t.patch).toHaveProperty("jobStartedAt", null);
    expect(item.jobStartedAt).toBeNull();
    expect(t.journal).toEqual([{ kind: "waiting", step: "ship", round: 1, detail: reason }]);
    expect(t.effects).toEqual([{ type: "notify", title: "Needs your decision: acme/app#12", body: `Ship: ${reason}` }]);
    expect([item.status, item.waitingKind, item.waitingReason]).toEqual(["waiting_on_human", "escalation", `Ship: ${reason}`]);

    // Refused again while it already waits: nothing new, no second notification.
    const [, again] = run(item, { type: "ship_refused", step: "ship", reason: "again" });
    expectIgnored(item, again);
  });

  it("is ignored while the ship step is not running", () => {
    let item = itemFor(w);
    [item] = run(item, { type: "start" });
    expect(item.nodes.ship!.status).toBe("pending");
    const [after, t] = run(item, { type: "ship_refused", step: "ship", reason });
    expectIgnored(item, t);
    expect(after.status).toBe("agent");
  });
});

describe("resume_job: jobs this process is not running", () => {
  const w = wf([
    { id: "build", name: "Build", type: "agent", writes: true, next: ["test"] },
    { id: "test", name: "Tests", type: "check", command: "npm test", onFail: "build", next: ["ship"] },
    { id: "ship", name: "Ship", type: "ship", action: "merge", onFail: "build" },
  ]);
  /** The item after a restart, its job slot taken before it. */
  const restarted = (nodes: Nodes, over: Partial<WorkItem> = {}) => itemFor(w, { status: "cos", jobStartedAt: EARLIER, nodes, ...over });

  it("runs a running check again", () => {
    const item = restarted({ build: at("done"), test: at("running"), ship: at("pending") });
    const [after, t] = run(item, { type: "resume_job" });
    expect(t.effects).toEqual([{ type: "check", step: "test" }]);
    expect(t.patch).toEqual({ jobStartedAt: NOW.toISOString() });
    expect(after.jobStartedAt).toBe(NOW.toISOString());
  });

  it("pushes again from a ship step in phase pushing", () => {
    const item = restarted({ build: at("done"), test: at("done"), ship: at("running", { phase: "pushing" }) });
    const [, t] = run(item, { type: "resume_job" });
    expect(t.effects).toEqual([{ type: "ship", step: "ship" }]);
    expect(t.patch).toEqual({ jobStartedAt: NOW.toISOString() });
  });

  it("merges again from a ship step in phase merging", () => {
    const item = restarted({ build: at("done"), test: at("done"), ship: at("running", { phase: "merging" }) }, { prNumber: 7, prUrl: "https://github.com/acme/app/pull/7" });
    const [, t] = run(item, { type: "resume_job" });
    expect(t.effects).toEqual([{ type: "merge", step: "ship" }]);
    expect(t.patch).toEqual({ jobStartedAt: NOW.toISOString() });
  });

  it.each([
    ["a ship step watching CI", { build: at("done"), test: at("done"), ship: at("running", { phase: "ci" }) }],
    ["a ship step ready to merge", { build: at("done"), test: at("done"), ship: at("running", { phase: "ready" }) }],
    ["a running agent step", { build: at("running", { reports: [null], nudges: [0] }), test: at("pending"), ship: at("pending") }],
    ["a check whose retry is scheduled", { build: at("done"), test: at("running", { retry: { effect: { type: "check", step: "test" }, at: "2026-11-07T10:05:00.000Z", count: 1, uncertain: false } }), ship: at("pending") }],
    ["nothing running", { build: at("waiting", { reports: [null], nudges: [0], waiting: { kind: "question", reason: "Which login?" } }), test: at("pending"), ship: at("pending") }],
  ] satisfies [string, Nodes][])("starts nothing for %s", (_, nodes) => {
    const item = restarted(nodes);
    const [, t] = run(item, { type: "resume_job" });
    expectIgnored(item, t);
  });
});

describe("an event type the engine does not know", () => {
  // A queued or deferred event is stored as JSON, so a version that dropped its type can still read one.
  it("changes nothing itself, and the passes still run", () => {
    const w = wf([{ id: "build", name: "Build", type: "agent", writes: true }]);
    const item = itemFor(w);
    const [after, t] = run(item, { type: "skip" } as unknown as MachineEvent);
    expect(t.effects).toEqual([{ type: "agent", step: "build", agent: 0, kind: "start" }]);
    expect([after.nodes.build!.status, after.status]).toEqual(["running", "agent"]);
  });
});
