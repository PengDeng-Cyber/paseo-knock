import type { PluginNotificationSendResult } from "@getpaseo/plugin/server";

export const TURN_DEBOUNCE_MS = 4_000;
export const FALLBACK_DEBOUNCE_MS = 10_000;
export const FALLBACK_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;
export const STUCK_SWEEP_INTERVAL_MS = 30_000;
export const STUCK_WITH_RUNNING_TOOL_MS = 60_000;
export const STUCK_AFTER_ASSISTANT_MS = 180_000;
export const MAX_TITLE_LENGTH = 160;
export const MAX_BODY_LENGTH = 240;
export const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id";

const MAX_AGENT_LIST_PAGES = 10;
export const AGENT_LIST_PAGE_SIZE = 200;
const MAX_NOTIFICATION_KEY_LENGTH = 128;

export type AgentStatus = "initializing" | "running" | "idle" | "error" | "closed";
export type NotificationSendResult = PluginNotificationSendResult;
export type ToolCallStatus = "running" | "completed" | "failed" | "canceled";

export interface AgentSnapshot {
  readonly id: string;
  readonly workspaceId: string | null;
  readonly title: string | null;
  readonly labels?: Readonly<Record<string, string>>;
  readonly archivedAt?: string | null;
  readonly background?: boolean;
  readonly status: AgentStatus;
  readonly updatedAt?: string | null;
  readonly activeTurn?: { readonly turnId: string; readonly startedAt: string | null } | null;
}

export interface HookAgent {
  readonly id: string;
  readonly parentAgentId: string | null;
  readonly title: string | null;
  readonly background: boolean;
}

export interface TimelineEntry {
  readonly turnId: string | null;
  readonly timestamp?: string | null;
  readonly item: {
    readonly type: string;
    readonly text?: string;
    readonly status?: string;
    readonly callId?: string;
  };
}

export interface ActiveAgentsPage {
  readonly agents: readonly AgentSnapshot[];
  readonly nextCursor: string | null;
}

export interface OrchestrationReader {
  listActiveAgents(cursor?: string): Promise<ActiveAgentsPage>;
  readTimelineTail(agentId: string): Promise<readonly TimelineEntry[] | null>;
  readWorkspaceTitle?(workspaceId: string): Promise<string | null>;
}

export interface NotificationInput {
  readonly title: string;
  readonly body: string;
  readonly key: string;
  readonly open: { readonly type: "agent"; readonly agentId: string };
}

export interface NotificationSink {
  send(input: NotificationInput): Promise<NotificationSendResult>;
}

