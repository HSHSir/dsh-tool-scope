// dsh-tool-scope 浏览器半侧冒烟测试（不跑真 React、不跑浏览器）。
//
// 目的：把 factory → apply → 组件渲染这条路径整体跑一遍，卡住「引用错/字段错/
// 事件没接上」这类一启动就白屏的问题。React 用一个够用的 shim 顶替：
// createElement 只造普通对象，render() 负责把函数组件就地展开成 DOM 树。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const file = path.join(import.meta.dirname, '..', 'lib', 'client.js');
const source = fs.readFileSync(file, 'utf8');

// ---- React shim ----
const Fragment = Symbol('Fragment');
const React = {
  Fragment,
  createElement(type, props, ...children) {
    return { type, props: props || {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) };
  },
  useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}]; },
  useEffect(fn) { try { fn(); } catch { /* 冒烟里不追究 */ } },
  useRef(value) { return { current: value }; },
  useMemo(fn) { return fn(); },
  useCallback(fn) { return fn; },
};

/** 把元素树展开成节点列表：函数组件就地调用，Fragment 透传。 */
function render(node, out = []) {
  if (node === null || node === undefined || node === false || node === true) return out;
  if (Array.isArray(node)) {
    for (const item of node) render(item, out);
    return out;
  }
  if (typeof node !== 'object') {
    out.push(node);
    return out;
  }
  if (node.type === Fragment) return render(node.children, out);
  if (typeof node.type === 'function') return render(node.type(node.props), out);
  out.push(node);
  return render(node.children, out);
}

// ---- 加载器 + fetch 打桩 ----
let captured = null;
globalThis.window = { __ModuleLoader__: { load(definition) { captured = definition; } } };

const SCHEMAS = [
  { name: 'pwsh', description: 'run powershell', chars: 120 },
  { name: 'read_image', description: 'read image', chars: 90 },
  { name: 'mcp__rea__xrefs', description: 'xrefs', chars: 500 },
  { name: 'mcp__rea__open_binary', description: 'open', chars: 400 },
  { name: 'mcp__wincu__click', description: 'click', chars: 300 },
];

const groupOf = (name) => (name.startsWith('mcp__') ? `mcp:${name.split('__')[1]}` : 'builtin');

function payload(disabledGroups = [], disabledTools = [], mode = 'off', coreTools = []) {
  const off = new Set(disabledTools);
  if (disabledGroups.includes('mcp:rea')) {
    off.add('mcp__rea__xrefs');
    off.add('mcp__rea__open_binary');
  }
  const groups = new Map();
  const tools = [];
  let chars = 0;
  let enabledChars = 0;
  for (const schema of SCHEMAS) {
    const id = groupOf(schema.name);
    const enabled = !off.has(schema.name);
    chars += schema.chars;
    if (enabled) enabledChars += schema.chars;
    const row = groups.get(id) ?? {
      id,
      label: id.startsWith('mcp:') ? id.slice(4) : 'builtin',
      kind: id === 'builtin' ? 'builtin' : 'mcp',
      total: 0,
      enabled: 0,
      chars: 0,
      enabledChars: 0,
    };
    row.total += 1;
    row.chars += schema.chars;
    if (enabled) { row.enabled += 1; row.enabledChars += schema.chars; }
    groups.set(id, row);
    const NOTES = { 'mcp__rea__xrefs': '交叉引用分析', pwsh: '跑 PowerShell 命令' };
    const RAW = { 'mcp__rea__xrefs': 'List cross references for a symbol' };
    tools.push({ name: schema.name, group: id, enabled, chars: schema.chars, description: schema.description, note: NOTES[schema.name] ?? '', raw: RAW[schema.name] ?? '' });
  }
  return {
    ok: true,
    version: 1,
    stats: {
      total: SCHEMAS.length,
      enabled: SCHEMAS.length - off.size,
      disabled: off.size,
      chars,
      enabledChars,
      tokens: Math.round(chars / 3.5),
      enabledTokens: Math.round(enabledChars / 3.5),
    },
    groups: [...groups.values()].map((g) => ({ ...g, note: g.id === 'builtin' ? '内置工具' : 'MCP 服务' })),
    tools,
    disabledGroups,
    disabledTools,
    mode,
    coreTools,
    ondemand: mode === 'ondemand' ? { core: 2, loadable: 3, loaded: 0 } : null,
    allowAgentControl: false,
    updatedAt: 1,
    file: '/tmp/tool-scope/config.json',
  };
}

const posted = [];
globalThis.fetch = async (url, init) => {
  if (init?.method === 'POST') {
    const body = JSON.parse(init.body);
    posted.push({ url, body, headers: init.headers });
    const reply = payload(body.disabledGroups ?? [], body.disabledTools ?? [], body.mode ?? 'off', body.coreTools ?? []);
    return { ok: true, status: 200, text: async () => JSON.stringify(reply) };
  }
  return { ok: true, status: 200, text: async () => JSON.stringify(payload()) };
};

