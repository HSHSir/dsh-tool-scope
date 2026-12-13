// dsh-tool-scope 启动期健壮性测试：
// 目标不是「功能对」，而是「任何一环坏了都不许把 DSH 拖下水」。
// 每条用例都对应一个真实会发生的坏输入：配置文件损坏、工具表读不到、
// systemPrompt 不存在、restrict 抛错、run_code 名字混进掩码。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const mod = await import('../lib/index.js');

/** 每个场景一个干净 HOME。 */
function freshHome(label) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `tool-scope-${label}-`));
  process.env.DSH_HOME = home;
  return home;
}

/** 最小可用 ctx；tools/agents/webServer/systemPrompt 都可按需替换。 */
function makeCtx(overrides = {}) {
  const registered = [];
  const handlers = new Map();
  const base = {
    tools: {
      names: () => ({ restrictable: new Set(), known: new Set() }),
      register(definition) {
        registered.push(definition);
        return () => {};
      },
    },
    agents: { list: () => [] },
    on: () => () => {},
    effect: (fn) => fn(),
    inject: () => {},
  };
  const ctx = { ...base, ...overrides };
  ctx.registered = registered;
  ctx.handlers = handlers;
  ctx.__webServer = overrides.webServer;
  return ctx;
}

const webServer = {
  port: 1234,
  protocol: 'http:',
  register(entry) {
    globalThis.__tsHandlers = globalThis.__tsHandlers || new Map();
    globalThis.__tsHandlers.set(entry.path, entry.handler);
    return () => {};
  },
};