export interface TimerScheduler {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface SmartNotifierOptions {
  readonly reader: OrchestrationReader;
  readonly notifications: NotificationSink;
  readonly scheduler?: TimerScheduler;
  readonly now?: () => number;
  readonly logger?: (message: string) => void;
  readonly turnDebounceMs?: number;
  readonly fallbackDebounceMs?: number;
  readonly fallbackRetryDelaysMs?: readonly number[];
  readonly stuckSweepIntervalMs?: number;
  readonly stuckWithRunningToolMs?: number;
  readonly stuckAfterAssistantMs?: number;
  readonly maxTitleLength?: number;
  readonly maxBodyLength?: number;
  readonly parentAgentIdLabel?: string;
}

export interface TrackedStateSize {
  readonly activeTokens: number;
  readonly finishTimers: number;
  readonly fallbackTimers: number;
  readonly suppressedParents: number;
  readonly retryCounts: number;
  readonly runningAgents: number;
  readonly notifiedStuckTurns: number;
  readonly loggedStuckSuppressed: number;
  readonly stuckObservations: number;
  readonly inFlightStuckSends: number;
  readonly invalidatedDuringSweep: number;
  readonly stuckSweepActive: boolean;
}

export interface SmartNotifier {
  onTurnBefore(input: { readonly agent: HookAgent; readonly turnId: string | null }): void;
  onTurnAfter(input: {
    readonly agent: HookAgent;
    readonly turnId: string | null;
    readonly outcome: { readonly kind: "completed" | "failed" | "canceled" };
  }): void;
  onCloseAfter(input: { readonly agent: HookAgent }): void;
  onArchiveAfter(input: { readonly agent: HookAgent }): void;
  getTrackedStateSize(): TrackedStateSize;
  cleanup(): void;
}

interface SuppressedParent {
  readonly title: string | null;
  readonly workspaceId: string | null;
  readonly turnId: string | null;
}

interface StuckObservation {
  readonly turnId: string;
  readonly textLength: number;
  readonly lastTimestamp: string;
}

interface InFlightStuckSend {
  readonly turnId: string;
  turnEnded: boolean;
  deferredFinish?: { readonly turnId: string | null };
}

type SnapshotResult =
  | { readonly kind: "error" }
  | { readonly kind: "missing" }
  | { readonly kind: "ineligible" }
  | { readonly kind: "active"; readonly root: AgentSnapshot; readonly activeIds: readonly string[] }
  | { readonly kind: "clear"; readonly root: AgentSnapshot };

const systemScheduler: TimerScheduler = {
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function createSmartNotifier(options: SmartNotifierOptions): SmartNotifier {
  const scheduler = options.scheduler ?? systemScheduler;
  const now = options.now ?? Date.now;
  const logger = options.logger ?? (() => {});
  const turnDebounceMs = options.turnDebounceMs ?? TURN_DEBOUNCE_MS;
  const fallbackDebounceMs = options.fallbackDebounceMs ?? FALLBACK_DEBOUNCE_MS;
  const fallbackRetryDelaysMs = options.fallbackRetryDelaysMs ?? FALLBACK_RETRY_DELAYS_MS;
  const stuckSweepIntervalMs = options.stuckSweepIntervalMs ?? STUCK_SWEEP_INTERVAL_MS;
  const stuckWithRunningToolMs = options.stuckWithRunningToolMs ?? STUCK_WITH_RUNNING_TOOL_MS;
  const stuckAfterAssistantMs = options.stuckAfterAssistantMs ?? STUCK_AFTER_ASSISTANT_MS;
  const maxTitleLength = options.maxTitleLength ?? MAX_TITLE_LENGTH;
  const maxBodyLength = options.maxBodyLength ?? MAX_BODY_LENGTH;
  const parentAgentIdLabel = options.parentAgentIdLabel ?? PARENT_AGENT_ID_LABEL;

  const finishTimers = new Map<string, unknown>();
  const fallbackTimers = new Map<string, unknown>();
  const retryCounts = new Map<string, number>();
  const suppressedParents = new Map<string, SuppressedParent>();
  const activeTokens = new Map<string, number>();
  const runningAgents = new Map<string, string | null>();
  const notifiedStuckTurns = new Map<string, string>();
  const loggedStuckSuppressed = new Map<string, string>();
  const stuckObservations = new Map<string, StuckObservation>();
  const inFlightStuckSends = new Map<string, InFlightStuckSend>();
  const invalidatedDuringSweep = new Set<string>();
  let nextToken = 0;
  let disposed = false;
  let sweepEpoch = 0;
  let sweepInFlight = false;
  let stuckSweepTimer: unknown | null = null;

  function beginCycle(rootId: string): number {
    const token = ++nextToken;
    activeTokens.set(rootId, token);
    return token;
  }

  function isCurrent(rootId: string, token: number): boolean {
    return !disposed && activeTokens.get(rootId) === token;
  }

  function finishCycle(rootId: string, token: number): void {
    if (!isCurrent(rootId, token)) return;
    activeTokens.delete(rootId);
    retryCounts.delete(rootId);
  }

  function clearRootState(rootId: string, token: number): void {
    if (!isCurrent(rootId, token)) return;
    cancelTimer(finishTimers, rootId);
    cancelTimer(fallbackTimers, rootId);
    suppressedParents.delete(rootId);
    retryCounts.delete(rootId);
    activeTokens.delete(rootId);
  }

  function resetRootState(rootId: string): void {
    cancelTimer(finishTimers, rootId);
    cancelTimer(fallbackTimers, rootId);
    suppressedParents.delete(rootId);
    retryCounts.delete(rootId);
    activeTokens.delete(rootId);
  }

  function cancelTimer(timers: Map<string, unknown>, rootId: string): void {
    const handle = timers.get(rootId);
    if (handle === undefined) return;
    scheduler.clearTimeout(handle);
    timers.delete(rootId);
  }

  function scheduleFallbackTimer(rootId: string, token: number, callback: () => Promise<void>, delayMs: number): void {
    cancelTimer(fallbackTimers, rootId);
    const handle = scheduler.setTimeout(() => {
      fallbackTimers.delete(rootId);
      void callback().catch(() => clearRootState(rootId, token));
    }, delayMs);
    fallbackTimers.set(rootId, handle);
  }

  function scheduleFallbackCheck(rootId: string, resetExisting: boolean): void {
    if (disposed) return;
    if (!resetExisting && fallbackTimers.has(rootId)) return;
    if (resetExisting) cancelTimer(fallbackTimers, rootId);
    retryCounts.delete(rootId);
    const token = beginCycle(rootId);
    scheduleFallbackTimer(rootId, token, () => runFallback(rootId, token), fallbackDebounceMs);
  }

  function scheduleFallbackRechecks(): void {
    if (disposed) return;
    for (const rootId of [...suppressedParents.keys()]) {
      if (finishTimers.has(rootId)) continue;
      scheduleFallbackCheck(rootId, true);
    }
  }

  function scheduleRetry(rootId: string, token: number, callback: () => Promise<void>): void {
    if (!isCurrent(rootId, token)) return;
    const retryCount = retryCounts.get(rootId) ?? 0;
    const retryDelay = fallbackRetryDelaysMs[retryCount];
    if (retryDelay === undefined) {
      logger(`event=retry.exhausted agentId=${rootId}`);
      clearRootState(rootId, token);
      return;
    }

    retryCounts.set(rootId, retryCount + 1);
    scheduleFallbackTimer(rootId, token, callback, retryDelay);
  }

  function scheduleFinish(rootId: string, turnId: string | null): void {
    const token = beginCycle(rootId);
    const handle = scheduler.setTimeout(() => {
      finishTimers.delete(rootId);
      void evaluateFinish(rootId, turnId, token).catch(() => finishCycle(rootId, token));
    }, turnDebounceMs);
    finishTimers.set(rootId, handle);
  }

  function stopStuckSweepIfIdle(): void {
    if (runningAgents.size > 0 || stuckSweepTimer === null) return;
    scheduler.clearTimeout(stuckSweepTimer);
    stuckSweepTimer = null;
  }

  function scheduleStuckSweep(): void {
    if (disposed || stuckSweepTimer !== null || sweepInFlight || runningAgents.size === 0) return;
    stuckSweepTimer = scheduler.setTimeout(() => {
      stuckSweepTimer = null;
      void runStuckSweep().catch(() => {});
    }, stuckSweepIntervalMs);
  }

  function addRunningAgent(agent: HookAgent, turnId: string | null): void {
    if (agent.background) return;
    runningAgents.set(agent.id, turnId);
    scheduleStuckSweep();
  }

  function removeRunningAgent(agentId: string): void {
    runningAgents.delete(agentId);
    stopStuckSweepIfIdle();
  }

  function invalidateAgentDuringSweep(agentId: string): void {
    if (sweepInFlight) invalidatedDuringSweep.add(agentId);
  }

  function clearStuckAgentState(agentId: string): void {
    notifiedStuckTurns.delete(agentId);
    loggedStuckSuppressed.delete(agentId);
    stuckObservations.delete(agentId);
    removeRunningAgent(agentId);
  }

  async function listActiveAgents(isStillCurrent: () => boolean): Promise<Map<string, AgentSnapshot> | null> {
    const byId = new Map<string, AgentSnapshot>();
    let cursor: string | undefined;

    try {
      for (let page = 0; page < MAX_AGENT_LIST_PAGES; page += 1) {
        const result = await options.reader.listActiveAgents(cursor);
        if (!isStillCurrent()) return null;
        for (const agent of result.agents) byId.set(agent.id, agent);
        if (!result.nextCursor) return byId;
        cursor = result.nextCursor;
      }
      return byId;
    } catch (error) {
      logReaderError("listActiveAgents", undefined, error);
      return null;
    }
  }

  function activeDescendantIds(rootId: string, byId: Map<string, AgentSnapshot>): string[] {
    const childrenByParent = buildChildrenByParent(byId);
    const queue = [rootId];
    const visited = new Set(queue);
    const activeIds: string[] = [];
    while (queue.length > 0) {
      const currentId = queue.shift()!;
      for (const child of childrenByParent.get(currentId) ?? []) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        if (isAgentActive(child)) activeIds.push(child.id);
        queue.push(child.id);
      }
    }
    return activeIds;
  }

  function hasGenuinelyActiveDescendant(rootId: string, byId: Map<string, AgentSnapshot>): boolean {
    const childrenByParent = buildChildrenByParent(byId);
    const queue = [rootId];
    const visited = new Set(queue);
    while (queue.length > 0) {
      const currentId = queue.shift()!;
      for (const child of childrenByParent.get(currentId) ?? []) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        if (isAgentActive(child) && !notifiedStuckTurns.has(child.id)) return true;
        queue.push(child.id);
      }
    }
    return false;
  }