// ---- 跑模块 ----
new Function('window', 'document', 'fetch', 'URL', 'setTimeout', source)(
  globalThis.window,
  undefined,
  globalThis.fetch,
  URL,
  setTimeout,
);

assert.ok(captured, 'client must register a module via __ModuleLoader__');
assert.equal(captured.id, 'dsh-tool-scope');

const mod = captured.factory((specifier) => {
  if (specifier === 'react') return React;
  throw new Error(`unexpected require: ${specifier}`);
});
assert.equal(typeof mod.apply, 'function');
assert.deepEqual(mod.inject, ['slots', 'locale']);

// ---- 假 ctx ----
const registered = [];
const ZH = {
  chip: '工具',
  chipTitle: 'tool chip',
  title: '工具开关',
  statsLine: '已启用 {enabled} / {total} 个工具 · schema 约 {tokens} token',
  allOn: '全部启用',
  builtinOnly: '只留内置',
  refresh: '重新读取',
  searchPlaceholder: '搜索',
  noMatch: '没有匹配',
  groupEmpty: '空组',
  foot: 'footer',
  loadFailed: '读取失败',
  saveFailed: '保存失败',
  bridgeHint: '没有桥',
  loading: '加载中…',
  onDemand: '按需加载',
  onDemandHint: '按需提示',
  onDemandStats: '常驻 {core} 个 · 可加载 {loadable} 个 · 已加载 {loaded} 个',
  pin: '常驻',
  pinned: '常驻中',
  pinHint: '常驻提示',
  groupPinHint: '常驻组提示',
  statsLineOnDemand: '按需中 · 可见 {visible} / {total} 个工具',
};
const ctx = {
  locale: { register() {}, bind: () => (key) => ZH[key] ?? key },
  effect: (fn) => fn(),
  slots: {
    inject(key, callback) { callback(); },
    register(entry, component) { registered.push({ entry, component }); return () => {}; },
  },
};
mod.apply(ctx);

const byId = (id) => registered.find((item) => item.entry.id === id);
for (const id of ['tool-scope-input', 'tool-scope-hero', 'tool-scope-overlay']) {
  assert.ok(byId(id), `slot entry ${id} must be registered`);
}
assert.equal(byId('tool-scope-input').entry.name, 'conversation.input.left');
assert.equal(byId('tool-scope-hero').entry.name, 'conversation.hero.options');
assert.equal(byId('tool-scope-overlay').entry.name, 'shell.overlay');

// ---- 等预取落地 ----
await new Promise((resolve) => setTimeout(resolve, 20));

const ToolChip = byId('tool-scope-input').component;
const Panel = byId('tool-scope-overlay').component;

// ---- 按钮 ----
const chipTree = ToolChip();
const chip = render(chipTree);
const chipButton = chip.find((node) => node?.props?.className === 'tsChip');
assert.ok(chipButton, 'chip button rendered');
const chipText = chip.filter((node) => typeof node === 'string').join(' ');
assert.ok(chipText.includes('5/5'), `chip should show 5/5, got "${chipText}"`);
assert.equal(chipButton.props['data-narrowed'], 'false');

// ---- 打开弹层 ----
const fakeElement = { getBoundingClientRect: () => ({ left: 1200, top: 740, right: 1280, bottom: 766, width: 80, height: 26 }) };
chipButton.props.onClick({ currentTarget: fakeElement });

const panel = render(Panel());
const switches = panel.filter((node) => node?.props?.className === 'tsSwitch');
assert.equal(switches.length, 4, `3 group switches + the on-demand switch expected, got ${switches.length}`);
const panelText = panel.filter((node) => typeof node === 'string').join(' ');
for (const needle of ['builtin', 'rea', 'wincu']) {
  assert.ok(panelText.includes(needle), `panel should contain "${needle}"`);
}
assert.ok(/已启用 5 \/ 5/.test(panelText), `panel stats line missing: ${panelText.slice(0, 160)}`);

