import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { resolveBackgroundWorkCount } from "../index.server";
import {
  CHILD_WAKEUP_GRACE_MS,
  FALLBACK_DEBOUNCE_MS,
  MAX_WAKEUP_DEFERRALS,
  MAX_BODY_LENGTH,
  MAX_TITLE_LENGTH,
  PARENT_AGENT_ID_LABEL,
  STUCK_AFTER_ASSISTANT_MS,
  STUCK_SWEEP_INTERVAL_MS,
  STUCK_WITH_RUNNING_TOOL_MS,
  TURN_DEBOUNCE_MS,
  createSmartNotifier,
  isIntentionalWaitTool,
  type ActiveAgentsPage,
  type AgentSnapshot,
  type HookAgent,
  type NotificationInput,
  type NotificationSendResult,
  type OrchestrationReader,
  type SmartNotifierOptions,
  type TimelineEntry,
  type TimerScheduler,
} from "../server/notifier";

interface ScheduledTask {
  readonly id: number;
  readonly at: number;
  readonly callback: () => void;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

class FakeScheduler implements TimerScheduler {
  private nextId = 1;
  private readonly tasks = new Map<number, ScheduledTask>();
  private currentTime = 0;

  get size(): number {
    return this.tasks.size;
  }

  get now(): number {
    return this.currentTime;
  }

  setTimeout(callback: () => void, delayMs: number): unknown {
    const id = this.nextId++;
    this.tasks.set(id, { id, at: this.currentTime + delayMs, callback });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.tasks.delete(handle as number);
  }

  async advance(ms: number): Promise<void> {
    const target = this.currentTime + ms;
    while (true) {
      const next = [...this.tasks.values()]
        .filter((task) => task.at <= target)
        .sort((left, right) => left.at - right.at || left.id - right.id)[0];
      if (!next) break;
      this.tasks.delete(next.id);
      this.currentTime = next.at;
      next.callback();
      await flushAsyncWork();
    }
    this.currentTime = target;
    await flushAsyncWork();
  }
}

class FakeReader implements OrchestrationReader {
  agents: AgentSnapshot[] = [];
  pages: ActiveAgentsPage[] | null = null;
  timeline: TimelineEntry[] | null = [];
  timelineError: Error | null = null;
  listError: Error | null = null;
  listDeferred: Deferred<ActiveAgentsPage> | null = null;
  listErrorsRemaining = 0;
  readonly listCursors: Array<string | undefined> = [];
  readonly timelines = new Map<string, readonly TimelineEntry[] | null>();
  readonly timelineReadsByAgent: string[] = [];
  readonly workspaceTitles = new Map<string, string | null>();
  readonly workspaceTitleReads: string[] = [];
  workspaceTitleError: Error | null = null;
  workspaceTitleDeferred: Deferred<string | null> | null = null;
  timelineReads = 0;

  async listActiveAgents(cursor?: string): Promise<ActiveAgentsPage> {
    this.listCursors.push(cursor);
    if (this.listErrorsRemaining > 0) {
      this.listErrorsRemaining -= 1;
      throw new Error("transient list failure");
    }
    if (this.listError) throw this.listError;
    if (this.listDeferred) {
      const deferred = this.listDeferred;
      this.listDeferred = null;
      return deferred.promise;
    }
    if (this.pages) {
      const index = cursor ? Number(cursor) : 0;
      const page = this.pages[index];
      if (!page) throw new Error(`Missing fake page ${index}`);
      return page;
    }
    return { agents: this.agents, nextCursor: null };
  }

  async readTimelineTail(agentId: string): Promise<readonly TimelineEntry[] | null> {
    this.timelineReads += 1;
    this.timelineReadsByAgent.push(agentId);
    if (this.timelineError) throw this.timelineError;
    if (this.timelines.has(agentId)) return this.timelines.get(agentId) ?? null;
    return this.timeline;
  }

  async readWorkspaceTitle(workspaceId: string): Promise<string | null> {
    this.workspaceTitleReads.push(workspaceId);
    if (this.workspaceTitleError) throw this.workspaceTitleError;
    if (this.workspaceTitleDeferred) {
      const deferred = this.workspaceTitleDeferred;
      this.workspaceTitleDeferred = null;
      return deferred.promise;
    }
    return this.workspaceTitles.get(workspaceId) ?? null;
  }
}

class FakeNotifications {
  readonly sent: NotificationInput[] = [];
  readonly sendResults: Array<NotificationSendResult | Error> = [];
  sendDeferred: Deferred<NotificationSendResult> | null = null;

  async send(input: NotificationInput): Promise<NotificationSendResult> {
    this.sent.push(input);
    if (this.sendDeferred) {
      const deferred = this.sendDeferred;
      this.sendDeferred = null;
      return deferred.promise;
    }
    const result = this.sendResults.shift();
    if (result instanceof Error) throw result;
    return result ?? { status: "sent", notificationId: `notification-${this.sent.length}` };
  }
}

type HarnessOptions = Pick<
  SmartNotifierOptions,
  | "fallbackRetryDelaysMs"
  | "stuckSweepIntervalMs"
  | "stuckWithRunningToolMs"
  | "stuckAfterAssistantMs"
  | "childWakeupGraceMs"
  | "maxTitleLength"
  | "maxBodyLength"
  | "logger"
>;

function createHarness(options: HarnessOptions = {}) {
  const scheduler = new FakeScheduler();
  const reader = new FakeReader();
  const notifications = new FakeNotifications();
  const notifier = createSmartNotifier({
    reader,
    notifications,
    scheduler,
    now: () => scheduler.now,
    ...options,
  });
  return { scheduler, reader, notifications, notifier };
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function assertNoTrackedState(
  notifier: ReturnType<typeof createSmartNotifier>,
  includeLiveRelations = false,
): void {
  const state = notifier.getTrackedStateSize();
  assert.deepEqual(
    {
      activeTokens: state.activeTokens,
      finishTimers: state.finishTimers,
      fallbackTimers: state.fallbackTimers,
      suppressedParents: state.suppressedParents,
      retryCounts: state.retryCounts,
      runningAgents: state.runningAgents,
      notifiedStuckTurns: state.notifiedStuckTurns,
      loggedStuckSuppressed: state.loggedStuckSuppressed,
      stuckObservations: state.stuckObservations,
      inFlightStuckSends: state.inFlightStuckSends,
      invalidatedDuringSweep: state.invalidatedDuringSweep,
      stuckSweepActive: state.stuckSweepActive,
    },
    {
    activeTokens: 0,
    finishTimers: 0,
    fallbackTimers: 0,
    suppressedParents: 0,
    retryCounts: 0,
    runningAgents: 0,
    notifiedStuckTurns: 0,
    loggedStuckSuppressed: 0,
    stuckObservations: 0,
    inFlightStuckSends: 0,
    invalidatedDuringSweep: 0,
    stuckSweepActive: false,
    },
  );
  if (includeLiveRelations) {
    assert.deepEqual(
      {
        knownParents: state.knownParents,
        knownTopLevelAgents: state.knownTopLevelAgents,
        recentChildTerminalAt: state.recentChildTerminalAt,
      },
      { knownParents: 0, knownTopLevelAgents: 0, recentChildTerminalAt: 0 },
    );
  }
}

function listedAgent(id: string, overrides: Partial<AgentSnapshot> = {}): AgentSnapshot {
  return {
    id,
    workspaceId: `workspace-${id}`,
    title: id,
    status: "idle",
    background: false,
    archivedAt: null,
    activeTurn: null,
    backgroundWorkCount: 0,
    pendingPermissionsCount: 0,
    ...overrides,
  };
}

function hookAgent(id: string, overrides: Partial<HookAgent> = {}): HookAgent {
  return {
    id,
    parentAgentId: null,
    title: id,
    background: false,
    ...overrides,
  };
}

function childAgent(id: string, parentId: string, overrides: Partial<AgentSnapshot> = {}): AgentSnapshot {
  return listedAgent(id, {
    labels: { [PARENT_AGENT_ID_LABEL]: parentId },
    ...overrides,
  });
}

function timelineEntry(
  turnId: string | null,
  type: string,
  text?: string,
  overrides: { timestamp?: string | null; status?: string; callId?: string; name?: string } = {},
): TimelineEntry {
  return {
    turnId,
    timestamp: overrides.timestamp ?? null,
    item: {
      type,
      ...(text === undefined ? {} : { text }),
      ...(overrides.status === undefined ? {} : { status: overrides.status }),
      ...(overrides.callId === undefined ? {} : { callId: overrides.callId }),
      ...(overrides.name === undefined ? {} : { name: overrides.name }),
    },
  };
}

function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

async function flushAsyncWork(): Promise<void> {
  await delay(0);
  await delay(0);
}

test("production stuck timing defaults match the conservative thresholds", () => {
  assert.equal(STUCK_SWEEP_INTERVAL_MS, 60_000);
  assert.equal(STUCK_WITH_RUNNING_TOOL_MS, 300_000);
  assert.equal(STUCK_AFTER_ASSISTANT_MS, 600_000);
  assert.equal(CHILD_WAKEUP_GRACE_MS, 10_000);
  assert.equal(MAX_WAKEUP_DEFERRALS, 2);
});

test("default stuck thresholds do not fire early and fire after stable observations", async (t) => {
  await t.test("unresolved running tool waits for 5 minutes and two sweeps", async () => {
    const { scheduler, reader, notifications, notifier } = createHarness();
    const turnId = "turn-tool-threshold";
    reader.agents = [
      listedAgent("worker", {
        status: "running",
        updatedAt: isoAt(scheduler.now),
        activeTurn: { turnId, startedAt: isoAt(scheduler.now) },
      }),
    ];
    reader.timelines.set("worker", [
      timelineEntry(turnId, "tool_call", undefined, {
        timestamp: isoAt(scheduler.now),
        status: "running",
        callId: "call-1",
      }),
      timelineEntry(turnId, "assistant_message", "Waiting on the tool.", {
        timestamp: isoAt(scheduler.now),
      }),
    ]);

    notifier.onTurnBefore({ turnId: null, agent: hookAgent("worker") });
    await scheduler.advance(180_000);
    assert.equal(notifications.sent.length, 0);

    await scheduler.advance(120_000);
    assert.equal(notifications.sent.length, 0);
    assert.equal(notifier.getTrackedStateSize().stuckObservations, 1);

    await scheduler.advance(60_000);
    assert.equal(notifications.sent.length, 1);
    assert.equal(notifications.sent[0]?.key, `stuck:worker:${turnId}`);
    notifier.cleanup();
  });

  await t.test("assistant-only idle waits for 10 minutes", async () => {
    const { scheduler, reader, notifications, notifier } = createHarness();
    const turnId = "turn-assistant-threshold";
    reader.agents = [
      listedAgent("worker", {
        status: "running",
        updatedAt: isoAt(scheduler.now),
        activeTurn: { turnId, startedAt: isoAt(scheduler.now) },
      }),
    ];
    reader.timelines.set("worker", [
      timelineEntry(turnId, "assistant_message", "Waiting for the provider.", {
        timestamp: isoAt(scheduler.now),
      }),
    ]);

    notifier.onTurnBefore({ turnId: null, agent: hookAgent("worker") });
    await scheduler.advance(180_000);
    assert.equal(notifications.sent.length, 0);

    await scheduler.advance(STUCK_AFTER_ASSISTANT_MS - 180_000);
    assert.equal(notifications.sent.length, 1);
    assert.equal(notifications.sent[0]?.key, `stuck:worker:${turnId}`);
    notifier.cleanup();
  });
});

test("normal top-level completion sends a notification after the turn debounce", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  reader.agents = [listedAgent("parent", { title: "Parent task" })];
  reader.timeline = [
    timelineEntry("turn-1", "assistant_message", "  Finished  "),
    timelineEntry("turn-1", "assistant_message", "the task.\n"),
  ];

  notifier.onTurnAfter({
    agent: hookAgent("parent", { title: "Parent task" }),
    turnId: "turn-1",
    outcome: { kind: "completed" },
  });

  await scheduler.advance(TURN_DEBOUNCE_MS - 1);
  assert.equal(notifications.sent.length, 0);

  await scheduler.advance(1);
  assert.deepEqual(notifications.sent, [
    {
      title: "Parent task",
      body: "Finished the task.",
      key: "finish:parent:turn-1",
      open: { type: "agent", agentId: "parent" },
    },
  ]);
});


test("top-level finish prefers workspace titles and falls back cleanly", async (t) => {
  await t.test("workspace title", async () => {
    const { scheduler, reader, notifications, notifier } = createHarness();
    reader.agents = [listedAgent("parent", { workspaceId: "workspace-parent", title: "Prompt title" })];
    reader.timeline = [timelineEntry("turn-1", "assistant_message", "Finished.")];
    reader.workspaceTitles.set("workspace-parent", "  Workspace name  ");

    notifier.onTurnAfter({
      agent: hookAgent("parent"),
      turnId: "turn-1",
      outcome: { kind: "completed" },
    });
    await scheduler.advance(TURN_DEBOUNCE_MS);

    assert.equal(notifications.sent[0]?.title, "Workspace name");
    assert.deepEqual(reader.workspaceTitleReads, ["workspace-parent"]);
  });

  await t.test("null workspace title falls back to the agent title", async () => {
    const { scheduler, reader, notifications, notifier } = createHarness();
    reader.agents = [listedAgent("parent", { workspaceId: "workspace-parent", title: "Prompt title" })];
    reader.timeline = [timelineEntry("turn-1", "assistant_message", "Finished.")];
    reader.workspaceTitles.set("workspace-parent", null);

    notifier.onTurnAfter({
      agent: hookAgent("parent"),
      turnId: "turn-1",
      outcome: { kind: "completed" },
    });
    await scheduler.advance(TURN_DEBOUNCE_MS);

    assert.equal(notifications.sent[0]?.title, "Prompt title");
  });

  await t.test("workspace lookup failure falls back to the agent title", async () => {
    const logs: string[] = [];
    const { scheduler, reader, notifications, notifier } = createHarness({
      logger: (line) => logs.push(line),
    });
    reader.agents = [listedAgent("parent", { workspaceId: "workspace-parent", title: "Prompt title" })];
    reader.timeline = [timelineEntry("turn-1", "assistant_message", "Finished.")];
    const error = Object.assign(new Error("private workspace failure"), {
      name: "WorkspaceLookupError",
      code: "E_WORKSPACE",
    });
    reader.workspaceTitleError = error;

    notifier.onTurnAfter({
      agent: hookAgent("parent"),
      turnId: "turn-1",
      outcome: { kind: "completed" },
    });
    await scheduler.advance(TURN_DEBOUNCE_MS);

    assert.equal(notifications.sent[0]?.title, "Prompt title");
    assert.ok(
      logs.includes(
        "event=reader.error op=readWorkspaceTitle errorName=WorkspaceLookupError errorCode=E_WORKSPACE",
      ),
    );
  });

  await t.test("generic fallback when both titles are empty", async () => {
    const { scheduler, reader, notifications, notifier } = createHarness();
    reader.agents = [listedAgent("parent", { workspaceId: "workspace-parent", title: "   " })];
    reader.timeline = [timelineEntry("turn-1", "assistant_message", "Finished.")];
    reader.workspaceTitles.set("workspace-parent", "   ");

    notifier.onTurnAfter({
      agent: hookAgent("parent"),
      turnId: "turn-1",
      outcome: { kind: "completed" },
    });
    await scheduler.advance(TURN_DEBOUNCE_MS);

    assert.equal(notifications.sent[0]?.title, "Agent finished");
  });
});

test("workspace titles are read only for delivery candidates", async (t) => {
  await t.test("active descendants suppress before title resolution", async () => {
    const { scheduler, reader, notifications, notifier } = createHarness();
    reader.agents = [
      listedAgent("parent", { title: "Parent" }),
      childAgent("child", "parent", { status: "running" }),
    ];

    notifier.onTurnAfter({
      agent: hookAgent("parent"),
      turnId: "turn-1",
      outcome: { kind: "completed" },
    });
    await scheduler.advance(TURN_DEBOUNCE_MS);

    assert.equal(notifications.sent.length, 0);
    assert.deepEqual(reader.workspaceTitleReads, []);
  });

  await t.test("tool-only analysis suppresses before title resolution", async () => {
    const { scheduler, reader, notifications, notifier } = createHarness();
    reader.agents = [listedAgent("parent")];
    reader.timeline = [timelineEntry("turn-1", "tool_call")];

    notifier.onTurnAfter({
      agent: hookAgent("parent"),
      turnId: "turn-1",
      outcome: { kind: "completed" },
    });
    await scheduler.advance(TURN_DEBOUNCE_MS);

    assert.equal(notifications.sent.length, 0);
    assert.deepEqual(reader.workspaceTitleReads, []);
  });
});

test("active direct children suppress the parent notification", async (t) => {
  for (const status of ["running", "initializing"] as const) {
    await t.test(status, async () => {
      const { scheduler, reader, notifications, notifier } = createHarness();
      reader.agents = [
        listedAgent("parent", { title: "Parent" }),
        childAgent("child", "parent", { status }),
      ];

      notifier.onTurnAfter({
        agent: hookAgent("parent"),
        turnId: "turn-1",
        outcome: { kind: "completed" },
      });
      await scheduler.advance(TURN_DEBOUNCE_MS);

      assert.equal(notifications.sent.length, 0);
      assert.equal(reader.timelineReads, 0);
    });
  }
});

test("active nested grandchildren are found across list pages", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  reader.pages = [
    { agents: [listedAgent("parent", { title: "Parent" })], nextCursor: "1" },
    {
      agents: [
        childAgent("child", "parent", { status: "idle" }),
        childAgent("grandchild", "child", { status: "running" }),
      ],
      nextCursor: null,
    },
  ];

  notifier.onTurnAfter({
    agent: hookAgent("parent"),
    turnId: "turn-1",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(TURN_DEBOUNCE_MS);

  assert.deepEqual(reader.listCursors, [undefined, "1"]);
  assert.equal(notifications.sent.length, 0);
});

test("child completion followed by a parent synthesis turn sends exactly one final notification", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child", "parent", { status: "running" }),
  ];

  notifier.onTurnAfter({
    agent: hookAgent("parent"),
    turnId: "turn-1",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(TURN_DEBOUNCE_MS);
  assert.equal(notifications.sent.length, 0);

  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child", "parent", { status: "idle" }),
  ];
  notifier.onTurnAfter({
    agent: hookAgent("child", { parentAgentId: "parent" }),
    turnId: "child-turn",
    outcome: { kind: "completed" },
  });

  notifier.onTurnBefore({ turnId: null, agent: hookAgent("parent") });
  notifier.onTurnAfter({
    agent: hookAgent("parent"),
    turnId: "turn-2",
    outcome: { kind: "completed" },
  });
  reader.timeline = [timelineEntry("turn-2", "assistant_message", "Synthesis complete.")];

  await scheduler.advance(TURN_DEBOUNCE_MS);
  assert.equal(notifications.sent.length, 0);

  await scheduler.advance(CHILD_WAKEUP_GRACE_MS);
  assert.equal(notifications.sent.length, 1);
  assert.equal(notifications.sent[0]?.body, "Synthesis complete.");
  assert.equal(notifications.sent[0]?.key, "finish:parent:turn-2");

  await scheduler.advance(FALLBACK_DEBOUNCE_MS * 2);
  assert.equal(notifications.sent.length, 1);
});

test("fallback notifies when the parent never wakes after a child finishes", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child", "parent", { status: "running" }),
  ];

