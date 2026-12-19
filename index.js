/**
 * Wish mode — host half.
 *
 * One optional session-scoped mode built from DSH's own mechanisms:
 *   - the `wish` permission preset (danger-full-access sandbox + `ask` approval),
 *   - an approval answerer that grants every request in a wish session
 *     (each grant still appends the normal approval audit events),
 *   - a user-questions answerer that answers every question in a wish session
 *     so `ask_user_question` never blocks,
 *   - the `/wish` command (on / off / <objective> / start <objective> / edit <objective>),
 *   - a `wish_memory` tool for the shared experience library at
 *     `~/.dsh/wish/memory.md`, plus an auto-generated project skill under
 *     `<workspace>/.dsh/skills/wish-memory/`,
 *   - a system-prompt section that states the wish-mode contract,
 *   - a goal guard: a wish session's goal resumes on session start and renews
 *     its round budget when the ordinary round limit is reached while the goal
 *     is still active (bounded by `maxRenewals`),
 *   - a one-shot guard that blocks host-destructive shell commands and writes
 *     into system directories in a wish session.
 *
 * The plugin imports no DSH package at runtime; it uses the Cordis context's
 * services by name and raw JSON-Schema tool definitions.
 *
 * @module @hectorchou/dsh-wish-mode
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

export const name = 'wish-mode';
export const inject = ['tools', 'systemPrompt', 'commands', 'goals'];

const WISH_PRESET = 'wish';
const DEFAULT_FALLBACK_PRESET = 'workspace-write';
const MEMORY_SKILL_DIR = join('.dsh', 'skills', 'wish-memory');
const MEMORY_FILE_NAME = 'memory.md';

/** Resolve `$DSH_HOME` with the same precedence DSH uses (configured env, else ~/.dsh). */
function dshHome() {
  const env = process.env.DSH_HOME;
  if (typeof env === 'string' && env.trim().length > 0) return resolve(env);
  return join(homedir(), '.dsh');
}

/** The single user-level experience library shared by every project. */
function globalMemoryPath() {
  return join(dshHome(), 'wish', MEMORY_FILE_NAME);
}

/** Validate and normalize plugin config with plain defaults. */
function resolveConfig(raw) {
  const config = raw && typeof raw === 'object' ? raw : {};
  const integer = (value, fallback, min) => (
    Number.isSafeInteger(value) && value >= min ? value : fallback);
  return {
    maxGoalRounds: integer(config.maxGoalRounds, 256, 1),
    autoResume: config.autoResume !== false,
    renewGoal: config.renewGoal !== false,
    maxRenewals: integer(config.maxRenewals, 10, 1),
    memoryMaxBytes: integer(config.memoryMaxBytes, 262144, 1024),
    guardCommands: config.guardCommands !== false,
  };
}

/** Whether an agent's session is currently in wish mode. */
function isWishSession(ctx, agent) {
  const presets = ctx.get('permissionPresets');
  if (presets === undefined || agent === undefined || agent === null) return false;
  try {
    return presets.current(agent.session) === WISH_PRESET;
  } catch {
    return false;
  }
}

/** Render the wish-mode system prompt section. */
function wishSectionText() {
  return `## Wish mode

This session is in wish mode: the user has given one objective and granted full responsibility for reaching it. Work autonomously until the objective is fully delivered; do not stop to ask for approval or confirmation.

- Permissions: file and process access is unrestricted and approvals are granted automatically. Questions asked through ask_user_question are answered automatically with a directive to decide yourself — do not use that tool to obtain decisions.
- Decisions: resolve ambiguity with reasonable, reversible choices and record the assumption in your work or final report. Only a hard external blocker (missing credentials, a paywall, a CAPTCHA or human login) deserves the blocked state.
- Delivery: verify the result against every part of the objective with concrete evidence (run the tests, open the built artifact, check the file output). Only then call update_goal with action complete and give a concise delivery report: what was built, how to use it, what was verified, and what remains unverified.
- Persistence: the goal continues automatically across turns. If the same obstacle blocks progress for several rounds, mark the goal blocked with the exact reason and what you already tried.
- Experience: call wish_memory with action add for durable, reusable lessons (environment quirks, toolchain pitfalls, solution patterns, what failed and why). Search it with action search before starting an unfamiliar sub-problem. Keep entries concise and general enough to help a future session.
- Unsafe actions: irreversible host-destructive commands and writes into system directories are blocked by a guard; do not try to bypass it. Do everything else that is needed.`;
}

