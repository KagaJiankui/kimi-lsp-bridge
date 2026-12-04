# Kimi Code LSP 桥：调研报告

> 交付物①。整合两个 `deepseek/deepseek-chat` 子代理的源码级调研 + 官方文档 + issue 记录 + 本仓库 `mission-dispatch` 实测资产。
> 源码基准：`MoonshotAI/kimi-code` commit `29953c8`（2026-11-24）。

## 一、插件体系与运行时执行流

### 1.1 发现 / 安装 / 启用

- 双 manifest：`kimi.plugin.json` 优先，`.kimi-plugin/plugin.json` 回退；两者同在时后者标记为 `shadowedManifestPath` 但不报错（`packages/agent-core-v2/src/app/plugin/manifest.ts:17-59`）。
- 插件 id = `name.toLowerCase()`（`manifest.ts:236-238`、`manager.ts:255`）；`name` 须匹配 `[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*(@[A-Za-z0-9_-]+)?`。
- 安装：`resolveInstallSource` → `downloadZip/extract`（或本地路径）→ `parseManifest` → `copyPluginToManagedRoot` 拷贝到 `$KIMI_CODE_HOME/plugins/managed/<id>/`（`manager.ts:842-873`，tmp + rename 原子发布）→ `recordFrom` 写 `installed.json`。**本地安装也是拷贝语义，改源目录无效、须重装。**
- `installed.json`（`app/plugin/store.ts:13-33`）：`{ version: 1, plugins: [{ id, root, source, origin, enabled, installedAt, capabilities: { mcpServers: { <name>: { enabled } } }, ... }] }`。manifest 本身不入库，每次 load/reload 从 `record.root` 重解析。
- `reload()` 遍历 `installed.json` 逐条 `materialize`，失败收进 `errors[]` 不抛出（`manager.ts:434-452`）。

### 1.2 manifest 字段读取点与生效时机

| 字段 | 解析（manifest.ts） | 运行时读取 | 生效时机 |
|---|---|---|---|
| `skills` | `:102-110`，缺省时根 `SKILL.md` 作单 skill | `manager.ts:497-511` → `pluginSkillSource.ts:38-40` | skill catalog 重建（reload 触发 `onDidReload`） |
| `agents` | `:112-118`，缺省 `agents/` | `manager.ts:513-522` → `pluginAgentProfileLoaderService.ts:47-58` | reload 后重扫 |
| `sessionStart.skill` | `:248-266`（只 `{skill: string}`） | `manager.ts:524-533` | 首轮首个 step 前，仅 main agent，只读一次 |
| `skillInstructions` | `:120-121` | `manager.ts:961` → `catalog/registry.ts:98-107` | 调用该 plugin 任一 skill 时，包 `<plugin-instructions>` 前置 |
| `systemPrompt` | `:274-290`，>32KB 整字段丢弃 | `manager.ts:535-544` | profile bind 时读入并**冻结** |
| `systemPromptPath` | `:292-332`，`./` 路径、须文件、≤32KB、去 BOM 后 trim；内联在前文件在后 `join('\n\n')` | 同 systemPrompt（解析即合并） | 同 systemPrompt；改文件需 `/plugins reload` |
| `mcpServers` | `:337-375` 逐项 `McpServerConfigSchema`；`:472-512` 把 `./` command/cwd 解析成绝对路径 | `manager.ts:546-560` | workspace MCP 初始化 / reload 时合并且 connect |
| `hooks` | `:377-399` 逐项 `HookDefSchema` | `manager.ts:462-478` | reload 时重建 hook 索引 |
| `commands` | `:401-438`（`.md` 文件或目录） | `manager.ts:480-495` → `commands.ts:29-46` | 执行斜杠命令时按需读 |

- `systemPrompt` 各 32KB（`manifest.ts:20`），全插件合计 64KB（`profileService.ts:109`），超预算整块跳过（`profileService.ts:908-927`）。
- manifest 里的 `tools`/`apps`/`inject`/`configFile`/`bootstrap` 只作 info 诊断、被忽略（`manifest.ts:22-29`、`:151-162`）——**插件无「自带原生工具」通道，工具只能走 MCP**。
- 插件 `hooks` schema 是 `.strict()`，只 `event/matcher/command/timeout`；插件场景 `cwd`/`env` 由 `manager.ts:467-474` 运行时补（`cwd: record.root`，`env: {KIMI_CODE_HOME, KIMI_PLUGIN_ROOT}`），不经 schema。