  function buildChildrenByParent(byId: Map<string, AgentSnapshot>): Map<string, AgentSnapshot[]> {
    const childrenByParent = new Map<string, AgentSnapshot[]>();
    for (const agent of byId.values()) {
      const parentId = agent.labels?.[parentAgentIdLabel];
      if (!parentId) continue;
      const children = childrenByParent.get(parentId) ?? [];
      children.push(agent);
      childrenByParent.set(parentId, children);
    }
    return childrenByParent;
  }

  function isAgentActive(agent: AgentSnapshot): boolean {
    return (
      !agent.archivedAt &&
      (agent.status === "initializing" || agent.status === "running" || Boolean(agent.activeTurn))
    );
  }

  async function inspectRoot(rootId: string, isStillCurrent: () => boolean): Promise<SnapshotResult> {
    const byId = await listActiveAgents(isStillCurrent);
    if (!byId || !isStillCurrent()) return { kind: "error" };

    const root = byId.get(rootId);
    if (!root) return { kind: "missing" };
    if (root.archivedAt || root.background === true || root.status !== "idle" || Boolean(root.activeTurn)) {
      return { kind: "ineligible" };
    }
    const activeIds = activeDescendantIds(rootId, byId);
    if (activeIds.length > 0) return { kind: "active", root, activeIds };
    return { kind: "clear", root };
  }

