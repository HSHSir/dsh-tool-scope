/**
 * dsh-tool-scope 0.3.0 —— 宿主半侧
 *
 * 0.2.0 只有减法：用户逐个/整组关掉工具，restrict({ deny }) 把它们从请求的 tools
 * 数组里拿掉。0.3.0 在它上面加「按需加载」（mode: ondemand）：
 *
 *   默认只留常驻组（coreGroups，默认 builtin），其余全部 deny；
 *   系统提示词里有一段按组汇总的「可加载目录」，告诉模型有货但不付 schema 钱；
 *   模型调 tool_scope_load 检索/加载，加载集按 agent 记在内存里，
 *   加载完立刻重挂掩码，下一个模型步骤就能看到这些工具。
 *
 * 为什么不做「真注册」：插件作用域拿不到别的 agent 的 ToolDefinition（registry 是
 * per-agent 的），但 restrict 只需要名字。deny 掉 = 不进 tools 数组 = 模型看不见、
 * 不付 token，语义上与 MCP 的 load_tools 等价，精度足够。
 *
 * 防自激：restrict() 会触发 tools/change，而 tools/change 又驱动重挂。
 * 0.2.0 起用「deny 签名比对」——签名没变就完全不碰 mask，自激一次后自然停住。
 * 按需加载只是让签名变短，同样一次到位。
 */

export const name = 'dsh-tool-scope';
export const inject = ['tools', 'agents'];

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { noteFor, groupNote } from './notes.js';

const STATE_VERSION = 2;
const BUILTIN_GROUP = 'builtin';
const MUTATION_HEADER = 'x-tool-scope';
const MAX_ENTRIES = 4000;
const DESC_CLIP = 220;

const MODE_OFF = 'off';
const MODE_ONDEMAND = 'ondemand';
const MODES = new Set([MODE_OFF, MODE_ONDEMAND]);

/**
 * 按需模式默认常驻的组。
 *
 * 为什么按「组」而不是按名字：插件作用域的 ctx.tools.names() 只看得见部署全局层
 * 注册的工具（MCP、记忆、知识库这些），preset 层注册的 shell/文件工具（pwsh、read…）
 * 根本不在这个名单里 —— 按名字写白名单会一个都匹配不上，最后把 builtin 整组都藏掉。
 * builtin（39 个）的 schema 本来就不大，整体常驻最省心；MCP 才是 token 大头。
 */
const DEFAULT_CORE_GROUPS = ['builtin'];

/** 无论开关表怎么写都不藏的工具（加载器本身）。 */

/** 无论开关表怎么写都不藏的工具（加载器本身）。 */
const ALWAYS_ON = new Set(['tool_scope_load']);

/** 系统提示词里那段「可加载目录」的段名与位置（排在工具段之后）。 */
const CATALOG_SECTION = 'tool:tool-scope-ondemand';
const CATALOG_ORDER = 1990;
const CATALOG_QUERY_LIMIT = 40;
const LOADER_TOOL = 'tool_scope_load';

function resolveHome() {
  const fromEnv = String(process.env.DSH_HOME || '').trim();
  if (fromEnv) return fromEnv;
  return path.join(os.homedir(), '.dsh');
}

function stateFile() {
  return path.join(resolveHome(), 'tool-scope', 'config.json');
}

/** 运行时抓到的英文原文描述缓存：name -> description。0.3.x 下是唯一能拿到原文的途径。 */
function cacheFile() {
  return path.join(resolveHome(), 'tool-scope', 'tools-cache.json');
}

function readCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(cacheFile(), 'utf8'));
    const out = {};
    for (const [key, value] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
      if (typeof value === 'string' && value.trim()) out[key] = value.trim().slice(0, 600);
    }
    return out;
  } catch {
    return {};
  }
}

function writeCache(cache) {
  try {
    fs.mkdirSync(path.dirname(cacheFile()), { recursive: true });
    const body = JSON.stringify(cache, null, 2);
    const tmp = cacheFile() + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, body + '\n', 'utf8');
    fs.renameSync(tmp, cacheFile());
  } catch {
    // cache write failure must not affect switching
  }
}

function strings(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const text = item.trim();
    if (!text || text.length > 200) continue;
    out.push(text);
    if (out.length >= MAX_ENTRIES) break;
  }
  return [...new Set(out)].sort();
}