### 1.3 会话装配顺序

`session/agentLifecycle/agentLifecycleService.ts:341-347`：

```
bindProfile ──► 读 plugin systemPrompt（冻结）
toolActivation.activate() ──► 注册 builtin + 静态 MCP 贡献
loop.start()
  └─ initializeLoop: await ISessionMcpHandle.ready ──► spawn 所有 stdio MCP，listTools
  └─ 首个 turn onWillBeginStep:
       ├─ reminder context-injector（reminderService.ts:199-210）
       │    └─ plugin sessionStart.skill → <plugin_session_start ...>（agentPluginService.ts:120-131, 245-254）
       └─ 其他 hook
```

- systemPrompt 注入拼装在 `app/agentProfileCatalog/profile-shared.ts:203-207`：`# Plugin Instructions\n\n${PLUGIN_SECTIONS_PROSE}\n\n${pluginSections}`，每个 plugin 块带 `<!-- From: plugin ${pluginId} -->`（`profileService.ts:905`）。
- **冻结语义**：`resolvePluginSections` 成功且 `hasLoadedSnapshot()` 后写入 `frozenPluginSections`，同 session 不再重算（`profileService.ts:137,900,931`）。
- MCP 工具注册非静态：`AgentMcpService` 构造即 `attachMcpTools()`（`agent/mcp/mcpService.ts:74-76`），订阅状态变更，`connected` 注册、`disabled`/`removed` 注销（`:281-299, 362-405`）。

## 二、Hook 机制（上下文注入的精确契约）

### 2.1 事件全表（20 个，`features/externalHooks/internal/types.ts:3-24`）

`PreToolUse, PostToolUse, PostToolUseFailure, PermissionRequest, PermissionResult, UserPromptSubmit, UserPromptQueued, TurnStarted, Stop, StopFailure, Interrupt, SessionStart, SessionEnd, SessionHeartbeat, SubagentStart, SubagentStop, TaskStarted, PreCompact, PostCompact, Notification`

- **注意**：`Notification` 声明了但全仓库无触发点（仅测试命中）。
- **`PostCompact`**（上下文压缩后）payload：`trigger`（manual/auto）+ `estimated_token_count`（`agentExternalHooksService.ts:504-510`）。**kimi-code 无名为 `PostContextCompression` 的事件。**

### 2.2 进程与 I/O

- spawn `shell: true`，stdin 一次性写入 JSON 后关闭（`internal/runHook.ts:64-70,132`）。
- payload 基础字段 snake_case：`hook_event_name/session_id/cwd/client_type`（`matchHooks.ts:147-157`；`client_type` 由 `externalHooksRunnerService.ts:115-118` 补）。
- 各事件附加字段（源码 `agent/agentExternalHooksService.ts`）：

| 事件 | 附加 payload |
|---|---|
| `UserPromptSubmit` | `prompt`（ContentPart[]）、`is_steer`、`session_title`（`:368-380`） |
| `PreToolUse` | `tool_name`、`tool_input`、`tool_call_id`、`session_title`（`:328-343`） |
| `PostToolUse` / `PostToolUseFailure` | `tool_name`、`tool_input`、`tool_call_id`、`tool_output`(截断 2000 字符) / `error`（`:350-366`） |
| `Stop` | `turn_id`、`step`、`first_step_of_turn`、`finish_reason`、`usage`、`stop_hook_active`（`:455-468`） |
| `SessionStart` | `source`、`session_title`、`model`、`profile` |

- matcher 是对 matcherValue 的**正则**（`matchHooks.ts:129-136`）；同 `cwd+command` 去重（`:50-53`）。

### 2.3 stdout 解析 schema（极窄，`runHook.ts:43-56`）

