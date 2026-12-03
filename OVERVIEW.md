Knock replaces Paseo's per-turn `Agent finished` notifications with orchestrator-aware notifications. It stays quiet while Paseo subagents are still working, filters tool-only turns, and alerts when a turn has produced text but remains stuck in `running` because a background process is dangling.

## How it works

Knock listens to Paseo agent lifecycle hooks. After a top-level turn finishes, it waits 4 seconds, then checks the full same-host `paseo.parent-agent-id` subtree recursively. The notification is suppressed while any descendant is initializing, running, or holding an active turn. When a descendant finishes, a 10-second no-wakeup fallback check notifies the user if the parent has not resumed.

A stuck-running sweep runs only while tracked turns are active, so it does not poll while idle. It treats an unresolved running tool as idle after 60 seconds and a completed or otherwise resolved tool call as idle after 180 seconds. A stuck turn must remain unchanged across two sweep observations before it sends a notification.

Notifications use Paseo's native `server.notifications.send` API with a declarative `open: { type: "agent", agentId }` target.

Notification headers use the workspace title and fall back to the agent title; stuck child alerts use `<workspace> · <child>`. Knock logs metadata-only turn decisions and reader errors locally.

## Setup

In Paseo notification settings, turn off the built-in `Agent finished` notification and keep `Agent permission`, `Agent error`, and `Plugins` enabled. No account, API token, or external tool is required. Knock supports macOS, Linux, and Windows daemons running Paseo 0.18.2 or newer.

## Data access, permissions, and limits

Knock is a server-only plugin running in the Paseo daemon subprocess. It reads active agent snapshots and tail timeline entries locally, and dispatches notifications exclusively through Paseo's built-in notification channel. It makes no outbound network requests and collects no telemetry.

Knock tracks same-host Paseo subagents only. Cross-host and provider-native subagents are outside its subtree, and Paseo's 180-second presence and focus rules still apply.