function normalize(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const updatedAt = Number(src.updatedAt);
  return {
    mode: MODES.has(src.mode) ? src.mode : MODE_OFF,
    // null = 用内置默认核心；显式 [] = 只留加载器
    coreGroups: Array.isArray(src.coreGroups) ? strings(src.coreGroups) : null,
    coreTools: Array.isArray(src.coreTools) ? strings(src.coreTools) : null,
    // 组整体常驻时，被单独切回「按需」的少数工具（组的例外表）
    excludedCoreTools: Array.isArray(src.excludedCoreTools) ? strings(src.excludedCoreTools) : null,
    disabledGroups: strings(src.disabledGroups),
    disabledTools: strings(src.disabledTools),
    updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : 0,
  };
}

function readState() {
  try {
    return normalize(JSON.parse(fs.readFileSync(stateFile(), 'utf8')));
  } catch {
    return normalize({});
  }
}

function writeState(state) {
  const file = stateFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = `${JSON.stringify({ version: STATE_VERSION, ...state }, null, 2)}\n`;
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, body, 'utf8');
  fs.renameSync(tmp, file);
}

/** mcp__rea__xrefs -> 'mcp:rea'；其余一切（内置、todo、memory_*）归 builtin。 */
function groupOf(toolName) {
  const name = typeof toolName === 'string' ? toolName : '';
  if (name.startsWith('mcp__')) {
    const rest = name.slice('mcp__'.length);
    const cut = rest.indexOf('__');
    const server = cut > 0 ? rest.slice(0, cut) : rest;
    if (server) return `mcp:${server}`;
  }
  return BUILTIN_GROUP;
}

function groupLabel(groupId) {
  return groupId === BUILTIN_GROUP ? 'builtin' : groupId.slice('mcp:'.length);
}

function clip(text, limit) {
  const value = typeof text === 'string' ? text : '';
  if (value.length <= limit) return value;
  return `${value.slice(0, limit - 1)}…`;
}

function sendJson(response, code, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  response.end(body);
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes <= 2 * 1024 * 1024) chunks.push(chunk);
      else reject(new Error('请求体超过 2 MiB'));
    });
    request.once('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
        resolve(body);
      } catch {
        reject(new Error('请求体必须是 JSON 对象'));
      }
    });
    request.once('error', () => reject(new Error('读取请求体失败')));
    request.once('aborted', () => reject(new Error('请求已取消')));
  });
}

function isLocalRequest(request, webServer) {
  const address = String(request?.socket?.remoteAddress || '');
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)) return false;
  const { host, origin, 'sec-fetch-site': site } = request.headers || {};
  const port = String(request.socket.localPort || webServer.port || '');
  if (!port || !['127.0.0.1', 'localhost', '[::1]'].some((entry) => host === `${entry}:${port}`)) return false;
  if (site && site !== 'same-origin' && site !== 'none') return false;
  return !origin || origin === `${webServer.protocol || 'http:'}//${host}`;
}

