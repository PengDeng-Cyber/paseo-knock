import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_HOURS = 4;
const MACOS_PASEO_BIN = "/Applications/Paseo.app/Contents/Resources/bin/paseo";
const MAX_COMMAND_BUFFER = 32 * 1024 * 1024;

export interface PluginStatus {
  readonly name: string;
  readonly status: string;
  readonly enabled: boolean;
  readonly error: string;
}

export interface KnockLogEntry {
  readonly sequence: number | null;
  readonly timestamp: string | null;
  readonly event: string;
  readonly agentId: string | null;
  readonly turnId: string | null;
  readonly reason: string | null;
  readonly status: string | null;
  readonly kind: string | null;
}

export interface HealthCounts {
  readonly finishSent: number;
  readonly stuckSent: number;
  readonly subagentsDoneSent: number;
  readonly notificationSuppressed: {
    readonly finish: number;
    readonly stuck: number;
    readonly subagentsDone: number;
  };
  readonly suppressed: {
    readonly finishActiveDescendants: number;
    readonly fallbackActiveDescendants: number;
    readonly toolOnly: number;
    readonly superseded: number;
    readonly alreadyNotifiedStuck: number;
  };
  readonly ineligible: Readonly<Record<string, number>>;
  readonly readerErrors: number;
  readonly finishErrors: number;
  readonly fallbackErrors: number;
  readonly retryExhausted: number;
}

export interface DeliveryCounts {
  readonly available: boolean;
  readonly osPush: number;
  readonly inAppOnly: number;
}

export interface HealthReport {
  readonly healthy: boolean;
  readonly reasons: readonly string[];
  readonly windowHours: number;
  readonly status: PluginStatus;
  readonly counts: HealthCounts;
  readonly delivery: DeliveryCounts;
  readonly decisions: readonly KnockLogEntry[];
}

interface HealthReportInput {
  readonly status: PluginStatus;
  readonly logs: readonly KnockLogEntry[];
  readonly daemonLog: string | null;
  readonly nowMs: number;
  readonly windowHours: number;
  readonly extraReasons?: readonly string[];
}

interface CliOptions {
  readonly hours: number;
  readonly paseoBin: string | null;
}

interface CommandResult {
  readonly ok: boolean;
  readonly stdout: string;
}

export function parsePluginStatusOutput(output: string): PluginStatus {
  const parsed: unknown = JSON.parse(output);
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const row = rows.find((candidate) => isRecord(candidate) && candidate.id === "knock") ?? rows[0];
  if (!isRecord(row)) throw new Error("plugin status missing");

  return {
    name: typeof row.name === "string" && row.name ? row.name : "knock",
    status: typeof row.status === "string" ? row.status : "",
    enabled: row.enabled === true || String(row.enabled).toLowerCase() === "yes",
    error: typeof row.error === "string" ? sanitizeOneLine(row.error, 160) : "",
  };
}

export function parsePluginLogsOutput(output: string): KnockLogEntry[] {
  const parsed: unknown = JSON.parse(output);
  if (!Array.isArray(parsed)) throw new Error("plugin logs must be an array");
  return parsed
    .filter(isRecord)
    .map((row): KnockLogEntry | null => {
      const message = typeof row.message === "string" ? row.message : "";
      const fields = parseLogFields(message);
      if (!fields.event) return null;
      return {
        sequence: typeof row.sequence === "number" ? row.sequence : null,
        timestamp: typeof row.timestamp === "string" ? row.timestamp : null,
        event: fields.event,
        agentId: fields.agentId ?? null,
        turnId: fields.turnId ?? null,
        reason: fields.reason ?? null,
        status: fields.status ?? null,
        kind: fields.kind ?? null,
      };
    })
    .filter((entry): entry is KnockLogEntry => entry !== null);
}

