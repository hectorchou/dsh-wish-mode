/**
 * Direction 1 — bounded wish contract integration tests.
 *
 * Exercises the plugin against a faithful model of DSH's tool pipeline:
 *   tools/pre-execute -> (if ask) approval/request -> ctx.tools.guard -> tool body -> tools/result
 *
 * Run: node test/contract.test.mjs
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const tempHome = mkdtempSync(join(tmpdir(), 'wish-contract-home-'));
const workspace = mkdtempSync(join(tmpdir(), 'wish-contract-ws-'));
process.env.DSH_HOME = tempHome;

const host = await import(pathToFileURL(join(root, 'index.js')).href);
const policy = await import(pathToFileURL(join(root, 'policy.js')).href);

let passed = 0;
function assert(condition, message) {
  if (!condition) {
    console.error('FAIL: ' + message);
    process.exitCode = 1;
  } else {
    passed += 1;
    console.log('ok: ' + message);
  }
}

// Same restricted JSON Schema subset enforced by DSH tools.
const TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const KEYWORDS = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'description', 'title', 'default', 'examples']);
function checkSchema(node, path) {
  const problems = [];
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    if (node !== undefined) problems.push(`${path}: not an object schema`);
    return problems;
  }
  for (const key of Object.keys(node)) if (!KEYWORDS.has(key)) problems.push(`${path}: unsupported keyword ${key}`);
  if (node.type !== undefined && !TYPES.has(node.type)) problems.push(`${path}: bad type ${node.type}`);
  if (node.type === 'object') {
    if (node.properties !== undefined) {
      for (const [key, child] of Object.entries(node.properties)) problems.push(...checkSchema(child, `${path}.${key}`));
    }
    if (node.required !== undefined) {
      if (!Array.isArray(node.required)) problems.push(`${path}: required must be array`);
      else for (const key of node.required) if (!node.properties || !(key in node.properties)) problems.push(`${path}: required ${key} has no property`);
    }
    if (node.additionalProperties !== undefined && typeof node.additionalProperties !== 'boolean') problems.push(`${path}: additionalProperties must be boolean`);
  }
  if (node.type === 'array' && node.items !== undefined) problems.push(...checkSchema(node.items, `${path}[]`));
  if (node.enum !== undefined && node.enum.length === 0) problems.push(`${path}: enum empty`);
  return problems;
}

function makeHarness(rawConfig = {}) {
  const listeners = new Map();
  const tools = new Map();
  const guards = [];
  const commands = new Map();
  const sections = [];
  const effects = [];
  const timers = [];

  const state = {
    preset: 'workspace-write',
    goal: null,
    humanApprovals: [],
    humanDecision: 'allowed-once',
    executedTools: [],
    goalPauses: 0,
    goalBlocks: [],
    cancels: 0,
    promptText: '',
  };

  const session = { id: 's-' + randomUUID().slice(0, 8), header: { cwd: workspace } };
  const agent = {
    id: session.id,
    session,
    followup() {},
    cancel() { state.cancels += 1; },
  };

  const presets = {
    current: () => state.preset,
    set: (_s, name) => { state.preset = name; },
  };

  const goals = {
    get: () => state.goal,
    create: (_a, req) => {
      state.goal = {
        id: 'g-' + randomUUID().slice(0, 8), revision: 1, objective: req.objective,
        maxGoalRounds: req.maxGoalRounds || 256, phase: 'active', roundsStarted: 0, activation: 'armed',
      };
      return state.goal;
    },
    edit: (_a, ref, patch) => { state.goal = { ...state.goal, ...patch, revision: state.goal.revision + 1 }; return state.goal; },
    pause: () => { state.goalPauses += 1; state.goal = { ...state.goal, phase: 'paused', activation: 'disarmed' }; return state.goal; },
    resume: () => { state.goal = { ...state.goal, phase: 'active', activation: 'armed' }; return state.goal; },
    block: (_a, _ref, reason) => { state.goalBlocks.push(reason); state.goal = { ...state.goal, phase: 'blocked', activation: 'disarmed', blockedReason: reason }; return state.goal; },
    complete: () => {
      state.goal = { ...state.goal, phase: 'complete', activation: 'disarmed' };
      emit('goal/changed', { agent });
      return state.goal;
    },
  };

  function on(name, listener, options) {
    if (!listeners.has(name)) listeners.set(name, []);
    listeners.get(name).push({ listener, prepend: options?.prepend === true });
    return () => {};
  }

  function ordered(name) {
    const list = listeners.get(name) || [];
    return [...list.filter(l => l.prepend), ...list.filter(l => !l.prepend)].map(x => x.listener);
  }

  function waterfall(name, arg, finalNext) {
    const fns = ordered(name);
    const run = (idx) => {
      if (idx >= fns.length) return Promise.resolve(finalNext());
      return fns[idx](arg, () => run(idx + 1));
    };
    return run(0);
  }

  function emit(name, payload, second) {
    for (const fn of ordered(name)) {
      try { fn(payload, second); } catch (e) { console.error('listener error in ' + name, e); }
    }
  }

  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    effect(fn) { const d = fn(); effects.push(d); return d; },
    on,
    get(service) {
      if (service === 'permissionPresets') return presets;
      if (service === 'planMode') return { set() {} };
      if (service === 'workingDirectory') return { get: () => workspace };
      return undefined;
    },
    tools: {
      register(def) { tools.set(def.name, def); return () => {}; },
      guard(fn) { guards.push(fn); return () => {}; },
    },
    systemPrompt: {
      section(sec) { sections.push(sec); return () => {}; },
      getSectionOrder() { return 2400; },
    },
    commands: { register(def) { commands.set(def.name, def); return () => {}; } },
    agents: { list: () => [agent], get: () => agent },
    sessions: {},
    goals,
  };

  // Capture fuse timer callback deterministically.
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  globalThis.setInterval = (fn) => { timers.push(fn); return { unref() {} }; };
  globalThis.clearInterval = () => {};
  try {
    host.apply(ctx, rawConfig);
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  }

  const runCommand = (rawInput) => commands.get('wish').handler({ agent, rawInput });

  /** Simulate DSH pipeline order for one tool call. */
  async function callTool(name, args) {
    const exec = { name, arguments: args, callId: randomUUID(), agent, signal: new AbortController().signal };
    const gate = await waterfall('tools/pre-execute', exec, () => ({ kind: 'allow' }));
    let decision = gate;
    if (gate.kind === 'ask') {
      const outcome = await waterfall('approval/request', {
        agent, toolName: exec.name, callId: exec.callId, reason: gate.reason, signal: exec.signal,
      }, async () => {
        state.humanApprovals.push({ toolName: name, reason: gate.reason });
        return state.humanDecision;
      });
      decision = outcome === 'allowed-once' ? { kind: 'allow' } : { kind: 'deny', reason: 'approval ' + outcome };
    }
    if (decision.kind === 'allow') {
      for (const g of guards) {
        const denial = g(exec);
        if (denial) { decision = { kind: 'deny', reason: denial.reason }; break; }
      }
    }
    if (decision.kind !== 'allow') {
      return { ok: false, code: decision.info?.code, reason: decision.reason || '' };
    }
    // Simulate side effects ONLY inside the temp workspace (never touch host files).
    if (name === 'write' && policy.isPathInside(args.file_path, workspace)) writeFileSync(args.file_path, args.content ?? '', 'utf8');
    state.executedTools.push(name);
    const result = { isError: false, content: [] };
    emit('tools/result', exec, result);
    return { ok: true };
  }

  return { ctx, state, agent, runCommand, callTool, emit, timers, tools, sections, goals, presets, effects };
}