const call = (method, body) => {
  const handler = globalThis.__tsHandlers?.get('/tool-scope/state');
  assert.ok(handler, 'handler must be registered');
  const headers = { host: '127.0.0.1:1234', 'sec-fetch-site': 'same-origin' };
  if (body) {
    headers['content-type'] = 'application/json';
    headers['x-tool-scope'] = 'ui';
  }
  return new Promise((resolve, reject) => {
    const response = {
      statusCode: 0,
      writeHead(code) { this.statusCode = code; },
      end(text) { try { resolve({ status: this.statusCode, json: JSON.parse(text) }); } catch (error) { reject(error); } },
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

// ---------- 1. config.json 是乱码：apply 不抛，退回默认 ----------
{
  const home = freshHome('garbage');
  fs.mkdirSync(path.join(home, 'tool-scope'), { recursive: true });
  fs.writeFileSync(path.join(home, 'tool-scope', 'config.json'), '{{{ not json', 'utf8');
  const ctx = makeCtx({ inject: (names, cb) => { if (names.includes('webServer')) cb({ effect: (fn) => fn(), webServer }); } });
  globalThis.__tsHandlers = new Map();
  assert.doesNotThrow(() => mod.apply(ctx, {}), 'a corrupted config must not break activation');
  const snapshot = await call('GET');
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.json.mode, 'off');
  assert.equal(snapshot.json.stats.total, 0);
}

// ---------- 2. config.json 是空文件 / coreTools 类型非法 ----------
{
  const home = freshHome('empty');
  fs.mkdirSync(path.join(home, 'tool-scope'), { recursive: true });
  fs.writeFileSync(path.join(home, 'tool-scope', 'config.json'), '', 'utf8');
  const ctx = makeCtx({ inject: (names, cb) => { if (names.includes('webServer')) cb({ effect: (fn) => fn(), webServer }); } });
  globalThis.__tsHandlers = new Map();
  assert.doesNotThrow(() => mod.apply(ctx, {}));

  fs.writeFileSync(path.join(home, 'tool-scope', 'config.json'), JSON.stringify({ mode: 'ondemand', coreTools: 'not-an-array' }), 'utf8');
  const ctx2 = makeCtx({ inject: (names, cb) => { if (names.includes('webServer')) cb({ effect: (fn) => fn(), webServer }); } });
  globalThis.__tsHandlers = new Map();
  assert.doesNotThrow(() => mod.apply(ctx2, {}), 'a non-array coreTools must not break activation');
  const snapshot = await call('GET');
  assert.equal(snapshot.json.mode, 'ondemand');
  assert.ok(Array.isArray(snapshot.json.coreTools), 'coreTools falls back to the built-in list');
}

// ---------- 3. 工具表读不到（names 抛错）：目录为空，HTTP 仍 200 ----------
{
  const home = freshHome('nonames');
  fs.mkdirSync(path.join(home, 'tool-scope'), { recursive: true });
  fs.writeFileSync(path.join(home, 'tool-scope', 'config.json'), JSON.stringify({ mode: 'ondemand' }), 'utf8');
  const ctx = makeCtx({
    tools: {
      names() { throw new Error('registry exploded'); },
      register() { return () => {}; },
    },
    inject: (names, cb) => { if (names.includes('webServer')) cb({ effect: (fn) => fn(), webServer }); },
  });
  globalThis.__tsHandlers = new Map();
  assert.doesNotThrow(() => mod.apply(ctx, {}), 'a broken tool registry must not break activation');
  const snapshot = await call('GET');
  assert.equal(snapshot.status, 200, 'the bridge still answers');
  assert.equal(snapshot.json.stats.total, 0);
}

// ---------- 4. run_code 混进在册名单：掩码里必须没有它 ----------
{
  const home = freshHome('runcode');
  const restricted = [];
  const agent = {
    ctx: {
      tools: {
        restrict(filter) { restricted.push([...filter.deny]); return () => {}; },
      },
    },
  };
  const names = ['run_code', 'pwsh', 'mcp__rea__xrefs'];
  const ctx = makeCtx({
    tools: {
      names: () => ({ restrictable: new Set(names), known: new Set() }),
      register() { return () => {}; },
    },
    agents: { list: () => [agent] },
    inject: (names2, cb) => { if (names2.includes('webServer')) cb({ effect: (fn) => fn(), webServer }); },
  });
  globalThis.__tsHandlers = new Map();
  fs.mkdirSync(path.join(home, 'tool-scope'), { recursive: true });
  fs.writeFileSync(path.join(home, 'tool-scope', 'config.json'), JSON.stringify({ mode: 'ondemand' }), 'utf8');
  assert.doesNotThrow(() => mod.apply(ctx, {}));
  const last = restricted.at(-1) ?? [];
  assert.ok(!last.includes('run_code'), `run_code must never reach restrict(); got ${JSON.stringify(last)}`);
  assert.ok(last.includes('mcp__rea__xrefs'), 'non-core tools are still masked');
}

// ---------- 5. systemPrompt 服务缺失 / 没有 section 方法 ----------
{
  freshHome('noprompt');
  const ctx = makeCtx({ inject: () => {} });
  assert.doesNotThrow(() => mod.apply(ctx, {}), 'a missing systemPrompt must not break activation');

  const ctx2 = makeCtx({ inject: (names, cb) => { if (names.includes('systemPrompt')) cb({ effect: (fn) => fn(), systemPrompt: {} }); } });
  assert.doesNotThrow(() => mod.apply(ctx2, {}), 'a systemPrompt without section() must not break activation');
}

// ---------- 6. restrict 抛错：只记日志，不冒泡 ----------
{
  const home = freshHome('restrict');
  fs.mkdirSync(path.join(home, 'tool-scope'), { recursive: true });
  fs.writeFileSync(path.join(home, 'tool-scope', 'config.json'), JSON.stringify({ mode: 'ondemand' }), 'utf8');
  const agent = {
    ctx: {
      tools: { restrict() { throw new Error('restrict refused'); } },
    },
  };
  const ctx = makeCtx({
    tools: {
      names: () => ({ restrictable: new Set(['pwsh', 'mcp__rea__xrefs']), known: new Set() }),
      register() { return () => {}; },
    },
    agents: { list: () => [agent] },
    inject: (names, cb) => { if (names.includes('webServer')) cb({ effect: (fn) => fn(), webServer }); },
  });
  globalThis.__tsHandlers = new Map();
  assert.doesNotThrow(() => mod.apply(ctx, {}), 'a refusing restrict() must not break activation');
  const snapshot = await call('GET');
  assert.equal(snapshot.status, 200);
}

// ---------- 7. loader 在工具表坏掉时返回文本，而不是抛 ----------
{
  freshHome('loadfail');
  let loader = null;
  const ctx = makeCtx({
    tools: {
      names: () => { throw new Error('boom'); },
      register(definition) { if (definition?.name === 'tool_scope_load') loader = definition; return () => {}; },
    },
  });
  mod.apply(ctx, {});
  assert.ok(loader, 'the loader is registered regardless of the registry state');
  const text = await loader.execute({ tools: ['mcp__rea__xrefs'] }, { agent: {} });
  assert.equal(typeof text, 'string');
  assert.match(text, /不在册/);
  const listing = await loader.execute({}, { agent: {} });
  assert.equal(typeof listing, 'string');
  assert.match(listing, /没有可加载的工具/);
}

// ---------- 8. 参数是垃圾：仍是文本返回 ----------
{
  freshHome('badargs');
  let loader = null;
  const ctx = makeCtx({
    tools: {
      names: () => ({ restrictable: new Set(['mcp__rea__xrefs']), known: new Set() }),
      register(definition) { if (definition?.name === 'tool_scope_load') loader = definition; return () => {}; },
    },
  });
  mod.apply(ctx, {});
  for (const args of [null, undefined, 42, 'x', [], { tools: 'not-an-array' }, { query: 123 }]) {
    const out = await loader.execute(args, undefined);
    assert.equal(typeof out, 'string', `args=${JSON.stringify(args)} must still answer text`);
  }
}

// ---------- 9. 卸载（dispose）不抛 ----------
{
  const home = freshHome('dispose');
  fs.mkdirSync(path.join(home, 'tool-scope'), { recursive: true });
  fs.writeFileSync(path.join(home, 'tool-scope', 'config.json'), JSON.stringify({ mode: 'ondemand' }), 'utf8');
  const disposers = [];
  const agent = { ctx: { tools: { restrict() { return () => {}; } } } };
  const track = (fn) => { const dispose = fn(); disposers.push(dispose); return dispose; };
  const ctx = makeCtx({
    tools: {
      names: () => ({ restrictable: new Set(['pwsh', 'mcp__rea__xrefs']), known: new Set() }),
      register() { return () => {}; },
    },
    agents: { list: () => [agent] },
    effect: track,
    inject: (names, cb) => { if (names.includes('webServer')) cb({ effect: track, webServer }); },
  });
  globalThis.__tsHandlers = new Map();
  assert.doesNotThrow(() => mod.apply(ctx, {}));
  for (const dispose of disposers.reverse()) {
    if (typeof dispose !== 'function') continue;
    assert.doesNotThrow(() => dispose(), 'disposing one registration must not throw');
  }
}

console.log('resilience OK');
