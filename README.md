# dsh-mcp-switch

一个开关面板，统管 DeepSeek Harness 里挂载的**所有** MCP 服务。

每个 `dsh-mcp-client` 条目都会把它 server 列出的每个工具注册成 `mcp__<server>__<tool>`，而这些
工具的 schema 会跟着**每一轮**模型请求一起发出去。不用的 server 一直开着，就是纯上下文税。
这个插件找出 loader 树里所有 mcp-client 条目，在运行时逐个开关：

```
entry.update({ disabled: true })   → entry.fiber.dispose() → 工具立刻注销
entry.update({ disabled: false })  → entry.init()          → server 重新握手，工具回来
```

开关时不改盘上的 YAML，不重写 loader 树，也不重启 Harness。选择落在
`<root>/state.json`，每次启动由 `reconcile()` 重新施加，所以重启后依然记得。

## 用法

模型侧三个工具：

| 工具 | 作用 |
| --- | --- |
| `mcp_switch_list` | 列出所有 MCP server：开关状态、工具数、schema 占用 |
| `mcp_switch_set` | `{ server: "rea", enabled: false }` 或 `{ id: "rea-mcp", enabled: false }` |
| `mcp_switch_all` | `{ enabled: false }` 一键全关 |

界面侧：侧栏「MCP」面板（逐行开关 + 全部开启/全部关闭 + 中/EN），输入栏左侧一个 chip
（点名全开/全关）。

HTTP 管理接口（都要 Bearer token）：

```
GET  /mcp-switch/api/token     → { ok: true, token: "…" }
GET  /mcp-switch/api/state     → 快照（servers、totals、statePath）
POST /mcp-switch/api/toggle    → { server|id|all, enabled } — enabled 必须是真布尔
```

## 契约

- **`enabled` 必须是真布尔。** 缺失、`"false"`、`0`、`null`、拼错的 `enable` 全部 400。猜方向就是
  一次事故：曾经缺键被当成「开」，把 207 个工具重新塞回上下文。
- **先落盘，再动内存。** 写 `state.json` 失败时请求失败并回滚 entry，不会出现「200 ok:true 但其实没记下来」。
- **一次只切一个。** 所有碰 `state.json` 的路径（含启动恢复）走同一条 `serialize()` 队列。两个 toggle
  并发时各自读同一份旧快照会让内存和磁盘分叉，重启后按磁盘恢复就会「自己又开了」。
- **等握手，不等固定秒数。** `measureWhenSettled` 预算 12 s（有历史度量）或 8 s（从未测过）。冷启动的
  `rea.mjs` 实测 3.8 s 才列完 207 个工具，旧的 3 s 预算让每次 ON 都记成 0/0。
- **幽灵挂载自愈。** fiber 在、工具却一个都没有时，自动 `remount`（摘干净 → 等 fiber 落地 → 挂回）再测一次。
- **配置热重载不丢开关。** profile 重新配置会按 YAML 默认值重建 MCP 条目；插件监听 `app-boot/config-reload`，事件触发后重新 `reconcile()`，把持久化的 OFF 立刻重新施加，不依赖只在启动时跑一次的那组定时器。
- **损坏的状态文件绝不当成「没记录」。** 解析失败先试 `state.json.bak`，仍失败则带 `warning` 上报，且
  `reconcile()` 直接跳过——否则空记录会把用户关掉的 server 全部挂回来。

状态码：空选择器 400、id/server 指向不同条目 400、`all` 与单一目标同时给 400、未知 server 404、
非 JSON body 415、非法 JSON 400、超 16 KB 413、写盘失败 500。

## 当前内核兼容（0.3.0）

针对 `@deepseek-ai/dsh` **0.4.0-rc.1**（Cordis 4.3.0）实测核对，`engines.dsh` 为 `^0.4.0-rc.1`
（`>=0.4.0-rc.1 <0.5.0-0`）。0.4.0-rc.1 的 `dsh-tools`、`cordis-plugin-loader`（`entry.update({disabled})`、
`entry.fiber.uid`、`entry.moduleNamespace`、`loader.entries()`）、`dsh-mcp-client`（`name = 'mcp-client'`、
`config.serverName / transport`）、`dsh-host-webserver`（`kind:'exact'` + `auth:'anonymous'`）、
`dsh-client-connection`（`admit()`）与 `app-boot/config-reload` 均保持本插件依赖的接口，因此宿主逻辑无改动。
以下 0.3 线修复继续有效；旧内核请使用 0.2.0：