export function parseDaemonPushCount(content: string, sinceMs: number, untilMs: number): number {
  let count = 0;
  for (const line of content.split(/\r?\n/)) {
    if (!line.includes("Sending push notification")) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(entry) || entry.msg !== "Sending push notification") continue;
    if (!isRecord(entry.kind) || entry.kind.kind !== "plugin" || entry.kind.pluginId !== "knock") continue;
    if (typeof entry.tokenCount !== "number" || entry.tokenCount < 1) continue;
    const timestamp = daemonEntryTime(entry);
    if (timestamp === null || timestamp < sinceMs || timestamp > untilMs) continue;
    count += 1;
  }
  return count;
}

export function parseDaemonPluginLogs(content: string): KnockLogEntry[] {
  const entries: KnockLogEntry[] = [];
  for (const line of content.split(/\r?\n/)) {
    if (!line.includes("knock") || !line.includes("Plugin output")) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(row)) continue;
    if (row.pluginId !== "knock" || row.msg !== "Plugin output") continue;
    if (typeof row.message !== "string") continue;
    const fields = parseLogFields(row.message);
    if (!fields.event) continue;
    entries.push({
      sequence: typeof row.sequence === "number" ? row.sequence : null,
      timestamp: typeof row.timestamp === "string" ? row.timestamp : null,
      event: fields.event,
      agentId: fields.agentId ?? null,
      turnId: fields.turnId ?? null,
      reason: fields.reason ?? null,
      status: fields.status ?? null,
      kind: fields.kind ?? null,
    });
  }
  return entries;
}

export function mergeLogEntries(...sources: readonly (readonly KnockLogEntry[])[]): KnockLogEntry[] {
  const merged: KnockLogEntry[] = [];
  const seen = new Set<string>();
  for (const entries of sources) {
    for (const entry of entries) {
      const key = logEntryKey(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(entry);
    }
  }
  return merged.sort((left, right) => timestampMs(left.timestamp) - timestampMs(right.timestamp));
}

export function listDaemonLogPaths(directory: string): string[] {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return [];
  }
  const rotated = names
    .filter((name) => name !== "daemon.log" && name.endsWith(".log") && name.includes("daemon"))
    .sort((left, right) => left.localeCompare(right));
  const paths = rotated.map((name) => join(directory, name));
  if (names.includes("daemon.log")) paths.push(join(directory, "daemon.log"));
  return paths;
}

export function readDaemonLogs(directory = join(homedir(), ".paseo")): string | null {
  const paths = listDaemonLogPaths(directory);
  if (paths.length === 0) return null;
  const chunks: string[] = [];
  for (const path of paths) {
    try {
      const content = readFileSync(path, "utf8");
      if (content.length > 0) chunks.push(content.endsWith("\n") ? content : `${content}\n`);
    } catch {
      continue;
    }
  }
  return chunks.length === 0 ? null : chunks.join("");
}

export function buildHealthReport(input: HealthReportInput): HealthReport {
  const sinceMs = input.nowMs - input.windowHours * 60 * 60 * 1_000;
  const logs = input.logs.filter((entry) => isWithinWindow(entry.timestamp, sinceMs, input.nowMs));
  const counts = countHealthEvents(logs);

  const reasons = [...(input.extraReasons ?? [])];
  if (input.status.status !== "running") reasons.push(`plugin status=${input.status.status || "unknown"}`);
  if (!input.status.enabled) reasons.push("plugin disabled");
  if (input.status.error) reasons.push(`plugin error=${input.status.error}`);
  const errorTotal = counts.readerErrors + counts.finishErrors + counts.fallbackErrors;
  if (errorTotal > 0) reasons.push(`${errorTotal} error event${errorTotal === 1 ? "" : "s"} in window`);
  if (counts.retryExhausted > 0) reasons.push(`${counts.retryExhausted} retry exhausted in window`);

  const sentTotal = counts.finishSent + counts.stuckSent + counts.subagentsDoneSent;
  const daemonAvailable = input.daemonLog !== null;
  const osPush = daemonAvailable ? parseDaemonPushCount(input.daemonLog!, sinceMs, input.nowMs) : 0;
  const delivery: DeliveryCounts = {
    available: daemonAvailable,
    osPush,
    inAppOnly: daemonAvailable ? Math.max(0, sentTotal - osPush) : 0,
  };

  return {
    healthy: reasons.length === 0,
    reasons,
    windowHours: input.windowHours,
    status: input.status,
    counts,
    delivery,
    decisions: logs.filter((entry) => isKeyDecision(entry.event)).slice(-8),
  };
}

