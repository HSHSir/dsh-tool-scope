// dsh-tool-scope —— 浏览器半侧
//
// 三件套：
//   1. 输入框工具行左侧（conversation.input.left）一个「工具 x/y」按钮。
//      空会话（新会话界面）与已有会话里 InputBar 都在，所以两边都常显。
//   2. 弹层挂在 shell.overlay（root 作用域的框架级浮层，不受编辑器/侧栏 overflow 裁切）
//
// 数据全部走宿主半侧的 HTTP 桥：GET/POST /tool-scope/state。
// 开关是即点即存即生效的，没有「保存」按钮——用户点完就该立刻看到工具数变化。
window.__ModuleLoader__.load({
  id: 'dsh-tool-scope',
  factory: (require) => {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useRef, useState } = React;

    const NS = 'tool-scope.ui';
    const MUTATION_HEADER = 'x-tool-scope';
    const STYLE_ID = 'dsh-tool-scope-style';

    let t = (key) => key;

    // ---- 模块级小 store：两个挂载点 + 浮层共享同一份状态 ----
    const state = {
      phase: 'idle', // idle | loading | ready | failed
      data: null,
      error: '',
      busy: false,
      open: false,
      anchor: null,
      query: '',
      expanded: {},
      tip: null,
      loaded: false,
    };
    const listeners = new Set();
    /** shell.overlay 是否真的挂上了；没挂上时按钮旁内联兜底渲染弹层 */
    let overlayMounted = false;
    /** 输入框那个主入口当前挂载了几个（正常就是 1）；hero 兜底据此让位 */
    let composerChips = 0;

    function emit() {
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch {
          /* 单个订阅者抛错不影响其他 */
        }
      }
    }

    function set(patch) {
      Object.assign(state, patch);
      emit();
    }

    function subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }

    function useStore() {
      const [, force] = useState(0);
      useEffect(() => subscribe(() => force((n) => n + 1)), []);
      return state;
    }

    // ---- HTTP ----
    function apiUrl(pathname) {
      try {
        const base = new URL(document.baseURI || window.location.href);
        base.search = '';
        base.hash = '';
        return new URL(pathname.replace(/^\//, ''), base).toString();
      } catch {
        return pathname;
      }
    }

    async function request(init) {
      const response = await fetch(apiUrl('tool-scope/state'), {
        ...init,
        headers: {
          accept: 'application/json',
          ...(init?.body ? { 'content-type': 'application/json', [MUTATION_HEADER]: 'ui' } : {}),
          ...(init?.headers || {}),
        },
      });
      const text = await response.text();
      let payload;
      try {
        payload = text ? JSON.parse(text) : {};
      } catch {
        payload = { ok: false, error: `返回的不是 JSON：${text.slice(0, 120)}` };
      }
      if (!response.ok && payload.ok !== false) payload = { ok: false, error: `HTTP ${response.status}` };
      return payload;
    }

    async function load() {
      if (state.busy) return;
      set({ busy: true, phase: state.data ? state.phase : 'loading', error: '' });
      try {
        const payload = await request();
        if (payload.ok) set({ data: payload, phase: 'ready', busy: false, loaded: true, error: '' });
        else set({ phase: state.data ? state.phase : 'failed', busy: false, error: payload.error || t('loadFailed') });
      } catch (error) {
        set({ phase: state.data ? state.phase : 'failed', busy: false, error: `${t('loadFailed')}：${error?.message || error}` });
      }
    }

    async function save(patch) {
      if (state.busy) return;
      set({ busy: true, error: '' });
      try {
        const payload = await request({ method: 'POST', body: JSON.stringify(patch) });
        if (payload.ok) set({ data: payload, phase: 'ready', busy: false, loaded: true });
        else set({ busy: false, error: payload.error || t('saveFailed') });
      } catch (error) {
        set({ busy: false, error: `${t('saveFailed')}：${error?.message || error}` });
      }
    }

    // ---- 打开/关闭 ----
    function openPanel(element) {
      if (!element) return;
      const rect = element.getBoundingClientRect();
      set({
        open: true,
        anchor: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height },
      });
      if (!state.loaded) load();
    }

    function closePanel() {
      set({ open: false, tip: null });
    }

    /** 悬停浮层：把这一行的位置换算成屏幕坐标，内容由调用处给。 */
    function showTip(tool, group, event) {
      try {
        const rect = event.currentTarget.getBoundingClientRect();
        const width = 320;
        const viewportWidth = window.innerWidth || 1280;
        const viewportHeight = window.innerHeight || 800;
        const left = Math.min(Math.max(8, rect.left + 32), Math.max(8, viewportWidth - width - 8));
        const top = Math.min(rect.bottom + 6, Math.max(8, viewportHeight - 170));
        set({
          tip: {
            name: tool.name,
            note: tool.note || '',
            raw: tool.raw || '',
            description: tool.description || '',
            group: group.label,
            groupNote: group.note || '',
            left,
            top,
            width,
          },
        });
      } catch {
        /* 拿不到位置就不弹，不影响开关 */
      }
    }

    function hideTip() {
      if (state.tip) set({ tip: null });
    }

    // ---- 开关运算 ----
    function mcpGroupIds(data) {
      return data.groups.filter((group) => group.kind === 'mcp').map((group) => group.id);
    }

    function toggleGroup(id) {
      const data = state.data;
      if (!data) return;
      const group = data.groups.find((entry) => entry.id === id);
      if (!group) return;
      const groups = new Set(data.disabledGroups);
      const tools = new Set(data.disabledTools);
      const allOn = group.total > 0 && group.enabled === group.total;
      if (allOn) {
        groups.add(id);
      } else {
        groups.delete(id);
      }
      // 整组切换时清掉组内单工具开关，避免「组开着但里面还少几个」的困惑
      for (const tool of data.tools) {
        if (tool.group === id) tools.delete(tool.name);
      }
      save({ disabledGroups: [...groups], disabledTools: [...tools] });
    }

    function toggleTool(name) {
      const data = state.data;
      if (!data) return;
      const tools = new Set(data.disabledTools);
      if (tools.has(name)) tools.delete(name);
      else tools.add(name);
      save({ disabledGroups: data.disabledGroups, disabledTools: [...tools] });
    }

    function presetAllOn() {
      save({ disabledGroups: [], disabledTools: [] });
    }

    function presetBuiltinOnly() {
      const data = state.data;
      if (!data) return;
      save({ disabledGroups: mcpGroupIds(data), disabledTools: [] });
    }

    /** 把手动关闭的组一次性交给按需模式：清空 disabledGroups。 */
    function releaseClosedGroups() {
      const data = state.data;
      if (!data) return;
      save({ disabledGroups: [], disabledTools: data.disabledTools });
    }

    /** 按需加载总开关：只留常驻核心，其余靠 tool_scope_load 现取。 */
    function toggleMode() {
      const data = state.data;
      if (!data) return;
      save({ mode: data.mode === 'ondemand' ? 'off' : 'ondemand' });
    }

    /**
     * 整组设成常驻/按需（只在按需模式下有意义）。
     * 切换时顺手清掉组内残留的单工具设置：组整体常驻就作废例外表，
     * 组整体按需就作废单独钉住，免得留下看不见的旧状态。
     */
    function toggleCoreGroup(id) {
      const data = state.data;
      if (!data) return;
      const groups = new Set(data.coreGroups || []);
      const core = new Set(data.coreTools || []);
      const excluded = new Set(data.excludedCoreTools || []);
      const turningOn = !groups.has(id);
      for (const tool of data.tools || []) {
        if (tool.group !== id) continue;
        if (turningOn) {
          excluded.delete(tool.name);
        } else {
          core.delete(tool.name);
          excluded.delete(tool.name);
        }
      }
      if (turningOn) groups.add(id);
      else groups.delete(id);
      save({ coreGroups: [...groups], coreTools: [...core], excludedCoreTools: [...excluded] });
    }

    /** 这个工具当前是否常驻；宿主算好的绝对状态优先，拿不到时按本地规则推。 */
    function toolIsCore(data, tool) {
      if (tool && typeof tool.core === 'boolean') return tool.core;
      const groups = new Set(data.coreGroups || []);
      const core = new Set(data.coreTools || []);
      const excluded = new Set(data.excludedCoreTools || []);
      return !excluded.has(tool.name) && (groups.has(tool.group) || core.has(tool.name));
    }

    /**
     * 单工具的常驻/按需。组已常驻时写的是「组内例外」，否则写独立常驻清单；
     * 两种写法都只作用于这一个工具，不影响同组其他工具。
     */
    function setToolCore(tool) {
      const data = state.data;
      if (!data) return;
      const want = !toolIsCore(data, tool);
      const groups = new Set(data.coreGroups || []);
      const core = new Set(data.coreTools || []);
      const excluded = new Set(data.excludedCoreTools || []);
      const groupPinned = groups.has(tool.group);
      if (want) {
        excluded.delete(tool.name);
        if (!groupPinned) core.add(tool.name);
      } else {
        core.delete(tool.name);
        if (groupPinned) excluded.add(tool.name);
      }
      save({ coreTools: [...core], excludedCoreTools: [...excluded] });
    }

    // ---- 数字格式化 ----
    function compactK(value) {
      const number = Number(value) || 0;
      if (number >= 1000000) return `${(number / 1000000).toFixed(1)}M`;
      if (number >= 1000) return `${Math.round(number / 1000)}K`;
      return String(number);
    }

    // ---- 样式 ----
    const CSS = `
.tsChip {
  display: inline-flex; align-items: center; gap: 5px;
  height: 26px; padding: 0 9px; box-sizing: border-box;
  border-radius: 999px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35));
  background: transparent; color: var(--dsw-alias-label-secondary, inherit);
  font: inherit; font-size: 12px; line-height: 1; white-space: nowrap;
  cursor: pointer; transition: background .12s ease, color .12s ease, border-color .12s ease;
}
.tsChip:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.14)); color: var(--dsw-alias-label-primary, inherit); }
.tsChip[data-open='true'] { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.14)); color: var(--dsw-alias-label-primary, inherit); }
.tsChip[data-narrowed='true'] { border-color: var(--dsw-alias-state-business-primary, #4D6BFE); color: var(--dsw-alias-state-business-primary, #4D6BFE); }
.tsChipDot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; opacity: .55; flex: 0 0 auto; }
.tsChipCaret { font-size: 10px; opacity: .7; }

.tsBackdrop { position: fixed; inset: 0; z-index: 2147483000; pointer-events: auto; }
.tsPanel {
  position: fixed; z-index: 2147483001; pointer-events: auto;
  display: flex; flex-direction: column;
  width: 432px; max-width: calc(100vw - 16px); max-height: min(70vh, 640px);
  box-sizing: border-box; overflow: hidden;
  border-radius: 12px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.3));
  background: var(--dsw-alias-bg-layer-1, #1b1b1e);
  box-shadow: 0 18px 48px rgba(0,0,0,.45);
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 13px; line-height: 1.55;
}
.tsHead { padding: 12px 14px 8px; display: flex; flex-direction: column; gap: 3px; }
.tsTitle { font-size: 13px; font-weight: 600; }
.tsStats { font-size: 11.5px; color: var(--dsw-alias-label-tertiary, rgba(128,128,128,.85)); }
.tsActions { display: flex; gap: 6px; padding: 0 14px 10px; flex-wrap: wrap; }
.tsModeRow { display: flex; align-items: center; gap: 8px; padding: 0 14px 10px; }
.tsModeText { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.tsModeLabel { font-size: 12px; font-weight: 600; }
.tsModeHint { font-size: 10.5px; line-height: 1.35; color: var(--dsw-alias-label-tertiary, rgba(128,128,128,.85)); }
.tsStatsPad { padding: 0 14px 8px; }
.tsNotice {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  padding: 0 14px 10px; font-size: 11px; line-height: 1.45;
  color: var(--dsw-alias-state-warning-primary, #c9973b);
}
.tsNotice > span { flex: 1 1 200px; min-width: 0; }
.tsPin {
  flex: 0 0 auto; white-space: nowrap; cursor: pointer;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35)); background: transparent;
  color: var(--dsw-alias-label-tertiary, rgba(128,128,128,.9));
  border-radius: 5px; padding: 1px 5px; font-size: 10px; line-height: 1.4;
}
.tsPin:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.14)); }
.tsPin.tsPinOn { color: var(--dsw-alias-brand-primary, #4D6BFE); border-color: currentColor; }
.tsPin:disabled { opacity: .4; cursor: default; }
.tsMini {
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35)); background: transparent;
  color: inherit; border-radius: 6px; padding: 3px 9px; font-size: 11.5px; line-height: 1.4;
  cursor: pointer;
}
.tsMini:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.14)); }
.tsMini:disabled { opacity: .5; cursor: default; }
.tsSearch { margin: 0 14px 8px; }
.tsSearch input {
  width: 100%; box-sizing: border-box; padding: 6px 9px; font: inherit; font-size: 12px;
  border-radius: 7px; outline: none;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35));
  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.08));
  color: inherit;
}
.tsList { overflow-y: auto; padding: 0 8px 10px; flex: 1 1 auto; min-height: 0; }
.tsGroup { border-radius: 8px; }
.tsGroupRow {
  display: flex; align-items: center; gap: 8px; padding: 6px 6px; border-radius: 8px;
  cursor: pointer;
}
.tsGroupRow:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.1)); }
.tsCaret { width: 12px; flex: 0 0 12px; opacity: .6; font-size: 10px; }
.tsGroupName { flex: 1 1 auto; font-weight: 600; font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tsGroupCount { font-size: 11px; color: var(--dsw-alias-label-tertiary, rgba(128,128,128,.85)); font-variant-numeric: tabular-nums; }
.tsToolRow { display: flex; align-items: center; gap: 8px; padding: 3px 6px 3px 26px; border-radius: 7px; }
.tsToolRow:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.08)); }
.tsToolMain { flex: 1 1 auto; min-width: 0; }
.tsToolName { font-size: 11.5px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tsToolDesc { font-size: 11px; color: var(--dsw-alias-label-tertiary, rgba(128,128,128,.8)); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tsSwitch {
  position: relative; width: 32px; height: 18px; flex: 0 0 auto; border-radius: 9px; border: none; padding: 0;
  background: var(--dsw-alias-border-l2, rgba(128,128,128,.5)); cursor: pointer; transition: background .14s ease;
}
.tsSwitch[data-on='true'] { background: var(--dsw-alias-brand-primary, #4D6BFE); }
.tsSwitch[data-on='mixed'] { background: var(--dsw-alias-state-business-primary, #4D6BFE); opacity: .55; }
.tsSwitch:disabled { opacity: .4; cursor: default; }
.tsThumb {
  position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 7px;
  background: var(--dsw-alias-switch-thumb, #fff); transition: transform .14s ease;
}
.tsSwitch[data-on='true'] .tsThumb { transform: translateX(14px); }
.tsFoot { padding: 8px 14px 11px; border-top: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.22)); font-size: 11px; color: var(--dsw-alias-label-tertiary, rgba(128,128,128,.85)); }
.tsErr { padding: 0 14px 8px; font-size: 11.5px; color: var(--dsw-alias-state-error-primary, #d4574a); }
.tsEmpty { padding: 10px 14px 14px; font-size: 11.5px; color: var(--dsw-alias-label-tertiary, rgba(128,128,128,.85)); }
.tsTip {
  position: fixed; z-index: 2147483002; pointer-events: none;
  display: flex; flex-direction: column; gap: 4px;
  padding: 9px 11px; box-sizing: border-box;
  border-radius: 9px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35));
  background: var(--dsw-alias-bg-layer-1, #1b1b1e);
  box-shadow: 0 10px 28px rgba(0,0,0,.45);
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 12px; line-height: 1.5;
}
.tsTipName { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11.5px; font-weight: 600; word-break: break-all; }
.tsTipGroup { font-size: 11px; color: var(--dsw-alias-label-tertiary, rgba(128,128,128,.85)); }
.tsTipNote { font-size: 12px; color: var(--dsw-alias-label-primary, inherit); }
.tsTipRaw {
  font-size: 11px; color: var(--dsw-alias-label-tertiary, rgba(128,128,128,.8));
  border-top: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.22));
  padding-top: 5px; max-height: 96px; overflow: hidden;
}
`;

    function ensureStyle() {
      if (typeof document === 'undefined') return;
      if (document.getElementById(STYLE_ID)) return;
      const element = document.createElement('style');
      element.id = STYLE_ID;
      element.textContent = CSS;
      document.head.appendChild(element);
    }

    function Switch({ on, disabled, label, onChange }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': on === 'mixed' ? 'mixed' : on === 'true',
        'aria-label': label,
        'data-on': on,
        className: 'tsSwitch',
        disabled: Boolean(disabled),
        onClick: (event) => {
          event.stopPropagation();
          if (!disabled) onChange();
        },
      }, h('span', { className: 'tsThumb' }));
    }

    /** 新会话选项行 / 输入框工具行 共用的小按钮。 */
    /** 新会话选项行 / 输入框工具行 共用的小按钮。 */
    function ToolChip() {
      const store = useStore();
      const stats = store.data?.stats;
      const narrowed = Boolean(stats && stats.disabled > 0);
      const label = stats ? `${t('chip')} ${stats.enabled}/${stats.total}` : t('chip');
      // shell.overlay 万一没挂上（组合里缺 ui-layout），退回内联渲染，功能不至于整块消失
      const fallback = store.open && !overlayMounted;
      return h('span', { className: 'tsChipWrap', style: { position: 'relative', display: 'inline-flex' } },
        h('button', {
          type: 'button',
          className: 'tsChip',
          'data-open': store.open ? 'true' : 'false',
          'data-narrowed': narrowed ? 'true' : 'false',
          title: stats ? t('chipTitle') : t('chip'),
          onClick: (event) => {
            if (store.open) closePanel();
            else openPanel(event.currentTarget);
          },
        },
          h('span', { className: 'tsChipDot' }),
          h('span', null, label),
          h('span', { className: 'tsChipCaret' }, '⌄')),
        fallback ? h(Panel) : null);
    }
    function Panel() {
      const store = useStore();
      const data = store.data;
      const anchor = store.anchor;

      useEffect(() => {
        overlayMounted = true;
        return () => { overlayMounted = false; };
      }, []);

      if (!store.open) return null;

      const width = 432;
      const viewportWidth = typeof window === 'undefined' ? 1280 : window.innerWidth;
      const viewportHeight = typeof window === 'undefined' ? 800 : window.innerHeight;
      const left = anchor ? Math.min(Math.max(8, anchor.left - 12), Math.max(8, viewportWidth - width - 8)) : 8;
      const placeAbove = anchor ? anchor.top > viewportHeight / 2 : false;
      const position = anchor
        ? (placeAbove
          ? { left, bottom: Math.min(viewportHeight - anchor.bottom + 8, viewportHeight - 16) }
          : { left, top: Math.min(anchor.bottom + 8, viewportHeight - 16) })
        : { left, top: 8 };

      const query = store.query.trim().toLowerCase();
      const groups = data
        ? data.groups.map((group) => ({
          ...group,
          tools: data.tools.filter((tool) => tool.group === group.id
            && (!query || tool.name.toLowerCase().includes(query)
              || (tool.note || '').toLowerCase().includes(query)
              || (tool.raw || tool.description || '').toLowerCase().includes(query))),
        })).filter((group) => !query || group.tools.length > 0 || group.label.toLowerCase().includes(query))
        : [];

      const stats = data?.stats;

      return h(React.Fragment, null,
        h('div', { className: 'tsBackdrop', onClick: closePanel }),
        h('div', {
          className: 'tsPanel',
          style: position,
          role: 'dialog',
          'aria-label': t('title'),
          onClick: (event) => event.stopPropagation(),
        },
          h('div', { className: 'tsHead' },
            h('div', { className: 'tsTitle' }, t('title')),
            h('div', { className: 'tsStats' }, stats
              ? (data?.ondemand
                ? t('statsLineOnDemand')
                  .replace('{visible}', String(stats.visible ?? data.ondemand.visible ?? '?'))
                  .replace('{total}', String(stats.total))
                : (stats.tokens == null
                  ? t('statsLineCount')
                    .replace('{enabled}', String(stats.enabled))
                    .replace('{total}', String(stats.total))
                  : t('statsLine')
                    .replace('{enabled}', String(stats.enabled))
                    .replace('{total}', String(stats.total))
                    .replace('{tokens}', compactK(stats.enabledTokens))))
              : t('loading'))),

          data
            ? h('div', { className: 'tsModeRow' },
              h('div', { className: 'tsModeText' },
                h('span', { className: 'tsModeLabel' }, t('onDemand')),
                h('span', { className: 'tsModeHint' }, t('onDemandHint'))),
              h(Switch, {
                on: data.mode === 'ondemand' ? 'true' : 'false',
                label: t('onDemand'),
                disabled: store.busy,
                onChange: toggleMode,
              }))
            : null,

          data?.ondemand && data.disabledGroups.length > 0
            ? h('div', { className: 'tsNotice' },
              h('span', null, t('closedGroupsNotice').replace('{n}', String(data.disabledGroups.length))),
              h('button', {
                type: 'button',
                className: 'tsMini',
                disabled: store.busy,
                onClick: releaseClosedGroups,
              }, t('releaseGroups')))
            : null,

          data?.ondemand
            ? h('div', { className: 'tsStats tsStatsPad' }, String(t('onDemandStats') || '')
              .replace('{visible}', String(data.ondemand.visible ?? (data.ondemand.core + data.ondemand.loaded)))
              .replace('{core}', String(data.ondemand.core))
              .replace('{loadable}', String(data.ondemand.loadable))
              .replace('{loaded}', String(data.ondemand.loaded)))
            : null,

          h('div', { className: 'tsActions' },
            h('button', { type: 'button', className: 'tsMini', disabled: store.busy, onClick: presetAllOn }, t('allOn')),
            h('button', { type: 'button', className: 'tsMini', disabled: store.busy, onClick: presetBuiltinOnly }, t('builtinOnly')),
            h('button', { type: 'button', className: 'tsMini', disabled: store.busy, onClick: load }, t('refresh'))),

          h('div', { className: 'tsSearch' },
            h('input', {
              type: 'search',
              value: store.query,
              placeholder: t('searchPlaceholder'),
              'aria-label': t('searchPlaceholder'),
              onChange: (event) => set({ query: event.target.value }),
            })),

          store.error ? h('div', { className: 'tsErr' }, store.error) : null,

          !data
            ? h('div', { className: 'tsEmpty' }, store.phase === 'failed' ? t('bridgeHint') : t('loading'))
            : h('div', { className: 'tsList' },
              groups.length === 0 ? h('div', { className: 'tsEmpty' }, t('noMatch')) : null,
              groups.map((group) => {
                const expanded = store.expanded[group.id] ?? Boolean(query);
                const groupOn = group.total === 0 ? (data.disabledGroups.includes(group.id) ? 'false' : 'true')
                  : group.enabled === group.total ? 'true'
                    : group.enabled === 0 ? 'false'
                      : 'mixed';
                const groupOff = data.disabledGroups.includes(group.id);
                return h('div', { className: 'tsGroup', key: group.id },
                  h('div', {
                    className: 'tsGroupRow',
                    onClick: () => {
                      const next = { ...store.expanded };
                      next[group.id] = !expanded;
                      set({ expanded: next });
                    },
                  },
                    h('span', { className: 'tsCaret' }, expanded ? '▾' : '▸'),
                    h('span', { className: 'tsGroupName' }, group.label),
                    h('span', { className: 'tsGroupCount' }, `${group.enabled}/${group.total}`),
                    data?.mode === 'ondemand'
                      ? h('button', {
                        type: 'button',
                        className: (data.coreGroups || []).includes(group.id) ? 'tsPin tsPinOn' : 'tsPin',
                        title: groupOff ? t('pinBlockedHint') : t('groupPinHint'),
                        disabled: store.busy || groupOff,
                        onClick: (event) => {
                          event.stopPropagation();
                          toggleCoreGroup(group.id);
                        },
                      }, (data.coreGroups || []).includes(group.id) ? t('pinned') : t('pin'))
                      : null,
                    h(Switch, {
                      on: groupOn,
                      label: group.label,
                      disabled: store.busy,
                      onChange: () => toggleGroup(group.id),
                    })),
                  expanded
                    ? group.tools.length === 0
                      ? h('div', { className: 'tsEmpty' }, group.total === 0 ? t('groupEmpty') : t('noMatch'))
                      : group.tools.map((tool) => h('div', {
                        className: 'tsToolRow',
                        key: tool.name,
                        title: [tool.note, tool.raw || tool.description].filter(Boolean).join('\n\n') || tool.name,
                        onMouseEnter: (event) => showTip(tool, group, event),
                        onMouseLeave: hideTip,
                      },
                        h('div', { className: 'tsToolMain' },
                          h('div', { className: 'tsToolName' }, tool.name),
                          (tool.note || tool.description)
                            ? h('div', { className: 'tsToolDesc' }, tool.note || tool.description)
                            : null),
                        data.mode === 'ondemand'
                          ? h('button', {
                            type: 'button',
                            className: toolIsCore(data, tool) ? 'tsPin tsPinOn' : 'tsPin',
                            title: t('pinHint'),
                            disabled: store.busy || groupOff,
                            onClick: (event) => {
                              event.stopPropagation();
                              setToolCore(tool);
                            },
                          }, toolIsCore(data, tool) ? t('pinned') : t('pin'))
                          : null,
                        h(Switch, {
                          on: tool.enabled ? 'true' : 'false',
                          label: tool.name,
                          disabled: store.busy || groupOff,
                          onChange: () => toggleTool(tool.name),
                        })))
                    : null);
              })),

          h('div', { className: 'tsFoot' }, `${t('foot')} ${t('hoverHint')}`)),

        store.tip
          ? h('div', {
            className: 'tsTip',
            style: { left: store.tip.left, top: store.tip.top, width: store.tip.width },
          },
            h('div', { className: 'tsTipName' }, store.tip.name),
            store.tip.groupNote ? h('div', { className: 'tsTipGroup' }, store.tip.groupNote) : null,
            store.tip.note ? h('div', { className: 'tsTipNote' }, store.tip.note) : null,
            (store.tip.raw || store.tip.description)
              ? h('div', { className: 'tsTipRaw' }, store.tip.raw || store.tip.description)
              : null)
          : null);
    }

    /**
     * 主入口：输入框工具行左侧。
     *
     * 空会话（新会话界面）和已有会话里 InputBar 都在，所以它在两边都常显。
     */
    function ChipEntry() {
      useStore();
      useEffect(() => {
        composerChips += 1;
        emit();
        // 首屏没取到（比如登录前 401、或上一次失败）就在挂载时补一次
        if (!state.loaded || state.phase === 'failed') load();
        return () => {
          composerChips -= 1;
          emit();
        };
      }, []);
      return h(ToolChip);
    }

    /**
     * 兜底入口：新会话界面右上选项行。
     *
     * 0.2.0 是反过来写的（hero 在就让输入框那个让位），切会话时 hero 的清理
     * 不可靠，模块级标志卡在 true，输入框胶囊就整个消失了 —— 就是「偶尔不显示」。
     * 现在方向掉过来：**有主入口时 hero 让位**。主入口挂了就说明它正在渲染，
     * 所以标志卡住也不会造成「两处都没有」。
     */
    function HeroChip() {
      useStore();
      if (composerChips > 0) return null;
      return h(ToolChip);
    }
    function apply(ctx) {
      const dictionaries = {
        zh: {
          chip: '工具',
          chipTitle: '查看并手动关闭工具（关掉的工具不会进入请求）',
          title: '工具开关',
          statsLine: '已启用 {enabled} / {total} 个工具 · schema 约 {tokens} token',
          statsLineCount: '已启用 {enabled} / {total} 个工具',
          allOn: '全部启用',
          builtinOnly: '只留内置',
          refresh: '重新读取',
          searchPlaceholder: '搜索工具名或描述…',
          noMatch: '没有匹配的工具',
          groupEmpty: '这一组当前没有在册工具（MCP 可能未启动）',
          foot: '关掉的工具不会出现在请求里。按需模式只统计下面列出的这些工具；shell/文件工具由会话 preset 提供，不在这里。',
          loadFailed: '读取工具表失败',
          saveFailed: '保存失败',
          bridgeHint: '读不到工具表：当前组合可能没有挂载 webServer，或宿主半侧未启用。',
          loading: '加载中…',
          hoverHint: '悬停某个工具可看它到底做什么。',
          onDemand: '按需加载',
          onDemandHint: '只给模型常驻少量工具，其余靠 tool_scope_load 现取，省下 schema 的输入 token',
          onDemandStats: '当前可见 {visible} 个 · 常驻 {core} · 可加载 {loadable} · 已加载 {loaded}',
          statsLineOnDemand: '按需中 · 可见 {visible} / {total} 个工具',
          groupPinHint: '按需模式下让这一组整体常驻；组内工具仍可单独切回按需',
          pinBlockedHint: '这一组被手动关闭了，先在右侧打开再设常驻',
          closedGroupsNotice: '有 {n} 个组被你手动关闭，按需模式不会加载它们',
          releaseGroups: '交给按需',
          pin: '常驻',
          pinned: '常驻中',
          pinHint: '这一项在按需模式下是否常驻；组已常驻时，点它只把本工具切回按需',
        },
        en: {
          chip: 'Tools',
          chipTitle: 'Review and turn tools off; disabled tools never reach the request',
          title: 'Tool switches',
          statsLine: '{enabled} / {total} tools enabled · schema ≈ {tokens} tokens',
          statsLineCount: '{enabled} / {total} tools enabled',
          allOn: 'Enable all',
          builtinOnly: 'Built-in only',
          refresh: 'Reload',
          searchPlaceholder: 'Search tool name or description…',
          noMatch: 'No matching tools',
          groupEmpty: 'No registered tools in this group yet (MCP may be down)',
          foot: 'A disabled tool is absent from the request. On-demand covers only the tools listed here; shell/file tools come from the session preset.',
          loadFailed: 'Could not read the tool table',
          saveFailed: 'Save failed',
          bridgeHint: 'Cannot read the tool table: this composition may have no webServer, or the host half is disabled.',
          loading: 'Loading…',
          hoverHint: 'Hover a tool to see what it does.',
          onDemand: 'On-demand loading',
          onDemandHint: 'Keep only a few tools resident; the rest load through tool_scope_load, saving schema tokens',
          onDemandStats: '{visible} visible · {core} resident · {loadable} loadable · {loaded} loaded',
          statsLineOnDemand: 'On demand · {visible} / {total} tools visible',
          groupPinHint: 'Keep this whole group resident in on-demand mode; single tools can still opt out',
          pinBlockedHint: 'This group is switched off; turn it on first',
          closedGroupsNotice: '{n} group(s) are switched off by hand, so on-demand will not load them',
          releaseGroups: 'Hand to on-demand',
          pin: 'Pin',
          pinned: 'Pinned',
          pinHint: 'Whether this tool stays resident in on-demand mode; with the group pinned, this opts just this tool out',
        },
      };

      if (ctx.locale && typeof ctx.locale.register === 'function') {
        ctx.effect(() => ctx.locale.register(NS, dictionaries));
      }
      if (ctx.locale && typeof ctx.locale.bind === 'function') {
        t = ctx.locale.bind(NS);
      } else {
        t = (key) => dictionaries.zh[key] || key;
      }

      ctx.effect(() => () => {
        if (typeof document === 'undefined') return;
        document.getElementById(STYLE_ID)?.remove();
      }, 'tool-scope: style');
      ensureStyle();

      // 主入口：输入框工具行左侧，空会话与已有会话都在，常显。
      ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
        name: 'conversation.input.left',
        id: 'tool-scope-input',
        order: 20,
      }, ChipEntry));

      // 兜底入口：新会话界面右上选项行，仅在主入口没挂上时出现
      ctx.slots.inject('conversation.hero.options', () => ctx.slots.register({
        name: 'conversation.hero.options',
        id: 'tool-scope-hero',
        order: 20,
      }, HeroChip));

      // 弹层：框架级浮层，不受侧栏/编辑器 overflow 裁切
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'tool-scope-overlay',
        order: 20,
      }, Panel));

      // 预取一次，让按钮上直接显示 x/y
      load();

      ctx.effect(() => () => {
        listeners.clear();
      }, 'tool-scope: listeners');
    }

    return { apply, inject: ['slots', 'locale'] };
  },
});