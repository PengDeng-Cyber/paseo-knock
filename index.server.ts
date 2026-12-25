import type { PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  AGENT_LIST_PAGE_SIZE,
  createSmartNotifier,
  type OrchestrationReader,
} from "./server/notifier";

interface BackgroundWorkLike {
  readonly count?: number;
  readonly runningCount?: number;
}

export function resolveBackgroundWorkCount(backgroundWork: BackgroundWorkLike | null | undefined): number {
  if (!backgroundWork) return 0;
  return typeof backgroundWork.runningCount === "number"
    ? backgroundWork.runningCount
    : (backgroundWork.count ?? 0);
}

export default function contribute(server: PluginServerContext) {
  let hookContext: PluginHookContext | null = null;
  const reader: OrchestrationReader = {
    async listActiveAgents(cursor) {
      if (!hookContext) throw new Error("Paseo hook context is not available");
      const result = await hookContext.paseo.agents.list({
        scope: "active",
        includeBackground: true,
        page: {
          limit: AGENT_LIST_PAGE_SIZE,
          ...(cursor ? { cursor } : {}),
        },
      });
      return {
        agents: result.entries.map(({ agent }) => ({
          id: agent.id,
          workspaceId: agent.workspaceId ?? null,
          title: agent.title,
          labels: agent.labels,
          archivedAt: agent.archivedAt ?? null,
          background: agent.background ?? false,
          status: agent.status,
          updatedAt: agent.updatedAt ?? null,
          activeTurn: agent.activeTurn ?? null,
          backgroundWorkCount: resolveBackgroundWorkCount(agent.backgroundWork),
          pendingPermissionsCount: Array.isArray(agent.pendingPermissions) ? agent.pendingPermissions.length : 0,
        })),
        nextCursor: result.pageInfo.nextCursor,
      };
    },
    async readTimelineTail(agentId) {
      if (!hookContext) throw new Error("Paseo hook context is not available");
      const result = await hookContext.paseo.agents.ref(agentId).timeline.refetch({
        direction: "tail",
        limit: 1,
        wholeTurns: true,
      });
      if (result.error) return null;
      return result.entries.map((entry) => ({
        turnId: entry.turnId ?? null,
        timestamp: entry.timestamp ?? null,
        item: {
          type: entry.item.type,
          ...("text" in entry.item && typeof entry.item.text === "string" ? { text: entry.item.text } : {}),
          ...(entry.item.type === "tool_call"
            ? { status: entry.item.status, callId: entry.item.callId, name: entry.item.name }
            : {}),
        },
      }));
    },
    async readWorkspaceTitle(workspaceId) {
      if (!hookContext) throw new Error("Paseo hook context is not available");
      const workspace = await hookContext.paseo.workspaces.ref(workspaceId).refresh();
      const title = workspace?.title?.trim();
      if (title) return title;
      return workspace?.name?.trim() || null;
    },
  };

  const notifier = createSmartNotifier({
    reader,
    notifications: {
      send: (input) => server.notifications.send(input),
    },
    logger: (message) => console.log(`[knock] ${message}`),
  });

  const unregister = [
    server.addHook("agent.turn.before", async ({ agent, turnId }, context) => {
      hookContext = context;
      notifier.onTurnBefore({ agent, turnId });
    }),
    server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, context) => {
      hookContext = context;
      notifier.onTurnAfter({ agent, turnId, outcome });
    }),
    server.addHook("agent.close.after", async ({ agent }, context) => {
      hookContext = context;
      notifier.onCloseAfter({ agent });
    }),
    server.addHook("agent.archive.after", async ({ agent }, context) => {
      hookContext = context;
      notifier.onArchiveAfter({ agent });
    }),
  ];

  return () => {
    for (const dispose of unregister) dispose();
    notifier.cleanup();
  };
}
