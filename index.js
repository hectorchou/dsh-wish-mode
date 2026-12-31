/**
 * Wish mode — host half.
 *
 * Direction 1 adds a bounded "wish contract" layer on top of the original wish
 * mode:
 *   - Two scopes:
 *       * session (`/wish on`): uninterrupted session-wide wish mode (legacy
 *         defaults), stays in wish until `/wish off`.
 *       * goal (`/wish <objective>` or `/wish start <objective>`): bound to one
 *         goal, three-tier authorization (green / yellow / red), file
 *         checkpoints, budgets and no-progress fuse, and automatic return to
 *         the previous permission preset once the bound goal completes.
 *   - Three-tier policy in `tools/pre-execute` plus a monotonic backstop in
 *     `ctx.tools.guard`; out-of-contract yellow side effects trigger DSH's
 *     normal human approval once instead of being silently auto-approved.
 *   - Pre-write file snapshots + `/wish rollback` ("撤回这次许愿").
 *
 * Original pillars kept: the `wish` permission preset, automatic approvals for
 * contract-allowed actions, automatic answers for user questions, `/wish`
 * command family, `wish_memory` experience library, goal auto-resume and
 * bounded round renewal.
 *
 * The plugin imports no DSH package at runtime; it uses the Cordis context's
 * services by name and raw JSON-Schema tool definitions.
 *
 * @module @hectorchou/dsh-wish-mode
 */

import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import {
  WISH_RED_CODE,
  WISH_YELLOW_ASK_PREFIX,
  classifyToolCall,
  createContract,
  isCategoryAllowed,
  shellGuardReason,
  writeGuardReason,
} from './policy.js';

export const name = 'wish-mode';
export const inject = ['tools', 'systemPrompt', 'commands', 'goals'];

const WISH_PRESET = 'wish';
const DEFAULT_FALLBACK_PRESET = 'workspace-write';
const MEMORY_SKILL_DIR = join('.dsh', 'skills', 'wish-memory');
const MEMORY_FILE_NAME = 'memory.md';
const YELLOW_POLICIES = new Set(['contract-then-ask', 'auto', 'deny']);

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

function contractsFilePath() {
  return join(dshHome(), 'wish', 'contracts.json');
}

function checkpointsRoot(sessionId) {
  const safe = String(sessionId).replace(/[^a-zA-Z0-9_-]/g, '_');
  return join(dshHome(), 'wish', 'checkpoints', safe);
}

function policyEnum(value, fallback) {
  return typeof value === 'string' && YELLOW_POLICIES.has(value) ? value : fallback;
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
    // Direction 1 knobs
    goalYellowPolicy: policyEnum(config.goalYellowPolicy, 'contract-then-ask'),
    sessionYellowPolicy: policyEnum(config.sessionYellowPolicy, 'auto'),
    autoDowngradeOnComplete: config.autoDowngradeOnComplete !== false,
    goalMaxMinutes: integer(config.goalMaxMinutes, 90, 0),
    goalMaxTokens: integer(config.goalMaxTokens, 40_000_000, 0),
    goalMaxIdleRounds: integer(config.goalMaxIdleRounds, 6, 0),
    sessionMaxMinutes: integer(config.sessionMaxMinutes, 0, 0),
    sessionMaxTokens: integer(config.sessionMaxTokens, 0, 0),
    sessionMaxIdleRounds: integer(config.sessionMaxIdleRounds, 0, 0),
    checkpointMaxFileBytes: integer(config.checkpointMaxFileBytes, 2 * 1024 * 1024, 1024),
    checkpointMaxTotalBytes: integer(config.checkpointMaxTotalBytes, 50 * 1024 * 1024, 65536),
    fuseCheckIntervalMs: integer(config.fuseCheckIntervalMs, 15000, 1000),
  };
}

/** Whether an agent's session is currently in wish mode. */
function isWishSession(ctx, agent) {
  const presets = ctx.get('permissionPresets');
  if (presets === undefined || agent === undefined || agent === null || agent.session === undefined) return false;
  try {
    return presets.current(agent.session) === WISH_PRESET;
  } catch {
    return false;
  }
}

function workspaceRootOf(ctx, agent) {
  try {
    const cwd = ctx.get('workingDirectory')?.get?.(agent.session);
    if (typeof cwd === 'string' && isAbsolute(cwd)) return cwd;
  } catch { /* optional */ }
  const headerCwd = agent?.session?.header?.cwd ?? agent?.session?.cwd;
  if (typeof headerCwd === 'string' && isAbsolute(headerCwd)) return headerCwd;
  return process.cwd();
}

function formatDuration(ms) {
  const totalMin = Math.max(0, Math.round(ms / 60000));
  if (totalMin < 60) return `${totalMin} 分钟`;
  return `${(totalMin / 60).toFixed(1)} 小时`;
}

function formatTokens(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(n);
}

function formatContractText(contract, goal) {
  if (!contract) return '当前会话没有愿望合同记录（仅处于权限预设状态）。';
  const b = contract.boundaries || {};
  const m = contract.metrics || {};
  const lines = [
    `愿望合同 · ${contract.scope === 'goal' ? '单目标合同' : '会话合同'} · 状态 ${contract.status}${contract.pauseReason ? `（${contract.pauseReason}）` : ''}`,
    `目标: ${contract.objective || (goal && goal.objective) || '(未填写目标文本)'}`,
    `权限: 黄色外部副作用策略 = ${contract.yellowPolicy}${contract.yellowPolicy === 'contract-then-ask' ? '（合同内自动，合同外暂停问用户一次）' : contract.yellowPolicy === 'auto' ? '（自动放行）' : '（拒绝未授权项）'}`,
    `自动降权: ${contract.autoDowngrade ? `目标完成后恢复原权限（${contract.previousPreset}）` : '目标完成后保持 Wish mode'}`,
    `预授权类别: ${contract.allowedCategories.length > 0 ? contract.allowedCategories.join(', ') : '(无 — 黄色外部副作用每次询问)'}`,
    `交付定义: ${contract.deliverables.length > 0 ? contract.deliverables.join('；') : '(模型可用 wish_contract update 补充)'}`,
  ];
  if (contract.assumptions.length > 0) {
    lines.push(`关键假设: ${contract.assumptions.join('；')}`);
  }
  if (b.denyPaths && b.denyPaths.length > 0) lines.push(`禁触路径: ${b.denyPaths.join(', ')}`);
  const limits = [];
  limits.push(b.maxMinutes > 0 ? `时间上限 ${b.maxMinutes} 分钟` : '时间不限');
  limits.push(b.maxTokens > 0 ? `Token 预算 ${formatTokens(b.maxTokens)}` : 'Token 不限');
  limits.push(b.maxIdleRounds > 0 ? `连续无进展 ${b.maxIdleRounds} 轮熔断` : '无进展熔断关');
  lines.push(`保险丝: ${limits.join(' · ')}`);
  lines.push(`已用: 运行 ${formatDuration(Date.now() - contract.startedAt)} · Token ${formatTokens(m.tokensUsed || 0)} · 工具调用 ${m.toolCalls || 0} · 红拦 ${m.redBlocked || 0} · 黄放行 ${m.yellowAutoAllowed || 0} · 黄询问 ${m.yellowAsked || 0} · 连续无进展 ${m.idleRounds || 0} 轮`);
  lines.push(`文件检查点: 已备份/记录 ${(contract.journal || []).filter(e => !e.rolledBack).length} 个文件（/wish rollback 撤回文件改动）`);
  if (contract.notes) lines.push(`备注: ${contract.notes}`);
  lines.push('调整: /wish allow <类别或工具名> · /wish deny <路径> · /wish rollback');
  return lines.join('\n');
}

