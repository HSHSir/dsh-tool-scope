// dsh-tool-scope 宿主半侧冒烟测试：不启动 DSH，用假 ctx 验证开关表 + HTTP 桥 + 掩码。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-scope-'));
process.env.DSH_HOME = home;

const mod = await import('../lib/index.js');

const SCHEMAS = [
  { name: 'pwsh', description: 'run powershell', parameters: { type: 'object' } },
  { name: 'read_image', description: 'read an image', parameters: { type: 'object' } },
  { name: 'mcp__rea__xrefs', description: 'xrefs', parameters: { type: 'object', properties: { a: { type: 'string' } } } },
  { name: 'mcp__rea__open_binary', description: 'open', parameters: { type: 'object' } },
  { name: 'mcp__wincu__click', description: 'click', parameters: { type: 'object' } },
];

const restricted = [];
const agent = {
  id: 'agent-1',
  ctx: {
    tools: {
      restrict(filter) {
        restricted.push([...filter.deny]);
        return () => restricted.push('disposed');
      },
    },
  },
};

const handlers = new Map();
const tools = { name: 'tools', schemas: () => SCHEMAS, register: () => {} };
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

const ctx = {
  tools,
  agents,
  on: () => () => {},
  effect: (fn) => {
    const dispose = fn();
    return dispose;
  },
  inject: (names, callback) => {
    if (names.includes('webServer')) callback({ effect: (fn) => fn(), webServer });
  },
};

mod.apply(ctx, {});

// 1. 初始全开：不应挂任何掩码
assert.equal(restricted.length, 0, 'empty disabled set must not call restrict()');

// 2. GET 快照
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

const initial = await call('GET');
assert.equal(initial.status, 200);
assert.equal(initial.json.stats.total, 5);
assert.equal(initial.json.stats.disabled, 0);
assert.equal(initial.json.groups.length, 3); // builtin / mcp:rea / mcp:wincu
assert.ok(initial.json.stats.chars > 0);

// 3. 关掉整组 rea
const afterGroup = await call('POST', { disabledGroups: ['mcp:rea'] });
assert.equal(afterGroup.status, 200);
assert.equal(afterGroup.json.stats.disabled, 2);
assert.deepEqual(restricted[0], ['mcp__rea__open_binary', 'mcp__rea__xrefs']);

// 4. 再关一个单工具
const afterTool = await call('POST', { disabledGroups: ['mcp:rea'], disabledTools: ['pwsh'] });
assert.equal(afterTool.json.stats.disabled, 3);
assert.deepEqual(restricted.at(-1), ['mcp__rea__open_binary', 'mcp__rea__xrefs', 'pwsh']);

// 5. 落盘
const file = path.join(home, 'tool-scope', 'config.json');
const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
assert.deepEqual(saved.disabledGroups, ['mcp:rea']);
assert.deepEqual(saved.disabledTools, ['pwsh']);

// 6. 拒绝非本机 / 无自定义头
const denied = await (async () => {
  const handler = handlers.get('/tool-scope/state');
  let out;
  const response = { writeHead(c) { this.statusCode = c; }, end(t) { out = { status: this.statusCode, json: JSON.parse(t) }; } };
  const request = { method: 'POST', headers: { host: '127.0.0.1:1234', 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.1', localPort: 1234 }, on(e, cb) { if (e === 'data') cb(Buffer.from('{}')); }, once(e, cb) { if (e === 'end') cb(); } };
  await handler(request, response);
  return out;
})();
assert.equal(denied.status, 403);

// 7. 重启后读回
const reopened = await (async () => {
  const fresh = { ...ctx, effect: (fn) => fn() };
  mod.apply(fresh, {});
  return call('GET');
})();
assert.equal(reopened.json.stats.disabled, 3, 'state must survive a restart');

fs.rmSync(home, { recursive: true, force: true });
console.log('smoke OK');