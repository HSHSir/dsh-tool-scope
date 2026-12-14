# dsh-tool-scope

按需收窄发给模型的工具集。**0.2.0 起是一个可视化开关面板**：新会话界面和输入框旁各有一个
「工具 x/y」按钮，点开就能按组（整家 MCP）或按单个工具手动关掉。

关掉的工具不会出现在请求的 `tools` 数组里 —— 模型看不到，也就调不到，同时也不再为它的
schema 付输入 token。

## 安装

需求：DSH `>=0.2.1-rc.2 <0.4.0`（在 `0.3.0-rc.1` 上开发与验证）。

### 方式一：作为组合包装进 profile

```sh
# 在 profile 目录下
pnpm add github:HSHSir/dsh-tool-scope
```

然后把 `dsh-tool-scope` 加进 profile `package.json` 的 `dsh.profile.bundles`，重启 DSH。
仓库自带 `cordis.patch.yml`，bundle 会按它插入那一行。

### 方式二：本地目录 + 一行补丁

把仓库放到任意位置（例如 `~/.dsh/plugins/dsh-tool-scope`），在 profile 的
`cordis.patch.yml` 里加：

```yaml
- insert:
    - id: tool-scope
      name: dsh-tool-scope
      config:
        allowAgentControl: false   # true 才注册 tool_scope 工具，允许模型自己改开关
        # mode: ondemand          # 只在 config.json 还没写过时生效；之后以界面开关为准
```

并让 `profiles/<profile>/node_modules/dsh-tool-scope` 指向该目录（软链 / junction 均可）。
**`name` 必须恰好是包名 `dsh-tool-scope`**：浏览器半侧只挂在说明符等于包名的那一行上，
写成文件路径的话宿主半侧照常工作，但界面上不会出现「工具」按钮。

装好后重启 DSH，输入框左侧会出现「工具 x/y」胶囊。

## 为什么需要

DSH 每一轮都把「当前可用的全部工具」的完整 schema 发给模型。装了几个 MCP 之后这部分很容易
涨到十几万 token：一台机器上 349 个工具 ≈ 444,029 字符 ≈ 20 万 token。云模型是白付这笔钱，
本地小模型是直接撑爆上下文。

而多数任务只用到其中少数几个工具。下面这些数字来自本机实测：

| 来源 | 工具数 | schema 字符 |
|---|---|---|
| `rea`（逆向工程 MCP） | ~200 | 最大的一家 |
| `wincu`（Windows 电脑操作） | ~30 | 中等 |
| `unreal-engine`（UE MCP） | 1 | 单个但很大 |
| `browse` | 3 | 小 |
| 内置工具 | 数十 | 小 |

面板顶部直接显示「已启用 x / y 个工具 · schema 约 N token」，关的时候能立刻看到省了多少。

## 用法

1. 打开任意会话 —— 新会话界面和已有对话里，输入框左侧（+ 那一行）都有 **工具 x/y**，点开即可。
2. 弹层里按组列出：`builtin`（内置）、`rea`、`wincu`、`unreal-engine`、`browse`……
   - 组行右侧的开关：整组开/关（省 token 的大头）
   - 点组名展开：单个工具开关 + 工具描述
   - 搜索框：按工具名或描述过滤
   - `全部启用` / `只留内置`：一键切换
3. 改完立刻生效——没有「保存」按钮，下一次请求就带上新的工具集。

首条消息发出后新会话界面的 hero 行会消失，此时入口自动切到输入框左侧（`+` 那一行），
同一个按钮、同一份开关表。

## 按需加载（0.3.0）

开关面板顶部多了「按需加载」一档。打开后：

- **按「组」常驻**：默认 `builtin` 组（记忆、知识库、搜索、MCP 资源等 38 个）整体可见，其余组全部 `deny`；
- 面板每行右侧有「常驻 / 按需」按钮：组级一个 = 整组批量切换，工具级一个 = 只改这一个工具；组整体常驻后，组内仍可把某个工具单独切回按需（存在例外表 `excludedCoreTools` 里）；
- 系统提示词里出现一段**按组汇总**的目录（「mcp:rea（255 个）」这种），模型知道有货，但不为 schema 付输入 token；
- 模型调用 `tool_scope_load` 现取：不带参数按组看目录，`query` 按名字/说明/组名检索，`tools` 给全名直接加载；
- 加载后掩码立刻变短，**下一个模型步骤**就能看到这些工具。

加载集是 **per-session 的内存状态**：新会话从「只有常驻」重新开始，重启也重置。用户显式关掉的组/工具始终优先于加载——关了就真没了，加载器也取不回来。

