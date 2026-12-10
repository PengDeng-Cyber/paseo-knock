<div align="center">
  <img src="./icon.png" alt="Knock" width="88" height="88" />
  <h1>Knock (<code>paseo-knock</code>)</h1>
  <p>
    A server-only <a href="https://paseo.sh">Paseo</a> plugin for orchestrator-aware notifications:<br />
    stay quiet while your subagents work, and knock only when a task is truly finished — or stuck.
  </p>
  <p>
    <a href="https://paseo.sh"><img src="https://img.shields.io/badge/Paseo-%3E%3D%200.18.2-6F42C1?style=flat-square" alt="Paseo >= 0.18.2" /></a>
    <a href="./paseo-plugin.json"><img src="https://img.shields.io/badge/Runtime-Server--only-0B7285?style=flat-square" alt="Runtime: Server-only" /></a>
    <a href="./package.json"><img src="https://img.shields.io/badge/Runtime%20dependencies-0-2F9E44?style=flat-square" alt="Runtime dependencies: 0" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-2F9E44?style=flat-square" alt="License: MIT" /></a>
  </p>
</div>

## Why Knock? (The Multi-Agent Notification Problem)

Paseo's built-in `Agent finished` notification works for a single agent. It breaks down once a coordinator or planner delegates work to Paseo subagents.

When the parent ends its turn to wait reactively, Paseo can treat `waiting on subagents` as `finished`, producing an alert on every dispatch. The opposite failure mode is just as noisy: an agent replies and then leaves a `kubectl port-forward` or dev server running, so its turn stays `running` and a plain finish notification never fires.

Knock treats the orchestrator subtree as the unit of completion. It suppresses top-level finish pushes while descendants are active or waiting on Paseo permissions, filters tool-only turns, and separately detects turns that are semantically done but still marked `running`.

| Scenario | Baseline `Agent finished` | With Knock |
| --- | --- | --- |
| Parent dispatches subagents & waits | A turn that is only waiting can look finished, so each dispatch may produce a push. | Suppresses the parent while any same-host descendant is active, has background work, or has a pending permission. |
| Tool-only intermediate turn | No distinction between a tool-only turn and a real reply. | Filters a top-level turn with tool calls but no assistant text. |
| All subagents finish & parent summarizes | False alerts may already have fired before the final summary. | If the parent resumes, the pending fallback is canceled; the summary turn sends one notification. |
| Subagent finishes without waking parent | The child can be surfaced individually, but there is no orchestration-level completion signal. | Sends an `All subagents finished` fallback after 10 seconds if the parent stays idle. |
| Agent replies then hangs on `kubectl port-forward` | The turn remains `running`, so finish never fires. | Sends a `[Still running]` notification when a static final assistant message and an unresolved running tool cross the 5-minute threshold. |
| Legitimate 10m `terraform apply` / `pytest` | Finish is delayed until the foreground tool exits. | No stuck alert while the global tail is still a `tool_call`; the normal finish arrives when the turn ends. |

## How It Works

```mermaid
flowchart TD
    finish["Top-level turn finishes"] --> debounce["Wait 4s"]
    debounce --> eligible{"Root idle, non-background, with no active turn, background work, or pending permission?"}
    eligible -- "No" --> quiet["No notification"]
    eligible -- "Yes" --> subtree{"Active, background-working, or permission-waiting same-host descendant?"}
    subtree -- "Yes" --> suppress["Suppress parent and schedule 10s no-wakeup fallback"]
    suppress --> wake{"Subtree clear and parent still idle?"}
    wake -- "Yes" --> allDone["Send native Paseo 'All subagents finished' notification"]
    wake -- "No" --> quiet
    subtree -- "No" --> grace{"Any descendant terminal within the last 10s?"}
    grace -- "Yes" --> settling["Defer finish until the parent wakeup grace ends"]
    settling --> grace
    grace -- "No" --> toolOnly{"Tool-only turn with no assistant text?"}
    toolOnly -- "Yes" --> quiet
    toolOnly -- "No" --> finishPush["Send native Paseo finish notification"]

    running["Tracked non-background turn is running"] --> sweep["Run stuck sweep every 60s only while turns are active"]
    sweep --> latest{"Global tail entry is a static non-empty assistant_message from this turn?"}
    latest -- "No" --> quiet
    latest -- "Yes" --> stable{"Unchanged across 2 sweeps and past 5m or 10m threshold?"}
    stable -- "No" --> quiet
    stable -- "Yes" --> stuckPush["Send native Paseo stuck-running notification"]
```

### Signal & Timing Reference

