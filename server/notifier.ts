import type { PluginNotificationSendResult } from "@getpaseo/plugin/server";

export const TURN_DEBOUNCE_MS = 4_000;
export const FALLBACK_DEBOUNCE_MS = 10_000;
export const FALLBACK_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;
export const STUCK_SWEEP_INTERVAL_MS = 60_000;
export const STUCK_WITH_RUNNING_TOOL_MS = 300_000;
export const STUCK_AFTER_ASSISTANT_MS = 600_000;
export const CHILD_WAKEUP_GRACE_MS = 10_000;
export const MAX_WAKEUP_DEFERRALS = 2;
export const MAX_TITLE_LENGTH = 160;
export const MAX_BODY_LENGTH = 240;
export const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id";

const MAX_AGENT_LIST_PAGES = 10;
export const AGENT_LIST_PAGE_SIZE = 200;
const MAX_NOTIFICATION_KEY_LENGTH = 128;

export type AgentStatus = "initializing" | "running" | "idle" | "error" | "closed";
export type NotificationSendResult =
  | PluginNotificationSendResult
  | { readonly status: "suppressed"; readonly reason?: string };
export type ToolCallStatus = "running" | "completed" | "failed" | "canceled";
export type IneligibleReason =
  | "archived"
  | "background"
  | "active-turn"
  | "background-work"
  | "pending-permissions"
  | `status-${Exclude<AgentStatus, "idle">}`;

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
  readonly backgroundWorkCount?: number;
  readonly pendingPermissionsCount?: number;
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
    readonly name?: string;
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
  readonly childWakeupGraceMs?: number;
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
  readonly knownParents: number;
  readonly knownTopLevelAgents: number;
  readonly recentChildTerminalAt: number;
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

interface AncestorWalk {
  readonly matchingSuppressed: string[];
  readonly reachedUnknown: boolean;
  readonly reachedTopLevel: boolean;
}