function isMutatingMeta(meta) {
  if (!meta) return false;
  return meta.mutating === true;
}

/** Whether a tool call is likely to change state (for no-progress fuse). */
function looksMutating(name, cls, args) {
  if (Array.isArray(cls.writePaths) && cls.writePaths.length > 0) return true;
  if (['write', 'edit', 'apply_patch', 'str_replace_editor', 'delete_file'].includes(name)) return true;
  if (name === 'bash' || name === 'pwsh') {
    const cmd = String(args?.command ?? args?.script ?? '');
    return /\b(?:npm\s+(?:test|run|install|build)|pnpm\s+(?:test|run|install|build)|node\s|python3?\s|pytest|make\b|touch\b|mkdir\b|cp\s|mv\s|sed\s+-i|git\s+(?:add|commit|checkout|switch|restore|apply)|chmod\b)/i.test(cmd);
  }
  return false;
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

/**
 * Install everything owned by this plugin. The context owns every registration;
 * unloading the plugin removes them all.
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig);
  /** Per-session memory of the last preset selected before entering wish mode. */
  const previousPresetBySession = new Map();
  /** Live wish contracts by session id. */
  const contractsBySession = new Map();
  /** Contracts with metric changes not yet flushed to disk. */
  const dirtyContracts = new Set();
  /** Live agents by session id (for fuse checks). */
  const agentBySessionId = new Map();
  /** Recent tool call classification by callId (for approval correlation). */
  const callMetaByCallId = new Map();
  /** Reentrancy fence for goal renewal. */
  const renewing = new Set();
  const tripping = new Set();
  const log = (...parts) => {
    try { ctx.logger?.info?.(`[wish-mode] ${parts.join(' ')}`); } catch { /* logging is best effort */ }
  };
  const warn = (...parts) => {
    try { ctx.logger?.warn?.(`[wish-mode] ${parts.join(' ')}`); } catch { /* logging is best effort */ }
  };

  function persistContract(contract) {
    try {
      const file = contractsFilePath();
      mkdirSync(dirname(file), { recursive: true });
      let all = {};
      if (existsSync(file)) {
        try { all = JSON.parse(readFileSync(file, 'utf8')) || {}; } catch { all = {}; }
      }
      all[contract.sessionId] = contract;
      const tmp = `${file}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(all, null, 2), 'utf8');
      renameSync(tmp, file);
      dirtyContracts.delete(contract.sessionId);
    } catch (error) {
      warn('failed to persist contract', String(error));
    }
  }

  function markDirty(contract) {
    if (contract && contract.sessionId) dirtyContracts.add(contract.sessionId);
  }

  function flushDirty() {
    for (const id of [...dirtyContracts]) {
      const c = contractsBySession.get(id);
      if (c) persistContract(c);
      else dirtyContracts.delete(id);
    }
  }

  function loadPersistedContracts() {
    try {
      const file = contractsFilePath();
      if (!existsSync(file)) return;
      const parsed = JSON.parse(readFileSync(file, 'utf8')) || {};
      for (const [id, c] of Object.entries(parsed)) {
        if (c && typeof c === 'object' && c.sessionId) contractsBySession.set(id, c);
      }
    } catch { /* ignore corrupt cache */ }
  }
  loadPersistedContracts();

  function getContract(sessionId) {
    return contractsBySession.get(sessionId);
  }

  function saveNewContract(contract) {
    contractsBySession.set(contract.sessionId, contract);
    persistContract(contract);
    dirtyContracts.delete(contract.sessionId);
    return contract;
  }



  function ensureOrCreateSessionContract(ctx, agent, objectiveText) {
    const sessionId = agent?.session?.id;
    if (!sessionId) return undefined;
    const existing = contractsBySession.get(sessionId);
    if (existing && existing.status === 'active' && existing.scope === 'session') return existing;
    const c = createContract({
      sessionId,
      objective: objectiveText || '会话级许愿模式（未绑定单一目标）',
      scope: 'session',
      goalId: null,
      previousPreset: previousPresetBySession.get(sessionId) || DEFAULT_FALLBACK_PRESET,
      config,
    });
    return saveNewContract(c);
  }

  /** Snapshot files before they are overwritten so `/wish rollback` can restore them. */
  function snapshotBeforeWrite(contract, paths) {
    if (!contract || !Array.isArray(paths) || paths.length === 0 || contract.status !== 'active') return;
    const known = new Set((contract.journal || []).filter(e => !e.rolledBack).map(e => e.path));
    let changed = false;
    for (const p of paths) {
      if (!p || known.has(p)) continue;
      const dir = join(checkpointsRoot(contract.sessionId), 'files');
      try {
        mkdirSync(dir, { recursive: true });
        if (!existsSync(p)) {
          contract.journal.push({ path: p, existed: false, backupPath: null, size: 0, at: Date.now() });
          known.add(p);
          changed = true;
          continue;
        }
        const st = lstatSync(p);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (st.size > config.checkpointMaxFileBytes) continue;
        if ((contract.checkpointBytes || 0) + st.size > config.checkpointMaxTotalBytes) continue;
        const backupPath = join(dir, `${contract.journal.length}-${String(known.size)}-${basename(p)}`);
        copyFileSync(p, backupPath);
        contract.journal.push({ path: p, existed: true, backupPath, size: st.size, at: Date.now() });
        contract.checkpointBytes = (contract.checkpointBytes || 0) + st.size;
        known.add(p);
        changed = true;
      } catch (error) {
        warn('snapshot skipped for', p, String(error));
      }
    }
    if (changed) {
      contract.updatedAt = Date.now();
      persistContract(contract);
    }
  }

  function rollbackContract(contract) {
    if (!contract) return { ok: false, message: '当前没有可撤回的许愿合同。' };
    const pending = (contract.journal || []).filter(e => !e.rolledBack);
    if (pending.length === 0) return { ok: true, message: '没有需要撤回的文件改动记录（检查点为空或已撤回）。' };
    let restored = 0;
    let removed = 0;
    const failures = [];
    for (const entry of [...pending].reverse()) {
      try {
        if (entry.existed) {
          if (entry.backupPath && existsSync(entry.backupPath)) {
            mkdirSync(dirname(entry.path), { recursive: true });
            copyFileSync(entry.backupPath, entry.path);
            restored += 1;
            entry.rolledBack = true;
          } else {
            failures.push(`${entry.path}（备份缺失）`);
          }
        } else if (existsSync(entry.path)) {
          const st = lstatSync(entry.path);
          if (st.isFile() || st.isSymbolicLink()) {
            unlinkSync(entry.path);
            removed += 1;
            entry.rolledBack = true;
          } else {
            failures.push(`${entry.path}（非普通文件，跳过删除）`);
          }
        } else {
          entry.rolledBack = true;
        }
      } catch (error) {
        failures.push(`${entry.path}（${String(error?.message || error)}）`);
      }
    }
    contract.updatedAt = Date.now();
    persistContract(contract);
    const lines = [`愿望回滚完成：恢复了 ${restored} 个原文件，删除了 ${removed} 个许愿期间新建的文件。`];
    if (failures.length > 0) lines.push(`未处理项（${failures.length}）：\n- ${failures.join('\n- ')}`);
    lines.push('提示：回滚只覆盖通过 write/edit/apply_patch/str_replace_editor 以及部分 shell 重定向记录的文件；外部系统副作用不会回滚。');
    return { ok: failures.length === 0, message: lines.join('\n') };
  }

  /** Restore previous permission preset for a goal-scoped contract. */
  function restorePreviousPreset(agent, contract, reasonLabel) {
    if (!agent || !contract) return false;
    const presets = ctx.get('permissionPresets');
    if (!presets) return false;
    const target = contract.previousPreset && contract.previousPreset !== WISH_PRESET ? contract.previousPreset : (previousPresetBySession.get(agent.session.id) || DEFAULT_FALLBACK_PRESET);
    try {
      presets.set(agent.session, target);
      log(`auto-downgraded wish session ${agent.session.id} to ${target} (${reasonLabel})`);
      return true;
    } catch (error) {
      warn('auto-downgrade failed', String(error));
      return false;
    }
  }

  function findGoal(agent) {
    try { return ctx.goals.get(agent) ?? undefined; } catch { return undefined; }
  }

  // ── 1. Three-tier policy in tools/pre-execute. ─────────────────────────────
  ctx.on('tools/pre-execute', async (exec, next) => {
    // Prune stale call metadata so the map stays bounded.
    if (callMetaByCallId.size > 1000) {
      const cutoff = Date.now() - 10 * 60_000;
      for (const [id, m] of callMetaByCallId) if (m.ts < cutoff) callMetaByCallId.delete(id);
    }
    if (!exec?.agent || !isWishSession(ctx, exec.agent)) return next();

    const sessionId = exec.agent.session?.id;
    if (sessionId) agentBySessionId.set(sessionId, exec.agent);
    let contract = sessionId ? contractsBySession.get(sessionId) : undefined;
    if (!contract) {
      contract = ensureOrCreateSessionContract(ctx, exec.agent);
    }
    if (!contract || contract.status !== 'active') return next();

    const workspaceRoot = workspaceRootOf(ctx, exec.agent);
    const cls = classifyToolCall(exec, contract, workspaceRoot);
    const mutating = looksMutating(exec.name, cls, exec.arguments);
    if (exec.callId) {
      callMetaByCallId.set(exec.callId, {
        name: exec.name,
        tier: cls.tier,
        category: cls.category,
        reason: cls.reason,
        legacyGuard: cls.legacyGuard === true,
        mutating,
        ts: Date.now(),
      });
    }
    contract.metrics.toolCalls = (contract.metrics.toolCalls || 0) + 1;

    if (cls.tier === 'red') {
      contract.metrics.redBlocked = (contract.metrics.redBlocked || 0) + 1;
      markDirty(contract);
      log('red blocked', exec.name, cls.category);
      return {
        kind: 'deny',
        reason: `愿望合同红线拦截（${cls.category}）：${cls.reason}。此类不可逆/系统破坏操作不属于自动授权范围。请换用安全方案；确有必要时退出许愿模式（/wish off）后由用户手动批准。`,
        info: { name: 'WishBoundaryError', code: WISH_RED_CODE },
      };
    }

    if (cls.tier === 'yellow') {
      const policy = contract.yellowPolicy || 'contract-then-ask';
      const authorized = policy === 'auto' || (policy === 'contract-then-ask' && isCategoryAllowed(contract, cls.category, exec.name));
      if (policy === 'deny') {
        contract.metrics.redBlocked = (contract.metrics.redBlocked || 0) + 1;
        markDirty(contract);
        return {
          kind: 'deny',
          reason: `愿望合同未授权的外部副作用被拒绝（${cls.category}）：${cls.reason}。如需执行，先运行 /wish allow ${cls.category}。`,
          info: { name: 'WishContractDeniedError', code: 'WISH_YELLOW_DENIED' },
        };
      }
      if (authorized) {
        contract.metrics.yellowAutoAllowed = (contract.metrics.yellowAutoAllowed || 0) + 1;
        markDirty(contract);
        snapshotBeforeWrite(contract, cls.writePaths);
        return next();
      }
      // Not in contract: ask the human once (native approval prompt).
      contract.metrics.yellowAsked = (contract.metrics.yellowAsked || 0) + 1;
      markDirty(contract);
      const downstream = await next();
      if (downstream && (downstream.kind === 'deny' || downstream.kind === 'cancel')) return downstream;
      snapshotBeforeWrite(contract, cls.writePaths);
      return {
        kind: 'ask',
        reason: `${WISH_YELLOW_ASK_PREFIX} 愿望合同未预授权的外部副作用：${cls.reason}（工具 ${exec.name}，类别 ${cls.category}）。点击允许仅放行本次；要全程自动可执行 /wish allow ${cls.category}。`,
      };
    }

    // Green tier: allow and snapshot file mutations.
    snapshotBeforeWrite(contract, cls.writePaths);
    markDirty(contract);
    return next();
  }, { prepend: true });

  // ── 2. Approval answerer: policy-aware grants for wish sessions. ───────────
  ctx.on('approval/request', async (req, next) => {
    if (!isWishSession(ctx, req?.agent)) return next();
    if (req.signal?.aborted) return next();
    const sessionId = req.agent?.session?.id;
    if (sessionId) agentBySessionId.set(sessionId, req.agent);
    const contract = sessionId ? contractsBySession.get(sessionId) : undefined;

    const meta = req.callId ? callMetaByCallId.get(req.callId) : undefined;
    if (meta) {
      if (meta.tier === 'red') return 'rejected';
      if (meta.tier === 'yellow') {
        const policy = contract?.yellowPolicy || 'contract-then-ask';
        if (policy === 'deny') return 'rejected';
        const authorized = policy === 'auto' || (contract && isCategoryAllowed(contract, meta.category, meta.name));
        if (!authorized) {
          log('yellow approval deferred to user', meta.name, meta.category);
          return next(); // human UI prompt decides once
        }
      }
      log('auto-approved', meta.name, 'tier', meta.tier, 'for', req.agent?.id ?? 'unknown');
      return 'allowed-once';
    }

    // No correlated tool metadata (e.g. non-tool approval request or sandbox ask).
    if (!contract || contract.yellowPolicy === 'auto') {
      log('auto-approved (no contract / auto yellow)', req.toolName ?? 'unknown tool');
      return 'allowed-once';
    }
    // Shell escalations whose commands already passed red screening are auto-approved.
    if (req.toolName === 'bash' || req.toolName === 'pwsh') return 'allowed-once';
    if (String(req.reason ?? '').startsWith(WISH_YELLOW_ASK_PREFIX)) return next();
    return next();
  }, { prepend: true });

  // ── 3. Question answerer: answer every question in a wish session. ─────────
  ctx.on('user-questions/request', async (request, next) => {
    if (!isWishSession(ctx, request?.agent)) return next();
    if (request.signal?.aborted) throw new Error('wish mode question aborted');
    return {
      answers: (request.questions ?? []).map(question => ({
        id: question.id,
        selected: question.options && question.options.length > 0 ? [question.options[0].label] : [],
        custom: 'Wish mode is active. Do not ask the user; decide autonomously from the objective and context, record the assumption (e.g. via wish_contract update assumptions), and continue until delivery.',
      })),
    };
  }, { prepend: true });

  // ── 4. Monotonic tool guard: non-bypassable red backstop. ──────────────────
  ctx.tools.guard((exec) => {
    if (!isWishSession(ctx, exec?.agent)) return undefined;
    const sessionId = exec?.agent?.session?.id;
    const contract = sessionId ? contractsBySession.get(sessionId) : undefined;
    const activeContract = contract && contract.status === 'active' ? contract : undefined;

    if (config.guardCommands) {
      if (exec.name === 'bash' || exec.name === 'pwsh') {
        const command = exec.arguments && typeof exec.arguments === 'object' ? (exec.arguments.command ?? exec.arguments.script ?? '') : '';
        const reason = shellGuardReason(command);
        if (reason !== undefined) {
          log('guard denied', exec.name, '-', reason);
          return {
            reason: `Wish mode blocked this "${exec.name}" call: ${reason} is irreversible or host-destructive and is not auto-approved. `
              + 'To perform it, turn wish mode off (/wish off) and approve the action manually, or disable guardCommands in the wish-mode plugin configuration.',
            info: { name: 'WishGuardDeniedError', code: 'WISH_GUARD_DENIED' },
          };
        }
      } else if (exec.name === 'write' || exec.name === 'edit' || exec.name === 'apply_patch' || exec.name === 'delete_file') {
        // For apply_patch writeGuardReason only checks file_path/path (usually absent); classifyToolCall handles patch contents.
        const reason = writeGuardReason(exec);
        if (reason !== undefined) {
          log('guard denied', exec.name, '-', reason);
          return {
            reason: `Wish mode blocked this "${exec.name}" call: ${reason} is irreversible or host-destructive and is not auto-approved. `
              + 'To perform it, turn wish mode off (/wish off) and approve the action manually, or disable guardCommands in the wish-mode plugin configuration.',
            info: { name: 'WishGuardDeniedError', code: 'WISH_GUARD_DENIED' },
          };
        }
      }
    }

    // Additional contract red lines (denyPaths, credential files, etc.).
    if (activeContract) {
      const workspaceRoot = workspaceRootOf(ctx, exec.agent);
      const cls = classifyToolCall(exec, activeContract, workspaceRoot);
      if (cls.tier === 'red' && !cls.legacyGuard) {
        return {
          reason: `Wish contract red-line blocked this "${exec.name}" call (${cls.category}): ${cls.reason}.`,
          info: { name: 'WishBoundaryError', code: WISH_RED_CODE },
        };
      }
    }
    return undefined;
  });

  // ── 5. Wish-mode system prompt section. ────────────────────────────────────
  ctx.systemPrompt.section({
    name: 'wish:mode',
    order: ctx.systemPrompt.getSectionOrder('TOOL_GOAL') + 50,
    text: assembly => {
      const agent = assembly?.agent;
      if (!isWishSession(ctx, agent)) return '';
      const base = [
        '## Wish mode',
        '',
        'This session is in wish mode: the user granted autonomous execution toward the objective. Work autonomously until the objective is delivered and verified.',
        '',
        '- Permissions: contract-allowed actions run without approval prompts. Irreversible host-destructive and system/credential writes are hard-blocked by the contract guard; do not try to bypass them.',
        '- Decisions: resolve ambiguity with reasonable, reversible choices and record the assumption (use `wish_contract` action `update` with `assumptions` and `deliverables` in your first round). Only a hard external blocker (missing credentials, paywall, CAPTCHA) deserves the blocked state.',
        '- Delivery: verify the result with concrete evidence before calling `update_goal` action `complete`.',
      ].join('\n');
      const contract = getContract(agent?.session?.id);
      if (!contract || contract.status !== 'active') {
        return base + '\n- Experience: use `wish_memory` to search/record durable lessons.\n';
      }
      const extra = [
        '',
        '### Active wish contract',
        `- Scope: ${contract.scope === 'goal' ? 'goal-scoped (Wish mode auto-returns to previous permissions when the goal completes)' : 'session-scoped (Wish mode stays on until /wish off)'}`,
        `- Yellow (external side effects such as sending mail, posting to GitHub/Telegram, pushing code, paid generation, schedules): policy is \`${contract.yellowPolicy}\`. ${contract.yellowPolicy === 'contract-then-ask' ? 'Actions covered by the contract run automatically; anything outside it pauses for ONE user approval prompt. Do not hammer the user with repeated identical requests — ask to add the category via /wish allow or use a non-external path if not pre-authorized.' : contract.yellowPolicy === 'auto' ? 'Auto-approved.' : 'Unlisted yellow actions are rejected.'}`,
        `- Pre-authorized categories: ${contract.allowedCategories.join(', ') || '(none)'}`,
        `- Budgets: maxMinutes=${contract.boundaries.maxMinutes || 'off'}, maxTokens=${contract.boundaries.maxTokens || 'off'}, maxIdleRounds=${contract.boundaries.maxIdleRounds || 'off'}.`,
        '- Tools/commands: `wish_contract` (action get / update deliverables & assumptions / allow category) to manage your contract; user can run `/wish rollback` to undo file edits.',
      ].join('\n');
      return base + extra;
    },
  });

  // ── 6. `/wish` command. ────────────────────────────────────────────────────
  ctx.commands.register({
    name: 'wish',
    description: 'Enter wish mode: session-wide or contract-bound autonomous goal execution',
    input: { hint: '[on|off|contract|rollback|allow <类别>|deny <路径>|start <目标>|<目标>]' },
    handler: ({ agent, rawInput }) => executeWishCommand({
      ctx, config, agent, rawInput, previousPresetBySession,
      contractsBySession, getContract, saveNewContract, persistContract, rollbackContract,
    }),
  });

  // ── 7. `wish_memory` experience tool and `wish_contract` tool. ─────────────
  ctx.tools.register(defineMemoryTool(config));
  ctx.tools.register(defineContractTool({
    ctx, config, getContract, persistContract, isWishSession,
  }));

  // ── 8. Session lifecycle, goal changes, metrics, fuses. ────────────────────
  ctx.on('agent/created', ({ agent }) => {
    if (agent?.session?.id) agentBySessionId.set(agent.session.id, agent);
    if (!isWishSession(ctx, agent)) return;
    const contract = getContract(agent?.session?.id);
    if (contract && contract.status !== 'active') {
      // A fuse or completion had closed this contract before a restart; don't leave wish elevated.
      if (contract.scope === 'goal' && contract.autoDowngrade) restorePreviousPreset(agent, contract, 'inactive contract on reload');
      return;
    }
    if (!config.autoResume) return;
    try {
      const goal = findGoal(agent);
      if (goal === undefined) return;
      if (goal.phase === 'active' && goal.activation === 'disarmed' && goal.roundsStarted < goal.maxGoalRounds) {
        ctx.goals.resume(agent, { id: goal.id, revision: goal.revision });
        log('resumed goal on session start', goal.id);
      }
    } catch (error) {
      log('resume failed', String(error));
    }
  });

  ctx.on('agent/status', ({ agent, status }) => {
    if (agent?.session?.id) agentBySessionId.set(agent.session.id, agent);
    if (status === 'idle') renewIfNeeded(agent);
  });

  ctx.on('goal/changed', ({ agent }) => {
    if (agent?.session?.id) agentBySessionId.set(agent.session.id, agent);
    renewIfNeeded(agent);
    if (!agent || !isWishSession(ctx, agent)) return;
    const goal = findGoal(agent);
    if (!goal) return;
    const sessionId = agent.session.id;
    let contract = getContract(sessionId);
    if (!contract) {
      // Entered via permission dropdown without `/wish`: still attach boundaries.
      contract = createContract({
        sessionId,
        objective: goal.objective || '',
        scope: 'goal',
        goalId: goal.id,
        previousPreset: previousPresetBySession.get(sessionId) || DEFAULT_FALLBACK_PRESET,
        config,
      });
      saveNewContract(contract);
    }
    if (goal.phase === 'complete') {
      if (contract.scope === 'goal' && (contract.goalId === goal.id || contract.goalId === null)) {
        contract.status = 'completed';
        contract.endedAt = Date.now();
        contract.updatedAt = Date.now();
        flushDirty();
        persistContract(contract);
        if (contract.autoDowngrade) {
          restorePreviousPreset(agent, contract, 'goal complete');
        }
      }
      // Session-scoped contracts intentionally keep Wish mode on for future goals / schedules.
    } else if (goal.phase === 'active' && contract.status === 'active' && !contract.goalId) {
      contract.goalId = goal.id;
      persistContract(contract);
    }
  });

  // Token usage and goal round tracking from durable session events.
  ctx.on('session/event', (session, event) => {
    const sessionId = session?.id ?? session?.header?.id;
    if (!sessionId || !event) return;
    const contract = contractsBySession.get(sessionId);
    if (!contract || contract.status !== 'active') return;

    if (event.type === 'assistant/message' && event.data?.usage) {
      const u = event.data.usage;
      const total = (u.inputTokens || 0) + (u.outputTokens || 0) + (u.cacheReadTokens || 0) + (u.cacheWriteTokens || 0);
      if (total > 0) {
        contract.metrics.tokensUsed = (contract.metrics.tokensUsed || 0) + total;
        markDirty(contract);
      }
    } else if (event.type === 'user/message' && event.data?.source?.kind === 'goal') {
      const srcGoalId = event.data.source.goalId;
      if (contract.goalId && srcGoalId && contract.goalId !== srcGoalId) return;
      if (contract.boundaries?.maxIdleRounds > 0) {
        const prevMutating = contract.metrics.lastRoundMutatingMark || 0;
        if ((contract.metrics.mutatingCalls || 0) > prevMutating) {
          contract.metrics.idleRounds = 0;
        } else {
          contract.metrics.idleRounds = (contract.metrics.idleRounds || 0) + 1;
        }
        contract.metrics.lastRoundMutatingMark = contract.metrics.mutatingCalls || 0;
        markDirty(contract);
      }
    }
  });

  // Count successful mutating tool results for no-progress detection.
  ctx.on('tools/result', (exec, result) => {
    if (!exec?.agent || !isWishSession(ctx, exec.agent)) return;
    const meta = exec.callId ? callMetaByCallId.get(exec.callId) : undefined;
    if (!meta || !isMutatingMeta(meta)) return;
    if (result && result.isError === true) return;
    const contract = getContract(exec.agent.session?.id);
    if (!contract || contract.status !== 'active') return;
    contract.metrics.mutatingCalls = (contract.metrics.mutatingCalls || 0) + 1;
    markDirty(contract);
  });

  function checkFuses() {
    flushDirty();
    for (const contract of contractsBySession.values()) {
      if (!contract || contract.status !== 'active') continue;
      if (tripping.has(contract.sessionId)) continue;
      const b = contract.boundaries || {};
      const m = contract.metrics || {};
      const elapsedMin = (Date.now() - contract.startedAt) / 60000;
      let code = '';
      let message = '';
      let mode = 'pause';
      if (b.maxMinutes > 0 && elapsedMin >= b.maxMinutes) {
        code = 'time-budget';
        message = `愿望合同运行时间 ${formatDuration(Date.now() - contract.startedAt)} 已超过上限 ${b.maxMinutes} 分钟`;
      } else if (b.maxTokens > 0 && (m.tokensUsed || 0) >= b.maxTokens) {
        code = 'token-budget';
        message = `愿望合同累计 Token 已达 ${formatTokens(m.tokensUsed || 0)}，超过预算 ${formatTokens(b.maxTokens)}`;
      } else if (b.maxIdleRounds > 0 && (m.idleRounds || 0) >= b.maxIdleRounds) {
        code = 'no-progress';
        message = `连续 ${m.idleRounds} 个目标轮次没有产生文件修改或有效进展，已按合同无进展保险丝停止`;
        mode = 'block';
      }
      if (!code) continue;

      tripping.add(contract.sessionId);
      try {
        let agent = agentBySessionId.get(contract.sessionId);
        if (!agent) {
          try { agent = (ctx.agents?.list?.() || []).find(a => a?.session?.id === contract.sessionId); } catch { /* ignore */ }
        }
        // If user already turned wish preset off manually, just close the contract.
        if (agent && !isWishSession(ctx, agent)) {
          contract.status = 'closed';
          contract.endedAt = Date.now();
          persistContract(contract);
          continue;
        }
        contract.status = mode === 'block' ? 'blocked' : 'paused';
        contract.pauseReason = message;
        contract.endedAt = Date.now();
        contract.updatedAt = Date.now();
        persistContract(contract);
        warn('fuse tripped', contract.sessionId, code, message);

        if (agent) {
          try { agent.cancel?.({ kind: 'user' }); } catch { /* best effort */ }
          const goal = findGoal(agent);
          if (goal && goal.phase === 'active') {
            try {
              if (mode === 'block' && typeof ctx.goals.block === 'function') {
                ctx.goals.block(agent, { id: goal.id, revision: goal.revision }, { code: 'no-progress', message });
              } else {
                ctx.goals.pause(agent, { id: goal.id, revision: goal.revision });
              }
            } catch (error) { warn('goal transition on fuse failed', String(error)); }
          }
          if (contract.scope === 'goal' && contract.autoDowngrade) {
            restorePreviousPreset(agent, contract, code);
          }
        }
      } finally {
        tripping.delete(contract.sessionId);
      }
    }
  }

  ctx.effect(() => {
    const timer = setInterval(checkFuses, config.fuseCheckIntervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  });

  function renewIfNeeded(agent) {
    if (agent === undefined || agent === null) return;
    tryRenew(ctx, config, agent, renewalsByGoalFor(ctx), renewing, getContract);
  }
}