**为什么按组、不按名字**：插件作用域的 `ctx.tools.names()` 只看得见部署全局层注册的工具（MCP、记忆、知识库这些）；preset 层注册的 shell/文件工具（`pwsh`、`read`、`edit`…）根本不在那个名单里，而且本来也不受这里的掩码影响。0.3.0 早期版本按名字写白名单，结果一个都匹配不上，反而把 `builtin` 整组都藏了——所以改成按组。工具级白名单仍然保留（`coreTools`），用来把某个 MCP 工具钉成常驻；组整体常驻后的「单工具按需」走例外表 `excludedCoreTools`，两者互不干扰，最终判定是 `(组常驻 ∪ 单工具常驻) − 例外`。

和 MCP 自带的 `load_tools` 的区别：那个是 server 自己**延迟注册**，我们这个只是把已注册的工具**掩码掉再放出来**，不需要持有 ToolDefinition（插件作用域拿不到）。对模型而言等价：不在 `tools` 数组里就是看不见。同一家 MCP 别开两套按需，会互相干扰。

不想让模型看见它能加载什么：把 `coreGroups` 和 `coreTools` 都设成 `[]`，就只剩加载器本身。

### 0.3.3：组内单工具的「例外」

0.3.2 之前常驻判定只有并集：组一旦常驻，组内每个工具都跟着常驻，工具级按钮点了没反应
（旧 `toggleCore` 只改 `coreTools`，被组常驻盖住）。0.3.3 加了一张例外表
`excludedCoreTools`，最终判定是 `(组常驻 ∪ 单工具常驻) − 例外`：

- 点组级「常驻中」= 整组批量切换，切换时顺手清掉组内残留的单工具设置；
- 点工具级按钮 = 只改这一个：组已常驻就写进例外表（该工具回到按需），组没常驻就写进 `coreTools`；
- `/tool-scope/state` 里每个 tool 多了一个 `core` 字段，是宿主算好的绝对状态，面板直接按它点亮按钮。

## 说明从哪来（悬停提示）

每一行工具都带一条中文一句话说明，鼠标悬停会弹出浮层：工具名 + 所属组说明 + 中文说明 + 英文原文。

三个来源，按优先级：

1. `lib/notes.js` 里的 `TOOL_NOTES` —— 手写词典，覆盖内置工具（搜索/记忆/知识库/文件/进程等）和常见 MCP 工具名模式
2. `lib/notes.js` 里的 `PATTERNS` —— 关键词规则（`search` / `inject` / `screenshot` / `annotate` …），给没进词典的 MCP 工具兜底
3. 运行时抓来的英文原文 —— 见下

**为什么需要手写词典**：DSH 0.3.x 的 `ctx.tools.names()` 只返回名字，`get()` / `getAll()` 在插件作用域下拿不到 schema（registry 是 per-agent 的）。所以插件在 `agent/created` 之后会用 agent 自己的 `ctx.tools.get(name)` 去抓 `description`，抓到就落盘到 `$DSH_HOME/tool-scope/tools-cache.json`，之后每次 `GET /tool-scope/state` 都会带上。带 agent 跑过一轮之后，浮层里的「英文原文」就会补齐。

搜索框同时匹配：工具名、中文说明、英文原文 —— 所以可以直接搜「记忆」「截图」「反编译」。
## 数据放在哪

`$DSH_HOME/tool-scope/config.json`：

```json
{
  "version": 2,
  "mode": "ondemand",
  "coreGroups": null,
  "coreTools": null,
  "excludedCoreTools": null,
  "disabledGroups": ["mcp:rea"],
  "disabledTools": ["mcp__wincu__click"],
  "updatedAt": 1765600000000
}
```

- 记的是**关掉的**东西（默认全开），所以新装的 MCP 工具默认是启用的。
- `mode`：`off`（默认，纯开关表）或 `ondemand`（按需加载）。
- `coreGroups`：按需模式下整体常驻的组；`null` = 默认 `['builtin']`，`[]` = 一组都不常驻。
- `coreTools`：额外单独钉住的工具名；`null` / `[]` = 没有。
- `excludedCoreTools`：所在组常驻、但被单独切回按需的工具名（组内例外）；`null` / `[]` = 没有。
- 组 id 是 `mcp:<serverName>`，与工具名前缀 `mcp__<serverName>__` 对应。
- 写盘是原子写（临时文件 + rename）。

## 实现要点

宿主半侧用 DSH 原生的 per-agent 工具掩码：

```js
agent.ctx.tools.restrict({ deny: [...] })   // 返回 disposer，调用即恢复
```

按需模式只是在同一个掩码上多做一层：`deny = 用户显式关掉 ∪ (按需模式下未加载且非常驻)`。
加载器执行时把名字塞进 `WeakMap<agent, Set<name>>`，重挂一次掩码，`tools/change` 把变化推给下一轮。
拿不到 definition 也够用——`restrict()` 只认名字。

不 monkey patch、不改 DSH 源码。与 0.1.0 的关键区别：

- **删掉了「档位 + 关键词自动路由」**。0.1.0 靠 auto 词表切档，词表里的 `http://` 命中了项目
  指令里的 `127.0.0.1`，把整组 MCP 挡在外面 → 模型调工具报 unknown tool。现在 `deny`
  只来自用户显式关掉的组/工具，**没有任何自动回落**，不会这一轮能调、下一轮消失。