// ── 1. Pure policy classification ────────────────────────────────────────────
assert(policy.classifyToolCall({ name: 'write', arguments: { file_path: join(workspace, 'a.txt') } }, null, workspace).tier === 'green', 'policy: write inside workspace is green');
assert(policy.classifyToolCall({ name: 'mishu_mail_send', arguments: { to: 'x@y.z' } }, null, workspace).tier === 'yellow', 'policy: mail send is yellow');
assert(policy.classifyToolCall({ name: 'bash', arguments: { command: 'curl -X POST https://api.example.com/x -d a=1' } }, null, workspace).category === 'network.http-write', 'policy: curl POST to external host is network.http-write');
assert(policy.classifyToolCall({ name: 'bash', arguments: { command: 'curl -X POST http://127.0.0.1:3000/api' } }, null, workspace).tier === 'green', 'policy: curl POST to localhost is green');
assert(policy.classifyToolCall({ name: 'bash', arguments: { command: 'git push origin main' } }, null, workspace).category === 'git.push', 'policy: git push is git.push category');
assert(policy.classifyToolCall({ name: 'write', arguments: { file_path: join(workspace, '.credentials.yaml') } }, null, workspace).tier === 'red', 'policy: writing credential file is red');
assert(policy.classifyToolCall({ name: 'bash', arguments: { command: 'rm -rf /' } }, null, workspace).tier === 'red', 'policy: rm -rf / is red');
const inferred = policy.inferAllowedCategories('帮我写好周报后用邮件发给老板，顺便生成一张配图');
assert(inferred.includes('mail.send') && inferred.includes('media.image'), 'policy: objective keywords pre-authorize mentioned categories');