  async function deliverNotification(
    rootId: string,
    turnId: string | null,
    token: number,
    input: NotificationInput,
  ): Promise<void> {
    if (!isCurrent(rootId, token)) return;
    let result: NotificationSendResult | null = null;
    try {
      result = await options.notifications.send(input);
    } catch {
      result = null;
    }
    if (!isCurrent(rootId, token)) return;

    if (result?.status === "sent" || result?.status === "deduplicated") {
      logNotificationResult(rootId, turnId, input, result.status);
      clearRootState(rootId, token);
      return;
    }
    logNotificationResult(rootId, turnId, input, result?.status ?? "rejected");
    scheduleRetry(rootId, token, () => deliverNotification(rootId, turnId, token, input));
  }

  async function deliverStuckNotification(
    agentId: string,
    turnId: string,
    input: NotificationInput,
    token: number,
  ): Promise<void> {
    if (!isCurrent(agentId, token)) return;

    const inFlight: InFlightStuckSend = { turnId, turnEnded: false };
    inFlightStuckSends.set(agentId, inFlight);
    let result: NotificationSendResult | null = null;
    try {
      result = await options.notifications.send(input);
    } catch {
      result = null;
    }

    if (inFlightStuckSends.get(agentId) !== inFlight) return;
    inFlightStuckSends.delete(agentId);
    if (disposed || !isCurrent(agentId, token)) return;

    if (result?.status === "sent" || result?.status === "deduplicated") {
      if (!inFlight.turnEnded) {
        notifiedStuckTurns.set(agentId, turnId);
      }
      logNotificationResult(agentId, turnId, input, result.status);
      clearRootState(agentId, token);
      return;
    }

    logNotificationResult(agentId, turnId, input, result?.status ?? "rejected");
    if (inFlight.turnEnded) {
      if (inFlight.deferredFinish) {
        resetRootState(agentId);
        scheduleFinish(agentId, inFlight.deferredFinish.turnId);
      } else {
        clearRootState(agentId, token);
      }
      return;
    }
    scheduleRetry(agentId, token, () => deliverStuckNotification(agentId, turnId, input, token));
  }

  async function evaluateFinish(rootId: string, turnId: string | null, token: number): Promise<void> {
    const isStillCurrent = () => isCurrent(rootId, token);
    if (!isStillCurrent()) return;

    const inspection = await inspectRoot(rootId, isStillCurrent);
    if (!isStillCurrent()) return;
    if (inspection.kind === "error") {
      logger(`event=finish.error agentId=${rootId} turnId=${turnId ?? "none"} reason=list-failed`);
      finishCycle(rootId, token);
      return;
    }
    if (inspection.kind === "missing" || inspection.kind === "ineligible") {
      logger(`event=finish.skipped agentId=${rootId} turnId=${turnId ?? "none"} reason=${inspection.kind}`);
      finishCycle(rootId, token);
      return;
    }
    if (inspection.kind === "active") {
      logger(
        `event=finish.suppressed agentId=${rootId} turnId=${turnId ?? "none"} reason=active-descendants ${activeDescendantLogFields(inspection.activeIds)}`,
      );
      suppressedParents.set(rootId, {
        title: normalizeOptionalTitle(inspection.root.title),
        workspaceId: inspection.root.workspaceId,
        turnId,
      });
      retryCounts.delete(rootId);
      scheduleFallbackCheck(rootId, false);
      return;
    }

    const root = inspection.root;
    let entries: readonly TimelineEntry[] | null = null;
    try {
      entries = await options.reader.readTimelineTail(rootId);
      if (entries === null) logReaderError("readTimelineTail", rootId);
    } catch (error) {
      logReaderError("readTimelineTail", rootId, error);
      entries = null;
    }
    if (!isStillCurrent()) return;

    let body = "";
    if (turnId !== null && entries !== null) {
      const analysis = analyzeTimeline(entries, turnId);
      if (analysis.superseded) {
        logger(`event=finish.suppressed agentId=${rootId} turnId=${turnId} reason=superseded`);
        finishCycle(rootId, token);
        return;
      }
      if (analysis.text.length === 0 && analysis.hasToolCall) {
        logger(`event=finish.suppressed agentId=${rootId} turnId=${turnId} reason=tool-only`);
        finishCycle(rootId, token);
        return;
      }
      body = analysis.text;
    }

    if (!isStillCurrent()) return;
    const workspaceTitle = await readWorkspaceTitle(root.workspaceId);
    if (!isStillCurrent()) return;
    await deliverNotification(rootId, turnId, token, {
      title: notificationTitle(workspaceTitle, root.title),
      body: notificationBody(body),
      key: notificationKey(turnId ? `finish:${rootId}:${turnId}` : `finish:${rootId}`),
      open: { type: "agent", agentId: rootId },
    });
  }