  notifier.onTurnAfter({
    agent: hookAgent("parent"),
    turnId: "turn-1",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(TURN_DEBOUNCE_MS);

  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child", "parent", { status: "idle" }),
  ];
  notifier.onTurnAfter({
    agent: hookAgent("child", { parentAgentId: "parent" }),
    turnId: "child-turn",
    outcome: { kind: "completed" },
  });

  await scheduler.advance(FALLBACK_DEBOUNCE_MS - 1);
  assert.equal(notifications.sent.length, 0);

  await scheduler.advance(1);
  assert.deepEqual(notifications.sent, [
    {
      title: "Parent",
      body: "All subagents finished",
      key: "subagents-done:parent",
      open: { type: "agent", agentId: "parent" },
    },
  ]);
});


test("subagents-done fallback prefers the workspace title", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  reader.agents = [
    listedAgent("parent", { workspaceId: "workspace-parent", title: "Prompt title" }),
    childAgent("child", "parent", { status: "running" }),
  ];
  reader.workspaceTitles.set("workspace-parent", "Workspace name");

  notifier.onTurnAfter({
    agent: hookAgent("parent"),
    turnId: "turn-1",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(TURN_DEBOUNCE_MS);

  reader.agents = [
    listedAgent("parent", { workspaceId: "workspace-parent", title: "Prompt title" }),
    childAgent("child", "parent", { status: "idle" }),
  ];
  notifier.onTurnAfter({
    agent: hookAgent("child", { parentAgentId: "parent" }),
    turnId: "child-turn",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(FALLBACK_DEBOUNCE_MS);

  assert.equal(notifications.sent[0]?.title, "Workspace name");
  assert.equal(notifications.sent[0]?.body, "All subagents finished");
});

test("multiple children keep the parent suppressed until the final child finishes", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child-1", "parent", { status: "running" }),
    childAgent("child-2", "parent", { status: "running" }),
  ];

  notifier.onTurnAfter({
    agent: hookAgent("parent"),
    turnId: "turn-1",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(TURN_DEBOUNCE_MS);

  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child-1", "parent", { status: "idle" }),
    childAgent("child-2", "parent", { status: "running" }),
  ];
  notifier.onTurnAfter({
    agent: hookAgent("child-1", { parentAgentId: "parent" }),
    turnId: "child-1-turn",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(3_000);

  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child-1", "parent", { status: "idle" }),
    childAgent("child-2", "parent", { status: "idle" }),
  ];
  notifier.onTurnAfter({
    agent: hookAgent("child-2", { parentAgentId: "parent" }),
    turnId: "child-2-turn",
    outcome: { kind: "completed" },
  });

  await scheduler.advance(7_000);
  assert.equal(notifications.sent.length, 0);

  await scheduler.advance(3_000);
  assert.equal(notifications.sent.length, 1);
  assert.equal(notifications.sent[0]?.body, "All subagents finished");
});

test("a child terminal during finish debounce defers until the parent wakeup cancels it", async () => {
  const logs: string[] = [];
  const { scheduler, reader, notifications, notifier } = createHarness({ logger: (line) => logs.push(line) });
  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child", "parent", { status: "running" }),
  ];

  notifier.onTurnAfter({
    agent: hookAgent("parent"),
    turnId: "turn-1",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(2_000);

  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child", "parent", { status: "idle", updatedAt: isoAt(scheduler.now) }),
  ];
  notifier.onTurnAfter({
    agent: hookAgent("child", { parentAgentId: "parent" }),
    turnId: "child-turn",
    outcome: { kind: "completed" },
  });

  await scheduler.advance(2_000);
  assert.equal(notifications.sent.length, 0);
  assert.ok(
    logs.includes(
      "event=finish.deferred agentId=parent turnId=turn-1 reason=child-wakeup-grace delayMs=8000",
    ),
  );

  notifier.onTurnBefore({ turnId: "turn-2", agent: hookAgent("parent") });
  await scheduler.advance(CHILD_WAKEUP_GRACE_MS * 2);

  assert.equal(notifications.sent.filter((notification) => notification.key.startsWith("finish:")).length, 0);
  notifier.cleanup();
});

test("an absent parent wakeup sends finish after bounded child-wakeup deferrals", async () => {
  const logs: string[] = [];
  const { scheduler, reader, notifications, notifier } = createHarness({ logger: (line) => logs.push(line) });
  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child-1", "parent", { status: "running" }),
  ];
  reader.timeline = [timelineEntry("turn-1", "assistant_message", "Finished without waking.")];

  notifier.onTurnAfter({
    agent: hookAgent("parent"),
    turnId: "turn-1",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(2_000);

  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child-1", "parent", { status: "idle", updatedAt: isoAt(scheduler.now) }),
  ];
  const childOneUpdatedAt = isoAt(scheduler.now);
  notifier.onTurnAfter({
    agent: hookAgent("child-1", { parentAgentId: "parent" }),
    turnId: "child-1-turn",
    outcome: { kind: "completed" },
  });

  await scheduler.advance(9_000);
  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child-1", "parent", { status: "idle", updatedAt: childOneUpdatedAt }),
    childAgent("child-2", "parent", { status: "idle", updatedAt: isoAt(scheduler.now) }),
  ];
  notifier.onTurnAfter({
    agent: hookAgent("child-2", { parentAgentId: "parent" }),
    turnId: "child-2-turn",
    outcome: { kind: "completed" },
  });

  await scheduler.advance(CHILD_WAKEUP_GRACE_MS);
  assert.equal(notifications.sent.length, 1);
  assert.equal(notifications.sent[0]?.key, "finish:parent:turn-1");
  assert.equal(
    logs.filter((line) => line.startsWith("event=finish.deferred ")).length,
    MAX_WAKEUP_DEFERRALS,
  );
  notifier.cleanup();
});

test("tool-only turns are suppressed", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  reader.agents = [listedAgent("parent")];
  reader.timeline = [timelineEntry("turn-1", "tool_call")];

  notifier.onTurnAfter({
    agent: hookAgent("parent"),
    turnId: "turn-1",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(TURN_DEBOUNCE_MS * 3);

  assert.equal(notifications.sent.length, 0);
});

test("ineligible outcomes and agents never send finish notifications", async (t) => {
  for (const outcome of ["failed", "canceled"] as const) {
    await t.test(`top-level ${outcome}`, async () => {
      const { scheduler, reader, notifications, notifier } = createHarness();
      reader.agents = [listedAgent("parent")];
      notifier.onTurnAfter({ agent: hookAgent("parent"), turnId: "turn-1", outcome: { kind: outcome } });
      await scheduler.advance(TURN_DEBOUNCE_MS * 2);
      assert.equal(notifications.sent.length, 0);
    });
  }

  await t.test("background agent", async () => {
    const { scheduler, reader, notifications, notifier } = createHarness();
    reader.agents = [listedAgent("parent", { background: true })];
    notifier.onTurnAfter({
      agent: hookAgent("parent", { background: true }),
      turnId: "turn-1",
      outcome: { kind: "completed" },
    });
    await scheduler.advance(TURN_DEBOUNCE_MS * 2);
    assert.equal(notifications.sent.length, 0);
  });

  await t.test("child agent", async () => {
    const { scheduler, reader, notifications, notifier } = createHarness();
    reader.agents = [listedAgent("parent"), childAgent("child", "parent")];
    notifier.onTurnAfter({
      agent: hookAgent("child", { parentAgentId: "parent" }),
      turnId: "turn-1",
      outcome: { kind: "completed" },
    });
    await scheduler.advance(TURN_DEBOUNCE_MS * 2);
    assert.equal(notifications.sent.length, 0);
  });
});

test("background work and pending permissions on a child suppress the parent finish", async (t) => {
  for (const field of ["backgroundWorkCount", "pendingPermissionsCount"] as const) {
    await t.test(field, async () => {
      const logs: string[] = [];
      const { scheduler, reader, notifications, notifier } = createHarness({ logger: (line) => logs.push(line) });
      reader.agents = [
        listedAgent("parent", { title: "Parent" }),
        childAgent("child", "parent", { [field]: 1 }),
      ];

      notifier.onTurnAfter({
        agent: hookAgent("parent"),
        turnId: "turn-1",
        outcome: { kind: "completed" },
      });
      await scheduler.advance(TURN_DEBOUNCE_MS);

      assert.equal(notifications.sent.length, 0);
      assert.ok(
        logs.includes(
          "event=finish.suppressed agentId=parent turnId=turn-1 reason=active-descendants count=1 children=child",
        ),
      );
      notifier.cleanup();
    });
  }
});

test("background work and pending permissions on the root make finish ineligible", async (t) => {
  const cases = [
    ["backgroundWorkCount", "background-work"],
    ["pendingPermissionsCount", "pending-permissions"],
  ] as const;
  for (const [field, reason] of cases) {
    await t.test(field, async () => {
      const logs: string[] = [];
      const { scheduler, reader, notifications, notifier } = createHarness({ logger: (line) => logs.push(line) });
      reader.agents = [listedAgent("parent", { [field]: 1 })];

      notifier.onTurnAfter({
        agent: hookAgent("parent"),
        turnId: "turn-1",
        outcome: { kind: "completed" },
      });
      await scheduler.advance(TURN_DEBOUNCE_MS);

      assert.equal(notifications.sent.length, 0);
      assert.ok(
        logs.includes(`event=finish.skipped agentId=parent turnId=turn-1 reason=ineligible:${reason}`),
      );
      notifier.cleanup();
    });
  }
});

test("turn, close, and archive lifecycle events cancel pending timers", async (t) => {
  const cases = [
    ["turn.before", (notifier: ReturnType<typeof createSmartNotifier>) => notifier.onTurnBefore({ turnId: null, agent: hookAgent("parent") })],
    ["close.after", (notifier: ReturnType<typeof createSmartNotifier>) => notifier.onCloseAfter({ agent: hookAgent("parent") })],
    ["archive.after", (notifier: ReturnType<typeof createSmartNotifier>) => notifier.onArchiveAfter({ agent: hookAgent("parent") })],
  ] as const;

  for (const [name, cancel] of cases) {
    await t.test(name, async () => {
      const { scheduler, reader, notifications, notifier } = createHarness();
      reader.agents = [listedAgent("parent")];
      notifier.onTurnAfter({
        agent: hookAgent("parent"),
        turnId: "turn-1",
        outcome: { kind: "completed" },
      });
      cancel(notifier);
      await scheduler.advance(TURN_DEBOUNCE_MS * 3);
      assert.equal(notifications.sent.length, 0);
    });
  }
});

test("in-flight finish evaluations are invalidated by lifecycle events", async (t) => {
  const cases = [
    ["turn.before", (notifier: ReturnType<typeof createSmartNotifier>) => notifier.onTurnBefore({ turnId: null, agent: hookAgent("parent") })],
    ["close.after", (notifier: ReturnType<typeof createSmartNotifier>) => notifier.onCloseAfter({ agent: hookAgent("parent") })],
    ["archive.after", (notifier: ReturnType<typeof createSmartNotifier>) => notifier.onArchiveAfter({ agent: hookAgent("parent") })],
  ] as const;

  for (const [name, cancel] of cases) {
    await t.test(name, async () => {
      const { scheduler, reader, notifications, notifier } = createHarness();
      reader.agents = [listedAgent("parent", { title: "Parent" })];
      reader.timeline = [timelineEntry("turn-1", "assistant_message", "Should not send")];
      const listGate = createDeferred<ActiveAgentsPage>();
      reader.listDeferred = listGate;

      notifier.onTurnAfter({
        agent: hookAgent("parent"),
        turnId: "turn-1",
        outcome: { kind: "completed" },
      });
      await scheduler.advance(TURN_DEBOUNCE_MS);
      assert.equal(reader.listCursors.length, 1);

      cancel(notifier);
      listGate.resolve({ agents: [listedAgent("parent", { title: "Parent" })], nextCursor: null });
      await flushAsyncWork();

      assert.equal(notifications.sent.length, 0);
    });
  }
});

test("an in-flight fallback is invalidated by turn.before", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child", "parent", { status: "running" }),
  ];

  notifier.onTurnAfter({
    agent: hookAgent("parent"),
    turnId: "turn-1",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(TURN_DEBOUNCE_MS);

  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child", "parent", { status: "idle" }),
  ];
  notifier.onTurnAfter({
    agent: hookAgent("child", { parentAgentId: "parent" }),
    turnId: "child-turn",
    outcome: { kind: "completed" },
  });

  const listGate = createDeferred<ActiveAgentsPage>();
  reader.listDeferred = listGate;
  await scheduler.advance(FALLBACK_DEBOUNCE_MS);
  assert.equal(reader.listCursors.length, 2);

  notifier.onTurnBefore({ turnId: null, agent: hookAgent("parent") });
  listGate.resolve({
    agents: [listedAgent("parent", { title: "Parent" }), childAgent("child", "parent", { status: "idle" })],
    nextCursor: null,
  });
  await flushAsyncWork();

  assert.equal(notifications.sent.length, 0);
});


test("in-flight workspace title reads are rechecked after lifecycle invalidation", async (t) => {
  const cases = [
    [
      "turn.before",
      (notifier: ReturnType<typeof createSmartNotifier>) =>
        notifier.onTurnBefore({ turnId: null, agent: hookAgent("parent") }),
    ],
    [
      "close.after",
      (notifier: ReturnType<typeof createSmartNotifier>) =>
        notifier.onCloseAfter({ agent: hookAgent("parent") }),
    ],
    [
      "archive.after",
      (notifier: ReturnType<typeof createSmartNotifier>) =>
        notifier.onArchiveAfter({ agent: hookAgent("parent") }),
    ],
  ] as const;

  for (const [name, cancel] of cases) {
    await t.test(name, async () => {
      const { scheduler, reader, notifications, notifier } = createHarness();
      reader.agents = [listedAgent("parent", { workspaceId: "workspace-parent", title: "Parent" })];
      reader.timeline = [timelineEntry("turn-1", "assistant_message", "Should not send")];
      const titleGate = createDeferred<string | null>();
      reader.workspaceTitleDeferred = titleGate;

      notifier.onTurnAfter({
        agent: hookAgent("parent"),
        turnId: "turn-1",
        outcome: { kind: "completed" },
      });
      await scheduler.advance(TURN_DEBOUNCE_MS);
      assert.deepEqual(reader.workspaceTitleReads, ["workspace-parent"]);
      assert.equal(notifications.sent.length, 0);

      cancel(notifier);
      titleGate.resolve("Stale workspace");
      await flushAsyncWork();

      assert.equal(notifications.sent.length, 0);
      notifier.cleanup();
    });
  }
});

test("an in-flight fallback workspace title read is invalidated by turn.before", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  reader.agents = [
    listedAgent("parent", { workspaceId: "workspace-parent", title: "Parent" }),
    childAgent("child", "parent", { status: "running" }),
  ];

  notifier.onTurnAfter({
    agent: hookAgent("parent"),
    turnId: "turn-1",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(TURN_DEBOUNCE_MS);

  reader.agents = [
    listedAgent("parent", { workspaceId: "workspace-parent", title: "Parent" }),
    childAgent("child", "parent", { status: "idle" }),
  ];
  notifier.onTurnAfter({
    agent: hookAgent("child", { parentAgentId: "parent" }),
    turnId: "child-turn",
    outcome: { kind: "completed" },
  });

  const titleGate = createDeferred<string | null>();
  reader.workspaceTitleDeferred = titleGate;
  await scheduler.advance(FALLBACK_DEBOUNCE_MS);
  assert.deepEqual(reader.workspaceTitleReads, ["workspace-parent"]);

  notifier.onTurnBefore({ turnId: null, agent: hookAgent("parent") });
  titleGate.resolve("Stale workspace");
  await flushAsyncWork();

  assert.equal(notifications.sent.length, 0);
  notifier.cleanup();
});

test("an in-flight stuck workspace title read is invalidated by turn.before", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  const turnId = "turn-stuck";
  reader.agents = [
    listedAgent("worker", {
      workspaceId: "workspace-worker",
      title: "Worker",
      status: "running",
      updatedAt: isoAt(scheduler.now - 310_000),
      activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
    }),
  ];
  reader.timelines.set("worker", [
    timelineEntry(turnId, "tool_call", undefined, {
      timestamp: isoAt(scheduler.now - 330_000),
      status: "running",
      callId: "call-1",
    }),
    timelineEntry(turnId, "assistant_message", "Waiting.", {
      timestamp: isoAt(scheduler.now - 310_000),
    }),
  ]);

  notifier.onTurnBefore({ turnId: null, agent: hookAgent("worker") });
  const titleGate = createDeferred<string | null>();
  reader.workspaceTitleDeferred = titleGate;
  await scheduler.advance(STUCK_SWEEP_INTERVAL_MS * 2);
  assert.deepEqual(reader.workspaceTitleReads, ["workspace-worker"]);

  notifier.onTurnBefore({ turnId: null, agent: hookAgent("worker") });
  titleGate.resolve("Stale workspace");
  await flushAsyncWork();

  assert.equal(notifications.sent.length, 0);
  notifier.cleanup();
});

test("fallback retries a transient list failure and sends after recovery", async () => {
  const logs: string[] = [];
  const { scheduler, reader, notifications, notifier } = createHarness({
    fallbackRetryDelaysMs: [1_000, 2_000, 4_000],
    logger: (line) => logs.push(line),
  });
  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child", "parent", { status: "running" }),
  ];

  notifier.onTurnAfter({
    agent: hookAgent("parent"),
    turnId: "turn-1",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(TURN_DEBOUNCE_MS);

  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child", "parent", { status: "idle" }),
  ];
  reader.listErrorsRemaining = 1;
  notifier.onTurnAfter({
    agent: hookAgent("child", { parentAgentId: "parent" }),
    turnId: "child-turn",
    outcome: { kind: "completed" },
  });

  await scheduler.advance(FALLBACK_DEBOUNCE_MS);
  assert.equal(notifications.sent.length, 0);
  assert.ok(logs.includes("event=fallback.error agentId=parent reason=list-failed"));

  await scheduler.advance(999);
  assert.equal(notifications.sent.length, 0);

  await scheduler.advance(1);
  assert.equal(notifications.sent.length, 1);
  assert.equal(notifications.sent[0]?.body, "All subagents finished");
});

test("fallback retries are bounded and clean up suppressed state", async () => {
  const logs: string[] = [];
  const { scheduler, reader, notifications, notifier } = createHarness({
    fallbackRetryDelaysMs: [100, 200, 300],
    logger: (line) => logs.push(line),
  });
  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child", "parent", { status: "running" }),
  ];

  notifier.onTurnAfter({
    agent: hookAgent("parent"),
    turnId: "turn-1",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(TURN_DEBOUNCE_MS);

  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child", "parent", { status: "idle" }),
  ];
  reader.listErrorsRemaining = 4;
  notifier.onTurnAfter({
    agent: hookAgent("child", { parentAgentId: "parent" }),
    turnId: "child-turn",
    outcome: { kind: "completed" },
  });

  await scheduler.advance(FALLBACK_DEBOUNCE_MS);
  await scheduler.advance(100);
  await scheduler.advance(200);
  await scheduler.advance(300);

  assert.equal(notifications.sent.length, 0);
  assert.equal(scheduler.size, 0);
  assert.ok(logs.includes("event=retry.exhausted agentId=parent"));

  notifier.onTurnAfter({
    agent: hookAgent("child", { parentAgentId: "parent" }),
    turnId: "another-child-turn",
    outcome: { kind: "completed" },
  });
  assert.equal(scheduler.size, 0);
});

test("fallback clears suppressed state when the root is missing or closed", async (t) => {
  const cases = [
    ["missing", []],
    ["closed", [listedAgent("parent", { title: "Parent", status: "closed" })]],
  ] as const;

  for (const [name, finalAgents] of cases) {
    await t.test(name, async () => {
      const logs: string[] = [];
      const { scheduler, reader, notifications, notifier } = createHarness({
        logger: (line) => logs.push(line),
      });
      reader.agents = [
        listedAgent("parent", { title: "Parent" }),
        childAgent("child", "parent", { status: "running" }),
      ];

      notifier.onTurnAfter({
        agent: hookAgent("parent"),
        turnId: "turn-1",
        outcome: { kind: "completed" },
      });
      await scheduler.advance(TURN_DEBOUNCE_MS);

      reader.agents = [...finalAgents];
      notifier.onTurnAfter({
        agent: hookAgent("child", { parentAgentId: "parent" }),
        turnId: "child-turn",
        outcome: { kind: "completed" },
      });
      await scheduler.advance(FALLBACK_DEBOUNCE_MS);

      assert.equal(notifications.sent.length, 0);
      assert.equal(scheduler.size, 0);
      assert.ok(
        logs.includes(
          `event=fallback.skipped agentId=parent reason=${name === "missing" ? "missing" : "ineligible:status-closed"}`,
        ),
      );

      notifier.onTurnAfter({
        agent: hookAgent("child", { parentAgentId: "parent" }),
        turnId: "another-child-turn",
        outcome: { kind: "completed" },
      });
      assert.equal(scheduler.size, 0);
    });
  }
});

test("a stale active snapshot schedules one fallback check that catches a completed child", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child", "parent", { status: "running" }),
  ];
  const listGate = createDeferred<ActiveAgentsPage>();
  reader.listDeferred = listGate;

  notifier.onTurnAfter({
    agent: hookAgent("parent"),
    turnId: "turn-1",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(TURN_DEBOUNCE_MS);
  assert.equal(reader.listCursors.length, 1);

  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child", "parent", { status: "idle" }),
  ];
  notifier.onTurnAfter({
    agent: hookAgent("child", { parentAgentId: "parent" }),
    turnId: "child-turn",
    outcome: { kind: "completed" },
  });
  listGate.resolve({
    agents: [
      listedAgent("parent", { title: "Parent" }),
      childAgent("child", "parent", { status: "running" }),
    ],
    nextCursor: null,
  });
  await flushAsyncWork();
  assert.equal(notifications.sent.length, 0);

  await scheduler.advance(FALLBACK_DEBOUNCE_MS);
  assert.equal(notifications.sent.length, 1);
  assert.equal(notifications.sent[0]?.body, "All subagents finished");
  assertNoTrackedState(notifier);
});

test("a fallback check that still sees active descendants waits without polling", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child", "parent", { status: "running" }),
  ];

  notifier.onTurnAfter({
    agent: hookAgent("parent"),
    turnId: "turn-1",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(TURN_DEBOUNCE_MS);
  assert.equal(reader.listCursors.length, 1);

  await scheduler.advance(FALLBACK_DEBOUNCE_MS);
  assert.equal(reader.listCursors.length, 2);
  assert.equal(notifications.sent.length, 0);
  assert.equal(scheduler.size, 0);

  await scheduler.advance(FALLBACK_DEBOUNCE_MS * 2);
  assert.equal(reader.listCursors.length, 2);
  assert.equal(notifications.sent.length, 0);

  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child", "parent", { status: "idle" }),
  ];
  notifier.onTurnAfter({
    agent: hookAgent("child", { parentAgentId: "parent" }),
    turnId: "child-turn",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(FALLBACK_DEBOUNCE_MS);
  assert.equal(notifications.sent.length, 1);
});

test("background child completion triggers the parent fallback", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child", "parent", { status: "running", background: true }),
  ];

  notifier.onTurnAfter({
    agent: hookAgent("parent"),
    turnId: "turn-1",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(TURN_DEBOUNCE_MS);
  assert.equal(notifications.sent.length, 0);

  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child", "parent", { status: "idle", background: true }),
  ];
  notifier.onTurnAfter({
    agent: hookAgent("child", { parentAgentId: "parent", background: true }),
    turnId: "child-turn",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(FALLBACK_DEBOUNCE_MS);

  assert.equal(notifications.sent.length, 1);
  assert.equal(notifications.sent[0]?.body, "All subagents finished");
  assertNoTrackedState(notifier);
});

test("a child finish rechecks only its suppressed ancestor, not unrelated workspaces", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  reader.agents = [
    listedAgent("parent-a", { title: "Workspace A" }),
    childAgent("child-a", "parent-a", { status: "running" }),
    listedAgent("parent-b", { title: "Workspace B" }),
    childAgent("child-b", "parent-b", { status: "running" }),
  ];

  notifier.onTurnAfter({
    agent: hookAgent("parent-a"),
    turnId: "turn-a",
    outcome: { kind: "completed" },
  });
  notifier.onTurnAfter({
    agent: hookAgent("parent-b"),
    turnId: "turn-b",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(TURN_DEBOUNCE_MS);
  assert.equal(notifications.sent.length, 0);
  await scheduler.advance(4_000);

  const staleUpdatedAt = isoAt(scheduler.now - 20_000);
  reader.agents = [
    listedAgent("parent-a", { title: "Workspace A" }),
    childAgent("child-a", "parent-a", { status: "idle", updatedAt: staleUpdatedAt }),
    listedAgent("parent-b", { title: "Workspace B" }),
    childAgent("child-b", "parent-b", { status: "idle", updatedAt: staleUpdatedAt }),
  ];
  notifier.onTurnAfter({
    agent: hookAgent("child-a", { parentAgentId: "parent-a" }),
    turnId: "child-a-turn",
    outcome: { kind: "completed" },
  });

  await scheduler.advance(FALLBACK_DEBOUNCE_MS - 4_000);
  assert.equal(notifications.sent.length, 1);
  assert.equal(notifications.sent[0]?.key, "subagents-done:parent-b");

  await scheduler.advance(4_000);
  assert.equal(notifications.sent.length, 2);
  assert.equal(notifications.sent[1]?.key, "subagents-done:parent-a");
  notifier.cleanup();
});

test("closed and archived agents do not leak invalidation tokens", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  const stuckTurnId = "turn-stuck";
  reader.agents = [
    listedAgent("stuck-worker", {
      status: "running",
      updatedAt: isoAt(scheduler.now - 310_000),
      activeTurn: { turnId: stuckTurnId, startedAt: isoAt(scheduler.now - 360_000) },
    }),
  ];
  reader.timelines.set("stuck-worker", [
    timelineEntry(stuckTurnId, "tool_call", undefined, {
      timestamp: isoAt(scheduler.now - 330_000),
      status: "running",
      callId: "call-1",
    }),
    timelineEntry(stuckTurnId, "assistant_message", "Waiting.", {
      timestamp: isoAt(scheduler.now - 310_000),
    }),
  ]);
  notifier.onTurnBefore({ turnId: null, agent: hookAgent("stuck-worker") });
  await scheduler.advance(STUCK_SWEEP_INTERVAL_MS * 2);
  assert.equal(notifications.sent.length, 1);
  notifier.onCloseAfter({ agent: hookAgent("stuck-worker") });

  for (let index = 0; index < 1_000; index += 1) {
    const agent = hookAgent(`closed-${index}`);
    notifier.onTurnBefore({ turnId: null, agent });
    notifier.onTurnAfter({ agent, turnId: `turn-${index}`, outcome: { kind: "completed" } });
    notifier.onCloseAfter({ agent });
  }
  for (let index = 0; index < 1_000; index += 1) {
    const agent = hookAgent(`archived-${index}`);
    notifier.onTurnBefore({ turnId: null, agent });
    notifier.onTurnAfter({ agent, turnId: `turn-${index}`, outcome: { kind: "completed" } });
    notifier.onArchiveAfter({ agent });
  }

  assertNoTrackedState(notifier);
  assert.equal(scheduler.size, 0);
});

test("child relationship and wakeup state stays bounded across 2,000 closed or archived agents", async () => {
  const { scheduler, notifier } = createHarness();

  for (let index = 0; index < 2_000; index += 1) {
    const isRoot = index % 4 === 0;
    const agent = isRoot
      ? hookAgent(`root-${index}`)
      : hookAgent(`child-${index}`, { parentAgentId: `parent-${index}` });
    notifier.onTurnBefore({ turnId: null, agent });
    notifier.onTurnAfter({
      agent,
      turnId: `turn-${index}`,
      outcome: { kind: "completed" },
    });
    if (index % 2 === 0) {
      notifier.onCloseAfter({ agent });
    } else {
      notifier.onArchiveAfter({ agent });
    }
  }

  await scheduler.advance(CHILD_WAKEUP_GRACE_MS + 1);
  assertNoTrackedState(notifier, true);
  assert.equal(scheduler.size, 0);

  notifier.cleanup();
  assertNoTrackedState(notifier, true);
});

test("rate-limited and rejected sends retry to success", async (t) => {
  const cases = [
    ["rate_limited", () => ({ status: "rate_limited" } as const)],
    ["rejected", () => new Error("send rejected")],
  ] as const;

  for (const [name, failure] of cases) {
    await t.test(name, async () => {
      const { scheduler, reader, notifications, notifier } = createHarness({
        fallbackRetryDelaysMs: [100, 200, 300],
      });
      reader.agents = [listedAgent("parent", { title: "Parent" })];
      reader.timeline = [timelineEntry("turn-1", "assistant_message", "Delivered")];
      notifications.sendResults.push(failure(), { status: "sent", notificationId: "retry-sent" });

      notifier.onTurnAfter({
        agent: hookAgent("parent"),
        turnId: "turn-1",
        outcome: { kind: "completed" },
      });
      await scheduler.advance(TURN_DEBOUNCE_MS);
      assert.equal(notifications.sent.length, 1);

      await scheduler.advance(100);
      assert.equal(notifications.sent.length, 2);
      assertNoTrackedState(notifier);
    });
  }
});

test("fallback delivery keeps suppression through a rate-limited send retry", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness({
    fallbackRetryDelaysMs: [100, 200, 300],
  });
  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child", "parent", { status: "running" }),
  ];

  notifier.onTurnAfter({
    agent: hookAgent("parent"),
    turnId: "turn-1",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(TURN_DEBOUNCE_MS);

  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child", "parent", { status: "idle" }),
  ];
  notifier.onTurnAfter({
    agent: hookAgent("child", { parentAgentId: "parent" }),
    turnId: "child-turn",
    outcome: { kind: "completed" },
  });
  notifications.sendResults.push({ status: "rate_limited" }, { status: "sent", notificationId: "retry-sent" });

  await scheduler.advance(FALLBACK_DEBOUNCE_MS);
  assert.equal(notifications.sent.length, 1);
  assert.equal(notifier.getTrackedStateSize().suppressedParents, 1);

  await scheduler.advance(100);
  assert.equal(notifications.sent.length, 2);
  assertNoTrackedState(notifier);
});

test("rate-limited and rejected sends stop when lifecycle invalidates the retry", async (t) => {
  const cases = [
    ["rate_limited", () => ({ status: "rate_limited" } as const)],
    ["rejected", () => new Error("send rejected")],
  ] as const;

  for (const [name, failure] of cases) {
    await t.test(name, async () => {
      const { scheduler, reader, notifications, notifier } = createHarness({
        fallbackRetryDelaysMs: [100, 200, 300],
      });
      reader.agents = [listedAgent("parent", { title: "Parent" })];
      reader.timeline = [timelineEntry("turn-1", "assistant_message", "Delivered")];
      notifications.sendResults.push(failure(), { status: "sent", notificationId: "should-not-send" });

      notifier.onTurnAfter({
        agent: hookAgent("parent"),
        turnId: "turn-1",
        outcome: { kind: "completed" },
      });
      await scheduler.advance(TURN_DEBOUNCE_MS);
      notifier.onTurnBefore({ turnId: null, agent: hookAgent("parent") });
      await scheduler.advance(1_000);
      notifier.onCloseAfter({ agent: hookAgent("parent") });

      assert.equal(notifications.sent.length, 1);
      assertNoTrackedState(notifier);
    });
  }
});

test("rate-limited and rejected sends clean up after bounded retries", async (t) => {
  const cases = [
    ["rate_limited", () => ({ status: "rate_limited" } as const)],
    ["rejected", () => new Error("send rejected")],
  ] as const;

  for (const [name, failure] of cases) {
    await t.test(name, async () => {
      const { scheduler, reader, notifications, notifier } = createHarness({
        fallbackRetryDelaysMs: [100, 200, 300],
      });
      reader.agents = [listedAgent("parent", { title: "Parent" })];
      reader.timeline = [timelineEntry("turn-1", "assistant_message", "Never delivered")];
      notifications.sendResults.push(failure(), failure(), failure(), failure());

      notifier.onTurnAfter({
        agent: hookAgent("parent"),
        turnId: "turn-1",
        outcome: { kind: "completed" },
      });
      await scheduler.advance(TURN_DEBOUNCE_MS);
      await scheduler.advance(100);
      await scheduler.advance(200);
      await scheduler.advance(300);

      assert.equal(notifications.sent.length, 4);
      assertNoTrackedState(notifier);
      assert.equal(scheduler.size, 0);
    });
  }
});

test("cleanup clears finish and fallback timers", async () => {
  const finishHarness = createHarness();
  finishHarness.reader.agents = [listedAgent("parent")];
  finishHarness.notifier.onTurnAfter({
    agent: hookAgent("parent"),
    turnId: "turn-1",
    outcome: { kind: "completed" },
  });
  finishHarness.notifier.cleanup();
  await finishHarness.scheduler.advance(TURN_DEBOUNCE_MS * 3);
  assert.equal(finishHarness.notifications.sent.length, 0);
  assert.equal(finishHarness.scheduler.size, 0);

  const fallbackHarness = createHarness();
  fallbackHarness.reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child", "parent", { status: "running" }),
  ];
  fallbackHarness.notifier.onTurnAfter({
    agent: hookAgent("parent"),
    turnId: "turn-1",
    outcome: { kind: "completed" },
  });
  await fallbackHarness.scheduler.advance(TURN_DEBOUNCE_MS);
  fallbackHarness.reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child", "parent", { status: "idle" }),
  ];
  fallbackHarness.notifier.onTurnAfter({
    agent: hookAgent("child", { parentAgentId: "parent" }),
    turnId: "child-turn",
    outcome: { kind: "completed" },
  });
  fallbackHarness.notifier.cleanup();
  await fallbackHarness.scheduler.advance(FALLBACK_DEBOUNCE_MS * 2);
  assert.equal(fallbackHarness.notifications.sent.length, 0);
  assert.equal(fallbackHarness.scheduler.size, 0);
});

