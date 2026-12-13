/**
 * 工具中文说明词典。
 *
 * 为什么要有这个文件：DSH 0.3.x 的 ctx.tools.names() 只给名字，插件作用域下
 * get()/getAll() 拿不到 schema（registry 是 per-agent 的），所以「这个工具是
 * 干什么的」这件事没法从运行时读出来。这里把常用工具的中文说明写死一份，
 * 再用运行时缓存（宿主把 agent 侧能读到的 description 落盘到 tools-cache.json）
 * 兜住漏网的。
 *
 * 查表顺序：TOOL_NOTES 精确名 → 运行时缓存 → guessNote() 关键词猜测。
 */

/** 组级别说明：MCP 一家一个。 */
export const GROUP_NOTES = {
  builtin: '内置工具：文件、搜索、记忆、知识库、浏览器外的本机能力',
  'mcp:rea': '逆向工程：反编译 / IDA / Ghidra / 脱壳 / 内存与指令分析',
  'mcp:wincu': 'Windows 桌面自动化：鼠标键盘、窗口、UIA 控件树、截图 OCR',
  'mcp:unreal-engine': '虚幻引擎编辑器：在 UE 里建关卡、放 Actor、改蓝图与材质',
  'mcp:browse': '控制你真实的 Chrome：开标签页、点按、截图、抓网络与日志',
};

/** 精确名 → 中文一句话说明。 */
export const TOOL_NOTES = {
  // —— 搜索 / 调研 ——
  advanced_search: '多引擎网页搜索，可限定时间范围（最近一天/一周/一月…）',
  multi_search: '同时问多个引擎再合并去重，看哪个结果被多个源印证',
  platform_search: '只在指定平台里搜：GitHub / V2EX / B站 / Reddit / 知乎…',
  domain_search: '按垂直数据源直查：PyPI、arXiv、NVD、天气、汇率、法条等',
  cache_search: '在之前抓过的网页本地缓存里全文检索，不用重新联网',
  research: '一次跑完「搜索 → 抓正文 → 出带引用的简报」',
  video_search: '搜视频（Bing / DuckDuckGo 视频）',
  free_search_test: '体检：跑一遍各搜索引擎，看哪个还活着、哪个 key 没配',
  weather: '查某地当前天气与未来几天预报',

  // —— 文件 / 工作区 ——
  read_image: '读取本地图片（PNG/JPG/WebP/GIF）并直接显示',
  load_workspace_dependencies: '拿到工作区自带 Python/Node 依赖的绝对路径',
  enter_worktree: '进入或新建一个 Git worktree，在独立目录里干活',
  exit_worktree: '退出 worktree，回到原来的检出目录',

  // —— 记忆 ——
  memory_save: '存一条长期记忆（偏好、决策、项目状态、踩坑教训）',
  memory_search: '跨会话检索记忆；自动注入里没有的才需要手动查',
  memory_list: '按类型列记忆条目，含归档（include_archived）',
  memory_get: '读某条记忆的完整正文',
  memory_update: '改某条记忆的标题/内容/类型/重要性',
  memory_archive: '归档一条记忆：从列表和注入里隐藏，但可恢复',
  memory_forget: '让某条记忆不再自动注入、不再被搜到（不删除）',
  memory_delete: '永久删除一条记忆，不可恢复',
  memory_pin: '把某条记忆钉在每轮上下文最前面（硬规则用）',
  memory_register_document: '把 Agent 写的长文档登记成记忆指针（只存摘要+路径）',
  memory_runtime: '查看/准备本地向量化运行时（status / provision / verify）',
  set_scope_state: '暂停或恢复某个作用域的记忆注入（可逆，不删数据）',

  // —— 知识库 ——
  kb_list_collections: '列出知识库集合，含文档数与分块数',
  kb_search: '知识库全文检索（BM25），返回命中片段与行号',
  kb_read_doc: '按集合 + 相对路径读一整篇知识库文档',

  // —— MCP 资源 ——
  list_mcp_resource_templates: '列出 MCP 服务器声明的资源模板',
  list_mcp_resources: '列出 MCP 服务器当前提供的资源',
  read_mcp_resource: '按 URI 读取某个 MCP 资源',

  // —— 本机 / 系统 ——
  pwsh: '跑 PowerShell 命令（Windows 原生路径、持久会话）',

  // —— 插件自身的维护工具 ——
  purge_status: '查看 dsh 指令权威性清洗的进度与状态',
  purge_apply: '应用 dsh 指令清洗补丁（需重启才完全生效）',
  purge_revert: '把指令清洗回滚到备份原件',
  ralph: '前台跑一轮 fresh-agent 循环（每轮新子代理，只传结构化报告）',
};

/** 关键词 → 说明。用于词典和缓存都没命中的工具名。 */
const PATTERNS = [
  [/(^|_)(search|query|find)($|_)/i, '搜索 / 查询类工具'],
  [/(^|_)read|get|fetch|load/i, '读取数据'],
  [/(^|_)list|ls($|_)/i, '列出条目'],
  [/(^|_)create|add|new|insert/i, '创建 / 新增'],
  [/(^|_)update|edit|modify|patch|set($|_)/i, '修改已有对象'],
  [/(^|_)delete|remove|drop|destroy/i, '删除（不可逆，慎用）'],
  [/(^|_)run|exec|execute|invoke|call/i, '执行动作'],
  [/(^|_)write|save|export/i, '写入 / 保存'],
  [/(^|_)screenshot|screen|capture|ocr/i, '截屏 / 识别屏幕内容'],
  [/(^|_)debug|breakpoint|attach|memory/i, '调试 / 内存分析'],
  [/(^|_)xref|xrefs|cross/i, '交叉引用分析'],
  [/(^|_)type|struct|enum|class|symbol/i, '类型 / 符号信息'],
  [/(^|_)hook|patch|inject|detour/i, '挂钩 / 补丁'],
  [/annotate|comment|rename|tag/i, '给对象加注释 / 改名'],
  [/inspect|analy|describe|detail|info/i, '查看对象详情'],
  [/disasm|decompile|decompil|cfunc|pseudocode/i, '反汇编 / 反编译'],
  [/native_/i, '原生（native）函数相关'],
  [/import|export|load_library|module/i, '模块 / 导入导出'],
  [/string|literal/i, '字符串相关'],
  [/func|function|method/i, '函数相关'],
  [/var|local|global|segment/i, '变量 / 内存段'],
  [/open|attach|detach|close/i, '打开 / 挂接目标'],
  [/click|press|key|mouse|drag|scroll|move|focus|type_text|keypress/i, '鼠标键盘 / 窗口操作'],
  [/unreal|^ue_|level|actor|blueprint|material|niagara/i, '虚幻引擎编辑器操作'],
  [/window|launch|activate|list_windows|close_window/i, '窗口管理'],
  [/health|status|ping|version/i, '探活 / 状态查询'],
];

/** 词典 + 缓存 + 关键词三级回退。 */
export function noteFor(name, cached) {
  if (typeof name !== 'string' || !name) return '';
  if (TOOL_NOTES[name]) return TOOL_NOTES[name];
  if (cached && typeof cached === 'string' && cached.trim()) return cached.trim();
  const match = PATTERNS.find(([pattern]) => pattern.test(name));
  if (match) return match[1];
  return '';
}

/** 组说明；未知组给出按前缀猜的兜底。 */
export function groupNote(id) {
  if (GROUP_NOTES[id]) return GROUP_NOTES[id];
  if (typeof id === 'string' && id.startsWith('mcp:')) return `MCP 服务「${id.slice(4)}」提供的工具`;
  return '';
}