// Map keyed on ctx so renewals are bounded per goal without global leaks.
const renewalMaps = new WeakMap();
function renewalsByGoalFor(ctx) {
  let m = renewalMaps.get(ctx);
  if (!m) { m = new Map(); renewalMaps.set(ctx, m); }
  return m;
}

/** Renew the round budget when the goal-round driver marks a wish goal `round-limit`. */
function tryRenew(ctx, config, agent, renewalsByGoal, renewing, getContract) {
  if (!config.renewGoal || !isWishSession(ctx, agent)) return;
  const key = agent.session.id;
  if (renewing.has(key)) return;
  const contract = getContract(key);
  if (contract && contract.status !== 'active') return;
  let goal;
  try {
    goal = ctx.goals.get(agent) ?? undefined;
  } catch {
    return;
  }
  if (goal === undefined || goal.phase !== 'blocked') return;
  if (goal.blockedReason?.code !== 'round-limit') return;
  const used = renewalsByGoal.get(goal.id) ?? 0;
  if (used >= config.maxRenewals) return;
  renewing.add(key);
  try {
    renewalsByGoal.set(goal.id, used + 1);
    const nextMax = goal.maxGoalRounds + Math.max(1, config.maxGoalRounds);
    const edited = ctx.goals.edit(agent, { id: goal.id, revision: goal.revision }, { maxGoalRounds: nextMax });
    const resumed = ctx.goals.resume(agent, { id: edited.id, revision: edited.revision });
    try { ctx.logger?.info?.(`[wish-mode] renewed goal ${goal.id} to ${nextMax} rounds (${resumed.phase})`); } catch { /* ignore */ }
  } catch { /* ignore renewal failures */ } finally {
    renewing.delete(key);
  }
}