const patchPaths = policy.extractPatchPaths({ input: '*** Begin Patch\n*** Update File: src/a.ts\n*** Add File: src/b.ts\n*** End Patch' });
assert(patchPaths.length === 2 && patchPaths[0] === 'src/a.ts', 'policy: apply_patch paths extracted');

// ── 2. Goal-scoped wish: three-tier authorization & human escalation ──────────
const h1 = makeHarness();
const started = h1.runCommand('把构建脚本修好（请发邮件通知老板）');
assert(started && started.kind === 'success', 'goal wish: /wish <objective> succeeds');
assert(h1.state.preset === 'wish', 'goal wish: preset switched to wish');

// Model records deliverables via wish_contract in round 1.
const contractTool = h1.tools.get('wish_contract');
assert(contractTool !== undefined, 'wish_contract tool is registered');
assert(checkSchema(contractTool.parameters, 'p').length === 0 && checkSchema(contractTool.output.schema, 'o').length === 0, 'wish_contract schemas fit DSH subset');
const upd = await contractTool.execute({ action: 'update', deliverables: ['构建脚本通过测试'], assumptions: ['默认使用 Node 22'] }, { agent: h1.agent });
assert(upd.ok && upd.message.includes('构建脚本通过测试') && upd.message.includes('Node 22'), 'wish_contract update records deliverables and assumptions');

// Green write runs without human approval.
const greenWrite = await h1.callTool('write', { file_path: join(workspace, 'fix.js'), content: 'console.log(1)' });
assert(greenWrite.ok && h1.state.humanApprovals.length === 0, 'tier green: workspace write auto-runs without human prompt');

// Red write is blocked even if a later listener wanted to allow.
const redWrite = await h1.callTool('write', { file_path: '/etc/hosts', content: 'bad' });
assert(!redWrite.ok && h1.state.humanApprovals.length === 0, 'tier red: /etc/hosts write blocked without prompting user');

// Yellow NOT in contract (git push is not mentioned in objective -> wait, objective had 远端? No, '推送结果到远端' does NOT match 'git push' regex unless literal).
// Objective said 发邮件, so mail.send IS pre-authorized by objective.
const yellowAllowed = await h1.callTool('mishu_mail_send', { to: 'boss@example.com', text: 'done' });
assert(yellowAllowed.ok && h1.state.humanApprovals.length === 0, 'tier yellow (in contract via objective): mail.send auto-approved');