type SnapshotResult =
  | { readonly kind: "error" }
  | { readonly kind: "missing" }
  | { readonly kind: "ineligible"; readonly reason: IneligibleReason }
  | { readonly kind: "active"; readonly root: AgentSnapshot; readonly activeIds: readonly string[] }
  | { readonly kind: "settling"; readonly root: AgentSnapshot; readonly remainingMs: number }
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
  const childWakeupGraceMs = options.childWakeupGraceMs ?? CHILD_WAKEUP_GRACE_MS;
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
  const knownParents = new Map<string, string>();
  const knownTopLevelAgents = new Set<string>();
  const recentChildTerminalAt = new Map<string, number>();
  let nextToken = 0;
  let disposed = false;
  let sweepEpoch = 0;
  let sweepInFlight = false;
  let stuckSweepTimer: unknown | null = null;

  function pruneRecentChildTerminals(): void {
    const cutoff = now() - childWakeupGraceMs;
    for (const [childId, timestamp] of recentChildTerminalAt) {
      if (timestamp < cutoff) recentChildTerminalAt.delete(childId);
    }
  }

  function rememberHookAgent(agent: HookAgent): void {
    if (agent.parentAgentId === null) {
      knownParents.delete(agent.id);
      knownTopLevelAgents.add(agent.id);
      return;
    }
    knownTopLevelAgents.delete(agent.id);
    knownParents.set(agent.id, agent.parentAgentId);
  }

  function forgetHookAgent(agent: HookAgent): void {
    knownParents.delete(agent.id);
    knownTopLevelAgents.delete(agent.id);
  }

  function recordChildTerminal(agent: HookAgent): void {
    if (agent.parentAgentId === null) return;
    pruneRecentChildTerminals();
    recentChildTerminalAt.set(agent.id, now());
  }

  function walkAncestors(agent: HookAgent): AncestorWalk {
    const matchingSuppressed: string[] = [];
    const visited = new Set<string>();
    let current: string | undefined = agent.parentAgentId ?? undefined;
    let reachedTopLevel = false;
    let reachedUnknown = false;

    while (current !== undefined) {
      if (visited.has(current)) {
        reachedUnknown = true;
        break;
      }
      visited.add(current);
      if (suppressedParents.has(current)) matchingSuppressed.push(current);
      if (knownTopLevelAgents.has(current)) {
        reachedTopLevel = true;
        break;
      }
      const parentId = knownParents.get(current);
      if (parentId === undefined) {
        reachedUnknown = true;
        break;
      }
      current = parentId;
    }

    return { matchingSuppressed, reachedUnknown, reachedTopLevel };
  }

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

  function scheduleFallbackRechecks(parentIds: readonly string[] = [...suppressedParents.keys()]): void {
    if (disposed) return;
    for (const rootId of new Set(parentIds)) {
      if (!suppressedParents.has(rootId)) continue;
      if (finishTimers.has(rootId)) continue;
      scheduleFallbackCheck(rootId, true);
    }
  }

  function scheduleFallbackRechecksForChild(agent: HookAgent): void {
    const walk = walkAncestors(agent);
    if (walk.matchingSuppressed.length > 0) {
      scheduleFallbackRechecks(walk.matchingSuppressed);
      return;
    }
    if (walk.reachedUnknown && !walk.reachedTopLevel) scheduleFallbackRechecks();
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
    scheduleFinishEvaluation(rootId, turnId, token, turnDebounceMs, 0);
  }

  function scheduleFinishEvaluation(
    rootId: string,
    turnId: string | null,
    token: number,
    delayMs: number,
    deferralCount: number,
  ): void {
    cancelTimer(finishTimers, rootId);
    const handle = scheduler.setTimeout(() => {
      finishTimers.delete(rootId);
      void evaluateFinish(rootId, turnId, token, deferralCount).catch(() => finishCycle(rootId, token));
    }, delayMs);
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

  function descendantWakeupRemainingMs(rootId: string, byId: Map<string, AgentSnapshot>): number | null {
    pruneRecentChildTerminals();
    const childrenByParent = buildChildrenByParent(byId);
    const queue = [rootId];
    const visited = new Set(queue);
    let minimumAgeMs: number | null = null;

    while (queue.length > 0) {
      const currentId = queue.shift()!;
      for (const child of childrenByParent.get(currentId) ?? []) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        queue.push(child.id);

        const recentMs = recentChildTerminalAt.get(child.id);
        if (recentMs !== undefined) {
          const ageMs = Math.max(0, now() - recentMs);
          if (ageMs < childWakeupGraceMs) {
            minimumAgeMs = minimumAgeMs === null ? ageMs : Math.min(minimumAgeMs, ageMs);
          }
        }

        if (child.status === "idle") {
          const updatedAt = parseIso(child.updatedAt);
          if (updatedAt !== null) {
            const ageMs = Math.max(0, now() - updatedAt);
            if (ageMs < childWakeupGraceMs) {
              minimumAgeMs = minimumAgeMs === null ? ageMs : Math.min(minimumAgeMs, ageMs);
            }
          }
        }
      }
    }

    if (minimumAgeMs === null) return null;
    return Math.max(1_000, Math.min(childWakeupGraceMs, childWakeupGraceMs - minimumAgeMs));
  }

  function isAgentActive(agent: AgentSnapshot): boolean {
    return (
      !agent.archivedAt &&
      (agent.status === "initializing" ||
        agent.status === "running" ||
        Boolean(agent.activeTurn) ||
        (agent.backgroundWorkCount ?? 0) > 0 ||
        (agent.pendingPermissionsCount ?? 0) > 0)
    );
  }

  async function inspectRoot(rootId: string, isStillCurrent: () => boolean): Promise<SnapshotResult> {
    const byId = await listActiveAgents(isStillCurrent);
    if (!byId || !isStillCurrent()) return { kind: "error" };

    const root = byId.get(rootId);
    if (!root) return { kind: "missing" };
    if (root.archivedAt) return { kind: "ineligible", reason: "archived" };
    if (root.background === true) return { kind: "ineligible", reason: "background" };
    if (root.activeTurn) return { kind: "ineligible", reason: "active-turn" };
    if ((root.backgroundWorkCount ?? 0) > 0) {
      return { kind: "ineligible", reason: "background-work" };
    }
    if ((root.pendingPermissionsCount ?? 0) > 0) {
      return { kind: "ineligible", reason: "pending-permissions" };
    }
    if (root.status !== "idle") {
      return { kind: "ineligible", reason: `status-${root.status}` };
    }
    const activeIds = activeDescendantIds(rootId, byId);
    if (activeIds.length > 0) return { kind: "active", root, activeIds };
    const remainingMs = descendantWakeupRemainingMs(rootId, byId);
    if (remainingMs !== null) return { kind: "settling", root, remainingMs };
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

    const outcome = cleanSendResult(result);
    if (outcome) {
      logNotificationResult(
        rootId,
        turnId,
        input,
        outcome.status,
        outcome.status === "suppressed" ? outcome.reason : undefined,
      );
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

    const outcome = cleanSendResult(result);
    if (outcome) {
      if (!inFlight.turnEnded) {
        notifiedStuckTurns.set(agentId, turnId);
      }
      logNotificationResult(
        agentId,
        turnId,
        input,
        outcome.status,
        outcome.status === "suppressed" ? outcome.reason : undefined,
      );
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

  async function evaluateFinish(
    rootId: string,
    turnId: string | null,
    token: number,
    deferralCount = 0,
  ): Promise<void> {
    const isStillCurrent = () => isCurrent(rootId, token);
    if (!isStillCurrent()) return;

    const inspection = await inspectRoot(rootId, isStillCurrent);
    if (!isStillCurrent()) return;
    if (inspection.kind === "error") {
      logger(`event=finish.error agentId=${rootId} turnId=${turnId ?? "none"} reason=list-failed`);
      finishCycle(rootId, token);
      return;
    }
    if (inspection.kind === "missing") {
      logger(`event=finish.skipped agentId=${rootId} turnId=${turnId ?? "none"} reason=missing`);
      finishCycle(rootId, token);
      return;
    }
    if (inspection.kind === "ineligible") {
      logger(
        `event=finish.skipped agentId=${rootId} turnId=${turnId ?? "none"} reason=ineligible:${inspection.reason}`,
      );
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
    if (inspection.kind === "settling" && deferralCount < MAX_WAKEUP_DEFERRALS) {
      logger(
        `event=finish.deferred agentId=${rootId} turnId=${turnId ?? "none"} reason=child-wakeup-grace delayMs=${inspection.remainingMs}`,
      );
      scheduleFinishEvaluation(rootId, turnId, token, inspection.remainingMs, deferralCount + 1);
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
    if (inspection.kind === "missing") {
      logger(`event=fallback.skipped agentId=${rootId} reason=missing`);
      clearRootState(rootId, token);
      return;
    }
    if (inspection.kind === "ineligible") {
      logger(`event=fallback.skipped agentId=${rootId} reason=ineligible:${inspection.reason}`);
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
    if (inspection.kind === "settling") {
      logger(`event=fallback.suppressed agentId=${rootId} reason=child-wakeup-grace`);
      scheduleFallbackTimer(rootId, token, () => runFallback(rootId, token), inspection.remainingMs);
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
    if ((agent.backgroundWorkCount ?? 0) > 0 || (agent.pendingPermissionsCount ?? 0) > 0) {
      stuckObservations.delete(agent.id);
      return;
    }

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

    if (entries.length === 0) {
      stuckObservations.delete(agent.id);
      return;
    }
    const globalLastEntry = entries[entries.length - 1];
    const text =
      globalLastEntry.turnId === turnId &&
      globalLastEntry.item.type === "assistant_message" &&
      typeof globalLastEntry.item.text === "string"
        ? globalLastEntry.item.text.trim()
        : "";
    if (text.length === 0) {
      stuckObservations.delete(agent.id);
      return;
    }

    const turnEntries = entries.filter((entry) => entry.turnId === turnId);
    if (turnEntries.length === 0) return;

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
    const isUnresolvedRunningTool = (entry: TimelineEntry): boolean => {
      if (entry.item.type !== "tool_call" || entry.item.status !== "running") return false;
      const callId = entry.item.callId;
      return !callId || !resolvedCallIds.has(callId);
    };
    if (
      turnEntries.some(
        (entry) => isUnresolvedRunningTool(entry) && isIntentionalWaitTool(entry.item.name),
      )
    ) {
      stuckObservations.delete(agent.id);
      return;
    }
    const hasUnresolvedRunningTool = turnEntries.some(isUnresolvedRunningTool);
    const thresholdMs = hasUnresolvedRunningTool ? stuckWithRunningToolMs : stuckAfterAssistantMs;
    const reason = hasUnresolvedRunningTool ? "unresolved-running-tool" : "assistant-idle";
    const lastEntryTime = parseIso(globalLastEntry.timestamp);
    if (lastEntryTime === null) {
      stuckObservations.delete(agent.id);
      return;
    }

    if (invalidatedDuringSweep.has(agent.id)) return;
    const currentObservation: StuckObservation = {
      turnId,
      textLength: Array.from(text).length,
      lastTimestamp: globalLastEntry.timestamp!,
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
    suppressedReasonValue?: string,
  ): void {
    const reasonField =
      status === "suppressed" ? sanitizeErrorValue(suppressedReasonValue) : null;
    logger(
      `event=notification.send agentId=${agentId} turnId=${turnId ?? "none"} kind=${notificationKind(input)} status=${status}${reasonField ? ` reason=${reasonField}` : ""}`,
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
      rememberHookAgent(agent);
      recentChildTerminalAt.delete(agent.id);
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
      rememberHookAgent(agent);
      recordChildTerminal(agent);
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
        if (agent.parentAgentId !== null) scheduleFallbackRechecksForChild(agent);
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
        scheduleFallbackRechecksForChild(agent);
        return;
      }
      if (wasNotifiedStuck || outcome.kind !== "completed") return;
      scheduleFinish(agent.id, turnId);
    },
    onCloseAfter({ agent }) {
      rememberHookAgent(agent);
      recordChildTerminal(agent);
      if (agent.parentAgentId !== null) scheduleFallbackRechecksForChild(agent);
      invalidateAgentDuringSweep(agent.id);
      inFlightStuckSends.delete(agent.id);
      resetRootState(agent.id);
      clearStuckAgentState(agent.id);
      logger(`event=close.after agentId=${agent.id}`);
      forgetHookAgent(agent);
    },
    onArchiveAfter({ agent }) {
      rememberHookAgent(agent);
      recordChildTerminal(agent);
      if (agent.parentAgentId !== null) scheduleFallbackRechecksForChild(agent);
      invalidateAgentDuringSweep(agent.id);
      inFlightStuckSends.delete(agent.id);
      resetRootState(agent.id);
      clearStuckAgentState(agent.id);
      logger(`event=archive.after agentId=${agent.id}`);
      forgetHookAgent(agent);
    },
    getTrackedStateSize() {
      pruneRecentChildTerminals();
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
        knownParents: knownParents.size,
        knownTopLevelAgents: knownTopLevelAgents.size,
        recentChildTerminalAt: recentChildTerminalAt.size,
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
      knownParents.clear();
      knownTopLevelAgents.clear();
      recentChildTerminalAt.clear();
    },
  };
}

interface TimelineAnalysis {
  readonly superseded: boolean;
  readonly text: string;
  readonly hasToolCall: boolean;
}

type CleanSendResult = Exclude<NotificationSendResult, { readonly status: "rate_limited" }>;

function cleanSendResult(result: NotificationSendResult | null): CleanSendResult | null {
  if (result === null) return null;
  if (result.status === "sent" || result.status === "deduplicated" || result.status === "suppressed") {
    return result;
  }
  return null;
}

const INTENTIONAL_WAIT_TOOL_NAMES = new Set(["schedule"]);

export function isIntentionalWaitTool(name: string | undefined): boolean {
  if (!name) return false;
  const normalized = name.trim().toLowerCase();
  if (!normalized) return false;
  if (INTENTIONAL_WAIT_TOOL_NAMES.has(normalized)) return true;
  const baseName = normalized.split(/[:./]/).pop()?.trim() ?? "";
  return INTENTIONAL_WAIT_TOOL_NAMES.has(baseName);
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