```ts
z.looseObject({
  message: OptionalString,
  hookSpecificOutput: z.looseObject({
    message, permissionDecision, permissionDecisionReason,
  }).optional(),
})
```

**无 `additionalContext` / `context` 字段**（本仓库 ADR-0004 已实测确认）。

### 2.4 唯一自由文本回灌口 = `UserPromptSubmit`

`internal/userPrompt.ts:66-77` 的 `userPromptHookMessage()`：

1. 超时 / 退出码非 0 → `undefined`（丢弃）；
2. `message` 非空 → 用 `message`；
3. 无 `message` 且 `structuredOutput===true`（stdout 是合法 JSON）→ **丢弃**；
4. 否则裸 `stdout` 注入。

注入块包装为 `<hook_result hook_event="UserPromptSubmit">\n…\n</hook_result>`（`userPrompt.ts:30-33`），经 `agentExternalHooksService.ts:404-411` 推入 `ctx.hookParts`，最后 `loopService.ts:1204-1213` 把 `[...ctx.hookParts, ...promptMessage.content]` 拼成同一条 user 消息——**注入块排在用户原文之前**。

### 2.5 其他反馈通道

- `PreToolUse` block → reason 作为工具错误回给模型（`agentExternalHooksService.ts:205-209` → `beforeToolExecuteEvent.ts:19-21`）。
- `Stop` block → reason 作为 `system_trigger: stop_hook` 的新 user 消息续跑一轮，只允许一次（`agentExternalHooksService.ts:470-486, 452-453`）。
- `PostToolUse`/`SessionStart` 等观察型事件 fire-and-forget，返回值丢弃。

## 三、MCP 客户端能力边界

- 客户端接口**只有 `listTools/callTool/ping`**（`mcpCore/types.ts:28-33`）。**MCP resources 与 prompts 不暴露**——诊断/符号只能包装成 tool 返回，不能走 resources。
- 工具命名：`mcp__<sanitize(server)>__<sanitize(tool)>`；plugin server 运行时名 `plugin-<pluginId>:<serverName>` → sanitize 后形如 `mcp__plugin-myplug_servername__getDiagnostics`（`tool-naming.ts:10-19`、`manager.ts:1103-1105`）。
- stdio spawn：继承父进程 env + 叠加 config env（`client-stdio.ts:183-253, 374-386`）；`node` 命令被改写以兼容原生二进制（`manager.ts:1113-1147`，`__plugin_run_node` 子命令）。
- 一次调用流：`createMcpTool.execute`（`agent/mcp/tools/mcp.ts:42-74`）→ `client.callTool`（`client-stdio.ts:118-126`）→ JSONRPC 请求 → 子进程 stdout → 响应；失败时 `probeMcpLiveness(ping)` 后重试一次或 reconnect 再试（`:95-154`）。

## 四、为何不支持 LSP

