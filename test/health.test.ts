import assert from "node:assert/strict";
import test from "node:test";
import {
  buildHealthReport,
  parseDaemonPushCount,
  parsePluginLogsOutput,
  parsePluginStatusOutput,
  renderHealthReport,
  type KnockLogEntry,
  type PluginStatus,
} from "../scripts/health";

const NOW_MS = Date.parse("2026-12-03T12:00:00.000Z");

function pluginStatus(overrides: Partial<PluginStatus> = {}): PluginStatus {
  return {
    name: "Knock",
    status: "running",
    enabled: true,
    error: "",
    ...overrides,
  };
}

function pluginLog(message: string, timestamp = "2026-12-03T11:55:00.000Z") {
  return { sequence: 1, timestamp, stream: "stdout", message: `[knock] ${message}` };
}

test("plugin status parser handles the CLI JSON contract", () => {
  const status = parsePluginStatusOutput(
    JSON.stringify([
      {
        id: "knock",
        name: "Knock",
        status: "running",
        enabled: true,
        error: "",
      },
    ]),
  );

  assert.deepEqual(status, { name: "Knock", status: "running", enabled: true, error: "" });
  assert.equal(parsePluginStatusOutput(JSON.stringify({ status: "stopped", enabled: false })).enabled, false);
});

test("plugin log parser extracts only structured knock metadata", () => {
  const logs = parsePluginLogsOutput(
    JSON.stringify([
      pluginLog(
        "event=finish.suppressed agentId=12345678-aaaa turnId=turn-1 reason=active-descendants count=2 children=aaaaaaaa,bbbbbbbb",
      ),
      pluginLog("event=notification.send agentId=12345678-aaaa turnId=turn-1 kind=finish status=sent"),
      pluginLog("plain text without metadata"),
    ]),
  );

  assert.equal(logs.length, 2);
  assert.deepEqual(logs[0], {
    sequence: 1,
    timestamp: "2026-12-03T11:55:00.000Z",
    event: "finish.suppressed",
    agentId: "12345678-aaaa",
    turnId: "turn-1",
    reason: "active-descendants",
    status: null,
    kind: null,
  });
  assert.equal(logs[1]?.kind, "finish");
  assert.equal(logs[1]?.status, "sent");
});

test("daemon parser counts only real knock OS pushes with at least one token", () => {
  const content = [
    JSON.stringify({
      timestamp: "2026-12-03T11:50:00.000Z",
      msg: "Sending push notification",
      kind: { kind: "plugin", pluginId: "knock" },
      tokenCount: 1,
    }),
    JSON.stringify({
      timestamp: "2026-12-03T11:51:00.000Z",
      msg: "Sending push notification",
      kind: { kind: "plugin", pluginId: "knock" },
      tokenCount: 2,
    }),
    JSON.stringify({
      timestamp: "2026-12-03T11:52:00.000Z",
      msg: "Sending push notification",
      kind: { kind: "plugin", pluginId: "other" },
      tokenCount: 1,
    }),
    JSON.stringify({
      timestamp: "2026-12-03T11:53:00.000Z",
      msg: "Sending push notification",
      kind: { kind: "plugin", pluginId: "knock" },
      tokenCount: 0,
    }),
    JSON.stringify({
      timestamp: "2026-12-03T07:00:00.000Z",
      msg: "Sending push notification",
      kind: { kind: "plugin", pluginId: "knock" },
      tokenCount: 1,
    }),
  ].join("\n");

  assert.equal(parseDaemonPushCount(content, NOW_MS - 4 * 60 * 60 * 1_000, NOW_MS), 2);
});