  async function runFallback(rootId: string, token: number): Promise<void> {
    const isStillCurrent = () => isCurrent(rootId, token);
    if (!isStillCurrent() || !suppressedParents.has(rootId)) return;

    const inspection = await inspectRoot(rootId, isStillCurrent);
    if (!isStillCurrent() || !suppressedParents.has(rootId)) return;

    if (inspection.kind === "error") {
      logger(`event=fallback.error agentId=${rootId} reason=list-failed`);
      scheduleRetry(rootId, token, () => runFallback(rootId, token));
      return;
    }
    if (inspection.kind === "missing" || inspection.kind === "ineligible") {
      logger(`event=fallback.skipped agentId=${rootId} reason=${inspection.kind}`);
      clearRootState(rootId, token);
      return;
    }
    if (inspection.kind === "active") {
      logger(
        `event=fallback.suppressed agentId=${rootId} reason=active-descendants ${activeDescendantLogFields(inspection.activeIds)}`,
      );
      finishCycle(rootId, token);
      return;
    }

    const stored = suppressedParents.get(rootId);
    if (!isStillCurrent() || !stored) return;
    const workspaceTitle = await readWorkspaceTitle(inspection.root.workspaceId ?? stored.workspaceId);
    if (!isStillCurrent() || !suppressedParents.has(rootId)) return;
    await deliverNotification(rootId, stored.turnId, token, {
      title: notificationTitle(workspaceTitle, normalizeOptionalTitle(inspection.root.title) ?? stored.title),
      body: "All subagents finished",
      key: notificationKey(`subagents-done:${rootId}`),
      open: { type: "agent", agentId: rootId },
    });
  }

  function syncRunningAgents(byId: Map<string, AgentSnapshot>): void {
    for (const agentId of [...runningAgents.keys()]) {
      if (invalidatedDuringSweep.has(agentId)) continue;
      const agent = byId.get(agentId);
      if (
        !agent ||
        agent.archivedAt ||
        agent.background === true ||
        agent.status !== "running" ||
        !agent.activeTurn
      ) {
        runningAgents.delete(agentId);
        stuckObservations.delete(agentId);
        loggedStuckSuppressed.delete(agentId);
      }
    }
    if (runningAgents.size === 0) stopStuckSweepIfIdle();
  }

  async function runStuckSweep(): Promise<void> {
    if (disposed || sweepInFlight) return;
    sweepInFlight = true;
    invalidatedDuringSweep.clear();
    const epoch = sweepEpoch;

    try {
      const byId = await listActiveAgents(() => !disposed && sweepEpoch === epoch);
      if (!byId || disposed || sweepEpoch !== epoch) return;

      syncRunningAgents(byId);
      if (runningAgents.size === 0) return;

      for (const agentId of [...runningAgents.keys()]) {
        if (
          disposed ||
          sweepEpoch !== epoch ||
          invalidatedDuringSweep.has(agentId) ||
          !runningAgents.has(agentId)
        ) {
          continue;
        }
        const agent = byId.get(agentId);
        if (!agent) continue;
        await inspectStuckAgent(agent, byId, () => !disposed && sweepEpoch === epoch);
      }
    } finally {
      sweepInFlight = false;
      invalidatedDuringSweep.clear();
      scheduleStuckSweep();
    }
  }