test("timeline failures fall back to the generic body", async (t) => {
  const failures = [
    ["throws", (reader: FakeReader) => { reader.timelineError = new Error("timeline unavailable"); }],
    ["returns null", (reader: FakeReader) => { reader.timeline = null; }],
  ] as const;

  for (const [name, configure] of failures) {
    await t.test(name, async () => {
      const { scheduler, reader, notifications, notifier } = createHarness();
      reader.agents = [listedAgent("parent", { title: "Parent" })];
      configure(reader);

      notifier.onTurnAfter({
        agent: hookAgent("parent"),
        turnId: "turn-1",
        outcome: { kind: "completed" },
      });
      await scheduler.advance(TURN_DEBOUNCE_MS);

      assert.equal(notifications.sent.length, 1);
      assert.equal(notifications.sent[0]?.body, "Task finished");
    });
  }
});

test("an empty timeline for a non-null turn is treated as superseded", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  reader.agents = [listedAgent("parent", { title: "Parent" })];
  reader.timeline = [];

  notifier.onTurnAfter({
    agent: hookAgent("parent"),
    turnId: "turn-1",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(TURN_DEBOUNCE_MS);

  assert.equal(notifications.sent.length, 0);
});

test("a newer turn supersedes a stale finish notification", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  reader.agents = [listedAgent("parent")];
  reader.timeline = [timelineEntry("newer-turn", "assistant_message", "Newer result")];

  notifier.onTurnAfter({
    agent: hookAgent("parent"),
    turnId: "stale-turn",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(TURN_DEBOUNCE_MS);

  assert.equal(notifications.sent.length, 0);
});

test("notification body is whitespace-normalized and bounded", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  reader.agents = [listedAgent("parent", { title: "   " })];
  reader.timeline = [timelineEntry("turn-1", "assistant_message", `  ${"x \n".repeat(300)}  `)];

  notifier.onTurnAfter({
    agent: hookAgent("parent"),
    turnId: "turn-1",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(TURN_DEBOUNCE_MS);

  assert.equal(notifications.sent.length, 1);
  assert.equal(notifications.sent[0]?.title, "Agent finished");
  assert.equal(Array.from(notifications.sent[0]!.body).length, MAX_BODY_LENGTH);
  assert.ok(notifications.sent[0]!.body.endsWith("…"));
});


test("stuck notifications use workspace titles and combine child context", async (t) => {
  await t.test("top-level stuck uses the workspace title", async () => {
    const { scheduler, reader, notifications, notifier } = createHarness();
    const turnId = "turn-workspace";
    reader.agents = [
      listedAgent("worker", {
        workspaceId: "workspace-worker",
        title: "Worker prompt",
        status: "running",
        updatedAt: isoAt(scheduler.now - 310_000),
        activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
      }),
    ];
    reader.workspaceTitles.set("workspace-worker", "Workspace name");
    reader.timelines.set("worker", [
      timelineEntry(turnId, "tool_call", undefined, {
        timestamp: isoAt(scheduler.now - 330_000),
        status: "running",
        callId: "call-1",
      }),
      timelineEntry(turnId, "assistant_message", "Waiting.", {
        timestamp: isoAt(scheduler.now - 310_000),
      }),
    ]);

    notifier.onTurnBefore({ turnId: null, agent: hookAgent("worker") });
    await scheduler.advance(STUCK_SWEEP_INTERVAL_MS * 2);

    assert.equal(notifications.sent[0]?.title, "Workspace name");
  });

  await t.test("child stuck combines workspace and agent titles", async () => {
    const { scheduler, reader, notifications, notifier } = createHarness();
    const turnId = "turn-child";
    reader.agents = [
      childAgent("child", "parent", {
        workspaceId: "workspace-child",
        title: "Child prompt",
        status: "running",
        updatedAt: isoAt(scheduler.now - 310_000),
        activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
      }),
    ];
    reader.workspaceTitles.set("workspace-child", "Workspace name");
    reader.timelines.set("child", [
      timelineEntry(turnId, "tool_call", undefined, {
        timestamp: isoAt(scheduler.now - 330_000),
        status: "running",
        callId: "call-1",
      }),
      timelineEntry(turnId, "assistant_message", "Waiting.", {
        timestamp: isoAt(scheduler.now - 310_000),
      }),
    ]);

    notifier.onTurnBefore({ turnId: null, agent: hookAgent("child", { parentAgentId: "parent" }) });
    await scheduler.advance(STUCK_SWEEP_INTERVAL_MS * 2);

    assert.equal(notifications.sent[0]?.title, "Workspace name · Child prompt");
  });

  await t.test("child stuck deduplicates equal titles case-insensitively", async () => {
    const { scheduler, reader, notifications, notifier } = createHarness();
    const turnId = "turn-child";
    reader.agents = [
      childAgent("child", "parent", {
        workspaceId: "workspace-child",
        title: "  WORKSPACE   NAME ",
        status: "running",
        updatedAt: isoAt(scheduler.now - 310_000),
        activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
      }),
    ];
    reader.workspaceTitles.set("workspace-child", "Workspace name");
    reader.timelines.set("child", [
      timelineEntry(turnId, "tool_call", undefined, {
        timestamp: isoAt(scheduler.now - 330_000),
        status: "running",
        callId: "call-1",
      }),
      timelineEntry(turnId, "assistant_message", "Waiting.", {
        timestamp: isoAt(scheduler.now - 310_000),
      }),
    ]);

    notifier.onTurnBefore({ turnId: null, agent: hookAgent("child", { parentAgentId: "parent" }) });
    await scheduler.advance(STUCK_SWEEP_INTERVAL_MS * 2);

    assert.equal(notifications.sent[0]?.title, "Workspace name");
  });

  await t.test("combined child titles respect maxTitleLength", async () => {
    const { scheduler, reader, notifications, notifier } = createHarness({ maxTitleLength: 20 });
    const turnId = "turn-child";
    reader.agents = [
      childAgent("child", "parent", {
        workspaceId: "workspace-child",
        title: "Agent title that is too long",
        status: "running",
        updatedAt: isoAt(scheduler.now - 310_000),
        activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
      }),
    ];
    reader.workspaceTitles.set("workspace-child", "Workspace");
    reader.timelines.set("child", [
      timelineEntry(turnId, "tool_call", undefined, {
        timestamp: isoAt(scheduler.now - 330_000),
        status: "running",
        callId: "call-1",
      }),
      timelineEntry(turnId, "assistant_message", "Waiting.", {
        timestamp: isoAt(scheduler.now - 310_000),
      }),
    ]);

    notifier.onTurnBefore({ turnId: null, agent: hookAgent("child", { parentAgentId: "parent" }) });
    await scheduler.advance(STUCK_SWEEP_INTERVAL_MS * 2);

    assert.equal(notifications.sent[0]?.title, "Workspace · Agent ti");
    assert.equal(Array.from(notifications.sent[0]!.title).length, 20);
  });
});

test("unicode notification text is bounded by UTF-16 length without splitting surrogate pairs", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  const emoji = "😀".repeat(200);
  reader.agents = [listedAgent("parent", { title: emoji })];
  reader.timeline = [timelineEntry("turn-1", "assistant_message", emoji)];

  notifier.onTurnAfter({
    agent: hookAgent("parent"),
    turnId: "turn-1",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(TURN_DEBOUNCE_MS);

  const notification = notifications.sent[0]!;
  assert.ok(notification.title.length <= MAX_TITLE_LENGTH);
  assert.ok(notification.body.length <= MAX_BODY_LENGTH);
  assert.ok(notification.body.endsWith("…"));
  assert.equal(hasLoneSurrogate(notification.title), false);
  assert.equal(hasLoneSurrogate(notification.body), false);
});

test("stuck-running with an unresolved running tool sends one still-running notification and suppresses the late finish", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  const turnId = "turn-stuck";
  reader.agents = [
    listedAgent("port-forward", {
      title: "Port forward",
      status: "running",
      updatedAt: isoAt(scheduler.now - 310_000),
      activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
    }),
  ];
  reader.timelines.set("port-forward", [
    timelineEntry(turnId, "tool_call", undefined, {
      timestamp: isoAt(scheduler.now - 330_000),
      status: "running",
      callId: "call-1",
    }),
    timelineEntry(turnId, "assistant_message", "Port forwarding is ready.", {
      timestamp: isoAt(scheduler.now - 310_000),
    }),
  ]);

  notifier.onTurnBefore({ turnId: null, agent: hookAgent("port-forward", { title: "Port forward" }) });
  await scheduler.advance(STUCK_SWEEP_INTERVAL_MS);
  assert.equal(notifications.sent.length, 0);

  await scheduler.advance(STUCK_SWEEP_INTERVAL_MS);
  assert.equal(notifications.sent.length, 1);
  assert.deepEqual(notifications.sent[0], {
    title: "Port forward",
    body: "[Still running] Port forwarding is ready.",
    key: `stuck:port-forward:${turnId}`,
    open: { type: "agent", agentId: "port-forward" },
  });
  assert.equal(notifier.getTrackedStateSize().notifiedStuckTurns, 1);

  reader.agents = [listedAgent("port-forward", { title: "Port forward" })];
  notifier.onTurnAfter({
    agent: hookAgent("port-forward", { title: "Port forward" }),
    turnId,
    outcome: { kind: "completed" },
  });
  await scheduler.advance(TURN_DEBOUNCE_MS * 3);

  assert.equal(notifications.sent.length, 1);
  assertNoTrackedState(notifier);
});

test("a trailing tool call with a missing turn id never triggers stuck", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  const turnId = "turn-stuck";
  reader.agents = [
    listedAgent("worker", {
      status: "running",
      updatedAt: isoAt(scheduler.now - 310_000),
      activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
    }),
  ];
  reader.timelines.set("worker", [
    timelineEntry(turnId, "assistant_message", "The command was launched.", {
      timestamp: isoAt(scheduler.now - 600_000),
    }),
    timelineEntry(null, "tool_call", undefined, {
      timestamp: isoAt(scheduler.now - 10_000),
      status: "running",
      callId: "call-1",
    }),
  ]);

  notifier.onTurnBefore({ turnId: null, agent: hookAgent("worker") });
  await scheduler.advance(12 * 60_000);
  assert.equal(notifications.sent.length, 0);
  assert.ok(reader.timelineReads > 0);
  assert.equal(notifier.getTrackedStateSize().stuckObservations, 0);
});

test("trailing reasoning with a missing turn id never triggers stuck", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  const turnId = "turn-reasoning";
  reader.agents = [
    listedAgent("worker", {
      status: "running",
      updatedAt: isoAt(scheduler.now - 310_000),
      activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
    }),
  ];
  reader.timelines.set("worker", [
    timelineEntry(turnId, "assistant_message", "I will inspect this.", {
      timestamp: isoAt(scheduler.now - 600_000),
    }),
    timelineEntry(null, "reasoning", "Checking the repository structure.", {
      timestamp: isoAt(scheduler.now - 10_000),
    }),
  ]);

  notifier.onTurnBefore({ turnId: null, agent: hookAgent("worker") });
  await scheduler.advance(12 * 60_000);
  assert.equal(notifications.sent.length, 0);
  assert.ok(reader.timelineReads > 0);
  assert.equal(notifier.getTrackedStateSize().stuckObservations, 0);
});

test("background work and pending permissions suppress stuck detection", async (t) => {
  for (const field of ["backgroundWorkCount", "pendingPermissionsCount"] as const) {
    await t.test(field, async () => {
      const { scheduler, reader, notifications, notifier } = createHarness();
      const turnId = "turn-active-work";
      reader.agents = [
        listedAgent("worker", {
          status: "running",
          updatedAt: isoAt(scheduler.now - 310_000),
          activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
          [field]: 1,
        }),
      ];
      reader.timelines.set("worker", [
        timelineEntry(turnId, "assistant_message", "Waiting on an external process.", {
          timestamp: isoAt(scheduler.now - 310_000),
        }),
      ]);

      notifier.onTurnBefore({ turnId: null, agent: hookAgent("worker") });
      await scheduler.advance(12 * 60_000);

      assert.equal(notifications.sent.length, 0);
      assert.equal(notifier.getTrackedStateSize().stuckObservations, 0);
      notifier.cleanup();
    });
  }
});

test("a foreground tool call as the latest turn item never triggers stuck running", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  const turnId = "turn-foreground";
  reader.agents = [
    listedAgent("worker", {
      status: "running",
      updatedAt: isoAt(scheduler.now - 360_000),
      activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
    }),
  ];
  reader.timelines.set("worker", [
    timelineEntry(turnId, "assistant_message", "Starting the command.", {
      timestamp: isoAt(scheduler.now - 360_000),
    }),
    timelineEntry(turnId, "tool_call", undefined, {
      timestamp: isoAt(scheduler.now - 330_000),
      status: "running",
      callId: "call-1",
    }),
  ]);

  notifier.onTurnBefore({ turnId: null, agent: hookAgent("worker") });
  await scheduler.advance(10 * 60_000);

  assert.equal(notifications.sent.length, 0);
  assert.equal(notifier.getTrackedStateSize().stuckObservations, 0);
});

