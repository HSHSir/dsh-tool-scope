// dsh-tool-scope 0.3.0 按需加载冒烟测试：
// 假 ctx + 假 agent，验证「默认只留核心 → loader 检索 → 加载后掩码变短 → 切回 off 全恢复」。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-scope-od-'));
process.env.DSH_HOME = home;

const mod = await import('../lib/index.js');

const SCHEMAS = [
  { name: 'pwsh', description: 'run powershell', parameters: { type: 'object' } },
  { name: 'read', description: 'read a file', parameters: { type: 'object' } },
  { name: 'mcp__rea__xrefs', description: 'cross references', parameters: { type: 'object' } },
  { name: 'mcp__rea__open_binary', description: 'open a binary', parameters: { type: 'object' } },
  { name: 'mcp__wincu__click', description: 'click on screen', parameters: { type: 'object' } },
];

/** 每次 restrict() 收到的 deny（按时间顺序），disposer 记成 'disposed'。 */
const restricted = [];
const agent = {
  id: 'agent-1',
  ctx: {
    tools: {
      restrict(filter) {
        restricted.push([...filter.deny]);
        return () => restricted.push('disposed');
      },
      names() {
        return { restrictable: new Set(SCHEMAS.map((entry) => entry.name)), known: new Set() };
      },
    },
  },
};

/** 插件注册进来的工具定义（主要找 tool_scope_load）。 */
const registered = new Map();
const sections = new Map();
const handlers = new Map();

const tools = {
  name: 'tools',
  names: () => ({ restrictable: new Set(SCHEMAS.map((entry) => entry.name)), known: new Set() }),
  register(definition) {
    registered.set(definition.name, definition);
    return () => registered.delete(definition.name);
  },
};
const agents = { name: 'agents', list: () => [agent] };
const webServer = {
  name: 'webServer',
  port: 1234,
  protocol: 'http:',
  register(entry) {
    handlers.set(entry.path, entry.handler);
    return () => handlers.delete(entry.path);
  },
};
const systemPrompt = {
  name: 'systemPrompt',
  section(definition) {
    sections.set(definition.name, definition);
    return () => sections.delete(definition.name);
  },
};

const ctx = {
  tools,
  agents,
  on: () => () => {},
  effect: (fn) => fn(),
  inject: (names, callback) => {
    if (names.includes('webServer')) callback({ effect: (fn) => fn(), webServer });
    if (names.includes('systemPrompt')) callback({ effect: (fn) => fn(), systemPrompt });
  },
};

mod.apply(ctx, {});

const call = (method, body) => {
  const handler = handlers.get('/tool-scope/state');
  assert.ok(handler, 'handler must be registered');
  const headers = { host: '127.0.0.1:1234', 'sec-fetch-site': 'same-origin' };
  if (body) {
    headers['content-type'] = 'application/json';
    headers['x-tool-scope'] = 'ui';
  }
  return new Promise((resolve, reject) => {
    const response = {
      statusCode: 0,
      writeHead(code, hdrs) { this.statusCode = code; this.headers = hdrs; },
      end(text) {
        try { resolve({ status: this.statusCode, json: JSON.parse(text) }); } catch (error) { reject(error); }
      },
    };
    const request = {
      method,
      headers,
      socket: { remoteAddress: '127.0.0.1', localPort: 1234 },
      on(event, cb) {
        if (event === 'data' && body) cb(Buffer.from(JSON.stringify(body)));
        if (event === 'end') cb();
      },
      once(event, cb) { if (event === 'end') cb(); },
    };
    Promise.resolve(handler(request, response)).catch(reject);
  });
};

const loader = registered.get('tool_scope_load');
assert.ok(loader, 'tool_scope_load must be registered even in off mode');

// 1. 默认 off：不挂掩码，提示词目录为空
assert.equal(restricted.length, 0, 'off mode with nothing disabled must not call restrict()');
const section = sections.get('tool:tool-scope-ondemand');
assert.ok(section, 'catalog section must be registered');
assert.equal(section.text({ scope: agent }), '', 'off mode renders no catalog');

// 2. 切到按需模式：只剩核心（pwsh/read），三个 MCP 工具全被 deny
const on = await call('POST', { mode: 'ondemand' });
assert.equal(on.status, 200);
assert.equal(on.json.mode, 'ondemand');
assert.deepEqual(
  restricted.at(-1),
  ['mcp__rea__open_binary', 'mcp__rea__xrefs', 'mcp__wincu__click'],
  'on-demand leaves only core tools visible',
);
assert.equal(on.json.ondemand.core, 2, 'pwsh + read are core');
assert.equal(on.json.ondemand.loadable, 3, 'three tools stay loadable');
assert.equal(on.json.stats.visible, 2, 'only the two core tools reach the request');