  async function inspectStuckAgent(
    agent: AgentSnapshot,
    byId: Map<string, AgentSnapshot>,
    isStillCurrent: () => boolean,
  ): Promise<void> {
    if (disposed || invalidatedDuringSweep.has(agent.id) || !runningAgents.has(agent.id)) return;
    if (agent.archivedAt || agent.background === true || agent.status !== "running" || !agent.activeTurn) return;

    const expectedTurnId = runningAgents.get(agent.id);
    if (expectedTurnId === undefined) return;
    const turnId = agent.activeTurn.turnId;
    if (expectedTurnId !== null && turnId !== expectedTurnId) return;
    if (notifiedStuckTurns.get(agent.id) === turnId) return;

    const referenceTime = parseIso(agent.updatedAt) ?? parseIso(agent.activeTurn.startedAt);
    const minimumIdleReached = referenceTime !== null && now() - referenceTime >= stuckWithRunningToolMs;
    const suppressedByDescendants =
      (loggedStuckSuppressed.has(agent.id) || minimumIdleReached) &&
      !agent.labels?.[parentAgentIdLabel] &&
      hasGenuinelyActiveDescendant(agent.id, byId);
    if (!suppressedByDescendants) loggedStuckSuppressed.delete(agent.id);
    if (!minimumIdleReached) return;
    if (activeTokens.has(agent.id)) return;

    if (suppressedByDescendants) {
      if (loggedStuckSuppressed.get(agent.id) !== turnId) {
        logger(`event=stuck.suppressed agentId=${agent.id} turnId=${turnId} reason=active-descendants`);
        loggedStuckSuppressed.set(agent.id, turnId);
      }
      return;
    }

    let entries: readonly TimelineEntry[] | null = null;
    try {
      entries = await options.reader.readTimelineTail(agent.id);
      if (entries === null) logReaderError("readTimelineTail", agent.id);
    } catch (error) {
      logReaderError("readTimelineTail", agent.id, error);
      return;
    }
    if (
      entries === null ||
      disposed ||
      !isStillCurrent() ||
      invalidatedDuringSweep.has(agent.id) ||
      !runningAgents.has(agent.id) ||
      notifiedStuckTurns.get(agent.id) === turnId
    ) {
      return;
    }

    const turnEntries = entries.filter((entry) => entry.turnId === turnId);
    if (turnEntries.length === 0) return;

    const lastEntry = turnEntries[turnEntries.length - 1];
    if (lastEntry.item.type !== "assistant_message") {
      stuckObservations.delete(agent.id);
      return;
    }
    const text = typeof lastEntry.item.text === "string" ? lastEntry.item.text.trim() : "";
    if (text.length === 0) {
      stuckObservations.delete(agent.id);
      return;
    }

    const resolvedCallIds = new Set<string>();
    for (const entry of entries) {
      if (
        entry.item.type === "tool_call" &&
        entry.item.callId &&
        isTerminalToolStatus(entry.item.status)
      ) {
        resolvedCallIds.add(entry.item.callId);
      }
    }
    const hasUnresolvedRunningTool = turnEntries.some((entry) => {
      if (entry.item.type !== "tool_call" || entry.item.status !== "running") return false;
      const callId = entry.item.callId;
      return !callId || !resolvedCallIds.has(callId);
    });
    const thresholdMs = hasUnresolvedRunningTool ? stuckWithRunningToolMs : stuckAfterAssistantMs;
    const reason = hasUnresolvedRunningTool ? "unresolved-running-tool" : "assistant-idle";
    const lastEntryTime = parseIso(lastEntry.timestamp);
    if (lastEntryTime === null) {
      stuckObservations.delete(agent.id);
      return;
    }

    if (invalidatedDuringSweep.has(agent.id)) return;
    const currentObservation: StuckObservation = {
      turnId,
      textLength: Array.from(text).length,
      lastTimestamp: lastEntry.timestamp!,
    };
    const previousObservation = stuckObservations.get(agent.id);
    const unchanged =
      previousObservation?.turnId === turnId &&
      previousObservation.textLength === currentObservation.textLength &&
      previousObservation.lastTimestamp === currentObservation.lastTimestamp;
    stuckObservations.set(agent.id, currentObservation);

    const currentTime = now();
    if (
      currentTime - lastEntryTime < thresholdMs ||
      currentTime - referenceTime < thresholdMs ||
      invalidatedDuringSweep.has(agent.id)
    ) {
      return;
    }
    if (!unchanged) {
      logger(`event=stuck.observing agentId=${agent.id} turnId=${turnId} reason=${reason}`);
      return;
    }

    if (invalidatedDuringSweep.has(agent.id)) return;
    logger(`event=stuck.detected agentId=${agent.id} turnId=${turnId} reason=${reason} thresholdMs=${thresholdMs}`);
    const workspaceTitle = await readWorkspaceTitle(agent.workspaceId);
    if (
      disposed ||
      !isStillCurrent() ||
      invalidatedDuringSweep.has(agent.id) ||
      !runningAgents.has(agent.id) ||
      notifiedStuckTurns.get(agent.id) === turnId
    ) {
      return;
    }
    resetRootState(agent.id);
    const token = beginCycle(agent.id);
    await deliverStuckNotification(
      agent.id,
      turnId,
      {
        title: notificationTitle(workspaceTitle, agent.title, Boolean(agent.labels?.[parentAgentIdLabel])),
        body: stuckNotificationBody(text),
        key: notificationKey(`stuck:${agent.id}:${turnId}`),
        open: { type: "agent", agentId: agent.id },
      },
      token,
    );
  }