test("reasoning as the latest turn item never triggers stuck running", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  const turnId = "turn-reasoning";
  reader.agents = [
    listedAgent("worker", {
      status: "running",
      updatedAt: isoAt(scheduler.now - 360_000),
      activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
    }),
  ];
  reader.timelines.set("worker", [
    timelineEntry(turnId, "assistant_message", "I will inspect this.", {
      timestamp: isoAt(scheduler.now - 360_000),
    }),
    timelineEntry(turnId, "reasoning", "Checking the repository structure.", {
      timestamp: isoAt(scheduler.now - 330_000),
    }),
  ]);

  notifier.onTurnBefore({ turnId: null, agent: hookAgent("worker") });
  await scheduler.advance(10 * 60_000);

  assert.equal(notifications.sent.length, 0);
  assert.equal(notifier.getTrackedStateSize().stuckObservations, 0);
});

test("a slowly growing assistant message never triggers stuck running", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  const turnId = "turn-streaming";
  const timestamp = isoAt(scheduler.now - 360_000);
  reader.agents = [
    listedAgent("worker", {
      status: "running",
      updatedAt: timestamp,
      activeTurn: { turnId, startedAt: timestamp },
    }),
  ];
  notifier.onTurnBefore({ turnId: null, agent: hookAgent("worker") });

  for (let length = 1; length <= 12; length += 1) {
    reader.timelines.set("worker", [
      timelineEntry(turnId, "assistant_message", "x".repeat(length), { timestamp }),
    ]);
    await scheduler.advance(STUCK_SWEEP_INTERVAL_MS);
    assert.equal(notifications.sent.length, 0);
  }

  assert.equal(notifier.getTrackedStateSize().stuckObservations, 1);
});