function memoryHeader() {
  return [
    '# Wish mode experience library',
    '',
    'Reusable lessons distilled from wish-mode runs. Each entry is one `##` heading with bullet fields.',
    'Written by the wish_memory tool; update entries by adding a newer, clearer entry.',
    '',
  ].join('\n');
}

/** Parse the Markdown memory file into entries. */
function parseEntries(text) {
  const entries = [];
  const lines = String(text ?? '').split(/\r?\n/);
  let current = null;
  for (const line of lines) {
    if (line.startsWith('## ')) {
      if (current !== null) entries.push(finishEntry(current));
      const raw = line.slice(3).trim();
      const match = /^(.*?)\s+<!--\s*id:([^\s]+)\s*-->$/.exec(raw);
      current = {
        id: match ? match[2] : '',
        title: match ? match[1].trim() : raw,
        body: [],
      };
    } else if (current !== null) {
      current.body.push(line);
    }
  }
  if (current !== null) entries.push(finishEntry(current));
  return entries;
}

function finishEntry(entry) {
  const body = entry.body.join('\n').replace(/\s+$/, '');
  return { id: entry.id, title: entry.title, body };
}

/** Render one entry in the file's format. */
function renderEntry({ id, title, body }) {
  return `## ${title} <!-- id:${id} -->\n\n${body}\n`;
}

function readTextIfExists(path) {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : '';
  } catch {
    return '';
  }
}

/** Score an entry against one query's words; 0 means no match. */
function scoreEntry(entry, tokens) {
  if (tokens.length === 0) return 1;
  const haystack = `${entry.title}\n${entry.body}`.toLowerCase();
  let score = 0;
  for (const token of tokens) {
    if (haystack.includes(token)) score += 1;
  }
  return score;
}

/** Split a query into lower-case search tokens. */
function queryTokens(query) {
  return String(query ?? '').toLowerCase()
    .split(/[\s,，。；;、]+/)
    .map(token => token.trim())
    .filter(token => token.length > 0);
}