// 3. 目录段此时有内容，且按组汇总
const catalog = section.text({ scope: agent });
assert.match(catalog, /按需工具目录/);
assert.match(catalog, /tool_scope_load/);
assert.match(catalog, /rea（2 个）/);
assert.match(catalog, /wincu（1 个）/);
assert.doesNotMatch(catalog, /pwsh/, 'core tools are not listed as loadable');

// 4. 检索
const searched = await loader.execute({ query: 'rea' }, { agent });
assert.match(searched, /mcp__rea__xrefs/);
assert.match(searched, /mcp__rea__open_binary/);
assert.doesNotMatch(searched, /mcp__wincu__click/);

const empty = await loader.execute({ query: '不存在的关键词' }, { agent });
assert.match(empty, /没有匹配/);

// 5. 加载：加载后掩码立刻变短
const loaded = await loader.execute({ tools: ['mcp__rea__xrefs'] }, { agent });
assert.match(loaded, /已加载：mcp__rea__xrefs/);
assert.deepEqual(
  restricted.at(-1),
  ['mcp__rea__open_binary', 'mcp__wincu__click'],
  'a loaded tool disappears from the deny list',
);

// 6. 重复加载与未知名字
const again = await loader.execute({ tools: ['mcp__rea__xrefs', 'nope__missing'] }, { agent });
assert.match(again, /本来就在：mcp__rea__xrefs/);
assert.match(again, /不在册：nope__missing/);

// 7. 快照同步
const snapshot = await call('GET');
assert.equal(snapshot.json.ondemand.core, 2);
assert.equal(snapshot.json.ondemand.loadable, 3, 'loadable counts every non-core tool');
assert.equal(snapshot.json.ondemand.loaded, 1, 'one tool moved from loadable to loaded');
assert.deepEqual(snapshot.json.coreGroups, ['builtin'], 'builtin is the default resident group');
assert.deepEqual(snapshot.json.coreTools, [], 'no individual tool is pinned by default');
assert.equal(
  snapshot.json.tools.find((tool) => tool.name === 'pwsh').core,
  true,
  'snapshot exposes the absolute core state of every tool',
);

// 7b. 组整体常驻时，组内单个工具仍可切回按需（例外表 excludedCoreTools）
const excepted = await call('POST', {
  coreGroups: ['builtin'],
  coreTools: [],
  excludedCoreTools: ['pwsh'],
});
assert.equal(excepted.status, 200);
assert.deepEqual(excepted.json.excludedCoreTools, ['pwsh'], 'the exception list is persisted and echoed back');
assert.equal(excepted.json.ondemand.core, 1, 'read stays resident while pwsh opts out');
assert.equal(
  excepted.json.tools.find((tool) => tool.name === 'pwsh').core,
  false,
  'per-tool core state follows the exception, not the group',
);
assert.ok(restricted.at(-1).includes('pwsh'), 'the opted-out tool goes back into the deny mask');

const restored = await call('POST', { excludedCoreTools: [] });
assert.equal(restored.json.ondemand.core, 2, 'clearing the exception brings the tool back to resident');
assert.equal(
  restored.json.tools.find((tool) => tool.name === 'pwsh').core,
  true,
  'core state returns to true once the exception is cleared',
);

// 8. 关掉常驻组：除已加载的那个外全部藏起来
const bare = await call('POST', { coreGroups: [], coreTools: [] });
assert.equal(bare.status, 200);
assert.deepEqual(bare.json.coreGroups, []);
assert.equal(bare.json.ondemand.core, 0);
assert.equal(
  restricted.at(-1).length,
  SCHEMAS.length - 1,
  'an empty core hides every tool except the one this agent already loaded',
);

// 9. 切回 off：掩码解除
const off = await call('POST', { mode: 'off', coreGroups: ['builtin'], coreTools: ['pwsh'] });
assert.equal(off.json.mode, 'off');
assert.equal(off.json.ondemand, null);
assert.ok(restricted.slice(restricted.lastIndexOf('disposed')).length > 0, 'off mode disposes the mask');

// 10. 落盘与重启读回
const saved = JSON.parse(fs.readFileSync(path.join(home, 'tool-scope', 'config.json'), 'utf8'));
assert.equal(saved.version, 2);
assert.equal(saved.mode, 'off');
assert.deepEqual(saved.coreGroups, ['builtin']);
assert.deepEqual(saved.coreTools, ['pwsh']);

const reopened = await (async () => {
  mod.apply({ ...ctx, effect: (fn) => fn() }, {});
  return call('GET');
})();
assert.equal(reopened.json.mode, 'off');
assert.deepEqual(reopened.json.coreGroups, ['builtin']);
assert.deepEqual(reopened.json.coreTools, ['pwsh']);

// 11. 非法 mode
const bad = await call('POST', { mode: 'whatever' });
assert.equal(bad.status, 400);

fs.rmSync(home, { recursive: true, force: true });
console.log('ondemand OK');
