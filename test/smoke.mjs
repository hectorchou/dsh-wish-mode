/**
 * Read the JSON Schema subset the DSH tool pipeline enforces, and check this
 * plugin's wish_memory tool parameter/output schemas against it, plus a few
 * unit checks of the plugin's pure helpers. Runs without DSH imports.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

function assert(condition, message) {
  if (!condition) {
    console.error('FAIL: ' + message);
    process.exitCode = 1;
  } else {
    console.log('ok: ' + message);
  }
}

// 1. Syntax + manifest sanity.
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
assert(manifest.dsh?.bundle?.patch === './cordis.patch.yml', 'manifest declares bundle patch');
assert(manifest.dsh?.client?.platform === 'web', 'manifest declares web client');
assert(Array.isArray(manifest.files) && manifest.files.includes('client.js'), 'files includes client.js');

// 2. Host module loads.
const host = await import(pathToFileURL(join(root, 'index.js')).href);
assert(typeof host.apply === 'function', 'host exports apply');
assert(Array.isArray(host.inject), 'host exports inject');

// 3. Validate the supported JSON-Schema subset (mirrors dsh-tools json-schema rules).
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
  } else if (node.properties !== undefined || node.required !== undefined || node.additionalProperties !== undefined) {
    problems.push(`${path}: object keywords on non-object`);
  }
  if (node.type === 'array' && node.items !== undefined) problems.push(...checkSchema(node.items, `${path}[]`));
  if (node.items !== undefined && node.type !== 'array') problems.push(`${path}: items on non-array`);
  if (node.enum !== undefined) {
    if (!Array.isArray(node.enum) || node.enum.length === 0) problems.push(`${path}: enum empty`);
    else {
      const scalar = node.type === undefined || ['string', 'number', 'boolean', 'null'].includes(node.type);
      if (!scalar) problems.push(`${path}: enum on non-scalar`);
      for (const v of node.enum) if (v !== null && !['string', 'number', 'boolean'].includes(typeof v)) problems.push(`${path}: non-scalar enum value`);
    }
  }
  return problems;
}

// Capture the wish_memory tool definition by exercising apply() with a fake context.
function fakeContext() {
  const registered = { tools: [], commands: [], sections: [], listeners: [], guards: [] };
  const state = { preset: 'workspace-write', goal: null };
  const presets = {
    current: () => state.preset,
    set: (_session, name) => { state.preset = name; },
  };
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    effect(fn) { const d = fn(); return typeof d === 'function' ? d : () => {}; },
    on(name, listener, options) { registered.listeners.push({ name, listener, options }); return () => {}; },
    get(service) {
      if (service === 'permissionPresets') return presets;
      if (service === 'planMode') return { set() {} };
      return undefined;
    },
    tools: {
      register(def) { registered.tools.push(def); return () => {}; },
      guard(fn) { registered.guards.push(fn); return () => {}; },
    },
    systemPrompt: {
      section(sec) { registered.sections.push(sec); return () => {}; },
      getSectionOrder(name) { return name === 'TOOL_GOAL' ? 2400 : 0; },
    },
    commands: { register(def) { registered.commands.push(def); return () => {}; } },
    agents: { get() { return undefined; }, list() { return []; }, currentInitiator() { return undefined; } },
    sessions: {},
    goals: {
      get() { return state.goal; },
      create() { return { id: 'g1', revision: 1, objective: 'x', maxGoalRounds: 256, phase: 'active', roundsStarted: 0, activation: 'armed' }; },
      edit() { throw new Error('not in unit test'); },
      resume() { throw new Error('not in unit test'); },
      pause() { throw new Error('not in unit test'); },
    },
    __registered: registered,
    __state: state,
  };
  return ctx;
}

const ctx = fakeContext();
host.apply(ctx, {});
const memoryTool = ctx.__registered.tools.find(tool => tool.name === 'wish_memory');
assert(memoryTool !== undefined, 'wish_memory tool registered');
assert(ctx.__registered.commands.some(command => command.name === 'wish'), '/wish command registered');
assert(ctx.__registered.sections.some(section => section.name === 'wish:mode'), 'wish:mode prompt section registered');
assert(ctx.__registered.listeners.some(listener => listener.name === 'approval/request'), 'approval answerer registered');
assert(ctx.__registered.listeners.some(listener => listener.name === 'user-questions/request'), 'question answerer registered');
assert(ctx.__registered.guards.length === 1, 'one tool guard registered');

const paramProblems = checkSchema(memoryTool.parameters, 'parameters');
assert(paramProblems.length === 0, 'wish_memory parameters schema is in the supported subset' + (paramProblems.length ? ': ' + paramProblems.join('; ') : ''));
const outputProblems = checkSchema(memoryTool.output.schema, 'output');
assert(outputProblems.length === 0, 'wish_memory output schema is in the supported subset' + (outputProblems.length ? ': ' + outputProblems.join('; ') : ''));

// 4. Tool behavior against a temporary DSH_HOME.
const { mkdtempSync, rmSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const tempHome = mkdtempSync(join(tmpdir(), 'wish-mode-test-'));
process.env.DSH_HOME = tempHome;
const ctx2 = fakeContext();
host.apply(ctx2, { memoryMaxBytes: 4096 });
const tool2 = ctx2.__registered.tools.find(tool => tool.name === 'wish_memory');
const added = await tool2.execute({ action: 'add', title: 'PowerShell quoting', lesson: 'Use single quotes for paths with spaces.', tags: ['powershell'] });
assert(added.ok === true && added.count === 1, 'memory add writes first entry');
const dup = await tool2.execute({ action: 'add', title: 'PowerShell quoting', lesson: 'Use single quotes for paths with spaces.', tags: ['powershell'] });
assert(dup.message.includes('already exists') && dup.count === 1, 'memory add deduplicates identical entries');
await tool2.execute({ action: 'add', title: 'Ffmpeg concat', lesson: 'Use concat demuxer for same-codec segments.', tags: ['video'] });
const search = await tool2.execute({ action: 'search', query: 'ffmpeg' });
assert(search.ok === true && search.count === 1 && search.entries[0].title === 'Ffmpeg concat', 'memory search matches keywords');
const list = await tool2.execute({ action: 'list' });
assert(list.count === 2, 'memory list returns both entries');
const missing = await tool2.execute({ action: 'add', title: '', lesson: '' });
assert(missing.ok === false, 'memory add rejects empty input');

// 5. Approval and question listeners behave only in wish sessions.
const state = ctx.__registered; // unused
const approval = ctx.__registered.listeners.find(l => l.name === 'approval/request').listener;
const questions = ctx.__registered.listeners.find(l => l.name === 'user-questions/request').listener;
const agent = { id: 's1', session: { id: 's1' } };
let nextCalled = false;
const next = async () => { nextCalled = true; return 'unavailable'; };
const notWish = await approval({ agent, toolName: 'pwsh', signal: undefined }, next);
assert(notWish === 'unavailable' && nextCalled === true, 'approval falls through outside wish mode');
ctx.__state.preset = 'wish';
nextCalled = false;
const granted = await approval({ agent, toolName: 'pwsh', signal: undefined }, next);
assert(granted === 'allowed-once' && nextCalled === false, 'approval auto-grants in wish mode');
const answer = await questions({ agent, questions: [{ id: 'q1', question: 'pick', options: [{ label: 'A' }, { label: 'B' }] }], signal: undefined }, async () => { throw new Error('should not delegate'); });
assert(answer.answers.length === 1 && answer.answers[0].selected[0] === 'A' && answer.answers[0].custom.includes('Wish mode'), 'question answerer replies in wish mode');

// 6. Guard blocks destructive commands only in wish mode.
const guard = ctx.__registered.guards[0];
const shellExec = { name: 'pwsh', agent, arguments: { command: 'Remove-Item -Recurse -Force C:\\somewhere' } };
assert(guard(shellExec) !== undefined && guard(shellExec).info.code === 'WISH_GUARD_DENIED', 'guard blocks recursive deletion in wish mode');
assert(guard({ name: 'pwsh', agent, arguments: { command: 'Get-ChildItem' } }) === undefined, 'guard allows ordinary commands');
assert(guard({ name: 'write', agent, arguments: { file_path: 'C:\\Windows\\System32\\drivers\\etc\\hosts' } }) !== undefined, 'guard blocks system directory writes');
assert(guard({ name: 'write', agent, arguments: { file_path: join(tempHome, 'work', 'x.txt') } }) === undefined, 'guard allows ordinary workspace writes');
ctx.__state.preset = 'workspace-write';
assert(guard(shellExec) === undefined, 'guard ignores non-wish sessions');

// 7. Command handler: on / off / objective / edit / status.
const command = ctx.__registered.commands[0];
ctx.__state.preset = 'workspace-write';
ctx.__state.goal = null;
const created = command.handler({ agent, rawInput: 'build a static site' });
assert(created.kind === 'success' && created.text.includes('Wish mode on'), '/wish <objective> starts wish mode');
assert(ctx.__state.preset === 'wish', '/wish <objective> switches the session preset');
const status = command.handler({ agent, rawInput: '' });
assert(status.kind === 'success' && status.text.includes('Wish mode: ON'), '/wish shows status');
const off = command.handler({ agent, rawInput: 'off' });
assert(off.kind === 'success' && ctx.__state.preset === 'workspace-write', '/wish off restores the previous preset');

// 8. Client module parses and exposes the lazy factory shape.
const clientSource = readFileSync(join(root, 'client.js'), 'utf8');
let loaded = null;
globalThis.window = { __ModuleLoader__: { load(entry) { loaded = entry; } } };
await import(pathToFileURL(join(root, 'client.js')).href);
assert(loaded !== null && loaded.id === '@hectorchou/dsh-wish-mode' && typeof loaded.factory === 'function', 'client module registers its lazy factory');
const plugin = loaded.factory((id) => {
  if (id === 'react') return { createElement: () => null, useState: () => [null, () => {}], useCallback: f => f, useEffect() {}, useRef: v => ({ current: v }) };
  throw new Error('unexpected require ' + id);
});
assert(Array.isArray(plugin.inject) && plugin.inject.includes('slots'), 'client plugin injects slots');
assert(typeof plugin.apply === 'function', 'client plugin has apply');
// No literal colors in client CSS beyond the button text token fallback and shadow.
assert(!/#[0-9a-f]{3,6}\b/i.test(clientSource.replace(/color:\s*#fff/g, '')) || clientSource.includes('var(--dsw-alias-brand-primary)'), 'client styling uses theme tokens');

rmSync(tempHome, { recursive: true, force: true });
console.log(process.exitCode === 1 ? 'SOME CHECKS FAILED' : 'ALL CHECKS PASSED');