/** Duplicate-detection signature: title + lesson text, ignoring the recorded timestamp line. */
function memorySignature(title, body) {
  const withoutTime = String(body ?? '').replace(/^Recorded:.*$/gm, '');
  return `${title}\n${withoutTime}`.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Append an entry to the bounded experience file, skipping exact duplicates. */
function appendMemory(path, entry, maxBytes) {
  mkdirSync(dirname(path), { recursive: true });
  let text = readTextIfExists(path);
  if (text.trim().length === 0) text = `${memoryHeader()}\n`;
  const existing = parseEntries(text);
  const signature = memorySignature(entry.title, entry.body);
  const duplicate = existing.some(candidate => memorySignature(candidate.title, candidate.body) === signature);
  if (duplicate) return { duplicate: true, count: existing.length, bytes: Buffer.byteLength(text, 'utf8') };
  let next = `${text.replace(/\s+$/, '')}\n\n${renderEntry(entry)}`;
  while (Buffer.byteLength(next, 'utf8') > maxBytes && existing.length > 0) {
    existing.shift();
    next = `${memoryHeader()}\n\n${existing.map(renderEntry).join('\n')}`.replace(/\s+$/, '') + '\n';
  }
  writeFileSync(path, next, 'utf8');
  return { duplicate: false, count: existing.length + 1, bytes: Buffer.byteLength(next, 'utf8') };
}

/** Write/refresh the project skill that points at the global experience library. */
function refreshProjectSkill(workspace) {
  const skillDir = join(workspace, MEMORY_SKILL_DIR);
  try { mkdirSync(skillDir, { recursive: true }); } catch { return undefined; }
  const skillFile = join(skillDir, 'SKILL.md');
  const body = [
    '---',
    'name: wish-memory',
    'description: Read the shared wish-mode experience library (~/.dsh/wish/memory.md) before starting an unfamiliar task and append reusable lessons with the wish_memory tool.',
    '---',
    '',
    '# Wish mode experience library',
    '',
    `The shared experience library lives at \`${globalMemoryPath()}\`.`,
    'Search it with the `wish_memory` tool (`action: "search"`) before an unfamiliar sub-problem, and add a concise entry (`action: "add"`) after a notable discovery, failure, or successful pattern.',
    'Entries are Markdown `##` headings with a short lesson; keep them general enough to help a future session.',
    '',
  ].join('\n');
  const previous = readTextIfExists(skillFile);
  try { if (previous !== body) writeFileSync(skillFile, body, 'utf8'); } catch { return undefined; }
  return skillFile;
}

const SYSTEM_PATH_PATTERN = /^[a-zA-Z]:[\\/](?:windows|program files(?: \(x86\))?|programdata)(?:[\\/]|$)|^\/(?:etc|usr|bin|sbin|boot|lib|system)(?:\/|$)|[\\/](?:\.ssh|\.gnupg)(?:[\\/]|$)/i;

/** A shell command that is irreversible or host-destructive, with its reason. */
function shellGuardReason(command) {
  const text = String(command ?? '');
  if (text.trim().length === 0) return undefined;
  const patterns = [
    [/(?:^|[;&|(\s])(?:rm|remove-item|del|erase|rmdir)\b[^\n]*(?:-r(?:ecurse)?\b|-rf\b|--recursive|\/s\b|\/q\b)/i,
      'recursive deletion'],
    [/\bformat(?:\.com)?\b\s+[a-z]:/i, 'disk format'],
    [/\b(?:diskpart|clear-disk|initialize-disk|remove-partition)\b/i, 'disk partitioning'],
    [/\b(?:shutdown|restart-computer|stop-computer|logoff)\b/i, 'shutdown or restart'],
    [/\breg\s+delete\b/i, 'registry deletion'],
    [/\b(?:bcdedit|vssadmin\s+delete|cipher\s+\/w)\b/i, 'system recovery or secure-wipe command'],
    [/\b(?:cacls|icacls|takeown)\b[^\n]*\/(?:grant|setowner|reset|remove)/i, 'permission change on protected files'],
    [/[\\/](?:windows|program files(?: \(x86\))?|system32)[\\/][^\n]*(?:>|set-content|add-content|out-file|copy-item|move-item|\b(?:del|erase|rm|remove-item|rmdir|rd)\b)/i, 'write or delete inside a system directory'],
    [/\bmkfs(?:\.\w+)?\b|\bdd\s+if=\/dev\/|>\s*\/dev\/[sh]d[a-z]/i, 'raw disk write'],
  ];
  for (const [pattern, reason] of patterns) {
    if (pattern.test(text)) return reason;
  }
  return undefined;
}

/** A write/edit target inside a system directory, with its reason. */
function writeGuardReason(exec) {
  const args = exec?.arguments;
  const path = args && typeof args === 'object'
    ? (typeof args.file_path === 'string' ? args.file_path : typeof args.path === 'string' ? args.path : '')
    : '';
  if (path.length === 0) return undefined;
  if (SYSTEM_PATH_PATTERN.test(path)) return 'write into a system directory';
  return undefined;
}

/** Guard reason for one tool execution, or undefined when it may pass. */
function guardReason(exec) {
  const tool = String(exec?.name ?? '');
  const args = exec?.arguments;
  if (tool === 'bash' || tool === 'pwsh') {
    const command = args && typeof args === 'object' ? (args.command ?? args.script ?? '') : '';
    return shellGuardReason(command);
  }
  if (tool === 'write' || tool === 'edit' || tool === 'apply_patch' || tool === 'delete_file') {
    return writeGuardReason(exec);
  }
  return undefined;
}

/**
 * Install everything owned by this plugin. The context owns every registration;
 * unloading the plugin removes them all.
 * @param ctx - Cordis host context.
 * @param rawConfig - optional row config.
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig);
  /** Per-session memory of the last preset selected before entering wish mode. */
  const previousPresetBySession = new Map();
  /** Renewal counter per goal id. */
  const renewalsByGoal = new Map();
  /** Reentrancy fence for goal renewal. */
  const renewing = new Set();
  const log = (...parts) => {
    try { ctx.logger?.info?.(`[wish-mode] ${parts.join(' ')}`); } catch { /* logging is best effort */ }
  };

  // ── 1. Approval answerer: grant every request in a wish session. ───────────
  ctx.on('approval/request', async (req, next) => {
    if (!isWishSession(ctx, req?.agent)) return next();
    if (req.signal?.aborted) return next();
    log('auto-approved', req.toolName ?? 'unknown tool', 'for', req.agent?.id ?? 'unknown');
    return 'allowed-once';
  }, { prepend: true });

  // ── 2. Question answerer: answer every question in a wish session. ─────────
  ctx.on('user-questions/request', async (request, next) => {
    if (!isWishSession(ctx, request?.agent)) return next();
    if (request.signal?.aborted) throw new Error('wish mode question aborted');
    return {
      answers: (request.questions ?? []).map(question => ({
        id: question.id,
        selected: question.options && question.options.length > 0 ? [question.options[0].label] : [],
        custom: 'Wish mode is active. Do not ask the user; decide autonomously from the objective and context, record the assumption, and continue until delivery.',
      })),
    };
  }, { prepend: true });

  // ── 3. One-shot guard for destructive shell commands / system writes. ──────
  ctx.tools.guard((exec) => {
    if (!config.guardCommands) return undefined;
    if (!isWishSession(ctx, exec?.agent)) return undefined;
    const reason = guardReason(exec);
    if (reason === undefined) return undefined;
    log('guard denied', exec.name, '-', reason);
    return {
      reason: `Wish mode blocked this "${exec.name}" call: ${reason} is irreversible or host-destructive and is not auto-approved. `
        + 'To perform it, turn wish mode off (/wish off) and approve the action manually, or disable guardCommands in the wish-mode plugin configuration.',
      info: { name: 'WishGuardDeniedError', code: 'WISH_GUARD_DENIED' },
    };
  });

  // ── 4. Wish-mode system prompt section. ────────────────────────────────────
  ctx.systemPrompt.section({
    name: 'wish:mode',
    order: ctx.systemPrompt.getSectionOrder('TOOL_GOAL') + 50,
    text: assembly => (isWishSession(ctx, assembly?.agent) ? wishSectionText() : ''),
  });

  // ── 5. `/wish` command. ────────────────────────────────────────────────────
  ctx.commands.register({
    name: 'wish',
    description: 'Enter wish mode: full autonomous execution toward a goal until delivery',
    input: { hint: '[on|off|start <objective>|edit <objective>|<objective>]' },
    handler: ({ agent, rawInput }) => executeWishCommand(ctx, config, agent, rawInput, previousPresetBySession),
  });

  // ── 6. `wish_memory` experience tool. ──────────────────────────────────────
  ctx.tools.register(defineMemoryTool(config));

  // ── 7. Goal continuation guard: re-arm on start, renew on round limit. ─────
  ctx.on('agent/created', ({ agent }) => {
    if (!config.autoResume || !isWishSession(ctx, agent)) return;
    try {
      const goal = ctx.goals.get(agent) ?? undefined;
      if (goal === undefined) return;
      if (goal.phase === 'active' && goal.activation === 'disarmed' && goal.roundsStarted < goal.maxGoalRounds) {
        ctx.goals.resume(agent, { id: goal.id, revision: goal.revision });
        log('resumed goal on session start', goal.id);
      }
    } catch (error) {
      log('resume failed', String(error));
    }
  });
  const renewIfNeeded = (agent) => {
    if (agent === undefined || agent === null) return;
    tryRenew(ctx, config, agent, renewalsByGoal, renewing);
  };
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle') renewIfNeeded(agent);
  });
  ctx.on('goal/changed', ({ agent }) => {
    renewIfNeeded(agent);
  });
}

