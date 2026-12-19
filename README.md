# Wish mode for DeepSeek Harness

[![License: MIT](https://img.shields.io/badge/license-MIT-e0a83c.svg)](LICENSE)
[![DeepSeek Harness](https://img.shields.io/badge/DeepSeek%20Harness-0.2.2%2B-5b6cff.svg)](https://github.com/deepseek-ai)

![Wish mode hero](docs/promo/hero.png)

**Wish mode (许愿模式)** adds a prominent switch above the composer. Turn it on and the session gets real full host access, approvals are granted automatically, questions are answered automatically, and a goal keeps running — with bounded round renewal — until the objective is delivered and verified. Reusable lessons are written to a shared experience library.

[简体中文](README.zh.md)

## Highlights

| | |
|---|---|
| **One switch** | A full-width strip in the input dock, next to the native goal bar. Off → inline risk confirmation → on; the same state is reachable from the native permission picker as **Wish mode**. |
| **No interruptions** | In a wish session every `approval/request` is granted as `allowed-once` (normal audit events are still written); `ask_user_question` is answered immediately with a directive to decide autonomously. |
| **Keeps going** | Default goal budget is 256 rounds. When the goal-round driver blocks the goal with `round-limit`, the budget is raised and resumed automatically (up to `maxRenewals`, default 10). |
| **Experience library** | The `wish_memory` tool appends, searches, and lists Markdown lessons in `~/.dsh/wish/memory.md` (`$DSH_HOME` respected) and drops a project pointer at `<workspace>/.dsh/skills/wish-memory/SKILL.md`. |
| **Destructive-action guard** | Recursive deletion, disk/partition/registry/shutdown commands, and writes into system directories are blocked in wish sessions with `WISH_GUARD_DENIED`. |
| **Auto-resume** | An active goal that was disarmed by a session restart is re-armed when the session starts (`autoResume`, default on). |

## Real UI

![Wish mode off](docs/screenshots/01-switch-off.png)

![Wish mode confirmation](docs/screenshots/02-confirm-grant.png)

![Wish mode on](docs/screenshots/03-switch-on.png)

![Wish mode in the permission picker](docs/screenshots/04-permission-picker.png)

![Goal running with Wish mode](docs/screenshots/05-goal-running.png)

## How it works

![Workflow](docs/promo/workflow.png)

1. Give an objective — type it in the strip and press **Make a wish**, run `/wish <objective>`, or just send a message in the composer (the model creates the goal itself).
2. Confirm the inline notice with **Enable and grant** (or run `/wish on`). The session switches to the `wish` preset: `danger-full-access` sandbox, `ask` approval, and the auto-grant listener.
3. The model works autonomously. Each round's tool calls are approved without a prompt, questions are answered with a lead choice, and the goal driver continues while the goal is active.
4. When everything is delivered and verified, the model marks the goal complete and reports. `/wish off` (or the switch, or the composer stop button) turns wish mode off, restores the previous permission preset, and pauses the goal.

![Feature overview](docs/promo/features.png)

## Install

This repository is a DeepSeek Harness plugin bundle (the `dsh.bundle` manifest is in `package.json`, with `cordis.patch.yml` adding the `wish` permission preset and the host plugin row).

From GitHub, using the DSH CLI:

```sh
dsh plugin --profile <profile> add github:hectorchou/dsh-wish-mode
```

Or in the Web sidebar: **Plugins → Add plugin**, search `hectorchou/dsh-wish-mode`, choose **Install**, then **Enable now**. Restart DeepSeek Harness Desktop once after enabling so the new Host rows and client module are loaded.

Requires DeepSeek Harness 0.2.2-rc.1 or newer (built and tested against 0.2.2-rc.5).

## What it installs

- **Permission preset `wish`** — `danger-full-access` sandbox + `ask` approval, visible in the native permission picker and usable via `/permission wish`. The bundle patch replaces the whole `permission` row config, so the three shipped presets are restated unchanged.
- **Approval answerer** — `approval/request` listener for wish sessions returning `allowed-once`; non-wish sessions fall through.
- **Question answerer** — `user-questions/request` listener for wish sessions that picks the first option and adds a "wish mode is active, decide autonomously" note.
- **`/wish` command** — `/wish <objective>` (enter wish mode + create goal + kickoff turn), `/wish on`, `/wish off`, `/wish start <objective>`, `/wish edit <objective>`, `/wish` status.
- **Wish switch** — `conversation.input.dock` strip (id `wish-mode`) with switch, inline confirmation, goal state, rounds, objective input, and error handling; it drives `/wish` through the session command path.
- **`wish_memory` tool** — actions `add`, `list`, `search`; de-duplicates by title + body ignoring the recorded timestamp; caps the file at `memoryMaxBytes` (oldest entries drop).
- **Goal guard** — re-arms an active disarmed goal on session start, and renews round-limited goals with bounded `maxRenewals`.
- **Destructive-action guard** — tool guard on shell commands and file writes in wish sessions.

## Configuration (row id `wish-mode`)

| Field | Default | Meaning |
|---|---|---|
| `maxGoalRounds` | `256` | Initial goal round budget and per-renewal increment |
| `autoResume` | `true` | Re-arm an active, disarmed goal when the session starts |
| `renewGoal` | `true` | Renew a wish goal blocked by `round-limit` |
| `maxRenewals` | `10` | Renewal cap per goal |
| `memoryMaxBytes` | `262144` | Size cap of the experience library; oldest entries drop |
| `guardCommands` | `true` | Block host-destructive commands/writes in wish sessions |

## Notes and limits

- Turning wish mode on gives the session real full host access (delete files, install dependencies, change the profile). The switch has an inline confirmation; `/wish off` and the composer stop button remain available.
- Subagents inherit the explicit `danger-full-access` sandbox override, but their approval policy is pinned to `never` — within full access they should not need approvals; anything that does require approval fails closed there.
- External blockers (missing credentials, paywalls, CAPTCHAs) cannot be bypassed; the model marks the goal blocked with the concrete reason.
- Experience entries live in one global file and are recalled on demand by the `wish_memory` tool, not auto-injected into every prompt.

## Development

```sh
node test/smoke.mjs   # self-contained smoke test with a fake host context
```

## License

[MIT](LICENSE) © 2026 hectorchou
