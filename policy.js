/**
 * Wish contract policy — pure helpers for Direction 1 ("带边界的愿望合同").
 *
 * No DSH package imports: everything here takes plain objects and returns plain
 * data so the policy is unit-testable without a running host.
 */

import { tmpdir } from 'node:os';
import { isAbsolute, resolve, sep } from 'node:path';

export const SYSTEM_PATH_PATTERN = /^[a-zA-Z]:[\\/](?:windows|program files(?: \(x86\))?|programdata)(?:[\\/]|$)|^\/(?:etc|usr|bin|sbin|boot|lib|system)(?:\/|$)|[\\/](?:\.ssh|\.gnupg)(?:[\\/]|$)/i;

/** Credential / private-key targets that wish contracts never overwrite. */
export const SENSITIVE_WRITE_PATTERN = /(?:^|[\\/])(?:\.ssh|\.gnupg|\.aws)(?:[\\/]|$)|(?:^|[\\/])\.credentials\.yaml$|(?:^|[\\/])(?:id_rsa|id_ed25519|id_ecdsa)(?:\.pub)?$/i;

/** Public reason for calls the contract classifies as tier red. */
export const WISH_RED_CODE = 'WISH_BOUNDARY_DENIED';

/** Prefix embedded in `pre-execute` ask reasons raised by wish contract yellow tier. */
export const WISH_YELLOW_ASK_PREFIX = '[wish-contract]';

/**
 * Keep the original host-destructive guard wording and rules so `/wish` stays
 * predictable for existing users.
 */