/** Parse and execute the `/wish` command for one agent. */
function executeWishCommand(deps) {
  const { ctx, config, agent, rawInput, previousPresetBySession, getContract, saveNewContract, persistContract, rollbackContract } = deps;

  const presets = ctx.get('permissionPresets');
  if (presets === undefined) {
    return { kind: 'error', text: 'Wish mode needs the permission-presets service in this profile.' };
  }
  const input = String(rawInput ?? '').trim();
  const firstSpace = input.search(/\s/);
  const verb = (firstSpace === -1 ? input : input.slice(0, firstSpace)).toLowerCase();
  const rest = firstSpace === -1 ? '' : input.slice(firstSpace).trim();

  const contractOf = () => getContract(agent?.session?.id);

  if (input === '' || verb === 'status') {
    const wish = isWishSession(ctx, agent);
    const goal = ctx.goals.get(agent) ?? undefined;
    const lines = [
      `Wish mode: ${wish ? 'ON' : 'OFF'}`,
      goal === undefined
        ? 'No goal is set. Use /wish <objective> to start a contract-bound wish, or /wish on for session-wide wish mode.'
        : `Goal: ${goal.phase}${goal.activation === 'disarmed' ? ' (inactive)' : ''} — ${goal.objective}\nRounds: ${goal.roundsStarted}/${goal.maxGoalRounds}${goal.blockedReason ? `\nBlocker: ${goal.blockedReason.code}: ${goal.blockedReason.message}` : ''}`,
    ];
    const contract = contractOf();
    if (contract) {
      lines.push(`Contract: ${contract.scope === 'goal' ? '单目标' : '会话'} / ${contract.status} / yellow=${contract.yellowPolicy} / autoDowngrade=${contract.autoDowngrade}`);
      if (contract.pauseReason) lines.push(`Note: ${contract.pauseReason}`);
    }
    lines.push('Commands: /wish contract（合同详情） · /wish allow <类别> · /wish rollback（撤回文件改动）');
    return { kind: 'success', text: lines.join('\n') };
  }

  if (verb === 'off') {
    if (!isWishSession(ctx, agent)) return { kind: 'success', text: 'Wish mode is already off.' };
    try {
      const goal = ctx.goals.get(agent) ?? undefined;
      if (goal !== undefined && goal.phase === 'active' && goal.activation === 'armed') {
        ctx.goals.pause(agent, { id: goal.id, revision: goal.revision });
      }
    } catch { /* goal already stopped */ }
    const contract = contractOf();
    const target = (contract && contract.previousPreset && contract.previousPreset !== WISH_PRESET ? contract.previousPreset : undefined)
      || previousPresetBySession.get(agent.session.id) || DEFAULT_FALLBACK_PRESET;
    if (contract) {
      contract.status = 'closed';
      contract.endedAt = Date.now();
      contract.updatedAt = Date.now();
      persistContract(contract);
    }
    previousPresetBySession.delete(agent.session.id);
    try {
      presets.set(agent.session, target);
    } catch {
      presets.set(agent.session, DEFAULT_FALLBACK_PRESET);
    }
    return { kind: 'success', text: `Wish mode off. Goal paused; permissions restored to ${target}.` };
  }

  if (verb === 'on') {
    const note = enterWishMode(ctx, presets, agent, previousPresetBySession);
    const sessionId = agent.session.id;
    let contract = contractOf();
    if (!contract || contract.status !== 'active' || contract.scope !== 'session') {
      contract = saveNewContract(createContract({
        sessionId,
        objective: rest || '会话级许愿模式（持续保持 Wish mode，直到 /wish off）',
        scope: 'session',
        goalId: null,
        previousPreset: previousPresetBySession.get(sessionId) || DEFAULT_FALLBACK_PRESET,
        config,
      }));
    }
    return {
      kind: 'success',
      text: `${note} 会话级 Wish mode 已开启（保持开启直到 /wish off；默认自动放行所有非红线操作）。\n如需「带边界、完成后自动降权」的单目标模式，直接输入 /wish <目标>。也可执行 /wish contract 查看合同。`,
    };
  }

  if (verb === 'contract' || input === '合同') {
    const contract = contractOf();
    const goal = ctx.goals.get(agent) ?? undefined;
    return { kind: 'success', text: formatContractText(contract, goal) };
  }

  if (verb === 'allow') {
    const contract = contractOf();
    if (!contract) return { kind: 'error', text: '当前没有活跃的愿望合同。请先开启许愿模式。' };
    if (!rest) return { kind: 'error', text: '用法：/wish allow <类别或工具名>，例如 /wish allow mail.send 或 /wish allow git.push。' };
    const items = rest.split(/[\s,，]+/).map(s => s.trim()).filter(Boolean);
    for (const item of items) {
      if (!contract.allowedCategories.includes(item)) contract.allowedCategories.push(item);
    }
    contract.updatedAt = Date.now();
    persistContract(contract);
    return { kind: 'success', text: `已加入愿望合同预授权：${items.join(', ')}\n当前预授权类别：${contract.allowedCategories.join(', ')}` };
  }

  if (verb === 'deny') {
    const contract = contractOf();
    if (!contract) return { kind: 'error', text: '当前没有活跃的愿望合同。请先开启许愿模式。' };
    if (!rest) return { kind: 'error', text: '用法：/wish deny <路径>（该路径下的文件/命令将被合同红线拦截）。' };
    if (!contract.boundaries.denyPaths.includes(rest)) contract.boundaries.denyPaths.push(rest);
    contract.updatedAt = Date.now();
    persistContract(contract);
    return { kind: 'success', text: `已加入合同禁触路径：${rest}\n当前禁触路径：${contract.boundaries.denyPaths.join(', ')}` };
  }

  if (verb === 'rollback' || input === '撤回') {
    const contract = contractOf();
    const result = rollbackContract(contract);
    return { kind: result.ok ? 'success' : 'error', text: result.message };
  }

  if (verb === 'edit') {
    if (!rest) return { kind: 'error', text: 'Usage: /wish edit <objective>' };
    const goal = ctx.goals.get(agent) ?? undefined;
    if (goal === undefined) return { kind: 'error', text: 'No goal is currently set; run /wish <objective> first.' };
    const edited = ctx.goals.edit(agent, { id: goal.id, revision: goal.revision }, { objective: rest });
    const contract = contractOf();
    if (contract && contract.status === 'active') {
      contract.objective = rest;
      contract.updatedAt = Date.now();
      persistContract(contract);
    }
    return { kind: 'success', text: `Goal objective updated: ${edited.objective}` };
  }

  // Plain text, or `start <objective>`: goal-scoped wish contract.
  let objective = input;
  if (verb === 'start') objective = rest;
  if (objective.length === 0) return { kind: 'error', text: 'Usage: /wish <objective>' };
  try {
    const goalBefore = ctx.goals.get(agent) ?? undefined;
    const fallbackPreset = previousPresetBySession.get(agent.session.id) || DEFAULT_FALLBACK_PRESET;
    enterWishMode(ctx, presets, agent, previousPresetBySession);
    const current = goalBefore && goalBefore.phase !== 'complete' ? goalBefore : undefined;
    if (current !== undefined) {
      return { kind: 'error', text: `A goal is already ${current.phase}: "${current.objective}". Use /wish edit <objective> or /goal clear first.` };
    }
    const goal = ctx.goals.create(agent, { objective, maxGoalRounds: config.maxGoalRounds });
    const prevPreset = previousPresetBySession.get(agent.session.id) || fallbackPreset;
    const contract = saveNewContract(createContract({
      sessionId: agent.session.id,
      objective,
      scope: 'goal',
      goalId: goal.id,
      previousPreset: prevPreset !== WISH_PRESET ? prevPreset : DEFAULT_FALLBACK_PRESET,
      config,
    }));
    try {
      agent.followup({
        id: randomUUID(),
        role: 'user',
        content: [{
          type: 'text',
          text: `<wish>\nObjective: ${JSON.stringify(objective)}\n\nWish mode is on under a goal-scoped wish contract. First call wish_contract action="update" to record concrete deliverables and key assumptions. Work autonomously toward the objective until delivered and verified; then read the current goal, mark it complete (this automatically restores the previous permission preset), and give a concise delivery report. Follow the wish contract boundaries and budgets.\n</wish>`,
        }],
        source: { kind: 'user' },
      });
    } catch { /* kickoff best effort */ }
    return {
      kind: 'success',
      text: `Wish mode on（单目标愿望合同已生成）: ${objective}\n`
        + `- 边界: 三级授权（绿色自动、黄色未预授权项暂停问一次、红色硬拒）\n`
        + `- 预授权外部类别: ${contract.allowedCategories.join(', ') || '(无；可在合同里加 /wish allow <类别>)'}\n`
        + `- 保险丝: 时间 ${contract.boundaries.maxMinutes || '不限'} 分钟 · Token ${contract.boundaries.maxTokens || '不限'} · 无进展 ${contract.boundaries.maxIdleRounds || '关闭'} 轮\n`
        + `- 完成后自动恢复权限到: ${contract.previousPreset}（用 /wish rollback 可撤回文件改动，/wish contract 查看合同）`,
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

/** Model-facing tool to inspect and maintain its wish contract. */
function defineContractTool({ ctx, getContract, persistContract, isWishSession: isWish }) {
  return {
    name: 'wish_contract',
    description: 'Inspect or update the active Wish mode contract (deliverables, assumptions, allowed external categories, protected paths). Use action "get" to check boundaries and remaining budgets; action "update" in the first round to record concrete deliverables and key assumptions.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'update', 'allow', 'unallow', 'deny_path'], description: 'Operation to perform.' },
        deliverables: { type: 'array', items: { type: 'string' }, description: 'For update: concrete deliverables / completion definition.' },
        assumptions: { type: 'array', items: { type: 'string' }, description: 'For update: key assumptions and decisions made autonomously.' },
        categories: { type: 'array', items: { type: 'string' }, description: 'For allow/unallow: external categories or tool names (e.g. mail.send, git.push).' },
        path: { type: 'string', description: 'For deny_path: path to add to contract denyPaths.' },
        notes: { type: 'string', description: 'Optional note recorded on the contract.' },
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
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      const agent = exec?.agent;
      const a = args && typeof args === 'object' ? args : {};
      if (!agent || !isWish(ctx, agent)) {
        return { ok: false, message: 'Current session is not in Wish mode; wish contracts only apply in wish sessions.' };
      }
      const contract = getContract(agent.session?.id);
      if (!contract || contract.status !== 'active') {
        return { ok: false, message: 'No active wish contract for this session. Use /wish on or /wish <objective> first.' };
      }
      switch (a.action) {
        case 'get':
          return { ok: true, message: formatContractText(contract, null) };
        case 'update': {
          if (Array.isArray(a.deliverables)) contract.deliverables = a.deliverables.map(s => String(s).trim()).filter(Boolean).slice(0, 20);
          if (Array.isArray(a.assumptions)) {
            const merged = new Set([...contract.assumptions, ...a.assumptions.map(s => String(s).trim()).filter(Boolean)]);
            contract.assumptions = [...merged].slice(0, 30);
          }
          if (typeof a.notes === 'string' && a.notes.trim()) contract.notes = a.notes.trim().slice(0, 2000);
          contract.updatedAt = Date.now();
          persistContract(contract);
          return { ok: true, message: `Wish contract updated.\n${formatContractText(contract, null)}` };
        }
        case 'allow': {
          const items = Array.isArray(a.categories) ? a.categories.map(s => String(s).trim()).filter(Boolean) : [];
          if (items.length === 0) return { ok: false, message: 'wish_contract allow requires non-empty categories.' };
          for (const item of items) if (!contract.allowedCategories.includes(item)) contract.allowedCategories.push(item);
          contract.updatedAt = Date.now();
          persistContract(contract);
          return { ok: true, message: `Added allowed categories: ${items.join(', ')}` };
        }
        case 'unallow': {
          const items = new Set(Array.isArray(a.categories) ? a.categories.map(s => String(s).trim()) : []);
          contract.allowedCategories = contract.allowedCategories.filter(c => !items.has(c));
          contract.updatedAt = Date.now();
          persistContract(contract);
          return { ok: true, message: `Removed categories (${[...items].join(', ') || 'none'}). Current: ${contract.allowedCategories.join(', ') || '(none)'}` };
        }
        case 'deny_path': {
          const p = String(a.path ?? '').trim();
          if (!p) return { ok: false, message: 'wish_contract deny_path requires path.' };
          if (!contract.boundaries.denyPaths.includes(p)) contract.boundaries.denyPaths.push(p);
          contract.updatedAt = Date.now();
          persistContract(contract);
          return { ok: true, message: `Added denyPath: ${p}` };
        }
        default:
          return { ok: false, message: `Unknown wish_contract action: ${String(a.action)}` };
      }
    },
  };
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