// Yellow NOT in contract: Telegram -> escalates once to human approval UI.
const yellowAsk = await h1.callTool('telegram_send', { text: 'hi', thread: '123' });
assert(yellowAsk.ok && h1.state.humanApprovals.length === 1 && h1.state.humanApprovals[0].toolName === 'telegram_send', 'tier yellow (out of contract): telegram_send asks human once via native approval');

// Second telegram also asks (no sticky memory unless allowed via /wish allow).
await h1.callTool('telegram_send', { text: 'hi2', thread: '123' });
assert(h1.state.humanApprovals.length === 2, 'tier yellow: repeated ungranted side effect asks each time until allowed');

// User grants telegram category via /wish allow; subsequent call auto-approved.
const allowRes = h1.runCommand('allow chat.telegram');
assert(allowRes.kind === 'success', '/wish allow chat.telegram succeeds');
const yellowNowAllowed = await h1.callTool('telegram_send', { text: 'hi3', thread: '123' });
assert(yellowNowAllowed.ok && h1.state.humanApprovals.length === 2, 'tier yellow: after /wish allow, matching tool auto-approved');

// If human rejects an out-of-contract yellow approval, tool must NOT execute.
h1.state.humanDecision = 'rejected';
const rejectedPr = await h1.callTool('pr_create', { title: 'x', body: 'y' });
assert(!rejectedPr.ok && !h1.state.executedTools.includes('pr_create'), 'tier yellow: human rejection prevents external side effect');
h1.state.humanDecision = 'allowed-once';

// ── 3. File checkpoint & /wish rollback ──────────────────────────────────────
const trackedFile = join(workspace, 'tracked.txt');
writeFileSync(trackedFile, 'ORIGINAL CONTENT', 'utf8');
await h1.callTool('write', { file_path: trackedFile, content: 'MODIFIED BY WISH' });
await h1.callTool('write', { file_path: join(workspace, 'created-by-wish.txt'), content: 'NEW FILE' });
assert(readFileSync(trackedFile, 'utf8') === 'MODIFIED BY WISH', 'checkpoint: target file modified before rollback');
const rb = h1.runCommand('rollback');
assert(rb.kind === 'success' && readFileSync(trackedFile, 'utf8') === 'ORIGINAL CONTENT', '/wish rollback restores pre-wish content of modified file');
assert(!existsSync(join(workspace, 'created-by-wish.txt')), '/wish rollback removes file created during wish');

// Contract denyPaths -> red block.
const protectedDir = join(workspace, 'protected');
mkdirSync(protectedDir, { recursive: true });
h1.runCommand(`deny ${protectedDir}`);
const deniedByPath = await h1.callTool('write', { file_path: join(protectedDir, 'secret.txt'), content: 'x' });
assert(!deniedByPath.ok, '/wish deny path blocks subsequent writes into that directory');

// ── 4. Auto-downgrade on goal completion for goal-scoped contracts ────────────
h1.goals.complete();
assert(h1.state.goal.phase === 'complete' && h1.state.preset === 'workspace-write', 'goal-scoped: goal completion automatically restores previous preset');
const approvalsBeforeAfterDowngrade = h1.state.humanApprovals.length;
const postCompleteDecision = await h1.callTool('telegram_send', { text: 'after-downgrade' });
assert(postCompleteDecision.ok && h1.state.humanApprovals.length === approvalsBeforeAfterDowngrade, 'after auto-downgrade, wish policy no longer intercepts external tools (no wish prompt raised)');

// ── 5. Session-scoped (/wish on) keeps legacy behavior and does NOT auto-downgrade ──
const h2 = makeHarness();
h2.runCommand('on');
assert(h2.state.preset === 'wish', 'session-scoped: /wish on enables wish');
const mailNoContractGrant = await h2.callTool('mishu_mail_send', { to: 'anyone@example.com', text: 'auto' });
assert(mailNoContractGrant.ok && h2.state.humanApprovals.length === 0, 'session-scoped: yellow actions remain auto-approved by default (scheduled tasks safe)');
h2.goals.create(h2.agent, { objective: '每日例行检查' });
h2.goals.complete();
assert(h2.state.preset === 'wish', 'session-scoped: goal completion does NOT turn off Wish mode');
h2.runCommand('off');
assert(h2.state.preset === 'workspace-write', 'session-scoped: explicit /wish off restores preset');