export function renderHealthReport(report: HealthReport): string[] {
  const status = report.healthy ? "HEALTHY" : `UNHEALTHY - ${report.reasons.join("; ")}`;
  const delivery = report.delivery.available
    ? `os-push (tokenCount>=1)=${report.delivery.osPush} vs in-app-only=${report.delivery.inAppOnly}`
    : "daemon.log unavailable";
  const lines = [
    `Status: ${status}`,
    `Window: last ${formatHours(report.windowHours)}`,
    `Window summary: finish sent=${report.counts.finishSent} stuck sent=${report.counts.stuckSent} subagents-done sent=${report.counts.subagentsDoneSent}`,
    `Host-suppressed sends: finish=${report.counts.notificationSuppressed.finish} stuck=${report.counts.notificationSuppressed.stuck} subagents-done=${report.counts.notificationSuppressed.subagentsDone}`,
    `Suppressed breakdown: finish-active-descendants=${report.counts.suppressed.finishActiveDescendants} fallback-active-descendants=${report.counts.suppressed.fallbackActiveDescendants} tool-only=${report.counts.suppressed.toolOnly} superseded=${report.counts.suppressed.superseded} already-notified-stuck=${report.counts.suppressed.alreadyNotifiedStuck}`,
    `Ineligible skips: ${formatIneligibleCounts(report.counts.ineligible)}`,
    `Errors: reader=${report.counts.readerErrors} finish=${report.counts.finishErrors} fallback=${report.counts.fallbackErrors}`,
    `Retries exhausted: ${report.counts.retryExhausted}`,
    `Delivery breakdown: ${delivery}`,
    "Last decisions:",
  ];

  if (report.decisions.length === 0) {
    lines.push("  none");
  } else {
    for (const decision of report.decisions) {
      lines.push(`  ${formatTimestamp(decision.timestamp)} ${shortId(decision.agentId)} ${decision.event}${decisionDetail(decision)}`);
    }
  }
  return lines.slice(0, 20);
}