test("a completed tool call uses the longer assistant idle threshold", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  const turnId = "turn-background-shell";
  reader.agents = [
    listedAgent("worker", {
      status: "running",
      updatedAt: isoAt(scheduler.now - 610_000),
      activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
    }),
  ];
  reader.timelines.set("worker", [
    timelineEntry(turnId, "tool_call", undefined, {
      timestamp: isoAt(scheduler.now - 630_000),
      status: "completed",
      callId: "call-1",
    }),
    timelineEntry(turnId, "assistant_message", "The command is running in the background.", {
      timestamp: isoAt(scheduler.now - 610_000),
    }),
  ]);

  notifier.onTurnBefore({ turnId: null, agent: hookAgent("worker") });
  await scheduler.advance(STUCK_SWEEP_INTERVAL_MS);
  assert.equal(notifications.sent.length, 0);

  await scheduler.advance(STUCK_SWEEP_INTERVAL_MS);
  assert.equal(notifications.sent.length, 1);
  assert.equal(notifications.sent[0]?.body, "[Still running] The command is running in the background.");
});

test("a stuck child notifies directly without triggering an all-subagents-finished parent notification", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  const turnId = "child-turn";
  reader.agents = [
    listedAgent("parent", { title: "Parent" }),
    childAgent("child", "parent", {
      title: "Child",
      status: "running",
      updatedAt: isoAt(scheduler.now - 310_000),
      activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
    }),
  ];
  reader.timelines.set("child", [
    timelineEntry(turnId, "tool_call", undefined, {
      timestamp: isoAt(scheduler.now - 330_000),
      status: "running",
      callId: "call-1",
    }),
    timelineEntry(turnId, "assistant_message", "Child is waiting on a process.", {
      timestamp: isoAt(scheduler.now - 310_000),
    }),
  ]);

  notifier.onTurnBefore({ turnId: null, agent: hookAgent("child", { parentAgentId: "parent", title: "Child" }) });
  notifier.onTurnAfter({
    agent: hookAgent("parent", { title: "Parent" }),
    turnId: "parent-turn",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(TURN_DEBOUNCE_MS + FALLBACK_DEBOUNCE_MS);
  assert.equal(notifications.sent.length, 0);

  await scheduler.advance(STUCK_SWEEP_INTERVAL_MS * 2);
  assert.equal(notifications.sent.length, 1);
  assert.deepEqual(notifications.sent[0]?.open, { type: "agent", agentId: "child" });
  assert.equal(notifications.sent[0]?.key, `stuck:child:${turnId}`);

  await scheduler.advance(2 * 60_000);
  assert.equal(notifications.sent.length, 1);
});

test("a stuck top-level agent waits for genuinely active descendants", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  const turnId = "parent-turn";
  reader.agents = [
    listedAgent("parent", {
      title: "Parent",
      status: "running",
      updatedAt: isoAt(scheduler.now - 310_000),
      activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
    }),
    childAgent("child", "parent", {
      title: "Child",
      status: "running",
      updatedAt: isoAt(scheduler.now - 310_000),
      activeTurn: { turnId: "child-turn", startedAt: isoAt(scheduler.now - 360_000) },
    }),
  ];
  reader.timelines.set("parent", [
    timelineEntry(turnId, "assistant_message", "Parent is waiting for the child.", {
      timestamp: isoAt(scheduler.now - 310_000),
    }),
  ]);
  reader.timelines.set("child", [
    timelineEntry("child-turn", "tool_call", undefined, {
      timestamp: isoAt(scheduler.now - 330_000),
      status: "running",
      callId: "child-call",
    }),
  ]);

  notifier.onTurnBefore({ turnId: null, agent: hookAgent("parent", { title: "Parent" }) });
  notifier.onTurnBefore({ turnId: null, agent: hookAgent("child", { parentAgentId: "parent", title: "Child" }) });
  await scheduler.advance(STUCK_SWEEP_INTERVAL_MS * 2);
  assert.equal(notifications.sent.length, 0);

  reader.agents[1] = childAgent("child", "parent", { title: "Child", status: "idle" });
  notifier.onTurnAfter({
    agent: hookAgent("child", { parentAgentId: "parent", title: "Child" }),
    turnId: "child-turn",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(STUCK_SWEEP_INTERVAL_MS * 4);
  assert.equal(notifications.sent.length, 1);
  assert.deepEqual(notifications.sent[0]?.open, { type: "agent", agentId: "parent" });
});

test("the stuck sweep is non-overlapping and stops when no running agents remain", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  const agent = listedAgent("worker", {
    status: "running",
    updatedAt: isoAt(scheduler.now),
    activeTurn: { turnId: "turn-1", startedAt: isoAt(scheduler.now) },
  });
  reader.agents = [agent];

  const listGate = createDeferred<ActiveAgentsPage>();
  reader.listDeferred = listGate;
  const runningHook = hookAgent("worker");
  notifier.onTurnBefore({ turnId: null, agent: runningHook });
  assert.equal(notifier.getTrackedStateSize().stuckSweepActive, true);

  await scheduler.advance(STUCK_SWEEP_INTERVAL_MS);
  assert.equal(reader.listCursors.length, 1);
  await scheduler.advance(STUCK_SWEEP_INTERVAL_MS);
  assert.equal(reader.listCursors.length, 1);

  listGate.resolve({ agents: [agent], nextCursor: null });
  await flushAsyncWork();
  assert.equal(reader.listCursors.length, 1);

  reader.agents = [];
  await scheduler.advance(STUCK_SWEEP_INTERVAL_MS);
  assert.equal(notifications.sent.length, 0);
  assert.equal(notifier.getTrackedStateSize().runningAgents, 0);
  assert.equal(notifier.getTrackedStateSize().stuckSweepActive, false);
  assert.equal(scheduler.size, 0);

  const cleanupHarness = createHarness();
  cleanupHarness.reader.agents = [
    listedAgent("cleanup-worker", {
      status: "running",
      updatedAt: isoAt(cleanupHarness.scheduler.now),
      activeTurn: { turnId: "turn-cleanup", startedAt: isoAt(cleanupHarness.scheduler.now) },
    }),
  ];
  cleanupHarness.notifier.onTurnBefore({ turnId: null, agent: hookAgent("cleanup-worker") });
  assert.equal(cleanupHarness.notifier.getTrackedStateSize().stuckSweepActive, true);
  cleanupHarness.notifier.cleanup();
  assertNoTrackedState(cleanupHarness.notifier);
  assert.equal(cleanupHarness.scheduler.size, 0);
  await cleanupHarness.scheduler.advance(STUCK_SWEEP_INTERVAL_MS);
  assert.equal(cleanupHarness.notifications.sent.length, 0);
});

test("the stuck prefilter avoids timeline reads before the minimum idle threshold", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  reader.agents = [
    listedAgent("worker", {
      status: "running",
      updatedAt: isoAt(scheduler.now),
      activeTurn: { turnId: "turn-fresh", startedAt: isoAt(scheduler.now) },
    }),
  ];
  reader.timelines.set("worker", [
    timelineEntry("turn-fresh", "assistant_message", "Fresh output.", {
      timestamp: isoAt(scheduler.now),
    }),
  ]);

  notifier.onTurnBefore({ turnId: null, agent: hookAgent("worker") });
  await scheduler.advance(STUCK_SWEEP_INTERVAL_MS);

  assert.equal(reader.timelineReads, 0);
  assert.equal(notifications.sent.length, 0);
  notifier.cleanup();
});