  function notificationTitle(
    workspaceTitle: string | null,
    agentTitle: string | null,
    includeAgentTitle = false,
  ): string {
    const normalizedWorkspaceTitle = normalizeOptionalTitle(workspaceTitle);
    const normalizedAgentTitle = normalizeOptionalTitle(agentTitle);
    const title =
      includeAgentTitle &&
      normalizedWorkspaceTitle &&
      normalizedAgentTitle &&
      normalizedWorkspaceTitle.toLowerCase() !== normalizedAgentTitle.toLowerCase()
        ? `${normalizedWorkspaceTitle} · ${normalizedAgentTitle}`
        : normalizedWorkspaceTitle ?? normalizedAgentTitle ?? "Agent finished";
    return truncate(title, maxTitleLength, false);
  }

  function notificationBody(value: string): string {
    const body = normalizeWhitespace(value) || "Task finished";
    return truncate(body, maxBodyLength, true);
  }

  function stuckNotificationBody(value: string): string {
    return truncate(`[Still running] ${normalizeWhitespace(value)}`, maxBodyLength, true);
  }

  function normalizeOptionalTitle(value: string | null): string | null {
    return normalizeWhitespace(value ?? "") || null;
  }

  function notificationKey(value: string): string {
    return truncate(value.trim(), MAX_NOTIFICATION_KEY_LENGTH, false);
  }

  function logNotificationResult(
    agentId: string,
    turnId: string | null,
    input: NotificationInput,
    status: string,
  ): void {
    logger(
      `event=notification.send agentId=${agentId} turnId=${turnId ?? "none"} kind=${notificationKind(input)} status=${status}`,
    );
  }

  function notificationKind(input: NotificationInput): string {
    if (input.key.startsWith("stuck:")) return "stuck";
    if (input.key.startsWith("subagents-done:")) return "subagents-done";
    return "finish";
  }

  function activeDescendantLogFields(activeIds: readonly string[]): string {
    const children = activeIds.slice(0, 4).map((id) => id.slice(0, 8)).join(",");
    return `count=${activeIds.length} children=${children || "none"}`;
  }

  function logReaderError(
    op: "listActiveAgents" | "readTimelineTail" | "readWorkspaceTitle",
    agentId?: string,
    error?: unknown,
  ): void {
    const fields = ["event=reader.error", `op=${op}`];
    if (agentId) fields.push(`agentId=${agentId}`);
    if (error !== undefined) fields.push(...sanitizedErrorFields(error));
    logger(fields.join(" "));
  }

  async function readWorkspaceTitle(workspaceId: string | null): Promise<string | null> {
    if (!workspaceId || !options.reader.readWorkspaceTitle) return null;
    try {
      return normalizeOptionalTitle(await options.reader.readWorkspaceTitle(workspaceId));
    } catch (error) {
      logReaderError("readWorkspaceTitle", undefined, error);
      return null;
    }
  }

  function sanitizedErrorFields(error: unknown): string[] {
    const record = typeof error === "object" && error !== null ? (error as Record<string, unknown>) : null;
    const name = sanitizeErrorValue(record?.name) ?? "UnknownError";
    const code = sanitizeErrorValue(record?.code);
    return [`errorName=${name}`, ...(code ? [`errorCode=${code}`] : [])];
  }

  function sanitizeErrorValue(value: unknown): string | null {
    if (typeof value !== "string" && typeof value !== "number") return null;
    const sanitized = String(value).replace(/[^A-Za-z0-9_.:-]+/g, "_").slice(0, 48);
    return sanitized || null;
  }

