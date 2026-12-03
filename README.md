# Knock

Orchestrator-aware notifications for Paseo: stay quiet while subagents work, knock when done or stuck.

Paseo's built-in `Agent finished` notification is scoped to a single agent turn. When an orchestrator delegates work, the parent often goes idle while its subagents run, short tool-only turns can create noise, and a turn can remain `running` after producing its final text because a background process is still open. Knock treats the orchestrator subtree as one completion unit instead.

## What it does

- Suppresses top-level completion pushes while any child or nested Paseo subagent is still initializing, running, or holding an active turn.
- Ignores turns that finish without assistant text.
- Sends a fallback when descendants finish and the parent never resumes.
- Detects turns that have output text but remain stuck in `running`.
- Deep-links every notification to its agent through Paseo's native notification channel.

## How it works

Knock listens to Paseo agent lifecycle hooks. After a top-level turn completes, it waits 4 seconds, then recursively checks the active agent tree through the `paseo.parent-agent-id` label. Any active descendant suppresses the parent notification.

When a descendant finishes, Knock runs a 10-second no-wakeup fallback check for each suppressed parent. It sends only if the subtree is clear and the parent has not started another turn.

A stuck-running sweep starts only while tracked turns are active, so it performs no idle polling. A candidate must end in a non-empty assistant message and remain unchanged across two sweep observations. An unresolved running tool uses a 60-second idle threshold; a completed or otherwise resolved tool call uses a 180-second threshold.

Notifications use `server.notifications.send` with a declarative agent target, so tapping one opens the relevant agent.

## Recommended notification settings

In Paseo notification settings:

- Turn off `Agent finished`.
- Keep `Agent permission`, `Agent error`, and `Plugins` enabled.

Knock handles finished and stuck-running notifications. Paseo continues to handle permission and error notifications.

## Install from GitHub

```sh
paseo plugin add github:PengDeng-Cyber/paseo-knock
```

Knock requires Paseo 0.18.2 or newer. It works on macOS, Linux, and Windows daemons.

## Local development

```sh
npm install
npm run typecheck
npm test
paseo plugin install /absolute/path/to/paseo-knock
paseo plugin logs knock
```

Reload the plugin after source changes:

```sh
paseo plugin reload knock
```

## Limitations

- Knock tracks same-host Paseo subagents only. Cross-host and provider-native subagents are not part of its subtree.
- Paseo's 180-second presence and focus rules still apply to plugin notifications.
- The plugin has no settings UI; notification thresholds are fixed.
- It is server-only, makes no outbound network requests, and collects no telemetry.

## License

MIT