test("stuck notification retries rate limits and rejected sends", async (t) => {
  const cases = [
    ["rate_limited", () => ({ status: "rate_limited" } as const)],
    ["rejected", () => new Error("send rejected")],
  ] as const;

  for (const [name, failure] of cases) {
    await t.test(name, async () => {
      const { scheduler, reader, notifications, notifier } = createHarness({
        fallbackRetryDelaysMs: [100, 200, 300],
      });
      const turnId = "turn-stuck";
      reader.agents = [
        listedAgent("worker", {
          status: "running",
          updatedAt: isoAt(scheduler.now - 310_000),
          activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
        }),
      ];
      reader.timelines.set("worker", [
        timelineEntry(turnId, "tool_call", undefined, {
          timestamp: isoAt(scheduler.now - 330_000),
          status: "running",
          callId: "call-1",
        }),
        timelineEntry(turnId, "assistant_message", "Waiting on the shell.", {
          timestamp: isoAt(scheduler.now - 310_000),
        }),
      ]);
      notifications.sendResults.push(failure(), { status: "sent", notificationId: "retry-sent" });

      notifier.onTurnBefore({ turnId: null, agent: hookAgent("worker") });
      await scheduler.advance(STUCK_SWEEP_INTERVAL_MS * 2);
      assert.equal(notifications.sent.length, 1);

      await scheduler.advance(100);
      assert.equal(notifications.sent.length, 2);
      assert.equal(notifier.getTrackedStateSize().activeTokens, 0);
      assert.equal(notifier.getTrackedStateSize().notifiedStuckTurns, 1);
    });
  }
});

test("stuck notification retries are canceled by turn.after, close.after, archive.after, and cleanup", async (t) => {
  const actions = [
    ["turn.after", (notifier: ReturnType<typeof createSmartNotifier>, agent: HookAgent) =>
      notifier.onTurnAfter({ agent, turnId: "turn-stuck", outcome: { kind: "completed" } })],
    ["close.after", (notifier: ReturnType<typeof createSmartNotifier>, agent: HookAgent) =>
      notifier.onCloseAfter({ agent })],
    ["archive.after", (notifier: ReturnType<typeof createSmartNotifier>, agent: HookAgent) =>
      notifier.onArchiveAfter({ agent })],
    ["cleanup", (notifier: ReturnType<typeof createSmartNotifier>) => notifier.cleanup()],
  ] as const;

  for (const [name, cancel] of actions) {
    await t.test(name, async () => {
      const { scheduler, reader, notifications, notifier } = createHarness({
        fallbackRetryDelaysMs: [100, 200, 300],
      });
      const turnId = "turn-stuck";
      reader.agents = [
        listedAgent("worker", {
          status: "running",
          updatedAt: isoAt(scheduler.now - 310_000),
          activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
        }),
      ];
      reader.timelines.set("worker", [
        timelineEntry(turnId, "tool_call", undefined, {
          timestamp: isoAt(scheduler.now - 330_000),
          status: "running",
          callId: "call-1",
        }),
        timelineEntry(turnId, "assistant_message", "Waiting on the shell.", {
          timestamp: isoAt(scheduler.now - 310_000),
        }),
      ]);
      notifications.sendResults.push({ status: "rate_limited" }, { status: "sent", notificationId: "should-not-send" });

      const agent = hookAgent("worker");
      notifier.onTurnBefore({ turnId: null, agent });
      await scheduler.advance(STUCK_SWEEP_INTERVAL_MS * 2);
      assert.equal(notifications.sent.length, 1);
      cancel(notifier, agent);
      assert.equal(notifier.getTrackedStateSize().fallbackTimers, 0);

      await scheduler.advance(99);
      assert.equal(notifications.sent.length, 1);
      notifier.cleanup();
      assert.equal(notifier.getTrackedStateSize().activeTokens, 0);
      assert.equal(notifier.getTrackedStateSize().fallbackTimers, 0);
    });
  }
});

test("stuck logs contain metadata but never assistant message content", async () => {
  const logs: string[] = [];
  const { scheduler, reader, notifier } = createHarness({ logger: (message) => logs.push(message) });
  const turnId = "turn-stuck";
  const body = "Private output that must not be logged.";
  reader.agents = [
    listedAgent("worker", {
      status: "running",
      updatedAt: isoAt(scheduler.now - 310_000),
      activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
    }),
  ];
  reader.timelines.set("worker", [
    timelineEntry(turnId, "tool_call", undefined, {
      timestamp: isoAt(scheduler.now - 330_000),
      status: "running",
      callId: "call-1",
    }),
    timelineEntry(turnId, "assistant_message", body, {
      timestamp: isoAt(scheduler.now - 310_000),
    }),
  ]);

  notifier.onTurnBefore({ turnId: null, agent: hookAgent("worker") });
  await scheduler.advance(STUCK_SWEEP_INTERVAL_MS * 2);

  assert.ok(logs.some((line) => line.includes("event=stuck.detected") && line.includes("agentId=worker")));
  assert.ok(logs.some((line) => line.includes("event=notification.send") && line.includes("status=sent")));
  assert.ok(logs.every((line) => !line.includes(body)));
});

test("an in-flight stuck send suppresses the deferred finish when it resolves sent", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  const turnId = "turn-stuck";
  reader.agents = [
    listedAgent("worker", {
      status: "running",
      updatedAt: isoAt(scheduler.now - 310_000),
      activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
    }),
  ];
  reader.timelines.set("worker", [
    timelineEntry(turnId, "tool_call", undefined, {
      timestamp: isoAt(scheduler.now - 330_000),
      status: "running",
      callId: "call-1",
    }),
    timelineEntry(turnId, "assistant_message", "Waiting on the shell.", {
      timestamp: isoAt(scheduler.now - 310_000),
    }),
  ]);
  const sendGate = createDeferred<NotificationSendResult>();
  notifications.sendDeferred = sendGate;

  const agent = hookAgent("worker");
  notifier.onTurnBefore({ turnId: null, agent });
  await scheduler.advance(STUCK_SWEEP_INTERVAL_MS * 2);
  assert.equal(notifications.sent.length, 1);
  assert.equal(notifier.getTrackedStateSize().inFlightStuckSends, 1);

  reader.agents = [listedAgent("worker")];
  notifier.onTurnAfter({ agent, turnId, outcome: { kind: "completed" } });
  assert.equal(notifier.getTrackedStateSize().runningAgents, 0);
  assert.equal(notifier.getTrackedStateSize().inFlightStuckSends, 1);
  assert.equal(notifier.getTrackedStateSize().finishTimers, 0);

  sendGate.resolve({ status: "sent", notificationId: "stuck-sent" });
  await flushAsyncWork();
  await scheduler.advance(TURN_DEBOUNCE_MS * 3);

  assert.equal(notifications.sent.length, 1);
  assert.equal(notifications.sent[0]?.key, `stuck:worker:${turnId}`);
  assertNoTrackedState(notifier);
  assert.equal(scheduler.size, 0);
});

test("an in-flight stuck send falls through to one finish notification after rate limiting", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  const turnId = "turn-stuck";
  reader.agents = [
    listedAgent("worker", {
      status: "running",
      updatedAt: isoAt(scheduler.now - 310_000),
      activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
    }),
  ];
  reader.timelines.set("worker", [
    timelineEntry(turnId, "tool_call", undefined, {
      timestamp: isoAt(scheduler.now - 330_000),
      status: "running",
      callId: "call-1",
    }),
    timelineEntry(turnId, "assistant_message", "Waiting on the shell.", {
      timestamp: isoAt(scheduler.now - 310_000),
    }),
  ]);
  const sendGate = createDeferred<NotificationSendResult>();
  notifications.sendDeferred = sendGate;

  const agent = hookAgent("worker");
  notifier.onTurnBefore({ turnId: null, agent });
  await scheduler.advance(STUCK_SWEEP_INTERVAL_MS * 2);
  assert.equal(notifications.sent.length, 1);

  reader.agents = [listedAgent("worker")];
  notifier.onTurnAfter({ agent, turnId, outcome: { kind: "completed" } });
  assert.equal(notifier.getTrackedStateSize().finishTimers, 0);
  sendGate.resolve({ status: "rate_limited" });
  await flushAsyncWork();
  assert.equal(notifier.getTrackedStateSize().inFlightStuckSends, 0);
  assert.equal(notifier.getTrackedStateSize().fallbackTimers, 0);
  assert.equal(notifier.getTrackedStateSize().finishTimers, 1);

  await scheduler.advance(TURN_DEBOUNCE_MS);
  assert.equal(notifications.sent.length, 2);
  assert.equal(notifications.sent.filter((notification) => notification.key.startsWith("stuck:")).length, 1);
  assert.equal(notifications.sent.filter((notification) => notification.key.startsWith("finish:")).length, 1);
  assertNoTrackedState(notifier);
});

test("stale sweep snapshots do not re-add agents invalidated by close, archive, or turn completion", async (t) => {
  const cases = [
    ["close.after", (notifier: ReturnType<typeof createSmartNotifier>, agent: HookAgent) =>
      notifier.onCloseAfter({ agent })],
    ["archive.after", (notifier: ReturnType<typeof createSmartNotifier>, agent: HookAgent) =>
      notifier.onArchiveAfter({ agent })],
    ["turn.after", (notifier: ReturnType<typeof createSmartNotifier>, agent: HookAgent) =>
      notifier.onTurnAfter({ agent, turnId: "turn-stuck", outcome: { kind: "failed" } })],
  ] as const;

  for (const [name, invalidate] of cases) {
    await t.test(name, async () => {
      const { scheduler, reader, notifications, notifier } = createHarness();
      const staleAgent = listedAgent("worker", {
        status: "running",
        updatedAt: isoAt(scheduler.now - 310_000),
        activeTurn: { turnId: "turn-stuck", startedAt: isoAt(scheduler.now - 360_000) },
      });
      reader.agents = [staleAgent];

      const listGate = createDeferred<ActiveAgentsPage>();
      reader.listDeferred = listGate;
      const agent = hookAgent("worker");
      notifier.onTurnBefore({ turnId: null, agent });
      await scheduler.advance(STUCK_SWEEP_INTERVAL_MS);
      assert.equal(reader.listCursors.length, 1);

      invalidate(notifier, agent);
      assert.equal(notifier.getTrackedStateSize().invalidatedDuringSweep, 1);
      listGate.resolve({ agents: [staleAgent], nextCursor: null });
      await flushAsyncWork();

      assert.equal(notifications.sent.length, 0);
      assert.equal(reader.timelineReads, 0);
      assert.equal(notifier.getTrackedStateSize().runningAgents, 0);
      assert.equal(notifier.getTrackedStateSize().invalidatedDuringSweep, 0);
      assertNoTrackedState(notifier);
    });
  }
});

test("a turn.before during a sweep is not pruned by the stale snapshot", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  const existingAgent = listedAgent("existing", {
    status: "running",
    updatedAt: isoAt(scheduler.now),
    activeTurn: { turnId: "existing-turn", startedAt: isoAt(scheduler.now) },
  });
  reader.agents = [existingAgent];

  const listGate = createDeferred<ActiveAgentsPage>();
  reader.listDeferred = listGate;
  notifier.onTurnBefore({ turnId: null, agent: hookAgent("existing") });
  await scheduler.advance(STUCK_SWEEP_INTERVAL_MS);
  assert.equal(reader.listCursors.length, 1);

  notifier.onTurnBefore({ turnId: null, agent: hookAgent("fresh") });
  listGate.resolve({ agents: [existingAgent], nextCursor: null });
  await flushAsyncWork();

  assert.equal(notifications.sent.length, 0);
  assert.equal(notifier.getTrackedStateSize().runningAgents, 2);
  assert.equal(notifier.getTrackedStateSize().invalidatedDuringSweep, 0);
  notifier.cleanup();
});

test("same-turn completion during an in-flight stuck send never retries after the turn ended", async (t) => {
  const cases = [
    {
      name: "child completed / rate_limited",
      parentAgentId: "parent",
      background: false,
      outcome: { kind: "completed" } as const,
      rejection: false,
    },
    {
      name: "background completed / rejected",
      parentAgentId: null,
      background: true,
      outcome: { kind: "completed" } as const,
      rejection: true,
    },
    {
      name: "top-level failed / rate_limited",
      parentAgentId: null,
      background: false,
      outcome: { kind: "failed" } as const,
      rejection: false,
    },
    {
      name: "top-level canceled / rejected",
      parentAgentId: null,
      background: false,
      outcome: { kind: "canceled" } as const,
      rejection: true,
    },
  ];

  for (const testCase of cases) {
    await t.test(testCase.name, async () => {
      const { scheduler, reader, notifications, notifier } = createHarness();
      const turnId = "turn-stuck";
      const snapshot =
        testCase.parentAgentId === null
          ? listedAgent("worker", {
              status: "running",
              updatedAt: isoAt(scheduler.now - 310_000),
              activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
            })
          : childAgent("worker", testCase.parentAgentId, {
              status: "running",
              updatedAt: isoAt(scheduler.now - 310_000),
              activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
            });
      reader.agents = [snapshot];
      reader.timelines.set("worker", [
        timelineEntry(turnId, "tool_call", undefined, {
          timestamp: isoAt(scheduler.now - 330_000),
          status: "running",
          callId: "call-1",
        }),
        timelineEntry(turnId, "assistant_message", "Waiting on the shell.", {
          timestamp: isoAt(scheduler.now - 310_000),
        }),
      ]);
      const sendGate = createDeferred<NotificationSendResult>();
      notifications.sendDeferred = sendGate;

      notifier.onTurnBefore({
        agent: hookAgent("worker", { parentAgentId: testCase.parentAgentId }),
        turnId,
      });
      await scheduler.advance(STUCK_SWEEP_INTERVAL_MS * 2);
      assert.equal(notifications.sent.length, 1);
      assert.equal(notifier.getTrackedStateSize().inFlightStuckSends, 1);

      notifier.onTurnAfter({
        agent: hookAgent("worker", {
          parentAgentId: testCase.parentAgentId,
          background: testCase.background,
        }),
        turnId,
        outcome: testCase.outcome,
      });
      assert.equal(notifier.getTrackedStateSize().runningAgents, 0);

      if (testCase.rejection) {
        sendGate.reject(new Error("send rejected"));
      } else {
        sendGate.resolve({ status: "rate_limited" });
      }
      await flushAsyncWork();
      await scheduler.advance(TURN_DEBOUNCE_MS * 3);

      assert.equal(notifications.sent.length, 1);
      assert.equal(notifications.sent[0]?.key, `stuck:worker:${turnId}`);
      assertNoTrackedState(notifier);
      assert.equal(scheduler.size, 0);
    });
  }
});

