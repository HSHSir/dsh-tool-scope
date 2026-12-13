// 专门验证 DSH 0.3.x 的 ctx.tools.names() 形状（{restrictable: Set, known: Set}）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-scope03-'));
process.env.DSH_HOME = home;

const mod = await import('../lib/index.js');

const NAMES = {
  restrictable: new Set([
    'pwsh', 'read_image',
    'mcp__rea__xrefs', 'mcp__rea__open_binary',
    'mcp__wincu__click',
  ]),
  known: new Set([
    'pwsh', 'read_image',
    'mcp__rea__xrefs', 'mcp__rea__open_binary',
    'mcp__wincu__click',
  ]),
};

const restricted = [];
const agent = { id: 'a', ctx: { tools: { restrict: (f) => { restricted.push([...f.deny]); return () => {}; } } } };

// 0.3 的 tools 服务：只有 names()，没有 schemas()
const tools = { name: 'tools', names: () => NAMES, register: () => {} };
const handlers = new Map();
const webServer = { port: 3081, protocol: 'http:', register(e) { handlers.set(e.path, e.handler); return () => {}; } };
const ctx = {
  tools,
  agents: { name: 'agents', list: () => [agent] },
  on: () => () => {},
  effect: (fn) => fn(),
  inject: (n, cb) => { if (n.includes('webServer')) cb({ effect: (fn) => fn(), webServer }); },
};

mod.apply(ctx, {});

const call = (method, body) => new Promise((resolve) => {
  const headers = { host: '127.0.0.1:3081', 'sec-fetch-site': 'same-origin' };
  if (body) { headers['content-type'] = 'application/json'; headers['x-tool-scope'] = 'ui'; }
  const response = { writeHead(c) { this.statusCode = c; }, end(t) { resolve({ status: this.statusCode, json: JSON.parse(t) }); } };
  const request = {
    method, headers, socket: { remoteAddress: '127.0.0.1', localPort: 3081 },
    on(e, cb) { if (e === 'data' && body) cb(Buffer.from(JSON.stringify(body))); },
    once(e, cb) { if (e === 'end') cb(); },
  };
  handlers.get('/tool-scope/state')(request, response);
});

const initial = await call('GET');
assert.equal(initial.status, 200, 'GET must work with names() only');
assert.equal(initial.json.stats.total, 5);
assert.equal(initial.json.stats.disabled, 0);
assert.equal(initial.json.stats.tokens, null, 'no schema means tokens must be null, not a fabricated number');
assert.deepEqual(initial.json.groups.map((g) => g.id).sort(), ['builtin', 'mcp:rea', 'mcp:wincu']);

const after = await call('POST', { disabledGroups: ['mcp:rea'] });
assert.equal(after.json.stats.disabled, 2);
assert.deepEqual(restricted[0], ['mcp__rea__open_binary', 'mcp__rea__xrefs']);

const saved = JSON.parse(fs.readFileSync(path.join(home, 'tool-scope', 'config.json'), 'utf8'));
assert.deepEqual(saved.disabledGroups, ['mcp:rea']);

fs.rmSync(home, { recursive: true, force: true });
console.log('0.3 names() smoke OK');