export function shellGuardReason(command) {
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

export function writeGuardReason(exec) {
  const args = exec?.arguments;
  const path = args && typeof args === 'object'
    ? (typeof args.file_path === 'string' ? args.file_path : typeof args.path === 'string' ? args.path : '')
    : '';
  if (path.length === 0) return undefined;
  if (SYSTEM_PATH_PATTERN.test(path)) return 'write into a system directory';
  if (SENSITIVE_WRITE_PATTERN.test(path)) return 'write into credential or private-key files';
  return undefined;
}

/** Whether `target` is `root` itself or nested inside it. */
export function isPathInside(target, root) {
  if (typeof target !== 'string' || typeof root !== 'string' || !target || !root) return false;
  const child = resolve(target);
  const parent = resolve(root);
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

function expandHome(p) {
  if (typeof p !== 'string') return '';
  if (p === '~') return process.env.HOME || tmpdir();
  if (p.startsWith('~/')) return `${process.env.HOME || tmpdir()}${p.slice(1)}`;
  return p;
}

export function resolveTargetPath(rawPath, workspaceRoot) {
  const expanded = expandHome(String(rawPath ?? '').trim().replace(/^['"]|['"]$/g, ''));
  if (!expanded) return '';
  if (isAbsolute(expanded) || /^[a-zA-Z]:[\\/]/.test(expanded)) return resolve(expanded);
  return resolve(workspaceRoot || process.cwd(), expanded);
}

/** Extract target file paths from `apply_patch` text (all common arg names). */
export function extractPatchPaths(args) {
  if (!args || typeof args !== 'object') return [];
  const text = [args.input, args.patch, args.text, args.patchText].find(v => typeof v === 'string') ?? '';
  const paths = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\*\*\*\s+(?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/.exec(line);
    if (m) paths.push(m[1].replace(/^['"]|['"]$/g, ''));
  }
  return paths;
}

/**
 * Extract simple shell file-write destinations (`> f`, `>> f`, `tee f`) so the
 * file checkpoint can back them up before a shell command overwrites them.
 */
export function extractBashWriteTargets(command) {
  const text = String(command ?? '');
  if (!text) return [];
  const targets = new Set();
  const re = /(?:>>?|\btee(?:\s+-a)?)\s+([^\s;&|<>]+)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const raw = m[1].replace(/^['"]|['"]$/g, '');
    if (!raw || raw === '/dev/null' || raw.startsWith('&') || raw.startsWith('/dev/')) continue;
    targets.add(raw);
  }
  return [...targets];
}

function matchesAnyPath(targetPath, patterns, workspaceRoot) {
  if (!targetPath || !Array.isArray(patterns)) return false;
  for (const raw of patterns) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const resolvedPattern = resolveTargetPath(raw, workspaceRoot);
    if (isPathInside(targetPath, resolvedPattern)) return true;
  }
  return false;
}

function isTempPath(p) {
  const tmp = tmpdir();
  return isPathInside(p, tmp) || isPathInside(p, '/tmp') || isPathInside(p, '/var/folders');
}

function matchToolPattern(toolName, pattern) {
  const p = String(pattern || '').trim();
  if (!p) return false;
  if (p === '*' || p === toolName) return true;
  if (p.endsWith('*')) return toolName.startsWith(p.slice(0, -1));
  // Category-style wildcards (e.g. `mail.*`) are handled via category match too.
  return false;
}

/** True when a yellow tool/category is covered by the contract's explicit grants. */
export function isCategoryAllowed(contract, category, toolName) {
  if (!contract) return false;
  const cats = Array.isArray(contract.allowedCategories) ? contract.allowedCategories : [];
  for (const raw of cats) {
    const c = String(raw).trim();
    if (!c) continue;
    if (c === '*' || c === category || c === toolName) return true;
    if (c.endsWith('*') && category.startsWith(c.slice(0, -1))) return true;
  }
  const tools = Array.isArray(contract.allowedExternalTools) ? contract.allowedExternalTools : [];
  for (const p of tools) {
    if (matchToolPattern(toolName, p)) return true;
  }
  return false;
}

/**
 * Infer contract pre-authorizations from the user's own wish wording. Only
 * grants what the objective explicitly mentions.
 */
export function inferAllowedCategories(objective) {
  const text = String(objective ?? '');
  const set = new Set();
  const add = (...items) => items.forEach(i => set.add(i));
  if (/邮件|电子邮箱|\bemail\b|\bmail\b/i.test(text)) add('mail.send');
  if (/telegram|电报/i.test(text)) add('chat.telegram');
  if (/github|拉取请求|\bPR\b|合并请求|pull request|\bissue\b/i.test(text)) add('github.write');
  if (/定时任务|定时提醒|定时|计划任务|\bcron\b|\bschedule\b/i.test(text)) add('schedule.manage');
  if (/插件|plugin|bundle/i.test(text) && /安装|启用|卸载|更新|install|enable|remove|update/i.test(text)) add('plugin.manage');
  if (/生图|画图|绘图|配图|图片|海报|封面|插画|图标|logo|image/i.test(text)) add('media.image');
  if (/视频|短片|动画|影片|\bvideo\b/i.test(text)) add('media.video');
  if (/git\s+push|推送.*(?:分支|代码|仓库)|部署|\bdeploy\b|发布.*(?:包|版本)/i.test(text)) add('git.push', 'shell.remote-publish');
  if (/自动审批|同意.*待办|审批.*(?:通过|待办)|工作台待办/i.test(text)) add('network.http-write');
  if (/MCP/i.test(text) && /调用|发送|同步/i.test(text)) add('mcp.write');
  return [...set];
}

const EXPLICIT_YELLOW_TOOLS = new Map([
  ['mishu_mail_send', 'mail.send'],
  ['mishu_mail_reply', 'mail.send'],
  ['telegram_send', 'chat.telegram'],
  ['issue_open', 'github.write'],
  ['issue_comment', 'github.write'],
  ['issue_close', 'github.write'],
  ['pr_create', 'github.write'],
  ['pr_merge', 'github.write'],
  ['pr_update', 'github.write'],
  ['review_post', 'github.write'],
  ['schedule_create', 'schedule.manage'],
  ['schedule_edit', 'schedule.manage'],
  ['bot_create', 'bot.manage'],
  ['bot_adopt', 'bot.manage'],
  ['bot_run', 'bot.manage'],
  ['bot_schedule', 'bot.manage'],
  ['bot_update', 'bot.manage'],
  ['generate_video', 'media.video'],
  ['generate_image', 'media.image'],
  ['generate_images', 'media.image'],
  ['edit_image', 'media.image'],
]);

const YELLOW_REASON_LABELS = {
  'mail.send': '发送或回复外部邮件',
  'chat.telegram': '向 Telegram 发送消息或文件',
  'github.write': '向 GitHub 创建/评论/修改/合并 Issue 或 PR',
  'schedule.manage': '创建或修改定时任务（会在未来自动运行）',
  'bot.manage': '创建或运行自主 Bot（可能消耗预算）',
  'plugin.manage': '安装/卸载/启停插件（修改 DSH profile）',
  'media.image': '调用付费图片生成/编辑服务',
  'media.video': '调用付费视频生成服务',
  'git.push': '向远端推送代码或执行 git push',
  'shell.remote-publish': '执行远程发布/部署命令（如 npm publish / docker push / kubectl apply）',
  'network.http-write': '向外部服务发起写请求（HTTP POST/PUT/DELETE）',
  'fs.outside-workspace': '修改工作区与临时目录之外的文件',
  'shell.sudo': '使用 sudo 提升权限执行命令',
  'shell.system-config': '修改系统级配置（chmod/chown/launchctl/defaults write）',
  'mcp.write': '调用带写入/提交语义的 MCP 外部工具',
  'tool.external': '调用可能产生外部副作用的工具',
};

export function yellowLabel(category) {
  return YELLOW_REASON_LABELS[category] || `外部副作用操作（${category}）`;
}

function classifyBash(command, contract, workspaceRoot) {
  const redReason = shellGuardReason(command);
  if (redReason) {
    return { tier: 'red', category: 'shell.destructive', reason: redReason, writePaths: [] };
  }
  const writePaths = extractBashWriteTargets(command)
    .map(p => resolveTargetPath(p, workspaceRoot))
    .filter(Boolean);

  // Check protected paths mentioned in command or redirection targets.
  const protectedCheck = (targetPath, label) => {
    if (SYSTEM_PATH_PATTERN.test(targetPath) || SENSITIVE_WRITE_PATTERN.test(targetPath)) {
      return { tier: 'red', category: 'shell.system-write', reason: `write into protected system/credential path (${label})`, writePaths };
    }
    if (matchesAnyPath(targetPath, contract?.boundaries?.denyPaths, workspaceRoot)) {
      return { tier: 'red', category: 'fs.contract-deny', reason: `path is in contract denyPaths (${label})`, writePaths };
    }
    return undefined;
  };
  for (const t of writePaths) {
    const r = protectedCheck(t, t);
    if (r) return r;
  }
  // Explicitly denied paths mentioned anywhere in the command line (conservative string check).
  for (const raw of contract?.boundaries?.denyPaths || []) {
    const cleaned = String(raw || '').trim();
    if (cleaned.length >= 4 && (command.includes(cleaned) || (expandHome(cleaned) !== cleaned && command.includes(expandHome(cleaned))))) {
      return { tier: 'red', category: 'fs.contract-deny', reason: `command touches contract denyPaths (${cleaned})`, writePaths };
    }
  }

  // `curl` / HTTP writes to non-loopback endpoints.
  const curlRe = /\b(?:curl|wget)\b[^\n;&|]*/gi;
  let m;
  while ((m = curlRe.exec(command)) !== null) {
    const seg = m[0];
    const isWrite = /\s(?:-X|--request)\s*(?:POST|PUT|PATCH|DELETE)\b|\s(?:-d|--data|--data-raw|--data-binary|--data-urlencode|-F|--form)\b/i.test(seg);
    const urls = seg.match(/https?:\/\/[^\s'"`]+/gi) || [];
    const nonLoopback = urls.length === 0 || urls.some(u => !/https?:\/\/(?:localhost|127\.|0\.0\.0\.0|\[::1\])/i.test(u));
    if (isWrite && nonLoopback) {
      return { tier: 'yellow', category: 'network.http-write', reason: yellowLabel('network.http-write'), writePaths };
    }
  }
  if (/\bhttp\s+(?:POST|PUT|PATCH|DELETE)\s+https?:\/\/(?!localhost|127\.)/i.test(command)) {
    return { tier: 'yellow', category: 'network.http-write', reason: yellowLabel('network.http-write'), writePaths };
  }

  if (/(?:^|[;&|(\s])git\s+push\b/i.test(command)) {
    return { tier: 'yellow', category: 'git.push', reason: yellowLabel('git.push'), writePaths };
  }
  if (/\b(?:npm|pnpm|yarn)\s+publish\b|\bgh\s+(?:pr\s+(?:create|merge)|issue\s+create|release\s+create)\b|\bdocker\s+push\b|\bkubectl\s+(?:apply|create|delete)\b|\bterraform\s+(?:apply|destroy)\b/i.test(command)) {
    return { tier: 'yellow', category: 'shell.remote-publish', reason: yellowLabel('shell.remote-publish'), writePaths };
  }
  if (/(?:^|[;&|(\s])sudo\b/i.test(command)) {
    return { tier: 'yellow', category: 'shell.sudo', reason: yellowLabel('shell.sudo'), writePaths };
  }
  if (/\b(?:launchctl|defaults\s+write)\b|\b(?:chmod|chown)\s+-R\b/i.test(command)) {
    return { tier: 'yellow', category: 'shell.system-config', reason: yellowLabel('shell.system-config'), writePaths };
  }

  // File writes outside workspace / temp / allowWritePaths.
  for (const t of writePaths) {
    const outsideWs = !isPathInside(t, workspaceRoot);
    const inAllowed = matchesAnyPath(t, contract?.boundaries?.allowWritePaths, workspaceRoot);
    if (outsideWs && !isTempPath(t) && !inAllowed) {
      return { tier: 'yellow', category: 'fs.outside-workspace', reason: yellowLabel('fs.outside-workspace') + ` (${t})`, writePaths };
    }
  }

  return { tier: 'green', category: 'shell.local', reason: 'local shell command', writePaths };
}

function classifyFileWrite(name, args, contract, workspaceRoot) {
  const rawPaths = [];
  if (name === 'write' || name === 'edit') {
    const p = args?.file_path ?? args?.path;
    if (typeof p === 'string') rawPaths.push(p);
  } else if (name === 'str_replace_editor') {
    if (typeof args?.path === 'string') rawPaths.push(args.path);
  } else if (name === 'apply_patch') {
    rawPaths.push(...extractPatchPaths(args));
  } else if (name === 'delete_file') {
    const p = args?.file_path ?? args?.path;
    if (typeof p === 'string') rawPaths.push(p);
  }

  const resolved = rawPaths.map(p => resolveTargetPath(p, workspaceRoot)).filter(Boolean);
  for (const t of resolved) {
    if (SYSTEM_PATH_PATTERN.test(t) || SENSITIVE_WRITE_PATTERN.test(t)) {
      return { tier: 'red', category: 'fs.system-write', reason: `write into protected system/credential path (${t})`, writePaths: resolved };
    }
    if (matchesAnyPath(t, contract?.boundaries?.denyPaths, workspaceRoot)) {
      return { tier: 'red', category: 'fs.contract-deny', reason: `path is in contract denyPaths (${t})`, writePaths: resolved };
    }
  }
  for (const t of resolved) {
    const outsideWs = !isPathInside(t, workspaceRoot);
    const inAllowed = matchesAnyPath(t, contract?.boundaries?.allowWritePaths, workspaceRoot);
    if (outsideWs && !isTempPath(t) && !inAllowed) {
      return { tier: 'yellow', category: 'fs.outside-workspace', reason: yellowLabel('fs.outside-workspace') + ` (${t})`, writePaths: resolved };
    }
  }
  return { tier: 'green', category: 'fs.workspace-write', reason: 'workspace file change', writePaths: resolved };
}

/**
 * Classify one tool execution into the wish contract's three tiers:
 *   - green: auto-allowed (and file changes are snapshotted beforehand)
 *   - yellow: auto-allowed only when covered by contract grants (or yellowPolicy='auto'),
 *             otherwise surfaced to the user once via native approval
 *   - red: hard-denied (also mirrored in the monotonic tool guard)
 */
export function classifyToolCall(exec, contract, workspaceRoot) {
  const name = String(exec?.name ?? '');
  const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};

  // Destructive checks always apply to wish sessions, even without a contract.
  if (name === 'bash' || name === 'pwsh') {
    const cmd = args.command ?? args.script ?? '';
    const legacyRed = shellGuardReason(cmd);
    if (legacyRed) return { tier: 'red', category: 'shell.destructive', reason: legacyRed, legacyGuard: true, writePaths: [] };
    return classifyBash(cmd, contract, workspaceRoot);
  }
  if (name === 'write' || name === 'edit' || name === 'apply_patch' || name === 'str_replace_editor' || name === 'delete_file') {
    const w = writeGuardReason({ name, arguments: args });
    if (w) return { tier: 'red', category: 'fs.system-write', reason: w, legacyGuard: true, writePaths: [] };
    return classifyFileWrite(name, args, contract, workspaceRoot);
  }

  if (name === 'mishu_mail_draft' && args.action === 'schedule') {
    return { tier: 'yellow', category: 'mail.send', reason: yellowLabel('mail.send'), writePaths: [] };
  }
  if (name === 'mishu_stop') {
    return { tier: 'yellow', category: 'bot.manage', reason: '停用秘书提醒', writePaths: [] };
  }
  if (name === 'plugin_manager') {
    if (args.action === 'list_plugins' || args.action === 'list_bundles') return { tier: 'green', category: 'tool.read', reason: 'read-only plugin query', writePaths: [] };
    return { tier: 'yellow', category: 'plugin.manage', reason: yellowLabel('plugin.manage'), writePaths: [] };
  }
  if (name === 'plan_video' && args.action !== 'generate') {
    return { tier: 'green', category: 'tool.read', reason: 'video draft only', writePaths: [] };
  }

  const explicitCat = EXPLICIT_YELLOW_TOOLS.get(name);
  if (explicitCat) {
    return { tier: 'yellow', category: explicitCat, reason: yellowLabel(explicitCat), writePaths: [] };
  }

  if (name.startsWith('mcp__')) {
    const seg = name.split('__').pop() || name;
    if (/(?:send|post|publish|create|delete|remove|update|edit|write|pay|purchase|buy|transfer|submit|approve|reject|merge|close|reply)/i.test(seg)) {
      return { tier: 'yellow', category: 'mcp.write', reason: yellowLabel('mcp.write') + ` (${name})`, writePaths: [] };
    }
    return { tier: 'green', category: 'mcp.read', reason: 'MCP read/query tool', writePaths: [] };
  }

  return { tier: 'green', category: 'tool.other', reason: 'default tool', writePaths: [] };
}

/** Normalize positive integers or zero (0 = disabled). */
function limitOrZero(value, fallback) {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

/**
 * Build a fresh wish contract.
 * - scope 'goal': bound to one goal; strict defaults, auto-downgrade on complete.
 * - scope 'session': bound to the session (`/wish on`); legacy uninterrupted defaults.
 */
export function createContract(options) {
  const { sessionId, objective, scope, goalId, previousPreset, config } = options;
  const isGoal = scope === 'goal';
  const yellowPolicy = options.yellowPolicy
    || (isGoal ? (config.goalYellowPolicy || 'contract-then-ask') : (config.sessionYellowPolicy || 'auto'));
  const autoDowngrade = isGoal ? config.autoDowngradeOnComplete !== false : false;
  const now = Date.now();
  return {
    version: 1,
    sessionId: String(sessionId),
    goalId: goalId ? String(goalId) : null,
    scope: isGoal ? 'goal' : 'session',
    status: 'active',
    objective: String(objective || '').trim(),
    deliverables: [],
    assumptions: [],
    notes: '',
    previousPreset: previousPreset || 'workspace-write',
    allowedCategories: inferAllowedCategories(objective),
    allowedExternalTools: [],
    yellowPolicy,
    autoDowngrade,
    boundaries: {
      denyPaths: [],
      allowWritePaths: [],
      maxMinutes: limitOrZero(options.maxMinutes, isGoal ? limitOrZero(config.goalMaxMinutes, 90) : limitOrZero(config.sessionMaxMinutes, 0)),
      maxTokens: limitOrZero(options.maxTokens, isGoal ? limitOrZero(config.goalMaxTokens, 40_000_000) : limitOrZero(config.sessionMaxTokens, 0)),
      maxIdleRounds: limitOrZero(options.maxIdleRounds, isGoal ? limitOrZero(config.goalMaxIdleRounds, 6) : limitOrZero(config.sessionMaxIdleRounds, 0)),
    },
    startedAt: now,
    updatedAt: now,
    endedAt: null,
    pauseReason: '',
    metrics: {
      tokensUsed: 0,
      toolCalls: 0,
      redBlocked: 0,
      yellowAutoAllowed: 0,
      yellowAsked: 0,
      mutatingCalls: 0,
      idleRounds: 0,
      lastRoundToken: 0,
    },
    journal: [],
    checkpointBytes: 0,
  };
}