  return {
    onTurnBefore({ agent, turnId }) {
      invalidateAgentDuringSweep(agent.id);
      inFlightStuckSends.delete(agent.id);
      resetRootState(agent.id);
      notifiedStuckTurns.delete(agent.id);
      loggedStuckSuppressed.delete(agent.id);
      stuckObservations.delete(agent.id);
      addRunningAgent(agent, turnId);
      logger(`event=turn.before agentId=${agent.id}`);
    },
    onTurnAfter({ agent, turnId, outcome }) {
      invalidateAgentDuringSweep(agent.id);
      const inFlightStuck = turnId === null ? undefined : inFlightStuckSends.get(agent.id);
      const sameTurnInFlight = inFlightStuck?.turnId === turnId;
      if (sameTurnInFlight) {
        inFlightStuck.turnEnded = true;
        if (outcome.kind === "completed" && agent.parentAgentId === null && !agent.background) {
          inFlightStuck.deferredFinish = { turnId };
        }
        notifiedStuckTurns.delete(agent.id);
        loggedStuckSuppressed.delete(agent.id);
        stuckObservations.delete(agent.id);
        removeRunningAgent(agent.id);
        logger(`event=turn.after agentId=${agent.id} turnId=${turnId ?? "none"} outcome=${outcome.kind}`);
        if (agent.parentAgentId !== null) scheduleFallbackRechecks();
        return;
      }

      const wasNotifiedStuck = turnId !== null && notifiedStuckTurns.get(agent.id) === turnId;
      resetRootState(agent.id);
      notifiedStuckTurns.delete(agent.id);
      loggedStuckSuppressed.delete(agent.id);
      stuckObservations.delete(agent.id);
      removeRunningAgent(agent.id);
      logger(`event=turn.after agentId=${agent.id} turnId=${turnId ?? "none"} outcome=${outcome.kind}`);
      if (wasNotifiedStuck) {
        logger(
          `event=finish.suppressed agentId=${agent.id} turnId=${turnId} reason=already-notified-stuck`,
        );
      }

      if (agent.background && agent.parentAgentId === null) return;
      if (agent.parentAgentId !== null) {
        scheduleFallbackRechecks();
        return;
      }
      if (wasNotifiedStuck || outcome.kind !== "completed") return;
      scheduleFinish(agent.id, turnId);
    },
    onCloseAfter({ agent }) {
      invalidateAgentDuringSweep(agent.id);
      inFlightStuckSends.delete(agent.id);
      resetRootState(agent.id);
      clearStuckAgentState(agent.id);
      logger(`event=close.after agentId=${agent.id}`);
      if (agent.parentAgentId !== null) scheduleFallbackRechecks();
    },
    onArchiveAfter({ agent }) {
      invalidateAgentDuringSweep(agent.id);
      inFlightStuckSends.delete(agent.id);
      resetRootState(agent.id);
      clearStuckAgentState(agent.id);
      logger(`event=archive.after agentId=${agent.id}`);
      if (agent.parentAgentId !== null) scheduleFallbackRechecks();
    },
    getTrackedStateSize() {
      return {
        activeTokens: activeTokens.size,
        finishTimers: finishTimers.size,
        fallbackTimers: fallbackTimers.size,
        suppressedParents: suppressedParents.size,
        retryCounts: retryCounts.size,
        runningAgents: runningAgents.size,
        notifiedStuckTurns: notifiedStuckTurns.size,
        loggedStuckSuppressed: loggedStuckSuppressed.size,
        stuckObservations: stuckObservations.size,
        inFlightStuckSends: inFlightStuckSends.size,
        invalidatedDuringSweep: invalidatedDuringSweep.size,
        stuckSweepActive: stuckSweepTimer !== null || sweepInFlight,
      };
    },
    cleanup() {
      disposed = true;
      sweepEpoch += 1;
      if (stuckSweepTimer !== null) {
        scheduler.clearTimeout(stuckSweepTimer);
        stuckSweepTimer = null;
      }
      for (const handle of finishTimers.values()) scheduler.clearTimeout(handle);
      for (const handle of fallbackTimers.values()) scheduler.clearTimeout(handle);
      finishTimers.clear();
      fallbackTimers.clear();
      retryCounts.clear();
      suppressedParents.clear();
      activeTokens.clear();
      runningAgents.clear();
      notifiedStuckTurns.clear();
      loggedStuckSuppressed.clear();
      stuckObservations.clear();
      inFlightStuckSends.clear();
      invalidatedDuringSweep.clear();
    },
  };
}

interface TimelineAnalysis {
  readonly superseded: boolean;
  readonly text: string;
  readonly hasToolCall: boolean;
}

function analyzeTimeline(entries: readonly TimelineEntry[], turnId: string | null): TimelineAnalysis {
  let selected = entries;
  if (turnId !== null) {
    if (entries.length === 0) return { superseded: true, text: "", hasToolCall: false };
    const matches = entries.filter((entry) => entry.turnId === turnId);
    if (matches.length === 0) return { superseded: true, text: "", hasToolCall: false };
    selected = matches;
  }

  const text = selected
    .filter((entry) => entry.item.type === "assistant_message" && typeof entry.item.text === "string")
    .map((entry) => entry.item.text!.trim())
    .filter((part) => part.length > 0)
    .join(" ");
  const hasToolCall = selected.some((entry) => entry.item.type === "tool_call");
  return { superseded: false, text, hasToolCall };
}

function isTerminalToolStatus(status: string | undefined): status is Exclude<ToolCallStatus, "running"> {
  return status === "completed" || status === "failed" || status === "canceled";
}

function parseIso(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function truncate(value: string, maxLength: number, withEllipsis: boolean): string {
  if (value.length <= maxLength) return value;
  if (maxLength <= 0) return "";
  if (withEllipsis && maxLength === 1) return "…";

  const budget = withEllipsis ? maxLength - 1 : maxLength;
  let out = "";
  for (const ch of value) {
    if (out.length + ch.length > budget) break;
    out += ch;
  }
  return withEllipsis ? `${out}…` : out;
}