- **防自激**：`restrict()` 会触发 `tools/change`，而 `tools/change` 又驱动重挂。0.1.0 用
  400ms 节流，抖得厉害；这版算一次 `deny` 签名，签名没变就完全不碰掩码，自激一次后自然停。
- **只 deny 在册工具名**。`restrict()` 遇到未知名字会直接抛错，所以每次都先在
  `ctx.tools.schemas()` 里展开再传；注册表恰好在两步之间变化时失败不致命，下一轮
  `tools/change` 会重来。

浏览器半侧只用 DSH 的 slot 机制（无打包器，手写 lazy factory）：

| slot | 作用 |
|---|---|
| `conversation.input.left` | **主入口**：输入框工具行左侧的按钮。空会话（新会话界面）和已有会话里 InputBar 都在，所以两边常显 |
| `conversation.hero.options` | **兜底入口**：新会话界面右上选项行。只在主入口没挂上时出现 |
| `shell.overlay` | 弹层（root 作用域框架级浮层，不受侧栏/编辑器 overflow 裁切） |

两个入口的让位方向是「hero 让给主入口」，不是反过来。0.2.0 写反过：hero 挂载时置一个模块级标志让输入框那个隐藏，但切会话时 hero 的清理不可靠，标志卡在 `true`，胶囊就在已有会话里整个消失（表现为「偶尔不显示」）。现在标志只用来让兜底让位，就算它卡住，主入口也一直在渲染。

数据通道是本机 HTTP 桥：`GET/POST /tool-scope/state`，只接受回环地址 + `same-origin`，
写操作还要求 `x-tool-scope: ui` 自定义头，挡跨站直接 POST。

## 配置

```yaml
- insert:
    - id: tool-scope
      name: dsh-tool-scope          # 必须恰好是包名，否则浏览器半侧挂不上
      config:
        allowAgentControl: false    # true 才注册 tool_scope 工具，允许模型自己改开关
```

`allowAgentControl: true` 时模型会多出一个 `tool_scope` 工具，可以自己按组开关。默认关闭：
用户要的是手动控制，不希望模型自己把工具关掉。

## 崩不了的设计（2026-12-13 加固）

插件一旦在启动期抛异常，最坏结果是「这个插件不生效」，绝不能连累 DSH 起来或把 profile 弄坏。为此：

- `apply()` 里所有可选能力（HTTP 桥、systemPrompt 段、加载器注册）各自 `try`，缺哪个就少哪个功能；
- 按需目录的 `text()` 内部整段 `try`——它在**每次模型调用**的提示词组装里跑，抛出去会打死所有会话；
- `install()` 外面再包一层 `try`：`restrict()` 拒绝、`names()` 抛错都只记日志；
- `restrict()` 不接受保留名 `run_code`，掩码里统一剔掉，避免整次挂载失败；
- 加载器的 `execute()` 包 `try`，任何异常都变成一段文本返回，模型看得见原因；
- `config.json` 坏成乱码/空文件/字段类型错，`normalize()` 一律退回默认值，不阻止激活；
- `systemPrompt.section` 不存在时直接跳过（按版本差异），不影响其它功能。

`test/resilience.mjs` 把上面每一条都钉成了用例。

## 已知边界

- 开关是**全局**的（本机所有会话共用一张表），不是 per-session。想给某个会话单独配工具集，
  目前只能改完再跑。
- 按需模式的**加载集**反过来是 per-session（按 agent 存内存），但面板上的「已加载 N」取第一个
  agent 做样本，多开几个会话时那个数只作参考。
- `restrict()` 只能命名全局工具；agent 作用域本地注册的工具不受影响。
- 关掉一个工具后，正在跑的任务如果正需要它，会拿到 unknown tool —— 这是开关本身的效果，
  不是 bug。
- 组开关与单工具开关的分工：关整组时组内单工具记录会被清掉；展开后单独关某个工具，
  组显示为混合态（半亮）。
- 弹层定位用锚点元素的 `getBoundingClientRect()`，窗口滚动时不会跟随（会话界面本身不滚动，
  影响可忽略）。
- 需要 DSH 重启才会加载新组合行（第一次启用时一次即可）。

## 测试

不启动 DSH 也能跑（假 ctx + React shim）：

```bash
node test/smoke.mjs         # 宿主半侧：开关表、deny 展开、HTTP 桥、落盘、重启读回
node test/ondemand.mjs      # 按需加载：常驻核心、目录段、检索、加载后掩码变短、切回全恢复
node test/resilience.mjs    # 健壮性：坏配置、工具表抛错、缺 systemPrompt、restrict 拒绝、run_code
node test/client-smoke.mjs  # 浏览器半侧：factory → apply → 组件树 → 点击 → POST
```

## 许可

MIT