// ---- 按需加载总开关 ----
const modeSwitch = switches.find((node) => node.props['aria-label'] === '按需加载');
assert.ok(modeSwitch, 'on-demand switch must render');
assert.equal(modeSwitch.props['data-on'], 'false', 'on-demand starts off');
modeSwitch.props.onClick({ stopPropagation() {} });
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(posted.at(-1).body.mode, 'ondemand', 'toggling the switch posts mode=ondemand');
const ondemandPanel = render(Panel());
const reaRowOn = ondemandPanel.find((node) => node?.props?.className === 'tsGroupRow' && JSON.stringify(node).includes('"rea"'));
assert.ok(reaRowOn, 'rea group row must exist in on-demand mode');
reaRowOn.props.onClick();
const pinnedPanel = render(Panel());
const pins = pinnedPanel.filter((node) => node?.props?.className === 'tsPin');
assert.equal(pins.length, 5, '3 group pins + 2 tool pins in on-demand mode');
const toolPins = pins.filter((node) => node.props.title === '常驻提示');
assert.equal(toolPins.length, 2, 'both rea tools get a pin button in on-demand mode');
const groupPins = pins.filter((node) => node.props.title === '常驻组提示');
assert.equal(groupPins.length, 3, 'every group row gets a resident toggle');
// 收起，避免影响后面「展开 rea」的断言
pinnedPanel.find((node) => node?.props?.className === 'tsGroupRow' && JSON.stringify(node).includes('"rea"')).props.onClick();
const afterCollapse = render(Panel());
assert.equal(afterCollapse.filter((node) => node?.props?.className === 'tsPin' && node.props.title === '常驻提示').length, 0, 'collapsing the group removes the tool pin buttons');
const backSwitch = ondemandPanel.find((node) => node?.props?.className === 'tsSwitch' && node.props['aria-label'] === '按需加载');
assert.ok(backSwitch, 'on-demand switch still renders while on');
backSwitch.props.onClick({ stopPropagation() {} });
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(posted.at(-1).body.mode, 'off', 'toggling back posts mode=off');
posted.length = 0;

// ---- 展开 rea 组 ----
const groupRow = panel.find((node) => node?.props?.className === 'tsGroupRow'
  && node.props.onClick && JSON.stringify(node).includes('"rea"'));
assert.ok(groupRow, 'rea group row must be clickable');
groupRow.props.onClick();
const expanded = render(Panel());
const rows = expanded.filter((node) => node?.props?.className === 'tsToolRow');
assert.equal(rows.length, 2, `expanded rea should show 2 tool rows, got ${rows.length}`);
const toolNames = expanded.filter((node) => node?.props?.className === 'tsToolName').map((node) => node.children[0]);
assert.deepEqual(toolNames.sort(), ['mcp__rea__open_binary', 'mcp__rea__xrefs']);

// ---- 中文说明 + 悬停浮层 ----
const xrefRow = expanded.find((node) => node?.props?.className === 'tsToolRow' && JSON.stringify(node).includes('mcp__rea__xrefs'));
assert.ok(xrefRow, 'xrefs row must exist');
const noteText = render(xrefRow).filter((n) => typeof n === 'string').join(' ');
assert.ok(noteText.includes('交叉引用分析'), `row should show the Chinese note, got "${noteText}"`);
assert.equal(xrefRow.props.title.includes('交叉引用分析'), true, 'native title fallback must carry the note');

xrefRow.props.onMouseEnter({ currentTarget: { getBoundingClientRect: () => ({ left: 100, top: 200, right: 400, bottom: 220, width: 300, height: 20 }) } });
const tipped = render(Panel()).filter((n) => typeof n === 'string').join(' ');
assert.ok(tipped.includes('交叉引用分析'), 'tooltip must show the Chinese note');
assert.ok(tipped.includes('List cross references'), 'tooltip must show the original description');
const tipNode = render(Panel()).find((n) => n?.props?.className === 'tsTip');
assert.ok(tipNode, 'tooltip node rendered');
xrefRow.props.onMouseLeave();

// ---- 关掉整组 rea ----
const reaSwitch = expanded.find((node) => node?.props?.className === 'tsSwitch' && node.props['aria-label'] === 'rea');
assert.ok(reaSwitch, 'rea group switch must exist');
reaSwitch.props.onClick({ stopPropagation() {} });
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(posted.length, 1, 'exactly one POST expected');
assert.deepEqual(posted[0].body.disabledGroups, ['mcp:rea']);
assert.deepEqual(posted[0].body.disabledTools, []);
assert.equal(posted[0].headers['x-tool-scope'], 'ui');

// ---- 收窄后按钮态 ----
const chipAfter = render(ToolChip());
const chipButtonAfter = chipAfter.find((node) => node?.props?.className === 'tsChip');
assert.equal(chipButtonAfter.props['data-narrowed'], 'true', 'chip must show narrowed state');
const chipTextAfter = chipAfter.filter((node) => typeof node === 'string').join(' ');
assert.ok(chipTextAfter.includes('3/5'), `chip should show 3/5 after disabling rea, got "${chipTextAfter}"`);

// ---- 再点一次同一组：应恢复 ----
const expandedAfter = render(Panel());
const reaSwitchAfter = expandedAfter.find((node) => node?.props?.className === 'tsSwitch' && node.props['aria-label'] === 'rea');
reaSwitchAfter.props.onClick({ stopPropagation() {} });
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(posted.length, 2);
assert.deepEqual(posted[1].body.disabledGroups, []);

// ---- 双入口语义：主入口挂了之后 hero 兜底必须让位（方向不能搞反）----
const heroChip = byId('tool-scope-hero').component;
assert.equal(heroChip(), null, 'hero fallback must yield once the composer entry rendered');

console.log('client smoke OK');