function countHealthEvents(logs: readonly KnockLogEntry[]): HealthCounts {
  let finishSent = 0;
  let stuckSent = 0;
  let subagentsDoneSent = 0;
  let finishSuppressed = 0;
  let stuckSuppressed = 0;
  let subagentsDoneSuppressed = 0;
  let finishActiveDescendants = 0;
  let fallbackActiveDescendants = 0;
  let toolOnly = 0;
  let superseded = 0;
  let alreadyNotifiedStuck = 0;
  let readerErrors = 0;
  let finishErrors = 0;
  let fallbackErrors = 0;
  let retryExhausted = 0;
  const ineligible: Record<string, number> = {};

  for (const entry of logs) {
    if (entry.event === "notification.send") {
      if (entry.status === "sent") {
        if (entry.kind === "finish") finishSent += 1;
        if (entry.kind === "stuck") stuckSent += 1;
        if (entry.kind === "subagents-done") subagentsDoneSent += 1;
      }
      if (entry.status === "suppressed") {
        if (entry.kind === "finish") finishSuppressed += 1;
        if (entry.kind === "stuck") stuckSuppressed += 1;
        if (entry.kind === "subagents-done") subagentsDoneSuppressed += 1;
      }
    }
    if (entry.reason === "active-descendants") {
      if (entry.event === "finish.suppressed") finishActiveDescendants += 1;
      if (entry.event === "fallback.suppressed") fallbackActiveDescendants += 1;
    }
    if (entry.event === "finish.suppressed" && entry.reason === "tool-only") toolOnly += 1;
    if (entry.event === "finish.suppressed" && entry.reason === "superseded") superseded += 1;
    if (entry.event === "finish.suppressed" && entry.reason === "already-notified-stuck") {
      alreadyNotifiedStuck += 1;
    }
    if ((entry.event === "finish.skipped" || entry.event === "fallback.skipped") && entry.reason) {
      const prefix = "ineligible:";
      if (entry.reason === "ineligible") {
        ineligible.unspecified = (ineligible.unspecified ?? 0) + 1;
      } else if (entry.reason.startsWith(prefix)) {
        const subreason = entry.reason.slice(prefix.length) || "unspecified";
        ineligible[subreason] = (ineligible[subreason] ?? 0) + 1;
      }
    }
    if (entry.event === "reader.error") readerErrors += 1;
    if (entry.event === "finish.error") finishErrors += 1;
    if (entry.event === "fallback.error") fallbackErrors += 1;
    if (entry.event === "retry.exhausted") retryExhausted += 1;
  }

  const sortedIneligible: Record<string, number> = {};
  for (const key of Object.keys(ineligible).sort()) sortedIneligible[key] = ineligible[key];

  return {
    finishSent,
    stuckSent,
    subagentsDoneSent,
    notificationSuppressed: {
      finish: finishSuppressed,
      stuck: stuckSuppressed,
      subagentsDone: subagentsDoneSuppressed,
    },
    suppressed: {
      finishActiveDescendants,
      fallbackActiveDescendants,
      toolOnly,
      superseded,
      alreadyNotifiedStuck,
    },
    ineligible: sortedIneligible,
    readerErrors,
    finishErrors,
    fallbackErrors,
    retryExhausted,
  };
}

function isKeyDecision(event: string): boolean {
  return (
    event.startsWith("finish.") ||
    event.startsWith("fallback.") ||
    event === "notification.send" ||
    event === "stuck.suppressed" ||
    event === "stuck.detected" ||
    event === "reader.error" ||
    event === "retry.exhausted"
  );
}

function parseLogFields(message: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const match of message.matchAll(/(?:^|\s)([A-Za-z][A-Za-z0-9_]*)=([^\s]+)/g)) {
    fields[match[1]] = match[2];
  }
  return fields;
}

function daemonEntryTime(entry: Record<string, unknown>): number | null {
  if (typeof entry.timestamp === "string") {
    const timestamp = Date.parse(entry.timestamp);
    if (Number.isFinite(timestamp)) return timestamp;
  }
  if (typeof entry.time === "number" && Number.isFinite(entry.time)) return entry.time;
  return null;
}

function isWithinWindow(timestamp: string | null, sinceMs: number, untilMs: number): boolean {
  if (timestamp === null) return false;
  const value = Date.parse(timestamp);
  return Number.isFinite(value) && value >= sinceMs && value <= untilMs;
}

function decisionDetail(entry: KnockLogEntry): string {
  const parts: string[] = [];
  if (entry.status) parts.push(`status=${entry.status}`);
  if (entry.reason) parts.push(`reason=${entry.reason}`);
  if (parts.length === 0 && entry.kind) parts.push(`kind=${entry.kind}`);
  return parts.length > 0 ? ` ${parts.join(" ")}` : "";
}

function formatIneligibleCounts(counts: Readonly<Record<string, number>>): string {
  const parts = Object.entries(counts).map(([reason, count]) => `${reason}=${count}`);
  return parts.length > 0 ? parts.join(" ") : "none";
}

function logEntryKey(entry: KnockLogEntry): string {
  return [entry.timestamp, entry.event, entry.agentId, entry.turnId, entry.reason, entry.status, entry.kind]
    .map((part) => part ?? "")
    .join("\u0000");
}

function timestampMs(timestamp: string | null): number {
  if (timestamp === null) return 0;
  const value = Date.parse(timestamp);
  return Number.isFinite(value) ? value : 0;
}

function shortId(value: string | null): string {
  return value ? value.slice(0, 8) : "unknown";
}