export function apply(ctx, config) {
  const options = config && typeof config === 'object' ? config : {};
  const allowAgentControl = options.allowAgentControl === true;

  let state = readState();
  /** 组合补丁里的初始档：只在 config.json 还没被写过（updatedAt 为 0）时生效。 */
  const seedMode = MODES.has(options.mode) ? options.mode : null;
  if (seedMode !== null && state.updatedAt === 0) state = { ...state, mode: seedMode };
  /** name -> 英文原文描述（从 agent 侧抓来后落盘） */
  let descriptionCache = readCache();
  /** agent -> 本会话按需加载的工具名；WeakMap 键是 agent，会话结束自然回收 */
  const loads = new WeakMap();
  const EMPTY_LOADS = new Set();

  /** 常驻组；null 表示用内置默认（builtin），[] 表示一组都不常驻。 */
  const coreGroupsOf = () => new Set(state.coreGroups === null ? DEFAULT_CORE_GROUPS : state.coreGroups);

  /** 额外钉住的单个工具；null 表示没有。 */
  const coreToolsOf = () => new Set(state.coreTools === null ? [] : state.coreTools);

  /** 组常驻时的单独例外（这些工具即使所在组常驻，也按需）。 */
  const coreExcludedOf = () => new Set(state.excludedCoreTools === null ? [] : state.excludedCoreTools);

  /** 一次算好常驻组、常驻工具与例外，供一批判断复用。 */
  const coreSets = () => ({ groups: coreGroupsOf(), tools: coreToolsOf(), excluded: coreExcludedOf() });

  /**
   * 这个工具是不是常驻：加载器永远常驻；否则「所在组常驻或被单独钉住」，
   * 但要先扣掉例外表 —— 组整体常驻后，组内仍可把单个工具切回按需。
   */
  const isCore = (name, core) => ALWAYS_ON.has(name)
    || (!core.excluded.has(name) && (core.groups.has(groupOf(name)) || core.tools.has(name)));

  /** 某个 agent 已加载的工具名集合；没有 agent（无 scope 的读取）时给空集合。 */
  const loadedFor = (agent) => {
    if (!agent || typeof agent !== 'object') return EMPTY_LOADS;
    let set = loads.get(agent);
    if (!set) {
      set = new Set();
      loads.set(agent, set);
    }
    return set;
  };

  /** agent -> restrict() 返回的 disposer */
  const masks = new Map();
  /** agent -> 上一次挂上去的 deny 签名 */
  const signatures = new Map();

  let applying = 0;
  let lastHarvest = 0;
  let timer = null;
  let closed = false;

  const log = (...args) => {
    try {
      console.log('[tool-scope]', ...args);
    } catch {
      /* 日志不能影响主流程 */
    }
  };

  /**
   * Pull the English description of every registered tool into the on-disk cache.
   * In 0.3.x only an agent-scoped context selects a tool registry, so this has to
   * run after agent/created, never at plugin activation. Every step is guarded:
   * a failure to read a description must never affect switching.
   */
  const harvestDescriptions = (agent) => {
    const registry = agent?.ctx?.tools;
    if (!registry || typeof registry !== 'object') return 0;
    let names = [];
    try {
      const bag = registry.names?.();
      const set = bag?.restrictable ?? bag?.known;
      if (set && typeof set[Symbol.iterator] === 'function') names = [...set];
    } catch {
      names = [];
    }
    let changed = 0;
    for (const name of names) {
      if (typeof name !== 'string' || !name || descriptionCache[name]) continue;
      try {
        const schema = (typeof registry.get === 'function' ? registry.get(name) : undefined)
          ?? (typeof registry.read === 'function' ? registry.read(name) : undefined);
        const text = typeof schema?.description === 'string' ? schema.description.trim() : '';
        if (text) {
          descriptionCache[name] = text.slice(0, 600);
          changed += 1;
        }
      } catch {
        /* single tool failure is not an error */
      }
    }
    if (changed > 0) writeCache(descriptionCache);
    return changed;
  };
  /**
   * 在册工具清单；MCP 是逐个注册的，插件激活那一刻可能还是空的，所以每次都现取。
   *
   * DSH 0.3.x：ctx.tools.names() → { restrictable: Set, known: Set }
   *   —— 只给名字，拿不到单个工具的 description/parameters（get() 在插件作用域
   *   返回 undefined，registry 是 per-agent 的）。
   * DSH 0.2.x：ctx.tools.schemas() → [{ name, description, parameters }]
   * 两者都试，先有哪个用哪个；都没有就返回空表，开关面板显示 0 个而不是崩掉。
   */
  const listTools = () => {
    try {
      if (typeof ctx.tools.names === 'function') {
        const value = ctx.tools.names();
        const set = value?.restrictable ?? value?.known;
        if (set && typeof set[Symbol.iterator] === 'function') {
          return [...set]
            .filter((name) => typeof name === 'string' && name)
            .map((name) => ({ name, description: '', chars: 0 }));
        }
      }
      if (typeof ctx.tools.schemas === 'function') {
        const value = ctx.tools.schemas();
        const list = Array.isArray(value) ? value : value ? [...value] : [];
        return list
          .map((schema) => {
            if (typeof schema === 'string') return { name: schema, description: '', chars: 0 };
            const name = String(schema?.name ?? schema?.id ?? '');
            return { name, description: typeof schema?.description === 'string' ? schema.description : '', chars: schemaChars(schema) };
          })
          .filter((entry) => entry.name);
      }
    } catch (error) {
      log('读取在册工具失败:', error?.message || error);
    }
    return [];
  };

  const schemaChars = (schema) => {
    try {
      return JSON.stringify({
        name: schema?.name,
        description: schema?.description ?? '',
        parameters: schema?.parameters ?? null,
      }).length;
    } catch {
      return 0;
    }
  };

  /** 用户显式关掉的（整组或单工具），与按需模式无关；加载器本身永远不算。 */
  const explicitDeny = (list) => {
    const groups = new Set(state.disabledGroups);
    const tools = new Set(state.disabledTools);
    const deny = new Set();
    for (const schema of list) {
      const name = String(schema?.name ?? '');
      if (!name || ALWAYS_ON.has(name)) continue;
      if (groups.has(groupOf(name)) || tools.has(name)) deny.add(name);
    }
    return deny;
  };

  /** restrict() 把保留的 PTC 程序入口名当错误，混进来会让整次挂载失败；这里统一剔掉。 */
  const maskable = (deny) => [...deny].filter((name) => name !== 'run_code').sort();

  /**
   * 开关表 -> 实际要 deny 的工具名（只算在册的，避免 restrict 报 unknown name）。
   * 按需模式下再叠一层：既不是常驻核心、也没被这个 agent 加载过的，一律 deny。
   */
  const denyNames = (list, agent) => {
    const deny = explicitDeny(list);
    if (state.mode !== MODE_ONDEMAND) return maskable(deny);
    const core = coreSets();
    const loaded = loadedFor(agent);
    for (const schema of list) {
      const name = String(schema?.name ?? '');
      if (!name || deny.has(name)) continue;
      if (!isCore(name, core) && !loaded.has(name)) deny.add(name);
    }
    return maskable(deny);
  };

  /** 面板用：按需模式下常驻几个、可加载几个、其中已经加载了几个。 */
  const onDemandStats = (list, deny, agent) => {
    const core = coreSets();
    const loaded = loadedFor(agent);
    let coreCount = 0;
    let loadable = 0;
    let loadedCount = 0;
    for (const schema of list) {
      const name = String(schema?.name ?? '');
      if (!name || ALWAYS_ON.has(name) || deny.has(name)) continue;
      if (isCore(name, core)) {
        coreCount += 1;
        continue;
      }
      loadable += 1;
      if (loaded.has(name)) loadedCount += 1;
    }
    return { core: coreCount, loadable, loaded: loadedCount, visible: coreCount + loadedCount };
  };

  const dropMask = (agent) => {
    const dispose = masks.get(agent);
    masks.delete(agent);
    signatures.delete(agent);
    if (!dispose) return;
    try {
      dispose();
    } catch (error) {
      log('解除掩码失败:', error?.message || error);
    }
  };

  /** 挂掩码；签名没变就完全不动（这是防自激的关键）。任何异常都只记日志。 */
  const install = (agent) => {
    try {
      installInner(agent);
    } catch (error) {
      // agent/created 之类的回调里抛出去会打断会话创建，这里吞掉最安全。
      log('挂掩码异常:', error?.message || error);
    }
  };

  const installInner = (agent) => {
    if (closed || !agent?.ctx?.tools) return;
    const list = listTools();
    const deny = denyNames(list, agent);
    const signature = deny.join('\u0001');
    if (masks.has(agent) && signatures.get(agent) === signature) return;

    const previous = masks.get(agent);
    masks.delete(agent);
    if (previous) {
      try {
        previous();
      } catch {
        /* 旧 disposer 失败不影响新掩码 */
      }
    }
    signatures.set(agent, signature);
    if (deny.length === 0) return;

    applying += 1;
    try {
      masks.set(agent, agent.ctx.tools.restrict({ deny }));
    } catch (error) {
      // 列名与 restrict 之间注册表变了：不致命，下一轮 tools/change 会再来一次。
      signatures.delete(agent);
      log('挂掩码失败:', error?.message || error);
    } finally {
      applying -= 1;
    }
  };

  const refreshAll = () => {
    if (closed) return;
    let agents = [];
    try {
      agents = ctx.agents.list();
    } catch (error) {
      log('agents.list() 失败:', error?.message || error);
      return;
    }
    for (const agent of agents) install(agent);
    // MCP tools arrive after the agent is created; re-harvest occasionally until the cache fills.
    if (Date.now() - lastHarvest > 5000) {
      lastHarvest = Date.now();
      for (const agent of agents) {
        if (harvestDescriptions(agent) > 0) break;
      }
    }
  };

  const schedule = () => {
    if (closed || timer) return;
    timer = setTimeout(() => {
      timer = null;
      refreshAll();
    }, 120);
    if (typeof timer?.unref === 'function') timer.unref();
  };

  // ---- 对外快照：给 UI 的完整数据 ----
  const snapshot = () => {
    const list = listTools();
    const deny = explicitDeny(list);
    const core = coreSets();
    // 面板按第一个 agent 的加载集做样本（多会话各有各的加载集，这里只给人看个大概）。
    let sampleAgent = null;
    try {
      sampleAgent = ctx.agents.list()[0] ?? null;
    } catch {
      sampleAgent = null;
    }
    const groups = new Map();
    const tools = [];
    let totalChars = 0;
    let enabledChars = 0;

    const groupRow = (id) => {
      let row = groups.get(id);
      if (!row) {
        row = {
          id,
          label: groupLabel(id),
          kind: id === BUILTIN_GROUP ? 'builtin' : 'mcp',
          note: groupNote(id),
          total: 0,
          enabled: 0,
          chars: 0,
          enabledChars: 0,
        };
        groups.set(id, row);
      }
      return row;
    };

    for (const schema of list) {
      const name = String(schema?.name ?? '');
      if (!name) continue;
      const groupId = groupOf(name);
      const chars = Number.isFinite(schema?.chars) ? schema.chars : schemaChars(schema);
      const enabled = !deny.has(name);
      const row = groupRow(groupId);
      row.total += 1;
      row.chars += chars;
      if (enabled) {
        row.enabled += 1;
        row.enabledChars += chars;
      }
      totalChars += chars;
      if (enabled) enabledChars += chars;
      tools.push({
        name,
        group: groupId,
        enabled,
        core: isCore(name, core),
        chars,
        description: clip(schema?.description, DESC_CLIP),
        note: noteFor(name, descriptionCache[name]),
        raw: descriptionCache[name] ?? '',
      });
    }

    tools.sort((left, right) => left.name.localeCompare(right.name));
    const groupList = [...groups.values()].sort((left, right) => {
      if (left.kind !== right.kind) return left.kind === 'builtin' ? -1 : 1;
      return right.chars - left.chars;
    });

    // 已关但当前没有在册工具的组，也要显示出来，否则用户找不到开关在哪
    for (const id of state.disabledGroups) {
      if (!groups.has(id)) {
        groupList.push({ id, label: groupLabel(id), kind: id === BUILTIN_GROUP ? 'builtin' : 'mcp', note: groupNote(id), total: 0, enabled: 0, chars: 0, enabledChars: 0 });
      }
    }

    const ondemand = state.mode === MODE_ONDEMAND ? onDemandStats(list, deny, sampleAgent) : null;

    return {
      ok: true,
      version: STATE_VERSION,
      stats: {
        total: tools.length,
        enabled: tools.length - deny.size,
        disabled: deny.size,
        // 按需模式下真正进入请求的工具数（常驻 + 该 agent 已加载）
        visible: ondemand === null ? tools.length - deny.size : ondemand.visible,
        chars: totalChars,
        enabledChars,
        // 0.3.x 拿不到 schema，chars 恒为 0；这时给 null，UI 只显示个数不编 token 数
        tokens: totalChars > 0 ? Math.round(totalChars / 3.5) : null,
        enabledTokens: enabledChars > 0 ? Math.round(enabledChars / 3.5) : null,
      },
      groups: groupList,
      tools,
      disabledGroups: state.disabledGroups,
      disabledTools: state.disabledTools,
      mode: state.mode,
      coreGroups: state.coreGroups === null ? [...DEFAULT_CORE_GROUPS] : [...state.coreGroups],
      coreTools: state.coreTools === null ? [] : [...state.coreTools],
      excludedCoreTools: state.excludedCoreTools === null ? [] : [...state.excludedCoreTools],
      ondemand,
      allowAgentControl,
      updatedAt: state.updatedAt,
      file: stateFile(),
    };
  };

  const commit = (next) => {
    const merged = normalize({ ...state, ...next, updatedAt: Date.now() });
    writeState(merged);
    state = merged;
    // 先重挂：让新掩码立刻对下一轮请求生效
    for (const agent of [...masks.keys()]) install(agent);
    refreshAll();
  };

  ctx.on('agent/created', ({ agent }) => {
    install(agent);
    harvestDescriptions(agent);
  }, { global: true });
  ctx.on('agent/disposed', ({ agent }) => dropMask(agent), { global: true });
  ctx.on('tools/change', () => {
    if (applying > 0) return;
    schedule();
  }, { global: true });

  ctx.effect(() => () => {
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    for (const agent of [...masks.keys()]) dropMask(agent);
  }, 'tool-scope: masks');

  // 有些 agent 在插件加载前就建好了
  refreshAll();

  // ---- HTTP 桥：UI 读写开关表的唯一通道 ----
  try {
    ctx.inject?.(['webServer'], (host) => {
      host.effect?.(() => host.webServer.register({
        kind: 'exact',
        path: '/tool-scope/state',
        handler: async (request, response) => {
          if (!isLocalRequest(request, host.webServer)) {
            return sendJson(response, 403, { ok: false, error: 'local origin only' });
          }

          if (request.method === 'GET' || request.method === 'HEAD') {
            try {
              return sendJson(response, 200, snapshot());
            } catch (error) {
              return sendJson(response, 500, { ok: false, error: `读取工具表失败：${error?.message || error}` });
            }
          }

          if (request.method !== 'POST') {
            return sendJson(response, 405, { ok: false, error: 'GET/POST only' });
          }
          if (request.headers[MUTATION_HEADER] !== 'ui'
            || !/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) {
            return sendJson(response, 403, { ok: false, error: 'ui request required' });
          }

          let body;
          try {
            body = await readJsonBody(request);
          } catch (error) {
            return sendJson(response, 400, { ok: false, error: error.message });
          }

          const next = {};
          if (Object.hasOwn(body, 'disabledGroups')) {
            if (!Array.isArray(body.disabledGroups)) {
              return sendJson(response, 400, { ok: false, error: 'disabledGroups 必须是数组' });
            }
            next.disabledGroups = body.disabledGroups;
          }
          if (Object.hasOwn(body, 'disabledTools')) {
            if (!Array.isArray(body.disabledTools)) {
              return sendJson(response, 400, { ok: false, error: 'disabledTools 必须是数组' });
            }
            next.disabledTools = body.disabledTools;
          }
          if (Object.hasOwn(body, 'mode')) {
            if (!MODES.has(body.mode)) {
              return sendJson(response, 400, { ok: false, error: `mode 只能是 ${[...MODES].join(' / ')}` });
            }
            next.mode = body.mode;
          }
          if (Object.hasOwn(body, 'coreGroups')) {
            if (!Array.isArray(body.coreGroups)) {
              return sendJson(response, 400, { ok: false, error: 'coreGroups 必须是数组' });
            }
            next.coreGroups = strings(body.coreGroups);
          }
          if (Object.hasOwn(body, 'coreTools')) {
            if (!Array.isArray(body.coreTools)) {
              return sendJson(response, 400, { ok: false, error: 'coreTools 必须是数组' });
            }
            next.coreTools = strings(body.coreTools);
          }
          if (Object.hasOwn(body, 'excludedCoreTools')) {
            if (!Array.isArray(body.excludedCoreTools)) {
              return sendJson(response, 400, { ok: false, error: 'excludedCoreTools 必须是数组' });
            }
            next.excludedCoreTools = strings(body.excludedCoreTools);
          }
          if (Object.keys(next).length === 0) {
            return sendJson(response, 400, { ok: false, error: '没有可写的字段' });
          }

          try {
            commit(next);
          } catch (error) {
            return sendJson(response, 500, { ok: false, error: `保存失败：${error?.message || error}` });
          }
          return sendJson(response, 200, snapshot());
        },
      }, 'tool-scope state'));
    });
  } catch (error) {
    // 没有 webServer 时掩码照旧生效，只是 UI 读不到开关表。
    log('webServer 注入不可用:', error?.message || error);
  }

  // ---- 按需加载：提示词里的可加载目录 + 模型侧的检索/加载器 ----

  /** 某个 agent 还能加载、且没被显式关掉的工具（目录与检索共用）。 */
  const loadableFor = (agent) => {
    const list = listTools();
    const core = coreSets();
    const loaded = loadedFor(agent);
    const groups = new Set(state.disabledGroups);
    const tools = new Set(state.disabledTools);
    const entries = [];
    for (const schema of list) {
      const name = String(schema?.name ?? '');
      if (!name || isCore(name, core)) continue;
      if (groups.has(groupOf(name)) || tools.has(name)) continue;
      entries.push({
        name,
        group: groupOf(name),
        loaded: loaded.has(name),
        note: noteFor(name, descriptionCache[name] ?? ''),
      });
    }
    return entries;
  };

  /** 系统提示词里的按组目录；非按需模式或渲染失败时返回空串（段不渲染，绝不影响模型调用）。 */
  const catalogSection = (agent) => {
    if (state.mode !== MODE_ONDEMAND) return '';
    try {
      const entries = loadableFor(agent).filter((entry) => !entry.loaded);
      if (entries.length === 0) return '';
      const counts = new Map();
      for (const entry of entries) counts.set(entry.group, (counts.get(entry.group) ?? 0) + 1);
      const lines = [...counts]
        .sort((left, right) => right[1] - left[1])
        .map(([id, count]) => `- ${groupLabel(id)}（${count} 个）${groupNote(id) ? `：${groupNote(id)}` : ''}`);
      return [
        '### 按需工具目录',
        `你的工具列表是收窄过的：下面这些工具**当前没有加载**，调用前先用 ${LOADER_TOOL} 取回。`,
        `${LOADER_TOOL}：不带参数 = 按组看目录；参数 query 按名字/说明/组名检索；参数 tools 给全名直接加载，加载后即可调用。`,
        ...lines,
      ].join('\n');
    } catch (error) {
      // 提示词组装路径上绝不能抛：抛出去会让每个 agent 的每次模型调用失败。
      log('渲染按需目录失败（本轮跳过目录）:', error?.message || error);
      return '';
    }
  };

  /** 加载器的检索结果。 */
  const catalogText = (agent, query) => {
    const entries = loadableFor(agent);
    if (!query) {
      const byGroup = new Map();
      for (const entry of entries) {
        const row = byGroup.get(entry.group) ?? { total: 0, loaded: 0 };
        row.total += 1;
        if (entry.loaded) row.loaded += 1;
        byGroup.set(entry.group, row);
      }
      if (byGroup.size === 0) return '没有可加载的工具：当前可见工具已经就是全部。';
      const lines = [...byGroup]
        .sort((left, right) => right[1].total - left[1].total)
        .map(([id, row]) => `- ${groupLabel(id)}：${row.total} 个${row.loaded > 0 ? `（已加载 ${row.loaded}）` : ''}${groupNote(id) ? ` — ${groupNote(id)}` : ''}`);
      return ['可加载工具（按组）：', ...lines, '', '用 query 检索，或用 tools: ["全名"] 直接加载。'].join('\n');
    }
    const needle = query.toLowerCase();
    const hits = entries.filter((entry) => entry.name.toLowerCase().includes(needle)
      || entry.group.toLowerCase().includes(needle)
      || entry.note.toLowerCase().includes(needle));
    if (hits.length === 0) {
      const groups = [...new Set(entries.map((entry) => groupLabel(entry.group)))];
      return `没有匹配「${query}」的工具。可加载的组：${groups.join('、') || '(无)'}`;
    }
    const shown = hits.slice(0, CATALOG_QUERY_LIMIT)
      .map((entry) => `- ${entry.name}${entry.loaded ? '（已加载）' : ''}${entry.note ? `：${entry.note}` : ''}`);
    const more = hits.length > CATALOG_QUERY_LIMIT ? `\n（还有 ${hits.length - CATALOG_QUERY_LIMIT} 个没列出，换个更具体的关键词）` : '';
    return `匹配「${query}」的 ${hits.length} 个工具：\n${shown.join("\n")}${more}\n\n用 tools: ["全名"] 加载。`;
  };

  /** 把名字加进该 agent 的加载集，并立刻重挂掩码，让下一个模型步骤就能看到。 */
  const loadTools = (agent, names) => {
    const list = listTools();
    const byName = new Set(list.map((schema) => String(schema?.name ?? '')));
    const loaded = loadedFor(agent);
    const added = [];
    const already = [];
    const unknown = [];
    for (const raw of names) {
      const name = String(raw ?? '').trim();
      if (!name) continue;
      if (!byName.has(name)) { unknown.push(name); continue; }
      if (loaded.has(name)) { already.push(name); continue; }
      loaded.add(name);
      added.push(name);
    }
    if (added.length > 0) install(agent);
    const lines = [];
    if (added.length > 0) lines.push(`已加载：${added.join(', ')}`);
    if (already.length > 0) lines.push(`本来就在：${already.join(', ')}`);
    if (unknown.length > 0) lines.push(`不在册：${unknown.join(', ')} —— 用 query 或空参数查可用清单`);
    return lines.length > 0 ? lines.join('\n') : '没有给出可用的工具名：传 tools 数组，或用 query 检索。';
  };

  try {
    ctx.inject?.(['systemPrompt'], (host) => {
      if (typeof host?.systemPrompt?.section !== 'function') {
        log('systemPrompt.section 不可用，按需目录不显示（加载器仍可用）');
        return;
      }
      host.effect?.(() => host.systemPrompt.section({
        name: CATALOG_SECTION,
        order: CATALOG_ORDER,
        interpolate: false,
        text: (context) => catalogSection(context?.scope),
      }));
    });
  } catch (error) {
    // 没有 systemPrompt 时目录段不出现，加载器本身仍然能用。
    log('systemPrompt 注入不可用（按需目录不显示）:', error?.message || error);
  }

  try {
    ctx.tools.register({
      name: LOADER_TOOL,
      description: '按需加载本机工具。你的工具列表可能被收窄过：任务需要而列表里没有的能力，先用它检索并加载。'
        + '不带参数按组列出可加载工具；query 按关键词检索；tools 给全名直接加载，加载后即可调用。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '关键词，匹配工具名、说明或组名，如 "截图"、"reverse"、"rea"' },
          tools: { type: 'array', items: { type: 'string' }, description: '要加载的工具全名，如 ["mcp__rea__xrefs"]' },
        },
        required: [],
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
      },
      execute: async (args, exec) => {
        try {
          const body = args && typeof args === 'object' ? args : {};
          const agent = exec?.agent;
          const names = Array.isArray(body.tools) ? body.tools : [];
          const query = typeof body.query === 'string' ? body.query.trim() : '';
          if (names.length > 0) return loadTools(agent, names);
          return catalogText(agent, query);
        } catch (error) {
          // 工具报错好过硬崩：模型看到原因还能换个说法重试。
          return `${LOADER_TOOL} 执行失败：${error?.message || error}`;
        }
      },
    });
  } catch (error) {
    log(`${LOADER_TOOL} 注册失败（按需模式会失去自救入口）:`, error?.message || error);
  }

  // ---- 给模型的控制工具：默认不注册（用户要的是手动开关，不是模型自己改） ----
  if (allowAgentControl) {
    try {
      ctx.tools.register({
        name: 'tool_scope',
        description: '查看或调整本机工具开关表。不带参数查看；带 group/enabled 切换整组；带 tool/enabled 切换单个工具。',
        parameters: {
          type: 'object',
          properties: {
            group: { type: 'string', description: '组 id，如 mcp:rea、builtin' },
            tool: { type: 'string', description: '工具全名，如 mcp__rea__xrefs' },
            enabled: { type: 'boolean', description: 'true 启用，false 关闭' },
          },
          required: [],
        },
        output: {
          schema: {},
          render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
        },
        execute: async (args) => {
          const body = args && typeof args === 'object' ? args : {};
          if (typeof body.enabled === 'boolean' && (body.group || body.tool)) {
            const groups = new Set(state.disabledGroups);
            const tools = new Set(state.disabledTools);
            if (typeof body.group === 'string') {
              if (body.enabled) groups.delete(body.group);
              else groups.add(body.group);
            }
            if (typeof body.tool === 'string') {
              if (body.enabled) tools.delete(body.tool);
              else tools.add(body.tool);
            }
            commit({ disabledGroups: [...groups], disabledTools: [...tools] });
          }
          const data = snapshot();
          const lines = [
            `工具 ${data.stats.enabled}/${data.stats.total} 启用，已关 ${data.stats.disabled} 个`,
            `schema 体积：${data.stats.chars} 字符（启用部分 ${data.stats.enabledChars}）`,
          ];
          for (const group of data.groups) {
            lines.push(`  ${group.enabled === group.total ? '✓' : '·'} ${group.id.padEnd(18)} ${group.enabled}/${group.total}`);
          }
          return lines.join('\n');
        },
      });
    } catch (error) {
      log('tool_scope 工具注册失败（掩码仍然生效）:', error?.message || error);
    }
  }
}