- 全仓零 LSP 痕迹：`lsp`/`didOpen`/`publishDiagnostics`/`textDocument`（代码智能义）/符号级工具均无命中。内置工具只有 `edit/read/grep/glob/bash/…`（[tools.html](https://www.kimi.com/code/docs/en/kimi-code-cli/reference/tools.html)）。
- IDE 集成走 **ACP** 而非 LSP：`apps/vscode/package.json` `contributes` 只有 `configuration/commands/keybindings/viewsContainers/views/menus`，**无 `languages`**；`docs/en/reference/kimi-acp.md:39` 明确 `document/*`、`nes/*` 未实现。
- **根因是执行模型**：工具触发来源只有 `loop | shellCommand`（`packages/agent-core-v2/src/tool/toolContract.ts`），无「服务器主动推送进入 turn」的通道；MCP 客户端只调 `listTools`+`callTool`（`client-stdio.ts:110,124`），接不住 LSP 的 `publishDiagnostics` 推送。
- 社区已知需求：[#2220](https://github.com/MoonshotAI/kimi-code/issues/2220)（OPEN、零评论、无 label/milestone）、[#3258](https://github.com/MoonshotAI/kimi-code/issues/3258)（enhancement，附带提及）、[kimi-cli#36](https://github.com/MoonshotAI/kimi-cli/issues/36)（旧 Python 版，CLOSED）。
- **结论：不是「做不到」，是「没做」**——子进程管理、JSONRPC 双向通道、工具审批模型都已具备，缺的是把 LSP 语义映射进工具调用模型的一层适配器。

## 五、由此推导的硬约束

1. 「工具形态」只能走 **MCP stdio**（无原生自定义工具注册面）。
2. 「上下文注入形态」只能走 **hook `UserPromptSubmit` 的 `{"message": str}`**（动态、每轮）。
3. LSP 的服务器→客户端推送（`publishDiagnostics`）**必须被桥缓冲、改为拉取**。
4. MCP resources/prompts 不可用，诊断/符号一律 tool 返回 + hook 注入。
5. 事件名对齐：`PostContextCompression` → **`PostCompact`**；kimi-code 全局配置是 `config.toml`（官方 `config-files.html`），未见 `configs.yaml`。

## 六、区分「已确认 vs 推断」

- **已确认**：上述所有带源码行号的事实。
- **推断**：`SessionStart` hook 与 `sessionStart.skill` 的相对先后（源码未显式排序）；插件组合方案本身。
- **未验证**：desktop（Electron）与 `kimi web` 的插件 UI 差异；`--depth 1` 无法确认历史上是否曾有 LSP 分支。

---

## 七、候选 LSP 能力矩阵（活体探测，子代理 agent-2 交付）

> 取证方式：对已装二进制（clangd 22.1.3 / texlab 4.3.2 / tombi 1.8.5 / biome 2.6.6 / pyrefly 1.3.0 / tinymist 0.15.10）直接 `initialize`+`initialized` 握手读取真实 ServerCapabilities。pyright/pylance 未装，未探测。

### 7.1 总览

| 候选 | stdio 启动 | 语言 | pull 诊断 | 文件 watch | 价值 |
|---|---|---|---|---|---|
| pyrefly | `pyrefly lsp` | Python | ✗ | ✓ 主动注册 | 最高 |
| pyright | `pyright-langserver --stdio` | Python | ✗ | 未知 | 中 |
| pylance | ✗ 不可独立运行 | Python | — | — | 排除（闭源+许可） |
| tombi | `tombi lsp` | TOML | ✗ | ✓ | 高 |
| biome | `biome lsp-proxy` | JS/TS/JSON/JSONC | ✗（私有 biome/pull_diagnostics） | ✓ 动态 | 高 |
| clangd | `clangd` | C/C++ | ✗ | ✗ 自轮询 compile_commands | 高 |
| tinymist | `tinymist lsp` | Typst | ✗ | ✗ 仅配置变更 | 中高 |
| texlab | `texlab` | LaTeX | ✗ | ✗ | 中（GPL-3.0，缺 codeAction） |

**核心结论**：六个候选全部不支持 LSP 3.17 标准 `workspace/diagnostic`；桥侧必须实现 `publishDiagnostics` 推送缓存层（按 uri+version 索引，对外呈现为查询）。

### 7.2 pyrefly / pyright / pylance（动态类型推导重点）

- **pyrefly**（MIT，`facebook/pyrefly`）：能力最全（definition/typeDefinition/declaration/implementation/references/callHierarchy/typeHierarchy/documentSymbol/hover/completion/codeAction/workspaceSymbol/inlayHint/semanticTokens/selectionRange/foldingRange/codeLens/signatureHelp/rename/notebookDocumentSync/willRenameFiles）；**无 formatting**；`workspace/diagnostic` 有代码但 ServerCapabilities 未声明（实测返回 `-32800 canceled`），必须走 `publishDiagnostics` 缓存。配置：`pyrefly.toml`/`pyproject.toml` `[tool.pyrefly]`，逐文件选配置；经 `initializationOptions`（键名去掉 `python.` 前缀）或 `workspace/configuration`。
- **动态类型推导实现位置**（源码，facebook/pyrefly）：控制流/类型收窄 `lib/binding/narrow.rs` + `lib/alt/narrow.rs:2416`（FacetKind/FacetChain 支持属性级、字典键级 HasKey/NotHasKey 细分收窄）；字面量类型 `crates/pyrefly_types/src/literal.rs`（隐式/显式字面量宽化）；泛型/约束求解 `lib/alt/solve.rs`+`callable.rs`+`call.rs`+`lib/solver/solver.rs`；量化类型 `crates/pyrefly_types/src/quantified.rs`；变异性 `lib/alt/class/variance_inference.rs`；不动点 `lib/alt/answers.rs`。回归基线 `lib/test/flow_branching.rs`/`flow_looping.rs`/`literal.rs`。
- **pyright**（MIT，`microsoft/pyright`）：无 typeHierarchy、无 willRenameFiles、无 notebook；Python 实现冷启动慢。
- **pylance**：排除。闭源，无独立二进制，现代路径是微软 TSP 而非 LSP，许可仅授权官方 VS Code。

### 7.3 tombi（TOML，MIT）

`tombi lsp`（`--offline`）。definition/typeDefinition/declaration/references/documentSymbol/hover/completion/codeAction/formatting/documentLink/foldingRange/semanticTokens/inlayHint；无 workspaceSymbol/callHierarchy。watch 主动注册 `**/*.toml`。配置优先级：`.tombi.toml`→`tombi.toml`→`.config/tombi.toml`→`pyproject.toml` `[tool.tombi]`→用户级 `%APPDATA%\tombi\config.toml`。

### 7.4 biome（JSON/JSONC，Apache-2.0）

**必须是 `biome lsp-proxy`**（先起 daemon 再转发）。静态 InitializeResult 极简，能力全靠 `client/registerCapability` 动态注册（formatting/rangeFormatting/onTypeFormatting/codeAction/didChangeWatchedFiles）；definition 条件性；无 hover/documentSymbol/references/workspaceSymbol。**必须应答 `workspace/configuration`（biome 段），否则动态注册不发出**（实测）。JSON 实测可用（`JsonFileHandler`，`biome_service/src/file_handlers/json.rs:428`）。

### 7.5 clangd（C/C++，Apache-2.0 WITH LLVM-exception）

`clangd`（纯 stdio）。能力最全（definition/declaration/typeDefinition/implementation/references/callHierarchy/typeHierarchy/documentSymbol/hover/completion/codeAction/formatting/workspaceSymbol/inlayHint/semanticTokens/rename/…）。**不注册 didChangeWatchedFiles**，自带 `compilationDatabase.automaticReload`。三层配置：`compile_commands.json`（向上逐级找 + `build/` 子目录）→ `compile_flags.txt` → `.clangd`（YAML，需 `--enable-config`）。关键参数：`--background-index`、`--clang-tidy`、`--query-driver`、`--enable-config`、`--compile-commands-dir`。Windows 用 `compiledb` 生成 compile_commands。

### 7.6 tinymist（Typst，Apache-2.0）

`tinymist lsp`。能力全（definition/references/documentSymbol/hover/completion/codeAction/formatting/workspaceSymbol/codeLens/inlayHint/rename/signatureHelp/…）；无 typeDefinition/callHierarchy。无文件 watch，靠编译器依赖图。多文件项目必须 `workspace/executeCommand` → `tinymist.pinMain`。有用命令：`tinymist.interactCodeContext`（对 hook 上下文注入很有用）、`exportPdf` 等。

### 7.7 texlab（LaTeX，GPL-3.0）

`texlab`。definition/references/documentSymbol/hover/completion/formatting/workspaceSymbol/documentHighlight/documentLink/foldingRange/inlayHint/rename；**无 codeAction**；GPL-3.0 需法务评估。`.latexmkrc` 自动推断 auxDirectory 等。

### 7.8 桥侧必须实现（由矩阵直接推出）

1. **推送诊断缓存层**（已实现：`LspClient.diagnostics` Map + `_onPublishDiagnostics`）。
2. **`workspace/configuration` 应答器**（已实现：返回 `items.map(()=>null)`）。
3. **`client/registerCapability` 处理器**（已实现：记录到 `_registrations` 并接受）。

### 7.9 接入优先级

P0：pyrefly、clangd。P1：biome、tombi。P2：tinymist、texlab。排除：pylance。备选：pyright。