- **工具计量用 `tools.getAll()`。** 0.3 内核移除了旧的 `tools.schemas()`；`getAll()` 返回完整
  `ToolDefinition`。插件只投影模型实际收到的 `name / description / parameters / deferLoading`
  四个字段计算 `schemaBytes`，不把 `execute / output.schema / render` 算进去。开关列表、保存的
  节省量、ON 后的重测都来自真实定义，不再静默退化成 `0`。
- **浏览器连接准入用 `connection.admit(request)`。** 0.3 的 `dsh-client-connection` 移除了
  `requestRejection`。插件传入 `headers / method / url / socket`；`{ peer }` 放行，`401 / 403 / 503`
  原样拒绝，异常或畸形返回值按 `401` 失败关闭。代码保留旧 `requestRejection` 的只读回退。
- **三条路由显式 `auth: 'anonymous'`。** 0.3 的 Web 路由默认要求框架认证，且 Bearer 在进入插件前
  拿不到浏览器 cookie 语义；路由显式 opt-out 后仍由插件四层闸门保护：loopback `Host`、同源
  `Origin`、浏览器请求走 `connection.admit()`、`state/toggle` 强制 Bearer。`token` 路由只免 Bearer，
  不免 Host / Origin / 浏览器连接准入；无浏览器头的本机 CLI 可用它取本次进程 token。
- **传输类型读 `config.transport`。** 0.3 的 `mcp-client` 要求显式 `stdio` 或 `streamable-http`；
  插件优先按该字段映射为 `stdio / http`，旧 `command / url` 仅作回退。

`node --test` 覆盖旧回归与当前内核契约；`test/current-kernel-runtime.test.mjs` 会直接加载本机
安装的 `@deepseek-ai/dsh-tools`，用真实 `ToolsService.register()` + `projectToolSchema()` 验证
三个工具定义，并核对安装内核版本满足两份清单的 `engines.dsh`。可用
`DSH_KERNEL_NODE_MODULES` 指定另一套 `@deepseek-ai` 安装目录（其兄弟目录应有 `cordis` 和
`semver`）；目录不存在时该环境检查自动跳过。

## 状态目录

`~/.dsh/plugins-data/dsh-mcp-switch/`：`state.json`、`state.json.bak`、`http.token`、`http.<pid>.token`。

- `DSH_MCP_SWITCH_ROOT` 可以把整个目录搬走——测试脚本与并排跑的第二个 Harness 各用各的，不互相污染。
- `DSH_MCP_SWITCH_HTTP_TOKEN`（≥32 字符）可覆盖 token。
- 多实例会各写一份 `http.<pid>.token`；**以该实例 `/mcp-switch/api/token` 返回的为准**，共享的
  `http.token` 只代表最后启动的那个。

## 安装

放在 `plugins-src/dsh-mcp-switch`，用 `file:` 依赖挂进 profile：

```jsonc
// profiles/desktop/package.json
"dependencies": { "dsh-mcp-switch": "file:../../plugins-src/dsh-mcp-switch" },
"dsh": { "profile": { "bundles": [ /* … */ "dsh-mcp-switch" ] } }
```

**不要只把目录塞进 `node_modules`。** pnpm 每次 install 都会按依赖树重建目录，凡是不在依赖树里、
又没有安装记录的包会被移进 `node_modules/.ignored` 随后清掉——插件的 bundle 行还在 `bundles` 数组里，
但模块解析不到，组合树里整条消失，表现为「插件突然没了」。

`file:` 依赖是按 **hardlink** 落进 `node_modules` 的，不是软链。改完 `plugins-src` 里的文件要重跑一次
`pnpm install`（或把改动复制进 `node_modules/dsh-mcp-switch`），否则 Host 加载的仍是旧副本——
「代码改了、行为没变」多半是这里。

## 已知边界

- 关掉只保证**省 schema**，不保证进程一定不跑：某些插件（例如 dsh-craft-anything 的 `craft_status`）
  自带懒加载，调用它们会顺手把 server 拉起来。
- 开启的代价是一次真实握手，1–3 秒起；冷启动更久。
- 只开关 mcp-client 条目。其他插件注册的普通工具不归它管。