test("health report summarizes decisions, errors, and delivery split", () => {
  const logs = parsePluginLogsOutput(
    JSON.stringify([
      pluginLog("event=notification.send agentId=aaaaaaaa turnId=finish-turn kind=finish status=sent"),
      pluginLog("event=notification.send agentId=bbbbbbbb turnId=stuck-turn kind=stuck status=sent"),
      pluginLog("event=notification.send agentId=cccccccc turnId=done-turn kind=subagents-done status=sent"),
      pluginLog("event=notification.send agentId=dddddddd turnId=finish-2 kind=finish status=sent"),
      pluginLog("event=finish.suppressed agentId=aaaaaaaa turnId=turn-1 reason=active-descendants count=1 children=bbbbbbbb"),
      pluginLog("event=finish.suppressed agentId=aaaaaaaa turnId=turn-1 reason=tool-only"),
      pluginLog("event=finish.suppressed agentId=aaaaaaaa turnId=turn-1 reason=superseded"),
      pluginLog("event=finish.suppressed agentId=aaaaaaaa turnId=turn-1 reason=already-notified-stuck"),
      pluginLog("event=finish.deferred agentId=aaaaaaaa turnId=turn-1 reason=child-wakeup-grace delayMs=8000"),
      pluginLog("event=reader.error op=listActiveAgents errorName=Error"),
      pluginLog("event=finish.error agentId=aaaaaaaa turnId=turn-1 reason=list-failed"),
      pluginLog("event=fallback.error agentId=aaaaaaaa reason=list-failed"),
      pluginLog("event=retry.exhausted agentId=aaaaaaaa"),
      pluginLog("event=turn.before agentId=aaaaaaaa"),
      pluginLog("event=finish.skipped agentId=old turnId=old-turn reason=missing", "2026-12-03T06:00:00.000Z"),
    ]),
  );
  const daemonLog = [
    JSON.stringify({
      timestamp: "2026-12-03T11:55:01.000Z",
      msg: "Sending push notification",
      kind: { kind: "plugin", pluginId: "knock" },
      tokenCount: 1,
    }),
    JSON.stringify({
      timestamp: "2026-12-03T11:55:02.000Z",
      msg: "Sending push notification",
      kind: { kind: "plugin", pluginId: "knock" },
      tokenCount: 1,
    }),
  ].join("\n");

  const report = buildHealthReport({
    status: pluginStatus(),
    logs,
    daemonLog,
    nowMs: NOW_MS,
    windowHours: 4,
  });

  assert.equal(report.healthy, false);
  assert.deepEqual(report.reasons, ["3 error events in window", "1 retry exhausted in window"]);
  assert.deepEqual(report.counts, {
    finishSent: 2,
    stuckSent: 1,
    subagentsDoneSent: 1,
    suppressed: {
      activeDescendants: 1,
      toolOnly: 1,
      superseded: 1,
      alreadyNotifiedStuck: 1,
    },
    readerErrors: 1,
    finishErrors: 1,
    fallbackErrors: 1,
    retryExhausted: 1,
  });
  assert.deepEqual(report.delivery, { available: true, osPush: 2, inAppOnly: 2 });
  assert.equal(report.decisions.length, 8);
  assert.equal(report.decisions.at(-1)?.event, "retry.exhausted");
  assert.ok(report.decisions.some((decision) => decision.event === "finish.deferred"));
});

test("renderer stays compact and names the exact unhealthy reason", () => {
  const report = buildHealthReport({
    status: pluginStatus({ status: "stopped", enabled: false, error: "loader failed" }),
    logs: [],
    daemonLog: null,
    nowMs: NOW_MS,
    windowHours: 4,
  });
  const lines = renderHealthReport(report);

  assert.equal(report.healthy, false);
  assert.match(lines[0] ?? "", /^Status: UNHEALTHY - plugin status=stopped; plugin disabled; plugin error=loader failed$/);
  assert.ok(lines.length <= 20);
  assert.ok(lines.includes("Delivery breakdown: daemon.log unavailable"));
});

test("daemon delivery is omitted from health decisions when the log is unavailable", () => {
  const entries: KnockLogEntry[] = [
    {
      sequence: 1,
      timestamp: "2026-12-03T11:55:00.000Z",
      event: "notification.send",
      agentId: "aaaaaaaa",
      turnId: "turn-1",
      reason: null,
      status: "sent",
      kind: "finish",
    },
  ];
  const report = buildHealthReport({
    status: pluginStatus(),
    logs: entries,
    daemonLog: null,
    nowMs: NOW_MS,
    windowHours: 4,
  });

  assert.equal(report.healthy, true);
  assert.deepEqual(report.delivery, { available: false, osPush: 0, inAppOnly: 0 });
  assert.ok(renderHealthReport(report).includes("Delivery breakdown: daemon.log unavailable"));
});