test("stale sweep snapshots never re-add agents closed, archived, or finished before the sweep", async (t) => {
  const cases = [
    ["close.after", (notifier: ReturnType<typeof createSmartNotifier>, agent: HookAgent) =>
      notifier.onCloseAfter({ agent })],
    ["archive.after", (notifier: ReturnType<typeof createSmartNotifier>, agent: HookAgent) =>
      notifier.onArchiveAfter({ agent })],
    ["turn.after", (notifier: ReturnType<typeof createSmartNotifier>, agent: HookAgent) =>
      notifier.onTurnAfter({ agent, turnId: "stale-turn", outcome: { kind: "completed" } })],
  ] as const;

  for (const [name, removeStaleAgent] of cases) {
    await t.test(name, async () => {
      const { scheduler, reader, notifications, notifier } = createHarness();
      const staleAgent = listedAgent("stale", {
        status: "running",
        updatedAt: isoAt(scheduler.now - 310_000),
        activeTurn: { turnId: "stale-turn", startedAt: isoAt(scheduler.now - 360_000) },
      });
      const survivor = listedAgent("survivor", {
        status: "running",
        updatedAt: isoAt(scheduler.now),
        activeTurn: { turnId: "survivor-turn", startedAt: isoAt(scheduler.now) },
      });
      reader.agents = [staleAgent, survivor];
      reader.timelines.set("stale", [
        timelineEntry("stale-turn", "tool_call", undefined, {
          timestamp: isoAt(scheduler.now - 330_000),
          status: "running",
          callId: "stale-call",
        }),
        timelineEntry("stale-turn", "assistant_message", "Stale output.", {
          timestamp: isoAt(scheduler.now - 310_000),
        }),
      ]);
      reader.timelines.set("survivor", [
        timelineEntry("survivor-turn", "tool_call", undefined, {
          timestamp: isoAt(scheduler.now),
          status: "running",
          callId: "survivor-call",
        }),
      ]);

      notifier.onTurnBefore({ agent: hookAgent("stale"), turnId: "stale-turn" });
      notifier.onTurnBefore({ agent: hookAgent("survivor"), turnId: "survivor-turn" });
      removeStaleAgent(notifier, hookAgent("stale"));
      assert.equal(notifier.getTrackedStateSize().runningAgents, 1);

      await scheduler.advance(STUCK_SWEEP_INTERVAL_MS * 2);

      assert.equal(notifier.getTrackedStateSize().runningAgents, 1);
      assert.equal(notifications.sent.filter((notification) => notification.key.startsWith("stuck:stale:")).length, 0);
      assert.equal(reader.timelineReadsByAgent.includes("stale"), false);
      assert.equal(notifier.getTrackedStateSize().invalidatedDuringSweep, 0);
      notifier.cleanup();
    });
  }
});

test("a stale sweep snapshot for an older turn does not notify after a new turn starts", async () => {
  const { scheduler, reader, notifications, notifier } = createHarness();
  const snapshot = listedAgent("worker", {
    status: "running",
    updatedAt: isoAt(scheduler.now - 180_000),
    activeTurn: { turnId: "turn-1", startedAt: isoAt(scheduler.now - 180_000) },
  });
  reader.agents = [snapshot];
  reader.timelines.set("worker", [
    timelineEntry("turn-1", "tool_call", undefined, {
      timestamp: isoAt(scheduler.now - 360_000),
      status: "running",
      callId: "call-1",
    }),
    timelineEntry("turn-1", "assistant_message", "Old turn output.", {
      timestamp: isoAt(scheduler.now - 330_000),
    }),
  ]);

  const agent = hookAgent("worker");
  notifier.onTurnBefore({ agent, turnId: "turn-1" });
  notifier.onTurnAfter({ agent, turnId: "turn-1", outcome: { kind: "completed" } });
  notifier.onTurnBefore({ agent, turnId: "turn-2" });

  await scheduler.advance(STUCK_SWEEP_INTERVAL_MS * 2);

  assert.equal(notifications.sent.length, 0);
  assert.equal(reader.timelineReads, 0);
  assert.equal(notifier.getTrackedStateSize().runningAgents, 1);
  assert.equal(notifier.getTrackedStateSize().stuckObservations, 0);
  notifier.cleanup();
});

test("finish and fallback log active-descendant suppression with bounded child prefixes", async () => {
  const logs: string[] = [];
  const { scheduler, reader, notifications, notifier } = createHarness({ logger: (line) => logs.push(line) });
  reader.agents = [
    listedAgent("parent"),
    childAgent("11111111-child", "parent", { status: "running" }),
    childAgent("22222222-child", "parent", { status: "initializing" }),
    childAgent("33333333-child", "parent", { status: "running" }),
    childAgent("44444444-child", "parent", { status: "running" }),
    childAgent("55555555-child", "parent", { status: "running" }),
  ];

  notifier.onTurnAfter({
    agent: hookAgent("parent"),
    turnId: "turn-1",
    outcome: { kind: "completed" },
  });
  await scheduler.advance(TURN_DEBOUNCE_MS);
  await scheduler.advance(FALLBACK_DEBOUNCE_MS);

  assert.equal(notifications.sent.length, 0);
  assert.ok(
    logs.includes(
      "event=finish.suppressed agentId=parent turnId=turn-1 reason=active-descendants count=5 children=11111111,22222222,33333333,44444444",
    ),
  );
  assert.ok(
    logs.includes(
      "event=fallback.suppressed agentId=parent reason=active-descendants count=5 children=11111111,22222222,33333333,44444444",
    ),
  );
  assert.equal(logs.some((line) => line.includes("55555555")), false);
  notifier.cleanup();
});

test("finish logs skipped and analysis suppression decisions", async (t) => {
  await t.test("missing", async () => {
    const logs: string[] = [];
    const { scheduler, notifier } = createHarness({ logger: (line) => logs.push(line) });
    notifier.onTurnAfter({ agent: hookAgent("parent"), turnId: "turn-1", outcome: { kind: "completed" } });
    await scheduler.advance(TURN_DEBOUNCE_MS);
    assert.ok(logs.includes("event=finish.skipped agentId=parent turnId=turn-1 reason=missing"));
    notifier.cleanup();
  });

  await t.test("ineligible", async () => {
    const logs: string[] = [];
    const { scheduler, reader, notifier } = createHarness({ logger: (line) => logs.push(line) });
    reader.agents = [listedAgent("parent", { status: "closed" })];
    notifier.onTurnAfter({ agent: hookAgent("parent"), turnId: "turn-1", outcome: { kind: "completed" } });
    await scheduler.advance(TURN_DEBOUNCE_MS);
    assert.ok(logs.includes("event=finish.skipped agentId=parent turnId=turn-1 reason=ineligible:status-closed"));
    notifier.cleanup();
  });

  await t.test("superseded", async () => {
    const logs: string[] = [];
    const { scheduler, reader, notifier } = createHarness({ logger: (line) => logs.push(line) });
    reader.agents = [listedAgent("parent")];
    reader.timeline = [timelineEntry("newer-turn", "assistant_message", "Newer result")];
    notifier.onTurnAfter({ agent: hookAgent("parent"), turnId: "turn-1", outcome: { kind: "completed" } });
    await scheduler.advance(TURN_DEBOUNCE_MS);
    assert.ok(logs.includes("event=finish.suppressed agentId=parent turnId=turn-1 reason=superseded"));
    notifier.cleanup();
  });

  await t.test("tool-only", async () => {
    const logs: string[] = [];
    const { scheduler, reader, notifier } = createHarness({ logger: (line) => logs.push(line) });
    reader.agents = [listedAgent("parent")];
    reader.timeline = [timelineEntry("turn-1", "tool_call")];
    notifier.onTurnAfter({ agent: hookAgent("parent"), turnId: "turn-1", outcome: { kind: "completed" } });
    await scheduler.advance(TURN_DEBOUNCE_MS);
    assert.ok(logs.includes("event=finish.suppressed agentId=parent turnId=turn-1 reason=tool-only"));
    notifier.cleanup();
  });
});

test("reader failures log sanitized metadata and finish errors", async () => {
  const logs: string[] = [];
  const { scheduler, reader, notifications, notifier } = createHarness({ logger: (line) => logs.push(line) });
  const readerError = Object.assign(new Error("sensitive payload must not be logged"), {
    name: "ReaderFailure",
    code: "E_READER",
  });
  reader.listError = readerError;

  notifier.onTurnAfter({ agent: hookAgent("parent"), turnId: "turn-1", outcome: { kind: "completed" } });
  await scheduler.advance(TURN_DEBOUNCE_MS);

  assert.equal(notifications.sent.length, 0);
  assert.ok(
    logs.includes("event=reader.error op=listActiveAgents errorName=ReaderFailure errorCode=E_READER"),
  );
  assert.ok(logs.includes("event=finish.error agentId=parent turnId=turn-1 reason=list-failed"));
  assert.equal(logs.some((line) => line.includes("sensitive payload")), false);
  notifier.cleanup();
});

test("timeline reader errors and null responses are logged for finish and stuck inspection", async (t) => {
  await t.test("finish throw", async () => {
    const logs: string[] = [];
    const { scheduler, reader, notifier } = createHarness({ logger: (line) => logs.push(line) });
    reader.agents = [listedAgent("parent")];
    reader.timelineError = Object.assign(new Error("private timeline"), { name: "TimelineFailure" });
    notifier.onTurnAfter({ agent: hookAgent("parent"), turnId: "turn-1", outcome: { kind: "completed" } });
    await scheduler.advance(TURN_DEBOUNCE_MS);
    assert.ok(
      logs.includes("event=reader.error op=readTimelineTail agentId=parent errorName=TimelineFailure"),
    );
    assert.equal(logs.some((line) => line.includes("private timeline")), false);
    notifier.cleanup();
  });

  await t.test("finish null", async () => {
    const logs: string[] = [];
    const { scheduler, reader, notifier } = createHarness({ logger: (line) => logs.push(line) });
    reader.agents = [listedAgent("parent")];
    reader.timeline = null;
    notifier.onTurnAfter({ agent: hookAgent("parent"), turnId: "turn-1", outcome: { kind: "completed" } });
    await scheduler.advance(TURN_DEBOUNCE_MS);
    assert.ok(logs.includes("event=reader.error op=readTimelineTail agentId=parent"));
    notifier.cleanup();
  });

  await t.test("stuck throw", async () => {
    const logs: string[] = [];
    const { scheduler, reader, notifier } = createHarness({ logger: (line) => logs.push(line) });
    const turnId = "turn-stuck";
    reader.agents = [
      listedAgent("worker", {
        status: "running",
        updatedAt: isoAt(scheduler.now - 310_000),
        activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
      }),
    ];
    reader.timelineError = Object.assign(new Error("private stuck timeline"), { name: "StuckReaderFailure" });
    notifier.onTurnBefore({ turnId: null, agent: hookAgent("worker") });
    await scheduler.advance(STUCK_SWEEP_INTERVAL_MS);
    assert.ok(
      logs.includes("event=reader.error op=readTimelineTail agentId=worker errorName=StuckReaderFailure"),
    );
    assert.equal(logs.some((line) => line.includes("private stuck timeline")), false);
    notifier.cleanup();
  });

  await t.test("stuck null", async () => {
    const logs: string[] = [];
    const { scheduler, reader, notifications, notifier } = createHarness({
      logger: (line) => logs.push(line),
    });
    const turnId = "turn-stuck";
    reader.agents = [
      listedAgent("worker", {
        status: "running",
        updatedAt: isoAt(scheduler.now - 310_000),
        activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
      }),
    ];
    reader.timelines.set("worker", null);
    notifier.onTurnBefore({ turnId: null, agent: hookAgent("worker") });
    await scheduler.advance(STUCK_SWEEP_INTERVAL_MS);
    assert.ok(logs.includes("event=reader.error op=readTimelineTail agentId=worker"));
    assert.equal(notifications.sent.length, 0);
    notifier.cleanup();
  });
});

test("notification send logs include turn ids for finish and stuck decisions", async () => {
  const logs: string[] = [];
  const { scheduler, reader, notifier } = createHarness({ logger: (line) => logs.push(line) });
  const turnId = "turn-stuck";
  reader.agents = [
    listedAgent("worker", {
      status: "running",
      updatedAt: isoAt(scheduler.now - 310_000),
      activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
    }),
  ];
  reader.timelines.set("worker", [
    timelineEntry(turnId, "tool_call", undefined, {
      timestamp: isoAt(scheduler.now - 330_000),
      status: "running",
      callId: "call-1",
    }),
    timelineEntry(turnId, "assistant_message", "Waiting on the shell.", {
      timestamp: isoAt(scheduler.now - 310_000),
    }),
  ]);

  notifier.onTurnBefore({ turnId: null, agent: hookAgent("worker") });
  await scheduler.advance(STUCK_SWEEP_INTERVAL_MS * 2);
  assert.ok(
    logs.includes(
      `event=notification.send agentId=worker turnId=${turnId} kind=stuck status=sent`,
    ),
  );

  reader.agents = [listedAgent("worker")];
  notifier.onTurnAfter({ agent: hookAgent("worker"), turnId, outcome: { kind: "completed" } });
  assert.ok(
    logs.includes(`event=finish.suppressed agentId=worker turnId=${turnId} reason=already-notified-stuck`),
  );
  assert.equal(
    logs.filter((line) => line.includes("event=notification.send") && line.includes("kind=finish")).length,
    0,
  );
});

test("notification send logs use turnId none when the turn is unavailable", async () => {
  const logs: string[] = [];
  const { scheduler, reader, notifier } = createHarness({ logger: (line) => logs.push(line) });
  reader.agents = [listedAgent("parent")];

  notifier.onTurnAfter({ agent: hookAgent("parent"), turnId: null, outcome: { kind: "completed" } });
  await scheduler.advance(TURN_DEBOUNCE_MS);

  assert.ok(logs.includes("event=notification.send agentId=parent turnId=none kind=finish status=sent"));
  notifier.cleanup();
});

test("stuck suppression is logged once per turn transition and leaves no tracked leak", async (t) => {
  await t.test("multiple sweeps and a new turn", async () => {
    const logs: string[] = [];
    const { scheduler, reader, notifier } = createHarness({ logger: (line) => logs.push(line) });
    const child = childAgent("child", "parent", {
      status: "running",
      updatedAt: isoAt(scheduler.now),
    });
    reader.agents = [
      listedAgent("parent", {
        status: "running",
        updatedAt: isoAt(scheduler.now - 310_000),
        activeTurn: { turnId: "turn-1", startedAt: isoAt(scheduler.now - 360_000) },
      }),
      child,
    ];

    notifier.onTurnBefore({ turnId: null, agent: hookAgent("parent") });
    await scheduler.advance(STUCK_SWEEP_INTERVAL_MS * 3);
    assert.equal(
      logs.filter((line) => line.includes("event=stuck.suppressed") && line.includes("turnId=turn-1")).length,
      1,
    );
    assert.equal(notifier.getTrackedStateSize().loggedStuckSuppressed, 1);

    reader.agents[0] = listedAgent("parent", {
      status: "running",
      updatedAt: isoAt(scheduler.now - 310_000),
      activeTurn: { turnId: "turn-2", startedAt: isoAt(scheduler.now - 360_000) },
    });
    notifier.onTurnBefore({ turnId: "turn-2", agent: hookAgent("parent") });
    await scheduler.advance(STUCK_SWEEP_INTERVAL_MS * 2);
    assert.equal(
      logs.filter((line) => line.includes("event=stuck.suppressed") && line.includes("turnId=turn-2")).length,
      1,
    );
    assert.equal(notifier.getTrackedStateSize().loggedStuckSuppressed, 1);

    notifier.onCloseAfter({ agent: hookAgent("parent") });
    assertNoTrackedState(notifier);
    assert.equal(scheduler.size, 0);
  });

  await t.test("descendants clearing clears the suppression marker before the idle threshold", async () => {
    const { scheduler, reader, notifier } = createHarness();
    reader.agents = [
      listedAgent("parent", {
        status: "running",
        updatedAt: isoAt(scheduler.now - 310_000),
        activeTurn: { turnId: "turn-1", startedAt: isoAt(scheduler.now - 360_000) },
      }),
      childAgent("child", "parent", { status: "running" }),
    ];

    notifier.onTurnBefore({ turnId: null, agent: hookAgent("parent") });
    await scheduler.advance(STUCK_SWEEP_INTERVAL_MS);
    assert.equal(notifier.getTrackedStateSize().loggedStuckSuppressed, 1);

    reader.agents = [
      listedAgent("parent", {
        status: "running",
        updatedAt: isoAt(scheduler.now),
        activeTurn: { turnId: "turn-1", startedAt: isoAt(scheduler.now - 360_000) },
      }),
      childAgent("child", "parent", { status: "idle" }),
    ];
    await scheduler.advance(STUCK_SWEEP_INTERVAL_MS);
    assert.equal(notifier.getTrackedStateSize().loggedStuckSuppressed, 0);
    notifier.cleanup();
    assertNoTrackedState(notifier);
  });

  for (const lifecycle of ["close", "archive", "cleanup"] as const) {
    await t.test(`zero leak after ${lifecycle}`, async () => {
      const { scheduler, reader, notifier } = createHarness();
      reader.agents = [
        listedAgent("parent", {
          status: "running",
          updatedAt: isoAt(scheduler.now - 310_000),
          activeTurn: { turnId: "turn-1", startedAt: isoAt(scheduler.now - 360_000) },
        }),
        childAgent("child", "parent", { status: "running" }),
      ];

      notifier.onTurnBefore({ turnId: null, agent: hookAgent("parent") });
      await scheduler.advance(STUCK_SWEEP_INTERVAL_MS);
      assert.equal(notifier.getTrackedStateSize().loggedStuckSuppressed, 1);

      if (lifecycle === "close") notifier.onCloseAfter({ agent: hookAgent("parent") });
      if (lifecycle === "archive") notifier.onArchiveAfter({ agent: hookAgent("parent") });
      if (lifecycle === "cleanup") notifier.cleanup();

      assertNoTrackedState(notifier);
      assert.equal(scheduler.size, 0);
    });
  }
});