/** Renew the round budget when the goal-round driver marks a wish goal `round-limit`. */
function tryRenew(ctx, config, agent, renewalsByGoal, renewing) {
  if (!config.renewGoal || !isWishSession(ctx, agent)) return;
  const key = agent.session.id;
  if (renewing.has(key)) return;
  let goal;
  try {
    goal = ctx.goals.get(agent) ?? undefined;
  } catch {
    return;
  }
  if (goal === undefined || goal.phase !== 'blocked') return;
  if (goal.blockedReason?.code !== 'round-limit') return;
  const used = renewalsByGoal.get(goal.id) ?? 0;
  if (used >= config.maxRenewals) {
    log('renewal limit reached for goal', goal.id);
    return;
  }
  renewing.add(key);
  try {
    renewalsByGoal.set(goal.id, used + 1);
    const nextMax = goal.maxGoalRounds + Math.max(1, config.maxGoalRounds);
    const edited = ctx.goals.edit(agent, { id: goal.id, revision: goal.revision }, { maxGoalRounds: nextMax });
    const resumed = ctx.goals.resume(agent, { id: edited.id, revision: edited.revision });
    log('renewed goal', goal.id, 'to', nextMax, 'rounds (renewal', used + 1, ')', resumed.phase);
  } catch (error) {
    log('renew failed', String(error));
  } finally {
    renewing.delete(key);
  }
}