function formatTimestamp(value: string | null): string {
  return value ? value.replace(/\.\d{3}Z$/, "Z") : "unknown-time";
}

function formatHours(hours: number): string {
  return Number.isInteger(hours) ? `${hours}h` : `${hours.toFixed(2)}h`;
}

function sanitizeOneLine(value: string, maxLength: number): string {
  return value.replace(/\s+/g, " ").trim().slice(0, maxLength);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseArgs(argv: readonly string[]): CliOptions {
  let hours = DEFAULT_HOURS;
  let paseoBin: string | null = null;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const [name, inlineValue] = argument.split("=", 2);
    if (name === "--hours") {
      const value = inlineValue ?? argv[++index];
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed <= 0) throw new Error("--hours must be a positive number");
      hours = parsed;
      continue;
    }
    if (name === "--paseo-bin") {
      const value = inlineValue ?? argv[++index];
      if (!value) throw new Error("--paseo-bin requires a path");
      paseoBin = value;
      continue;
    }
    throw new Error(`unknown argument: ${argument}`);
  }

  return { hours, paseoBin };
}

function findPaseoBinary(explicitPath: string | null): string | null {
  if (explicitPath) return existsSync(explicitPath) ? explicitPath : null;
  const executableNames = process.platform === "win32" ? ["paseo.exe", "paseo.cmd", "paseo"] : ["paseo"];
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    for (const executable of executableNames) {
      const candidate = join(directory, executable);
      if (existsSync(candidate)) return candidate;
    }
  }
  return process.platform === "darwin" && existsSync(MACOS_PASEO_BIN) ? MACOS_PASEO_BIN : null;
}

function runCommand(binary: string, args: readonly string[]): CommandResult {
  const result = spawnSync(binary, args, {
    encoding: "utf8",
    maxBuffer: MAX_COMMAND_BUFFER,
    timeout: 30_000,
  });
  if (result.error || result.status !== 0) return { ok: false, stdout: "" };
  return { ok: true, stdout: result.stdout };
}

function printUnhealthy(reason: string): void {
  console.log(`Status: UNHEALTHY - ${sanitizeOneLine(reason, 240)}`);
}

async function main(): Promise<number> {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    printUnhealthy(error instanceof Error ? error.message : "invalid arguments");
    return 1;
  }

  const binary = findPaseoBinary(options.paseoBin);
  if (!binary) {
    printUnhealthy("paseo binary not found");
    return 1;
  }

  const statusResult = runCommand(binary, ["plugin", "ls", "knock", "--json"]);
  if (!statusResult.ok) {
    printUnhealthy("paseo plugin ls failed");
    return 1;
  }

  let status: PluginStatus;
  try {
    status = parsePluginStatusOutput(statusResult.stdout);
  } catch {
    printUnhealthy("plugin status output is invalid");
    return 1;
  }

  const logsResult = runCommand(binary, ["plugin", "logs", "knock", "--json"]);
  let cliLogs: KnockLogEntry[] | null = null;
  if (logsResult.ok) {
    try {
      cliLogs = parsePluginLogsOutput(logsResult.stdout);
    } catch {
      cliLogs = null;
    }
  }

  const daemonLog = readDaemonLogs();
  if (daemonLog === null && cliLogs === null) {
    printUnhealthy(logsResult.ok ? "plugin log output is invalid" : "paseo plugin logs failed");
    return 1;
  }

  const logs = mergeLogEntries(
    daemonLog === null ? [] : parseDaemonPluginLogs(daemonLog),
    cliLogs ?? [],
  );

  const report = buildHealthReport({
    status,
    logs,
    daemonLog,
    nowMs: Date.now(),
    windowHours: options.hours,
  });
  for (const line of renderHealthReport(report)) console.log(line);
  return report.healthy ? 0 : 1;
}

const entryPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === entryPath) {
  void main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      printUnhealthy("health check failed");
      process.exitCode = 1;
    });
}