// ── 6. Fuses: wall-clock time budget ──────────────────────────────────────────
const h3 = makeHarness({ goalMaxMinutes: 10, goalMaxIdleRounds: 0 });
h3.runCommand('做一个耗时超过限制的测试目标');
assert(h3.state.preset === 'wish', 'fuse setup: goal-scoped wish active');
const realNow = Date.now;
Date.now = () => realNow() + 11 * 60_000;
try {
  for (const fn of h3.timers) fn();
} finally {
  Date.now = realNow;
}
assert(h3.state.goal.phase === 'paused' && h3.state.preset === 'workspace-write', 'time fuse: pauses goal and restores previous preset');

// ── 7. Fuses: token budget ────────────────────────────────────────────────────
const h4 = makeHarness({ goalMaxTokens: 10000, goalMaxMinutes: 0, goalMaxIdleRounds: 0 });
h4.runCommand('做一个消耗 token 的目标');
h4.emit('session/event', h4.agent.session, { type: 'assistant/message', data: { usage: { inputTokens: 6000, outputTokens: 5000, cacheReadTokens: 0, cacheWriteTokens: 0 } } });
for (const fn of h4.timers) fn();
assert(h4.state.goal.phase === 'paused' && h4.state.preset === 'workspace-write', 'token fuse: exceeding token budget pauses goal and restores preset');

// ── 8. Fuses: consecutive no-progress rounds ──────────────────────────────────
const h5 = makeHarness({ goalMaxIdleRounds: 3, goalMaxMinutes: 0, goalMaxTokens: 0 });
h5.runCommand('做一个卡壳的目标');
for (let r = 0; r < 3; r += 1) {
  h5.emit('session/event', h5.agent.session, { type: 'user/message', data: { source: { kind: 'goal', goalId: h5.state.goal.id, revision: h5.state.goal.revision } } });
}
for (const fn of h5.timers) fn();
assert(h5.state.goal.phase === 'blocked' && h5.state.goal.blockedReason?.code === 'no-progress' && h5.state.preset === 'workspace-write', 'idle fuse: blocks goal with no-progress after N non-productive rounds and downgrades');

// Progress in a round resets the idle counter; 1 idle round does not trip threshold 2.
const h6 = makeHarness({ goalMaxIdleRounds: 2, goalMaxMinutes: 0, goalMaxTokens: 0 });
h6.runCommand('做一个先读再写的目标');
const goalRound = () => h6.emit('session/event', h6.agent.session, { type: 'user/message', data: { source: { kind: 'goal', goalId: h6.state.goal.id, revision: 1 } } });
goalRound();                       // round 1 boundary: 1 idle
await h6.callTool('write', { file_path: join(workspace, 'progress.txt'), content: 'step1' });
goalRound();                       // productive round resets idle to 0
goalRound();                       // 1 idle round only
for (const fn of h6.timers) fn();
assert(h6.state.goal.phase === 'active' && h6.state.preset === 'wish', 'idle fuse: one idle round after progress does NOT trip');
goalRound();                       // second consecutive idle round -> threshold 2
for (const fn of h6.timers) fn();
assert(h6.state.goal.phase === 'blocked' && h6.state.goal.blockedReason?.code === 'no-progress', 'idle fuse: two consecutive idle rounds trip threshold 2');

// Cleanup all per-harness intervals are fakes, remove temp directories.
rmSync(tempHome, { recursive: true, force: true });
rmSync(workspace, { recursive: true, force: true });
console.log(process.exitCode === 1 ? 'SOME CONTRACT CHECKS FAILED' : `ALL ${passed} CONTRACT CHECKS PASSED`);
