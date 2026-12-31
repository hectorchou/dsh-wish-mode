# Wish mode for DeepSeek Harness

[![License: MIT](https://img.shields.io/badge/license-MIT-e0a83c.svg)](LICENSE)
[![DeepSeek Harness](https://img.shields.io/badge/DeepSeek%20Harness-0.2.2%2B-5b6cff.svg)](https://github.com/deepseek-ai)

![Wish mode hero](docs/promo/hero.png)

**Wish mode (许愿模式)** adds a prominent switch above the composer, with two authorization shapes:

- **Goal-scoped wish contract (`/wish <objective>` or the composer wish input)** — bounded autonomy: three-tier authorization (green / yellow / red), automatic file checkpoints with undo, wall-clock / token / no-progress fuses, and automatic return to the previous permission preset when the goal completes.
- **Session-scoped wish (`/wish on` or the switch)** — uninterrupted full host access kept on until `/wish off` (ideal for recurring scheduled tasks).

Reusable lessons are written to a shared experience library (`wish_memory`).

[简体中文](README.zh.md)

## Highlights

| | |
|---|---|
| **Goal vs session scope** | `/wish <objective>` creates a bounded contract that auto-downgrades on goal completion; `/wish on` keeps Wish mode on for scheduled automation. |
| **Three tiers** | Green (reads, tests, workspace writes) runs automatically. Yellow external side effects (mail, Telegram, GitHub writes, git push, paid media generation, schedules, plugin management, writes outside workspace) run automatically only when covered by the contract; otherwise they trigger ONE native approval prompt. Red (recursive deletion, system directories, credential/key files, contract `denyPaths`) is hard-denied. |
| **File rollback** | Pre-write snapshots cover `write`/`edit`/`apply_patch`/`str_replace_editor` and simple shell redirections; `/wish rollback` (or the **Undo edits** button) restores prior file contents and removes files created during the wish. |
| **Budget fuses** | Goal contracts default to 90 minutes, 40M tokens, and 6 consecutive unproductive goal rounds (productive mutations reset the counter). |
| **Contract tools & commands** | `wish_contract` tool for the model; `/wish contract`, `/wish allow <category>`, `/wish deny <path>`, `/wish rollback` for the user. |
| **Kept from v0.1** | `wish_memory` experience library, `autoResume`, bounded round renewal (`maxRenewals`), and destructive-command guard. |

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
| `goalYellowPolicy` | `contract-then-ask` | Yellow policy for goal contracts: `contract-then-ask` / `auto` / `deny` |
| `sessionYellowPolicy` | `auto` | Yellow policy for session-scoped wish (legacy uninterrupted behavior) |
| `autoDowngradeOnComplete` | `true` | Restore previous permission preset when a goal-scoped contract completes |
| `goalMaxMinutes` / `goalMaxTokens` / `goalMaxIdleRounds` | `90` / `40000000` / `6` | Goal contract fuses (`0` disables a given fuse) |
| `sessionMaxMinutes` / `sessionMaxTokens` / `sessionMaxIdleRounds` | `0` | Session-scoped fuse defaults (`0` = unlimited/off) |

## Notes and limits

- Turning wish mode on gives the session real full host access (delete files, install dependencies, change the profile). The switch has an inline confirmation; `/wish off` and the composer stop button remain available.
- Subagents inherit the explicit `danger-full-access` sandbox override, but their approval policy is pinned to `never` — within full access they should not need approvals; anything that does require approval fails closed there.
- External blockers (missing credentials, paywalls, CAPTCHAs) cannot be bypassed; the model marks the goal blocked with the concrete reason.
- Experience entries live in one global file and are recalled on demand by the `wish_memory` tool, not auto-injected into every prompt.

## Development

```sh
npm test   # smoke.mjs (backwards compatibility) + contract.test.mjs (Direction 1 boundaries)
```

## License

[MIT](LICENSE) © 2026 hectorchou