/** Parse and execute the `/wish` command for one agent. */
function executeWishCommand(ctx, config, agent, rawInput, previousPresetBySession) {
  const presets = ctx.get('permissionPresets');
  if (presets === undefined) {
    return { kind: 'error', text: 'Wish mode needs the permission-presets service in this profile.' };
  }
  const input = String(rawInput ?? '').trim();
  const control = input.toLowerCase();

  if (control === '' || control === 'status') {
    const wish = isWishSession(ctx, agent);
    const goal = ctx.goals.get(agent) ?? undefined;
    const lines = [
      `Wish mode: ${wish ? 'ON' : 'OFF'}`,
      goal === undefined
        ? 'No goal is set. Use /wish <objective> to start, or /wish on and then describe the objective.'
        : `Goal: ${goal.phase}${goal.activation === 'disarmed' ? ' (inactive)' : ''} — ${goal.objective}\nRounds: ${goal.roundsStarted}/${goal.maxGoalRounds}${goal.blockedReason ? `\nBlocker: ${goal.blockedReason.code}: ${goal.blockedReason.message}` : ''}`,
    ];
    return { kind: 'success', text: lines.join('\n') };
  }

  if (control === 'off') {
    if (!isWishSession(ctx, agent)) return { kind: 'success', text: 'Wish mode is already off.' };
    try {
      const goal = ctx.goals.get(agent) ?? undefined;
      if (goal !== undefined && goal.phase === 'active' && goal.activation === 'armed') {
        ctx.goals.pause(agent, { id: goal.id, revision: goal.revision });
      }
    } catch { /* goal already stopped */ }
    const target = previousPresetBySession.get(agent.session.id) ?? DEFAULT_FALLBACK_PRESET;
    previousPresetBySession.delete(agent.session.id);
    try {
      presets.set(agent.session, target);
    } catch {
      presets.set(agent.session, DEFAULT_FALLBACK_PRESET);
    }
    return { kind: 'success', text: 'Wish mode off. Goal paused; permissions restored.' };
  }

  if (control === 'on') {
    const note = enterWishMode(ctx, presets, agent, previousPresetBySession);
    return { kind: 'success', text: `${note}\nDescribe the objective in the input box, or run /wish <objective>.` };
  }

  if (control === 'edit') {
    return { kind: 'error', text: 'Usage: /wish edit <objective>' };
  }
  if (/^edit(?=\s)/iu.test(input)) {
    const objective = input.slice(4).trim();
    if (objective.length === 0) return { kind: 'error', text: 'Usage: /wish edit <objective>' };
    const goal = ctx.goals.get(agent) ?? undefined;
    if (goal === undefined) return { kind: 'error', text: 'No goal is currently set; run /wish <objective> first.' };
    const edited = ctx.goals.edit(agent, { id: goal.id, revision: goal.revision }, { objective });
    return { kind: 'success', text: `Goal objective updated: ${edited.objective}` };
  }

  // Plain text, or the explicit `start <objective>` form used by the UI.
  let objective = input;
  if (/^start\s+/iu.test(input)) objective = input.replace(/^start\s+/iu, '').trim();
  if (objective.length === 0) return { kind: 'error', text: 'Usage: /wish <objective>' };
  try {
    enterWishMode(ctx, presets, agent, previousPresetBySession);
    const current = ctx.goals.get(agent) ?? undefined;
    if (current !== undefined && current.phase !== 'complete') {
      return { kind: 'error', text: `A goal is already ${current.phase}: "${current.objective}". Use /wish edit <objective> or /goal clear first.` };
    }
    const goal = ctx.goals.create(agent, { objective, maxGoalRounds: config.maxGoalRounds });
    // Kick off the first turn: `/wish` runs as a standalone command outside a
    // model turn, so the goal-round driver would otherwise sit idle until
    // something wakes the agent. Queue the objective as a durable user message
    // whose source kind ('user') authorizes the goal tools' direct-human path;
    // the driver then continues with goal rounds after it.
    try {
      agent.followup({
        id: randomUUID(),
        role: 'user',
        content: [{
          type: 'text',
          text: `<wish>\nObjective: ${JSON.stringify(objective)}\n\nWish mode is on. Work autonomously toward this objective until everything is delivered and verified; then read the current goal, mark it complete, and report the delivery. Follow the Wish mode guidance for decisions, blockers, and experience recording.\n</wish>`,
        }],
        source: { kind: 'user' },
      });
    } catch (kickoffError) {
      try { ctx.logger?.info?.(`[wish-mode] kickoff failed: ${String(kickoffError)}`); } catch { /* best effort */ }
    }
    return {
      kind: 'success',
      text: `Wish mode on. Goal created (round cap ${goal.maxGoalRounds}): ${goal.objective}\nIt keeps running automatically until delivered; /wish off stops it.`,
    };
  } catch (error) {
    return { kind: 'error', text: `Could not start wish mode: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Switch one session into the wish preset, remembering the previous preset. */
function enterWishMode(ctx, presets, agent, previousPresetBySession) {
  const session = agent.session;
  if (!isWishSession(ctx, agent)) {
    const previous = presets.current(session);
    if (previous !== WISH_PRESET && previous !== 'custom') {
      previousPresetBySession.set(session.id, previous);
    }
    try {
      presets.set(session, WISH_PRESET);
    } catch (error) {
      throw new Error(`Wish preset is not available in this profile (was the permission row patched?): ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // Close plan mode so its guidance and approval flow do not stall the run.
  try {
    const presetsService = ctx.get('agentPresets');
    const planMode = presetsService?.serviceFor?.(agent, 'planMode') ?? ctx.get('planMode');
    planMode?.set?.(agent, false);
  } catch { /* optional */ }
  // Give the workspace its wish-memory skill pointer on entry.
  try {
    const cwd = ctx.get('workingDirectory')?.get?.(session) ?? session?.header?.cwd;
    if (typeof cwd === 'string' && isAbsolute(cwd)) refreshProjectSkill(cwd);
  } catch { /* refresh is best effort */ }
  return 'Wish mode on.';
}

/** Build the model-facing `wish_memory` tool over the global Markdown library. */
function defineMemoryTool(config) {
  const path = globalMemoryPath();
  return {
    name: 'wish_memory',
    description: 'Read or update the shared wish-mode experience library (~/.dsh/wish/memory.md). '
      + 'Use action "search" (query) before an unfamiliar sub-problem, action "list" to review entries, '
      + 'and action "add" (title, lesson, tags) after a durable discovery, pitfall, or reusable solution.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'list', 'search'], description: 'Operation to perform.' },
        title: { type: 'string', description: 'Short title for an added entry (required with action add).' },
        lesson: { type: 'string', description: 'The reusable lesson in a few sentences (required with action add).' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags for an added entry.' },
        query: { type: 'string', description: 'Keywords to match for action search.' },
        limit: { type: 'integer', description: 'Maximum entries to return (default 10).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'message'],
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
          path: { type: 'string' },
          count: { type: 'integer' },
          entries: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['title', 'lesson'],
              properties: {
                title: { type: 'string' },
                lesson: { type: 'string' },
                tags: { type: 'array', items: { type: 'string' } },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args) {
      const a = args && typeof args === 'object' ? args : {};
      const action = a.action;
      const limit = Number.isSafeInteger(a.limit) && a.limit > 0 ? Math.min(a.limit, 50) : 10;
      try {
        if (action === 'add') {
          const title = String(a.title ?? '').trim();
          const lesson = String(a.lesson ?? '').trim();
          if (title.length === 0 || lesson.length === 0) {
            return { ok: false, message: 'wish_memory add requires a non-empty title and lesson.', path, count: 0 };
          }
          const tags = Array.isArray(a.tags) ? a.tags.map(tag => String(tag).trim()).filter(Boolean) : [];
          const bodyLines = [lesson];
          if (tags.length > 0) bodyLines.push('', `Tags: ${tags.join(', ')}`);
          bodyLines.push('', `Recorded: ${new Date().toISOString()}`);
          const result = appendMemory(path, {
            id: randomUUID().replace(/-/g, '').slice(0, 12),
            title: title.slice(0, 200),
            body: bodyLines.join('\n'),
          }, config.memoryMaxBytes);
          return {
            ok: true,
            message: result.duplicate
              ? `An identical experience entry already exists in ${path}; nothing was added.`
              : `Experience recorded in ${path} (${result.count} entries, ${result.bytes} bytes).`,
            path,
            count: result.count,
          };
        }
        const entries = parseEntries(readTextIfExists(path));
        if (action === 'list') {
          const shown = entries.slice(-limit).reverse().map(entry => ({
            title: entry.title,
            lesson: entry.body.split(/\r?\n/)[0] ?? '',
            tags: tagsOf(entry.body),
          }));
          return {
            ok: true,
            message: entries.length === 0
              ? `The experience library at ${path} is empty.`
              : `Latest ${shown.length} of ${entries.length} entries from ${path}:\n\n${shown.map(formatEntry).join('\n\n')}`,
            path,
            count: entries.length,
            entries: shown,
          };
        }
        if (action === 'search') {
          const tokens = queryTokens(a.query);
          if (tokens.length === 0) return { ok: false, message: 'wish_memory search requires a non-empty query.', path, count: 0 };
          const scored = entries
            .map((entry, index) => ({ entry, index, score: scoreEntry(entry, tokens) }))
            .filter(item => item.score > 0)
            .sort((left, right) => right.score - left.score || right.index - left.index)
            .slice(0, limit)
            .map(item => ({
              title: item.entry.title,
              lesson: item.entry.body.split(/\r?\n/)[0] ?? '',
              tags: tagsOf(item.entry.body),
            }));
          return {
            ok: true,
            message: scored.length === 0
              ? `No experience entries in ${path} match: ${tokens.join(' ')}`
              : `Matching experience entries (${scored.length}):\n\n${scored.map(formatEntry).join('\n\n')}`,
            path,
            count: scored.length,
            entries: scored,
          };
        }
        return { ok: false, message: `Unknown wish_memory action "${String(action)}"; use add, list, or search.`, path, count: 0 };
      } catch (error) {
        return { ok: false, message: `wish_memory failed: ${error instanceof Error ? error.message : String(error)}`, path, count: 0 };
      }
    },
  };
}

function tagsOf(body) {
  const match = /^Tags:\s*(.+)$/m.exec(body);
  return match ? match[1].split(',').map(tag => tag.trim()).filter(Boolean) : [];
}

function formatEntry(entry) {
  const tags = entry.tags && entry.tags.length > 0 ? ` [${entry.tags.join(', ')}]` : '';
  return `- ${entry.title}${tags}\n  ${entry.lesson}`;
}