test("host-suppressed sends are clean terminal outcomes for finish and stuck", async (t) => {
  await t.test("finish suppressed with reason", async () => {
    const logs: string[] = [];
    const { scheduler, reader, notifications, notifier } = createHarness({ logger: (line) => logs.push(line) });
    reader.agents = [listedAgent("parent", { title: "Parent" })];
    reader.timeline = [timelineEntry("turn-1", "assistant_message", "Delivered")];
    notifications.sendResults.push({ status: "suppressed", reason: "focused" });

    notifier.onTurnAfter({ agent: hookAgent("parent"), turnId: "turn-1", outcome: { kind: "completed" } });
    await scheduler.advance(TURN_DEBOUNCE_MS);

    assert.equal(notifications.sent.length, 1);
    assert.ok(
      logs.includes(
        "event=notification.send agentId=parent turnId=turn-1 kind=finish status=suppressed reason=focused",
      ),
    );
    assertNoTrackedState(notifier);
    assert.equal(scheduler.size, 0);

    await scheduler.advance(60_000);
    assert.equal(notifications.sent.length, 1);
    assert.ok(!logs.some((line) => line.includes("retry.exhausted")));
    assert.equal(logs.filter((line) => line.startsWith("event=notification.send")).length, 1);
    notifier.cleanup();
  });

  await t.test("finish suppressed without reason", async () => {
    const logs: string[] = [];
    const { scheduler, reader, notifications, notifier } = createHarness({ logger: (line) => logs.push(line) });
    reader.agents = [listedAgent("parent", { title: "Parent" })];
    reader.timeline = [timelineEntry("turn-1", "assistant_message", "Delivered")];
    notifications.sendResults.push({ status: "suppressed" });

    notifier.onTurnAfter({ agent: hookAgent("parent"), turnId: "turn-1", outcome: { kind: "completed" } });
    await scheduler.advance(TURN_DEBOUNCE_MS);

    assert.equal(notifications.sent.length, 1);
    assert.ok(
      logs.includes("event=notification.send agentId=parent turnId=turn-1 kind=finish status=suppressed"),
    );
    assert.ok(!logs.some((line) => line.includes("reason=")));
    assertNoTrackedState(notifier);
    notifier.cleanup();
  });

  await t.test("stuck suppressed with reason", async () => {
    const logs: string[] = [];
    const { scheduler, reader, notifications, notifier } = createHarness({ logger: (line) => logs.push(line) });
    const turnId = "turn-stuck-suppressed";
    reader.agents = [
      listedAgent("worker", {
        title: "Worker",
        status: "running",
        updatedAt: isoAt(scheduler.now - 310_000),
        activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
      }),
    ];
    reader.timelines.set("worker", [
      timelineEntry(turnId, "tool_call", undefined, {
        timestamp: isoAt(scheduler.now - 330_000),
        status: "running",
        callId: "call-1",
        name: "run_command",
      }),
      timelineEntry(turnId, "assistant_message", "Still working.", {
        timestamp: isoAt(scheduler.now - 310_000),
      }),
    ]);
    notifications.sendResults.push({ status: "suppressed", reason: "focused" });

    notifier.onTurnBefore({ turnId: null, agent: hookAgent("worker", { title: "Worker" }) });
    await scheduler.advance(STUCK_SWEEP_INTERVAL_MS * 2);

    assert.equal(notifications.sent.length, 1);
    assert.ok(
      logs.includes(
        `event=notification.send agentId=worker turnId=${turnId} kind=stuck status=suppressed reason=focused`,
      ),
    );
    assert.equal(notifier.getTrackedStateSize().notifiedStuckTurns, 1);

    const state = notifier.getTrackedStateSize();
    assert.equal(state.activeTokens, 0);
    assert.equal(state.retryCounts, 0);
    assert.equal(state.finishTimers, 0);
    assert.equal(state.fallbackTimers, 0);
    assert.equal(state.inFlightStuckSends, 0);

    await scheduler.advance(10 * 60_000);
    assert.equal(notifications.sent.length, 1);
    assert.ok(!logs.some((line) => line.includes("retry.exhausted")));
    assert.equal(logs.filter((line) => line.startsWith("event=notification.send")).length, 1);

    reader.agents = [listedAgent("worker", { title: "Worker" })];
    notifier.onTurnAfter({ agent: hookAgent("worker"), turnId, outcome: { kind: "completed" } });
    await scheduler.advance(TURN_DEBOUNCE_MS * 2);
    assert.equal(notifications.sent.length, 1);
    assertNoTrackedState(notifier);
    notifier.cleanup();
  });
});

test("backgroundWork uses runningCount and ignores passive heartbeats", async (t) => {
  assert.equal(resolveBackgroundWorkCount({ count: 2, runningCount: 0 }), 0);
  assert.equal(resolveBackgroundWorkCount({ count: 2, runningCount: 1 }), 1);
  assert.equal(resolveBackgroundWorkCount({ count: 2 }), 2);
  assert.equal(resolveBackgroundWorkCount(undefined), 0);

  await t.test("passive heartbeats stay eligible", async () => {
    const { scheduler, reader, notifications, notifier } = createHarness();
    reader.agents = [
      listedAgent("parent", {
        title: "Parent",
        backgroundWorkCount: resolveBackgroundWorkCount({ count: 2, runningCount: 0 }),
      }),
    ];
    reader.timeline = [timelineEntry("turn-1", "assistant_message", "Done")];

    notifier.onTurnAfter({ agent: hookAgent("parent"), turnId: "turn-1", outcome: { kind: "completed" } });
    await scheduler.advance(TURN_DEBOUNCE_MS);

    assert.equal(notifications.sent.length, 1);
    assertNoTrackedState(notifier);
    notifier.cleanup();
  });

  await t.test("running background work is ineligible", async () => {
    const logs: string[] = [];
    const { scheduler, reader, notifications, notifier } = createHarness({ logger: (line) => logs.push(line) });
    reader.agents = [
      listedAgent("parent", {
        title: "Parent",
        backgroundWorkCount: resolveBackgroundWorkCount({ count: 2, runningCount: 1 }),
      }),
    ];

    notifier.onTurnAfter({ agent: hookAgent("parent"), turnId: "turn-1", outcome: { kind: "completed" } });
    await scheduler.advance(TURN_DEBOUNCE_MS);

    assert.equal(notifications.sent.length, 0);
    assert.ok(
      logs.includes("event=finish.skipped agentId=parent turnId=turn-1 reason=ineligible:background-work"),
    );
    notifier.cleanup();
  });
});

test("granular ineligible reasons are logged for finish and fallback", async (t) => {
  const cases = [
    ["archived", listedAgent("parent", { archivedAt: isoAt(1_000) }), "archived"],
    ["background", listedAgent("parent", { background: true }), "background"],
    [
      "active-turn",
      listedAgent("parent", { activeTurn: { turnId: "other-turn", startedAt: isoAt(1_000) } }),
      "active-turn",
    ],
    ["background-work", listedAgent("parent", { backgroundWorkCount: 1 }), "background-work"],
    ["pending-permissions", listedAgent("parent", { pendingPermissionsCount: 1 }), "pending-permissions"],
    ["status-running", listedAgent("parent", { status: "running" }), "status-running"],
  ] as const;

  for (const [name, root, reason] of cases) {
    await t.test(name, async () => {
      const logs: string[] = [];
      const { scheduler, reader, notifications, notifier } = createHarness({ logger: (line) => logs.push(line) });
      reader.agents = [root];

      notifier.onTurnAfter({ agent: hookAgent("parent"), turnId: "turn-1", outcome: { kind: "completed" } });
      await scheduler.advance(TURN_DEBOUNCE_MS);

      assert.equal(notifications.sent.length, 0);
      assert.ok(
        logs.includes(`event=finish.skipped agentId=parent turnId=turn-1 reason=ineligible:${reason}`),
      );
      notifier.cleanup();
    });
  }

  await t.test("fallback ineligible", async () => {
    const logs: string[] = [];
    const { scheduler, reader, notifications, notifier } = createHarness({ logger: (line) => logs.push(line) });
    reader.agents = [
      listedAgent("parent", { title: "Parent" }),
      childAgent("child", "parent", { status: "running" }),
    ];

    notifier.onTurnAfter({ agent: hookAgent("parent"), turnId: "turn-1", outcome: { kind: "completed" } });
    await scheduler.advance(TURN_DEBOUNCE_MS);

    reader.agents = [
      listedAgent("parent", { title: "Parent", pendingPermissionsCount: 1 }),
      childAgent("child", "parent", { status: "idle" }),
    ];
    await scheduler.advance(FALLBACK_DEBOUNCE_MS);

    assert.equal(notifications.sent.length, 0);
    assert.ok(
      logs.includes("event=fallback.skipped agentId=parent reason=ineligible:pending-permissions"),
    );
    assertNoTrackedState(notifier);
    notifier.cleanup();
  });
});

test("intentional schedule waits never trigger stuck while ordinary tools still do", async (t) => {
  assert.equal(isIntentionalWaitTool("schedule"), true);
  assert.equal(isIntentionalWaitTool("paseo.schedule"), true);
  assert.equal(isIntentionalWaitTool("mcp:schedule"), true);
  assert.equal(isIntentionalWaitTool("tools/schedule"), true);
  assert.equal(isIntentionalWaitTool("SCHEDULE"), true);
  assert.equal(isIntentionalWaitTool("schedule_followup"), false);
  assert.equal(isIntentionalWaitTool("run_command"), false);
  assert.equal(isIntentionalWaitTool("paseo.list_agents"), false);
  assert.equal(isIntentionalWaitTool(undefined), false);
  assert.equal(isIntentionalWaitTool("  "), false);

  for (const scheduleName of ["schedule", "paseo.schedule", "tools:schedule"] as const) {
    await t.test(`waiting on ${scheduleName}`, async () => {
      const logs: string[] = [];
      const { scheduler, reader, notifications, notifier } = createHarness({ logger: (line) => logs.push(line) });
      const turnId = "turn-schedule-wait";
      reader.agents = [
        listedAgent("worker", {
          status: "running",
          updatedAt: isoAt(scheduler.now - 310_000),
          activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
        }),
      ];
      reader.timelines.set("worker", [
        timelineEntry(turnId, "tool_call", undefined, {
          timestamp: isoAt(scheduler.now - 330_000),
          status: "running",
          callId: "call-1",
          name: scheduleName,
        }),
        timelineEntry(turnId, "assistant_message", "Scheduled a follow-up check.", {
          timestamp: isoAt(scheduler.now - 310_000),
        }),
      ]);

      notifier.onTurnBefore({ turnId: null, agent: hookAgent("worker") });
      await scheduler.advance(5 * 60_000 + STUCK_SWEEP_INTERVAL_MS);
      assert.equal(notifications.sent.length, 0);
      assert.equal(notifier.getTrackedStateSize().stuckObservations, 0);

      await scheduler.advance(5 * 60_000);
      assert.equal(notifications.sent.length, 0);
      assert.equal(notifier.getTrackedStateSize().stuckObservations, 0);
      assert.ok(reader.timelineReads > 0);
      assert.ok(!logs.some((line) => line.includes("stuck.detected")));
      notifier.cleanup();
    });
  }

  await t.test("a running schedule alongside an ordinary tool still waits", async () => {
    const { scheduler, reader, notifications, notifier } = createHarness();
    const turnId = "turn-mixed-wait";
    reader.agents = [
      listedAgent("worker", {
        status: "running",
        updatedAt: isoAt(scheduler.now - 310_000),
        activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
      }),
    ];
    reader.timelines.set("worker", [
      timelineEntry(turnId, "tool_call", undefined, {
        timestamp: isoAt(scheduler.now - 330_000),
        status: "running",
        callId: "call-1",
        name: "run_command",
      }),
      timelineEntry(turnId, "tool_call", undefined, {
        timestamp: isoAt(scheduler.now - 320_000),
        status: "running",
        callId: "call-2",
        name: "schedule",
      }),
      timelineEntry(turnId, "assistant_message", "Scheduled a follow-up check.", {
        timestamp: isoAt(scheduler.now - 310_000),
      }),
    ]);

    notifier.onTurnBefore({ turnId: null, agent: hookAgent("worker") });
    await scheduler.advance(12 * 60_000);

    assert.equal(notifications.sent.length, 0);
    assert.equal(notifier.getTrackedStateSize().stuckObservations, 0);
    notifier.cleanup();
  });

  for (const toolName of ["run_command", "shell"] as const) {
    await t.test(`ordinary ${toolName} still triggers stuck at 5m`, async () => {
      const logs: string[] = [];
      const { scheduler, reader, notifications, notifier } = createHarness({ logger: (line) => logs.push(line) });
      const turnId = "turn-ordinary-tool";
      reader.agents = [
        listedAgent("worker", {
          status: "running",
          updatedAt: isoAt(scheduler.now - 310_000),
          activeTurn: { turnId, startedAt: isoAt(scheduler.now - 360_000) },
        }),
      ];
      reader.timelines.set("worker", [
        timelineEntry(turnId, "tool_call", undefined, {
          timestamp: isoAt(scheduler.now - 330_000),
          status: "running",
          callId: "call-1",
          name: toolName,
        }),
        timelineEntry(turnId, "assistant_message", "Waiting on the command.", {
          timestamp: isoAt(scheduler.now - 310_000),
        }),
      ]);

      notifier.onTurnBefore({ turnId: null, agent: hookAgent("worker") });
      await scheduler.advance(STUCK_SWEEP_INTERVAL_MS * 3);

      assert.equal(notifications.sent.length, 1);
      assert.equal(notifications.sent[0]?.key, `stuck:worker:${turnId}`);
      assert.ok(
        logs.includes(
          `event=stuck.detected agentId=worker turnId=${turnId} reason=unresolved-running-tool thresholdMs=${STUCK_WITH_RUNNING_TOOL_MS}`,
        ),
      );
      notifier.cleanup();
    });
  }
});