| Signal or timer | Value | What it controls |
| --- | ---: | --- |
| Finish debounce | `4s` | Wait after a top-level turn completes before checking its subtree. |
| Child-wakeup grace | `10s` | Defer a quiet finish while a descendant terminal update may still wake the parent. |
| No-wakeup fallback | `10s` | Recheck a suppressed parent and notify if descendants are clear and the parent has not resumed. |
| Stuck sweep interval | `60s` | Check tracked turns only while at least one turn is active; no idle polling. |
| Unresolved running tool threshold | `5m` | Detect a turn that contains an unresolved running tool call and ends with a static assistant message. |
| Resolved/no-tool assistant-idle threshold | `10m` | Detect an otherwise idle turn with no unresolved running tool. |
| Consecutive unchanged observations | `2` | Require the same turn, text length, and last-entry timestamp across two sweeps. |
| Bounded send retries | `1s / 2s / 4s` | Retry a rejected or rate-limited notification up to three times. |

Notification headers use the workspace title and fall back to the agent title. Stuck child alerts use `<workspace> · <child>`. Knock writes full metadata-only turn decision and error logs locally, including `finish.suppressed`, `fallback.suppressed`, and `reader.error`.

Legitimate long-running foreground commands and `reasoning` stay quiet. The stuck detector requires the global tail entry to be a static, non-empty `assistant_message` from the active turn. While `terraform apply`, `pytest`, or `cargo build` is running, the global tail is a `tool_call`; while the model is reasoning, it is a `reasoning` entry. Paseo can also emit these entries with a null `turnId`, so Knock checks the unfiltered tail before selecting a turn. Neither active work nor a pending permission is eligible for a stuck alert.

## Quick Start

### Step 1 — Install in Paseo

```sh
paseo plugin add pengdeng-cyber/knock
```

Published on the [Paseo plugin registry](https://paseo.sh/plugins) as `pengdeng-cyber/knock`. Install directly from GitHub with `paseo plugin add github:PengDeng-Cyber/paseo-knock` instead.

Requires Paseo `>= 0.18.2`. Knock works on macOS, Linux, and Windows daemons. It has zero runtime dependencies and needs no external accounts or API keys.

### Step 2 — Adjust Paseo Notification Settings

Apply these settings on mobile and desktop:

| Setting | Set to | Why |
| --- | --- | --- |
| `Agent finished` | **Off** | Knock replaces per-turn finish notifications. |
| `Agent permission` | **On** | Paseo continues to deliver permission prompts. |
| `Agent error` | **On** | Paseo continues to deliver error alerts. |
| `Plugins` | **On** | Required for Knock to deliver its notifications. |

### Step 3 — Verify

```sh
paseo plugin ls
paseo plugin logs knock
```

`paseo plugin ls` should show `knock` as running and enabled. Logs are metadata-only. A healthy setup looks like this:

```text
2026-12-03T05:43:00.123Z  stdout  [knock] event=turn.before agentId=7f2a...
2026-12-03T05:43:04.456Z  stdout  [knock] event=notification.send agentId=7f2a... kind=finish status=sent
2026-12-03T05:43:31.789Z  stdout  [knock] event=stuck.detected agentId=7f2a... turnId=... reason=unresolved-running-tool thresholdMs=300000
```

Logs include IDs, event names, reasons, statuses, and sanitized reader error names and codes. Message bodies and secrets are never logged.

## Privacy, Data Access & Limitations

Knock runs as a server-only subprocess. It reads local active-agent snapshots, including background-work and pending-permission counts, plus tail timeline entries, then sends notifications through native `server.notifications.send` with declarative `open: { type: "agent", agentId }` deep-linking. It makes zero outbound network calls and collects zero telemetry.

- **Same-host Paseo subagents only.** Knock follows the `paseo.parent-agent-id` subtree. Cross-host and provider-native subagents are outside it.
- **Paseo's presence and focus rules still apply.** The built-in 180-second suppression remains: when you are active on desktop or mobile within 3 minutes, Paseo delivers the notification in-app instead of as an OS push.
- **Fixed thresholds.** There is no settings UI; timing constants are fixed in this release.

## Local Development & Testing

```sh
git clone https://github.com/PengDeng-Cyber/paseo-knock.git
cd paseo-knock
npm install
npm run typecheck
npm test
paseo plugin install /absolute/path/to/paseo-knock
paseo plugin reload knock
npm run health
```

Run `paseo plugin reload knock` after changing plugin source. Run `npm run health` to check the local plugin status, recent metadata-only decisions and delivery counts, and error totals; it exits non-zero when the plugin is unhealthy.

## License

[MIT](./LICENSE)
