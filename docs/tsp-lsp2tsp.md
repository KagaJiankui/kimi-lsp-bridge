# TSP（Type Server Protocol）与 lsp2tsp 适配层调研

> 来源：deepseek-flash 只读子代理（微软 pylance-release spec + pyrefly 源码 + 参考实现）。
> 状态：设计输入，待与 Rust 下沉 / clangd ranking 合并定稿。

## 0. 结论速览

| 问题 | 结论 |
|---|---|
| TSP 是否 LSP 类型子集 | 否。TSP 只有 **9 条消息**，与 LSP 几乎不重叠 |
| definition/references 走 TSP | **不能**，TSP 无符号查找 |
| typeDefinition 走 TSP | **可以**，`getComputedType` → `declaration.node` |
| hover 走 TSP | **只能给类型文本**（无 docstring），必须 merge 不 replace |
| signatureHelp 走 TSP | **不能完整合成**（`FunctionType` 无参数名） |
| codeAction 走 TSP | **不能**（TSP 无诊断无 code action） |
| 现成 lsp2tsp 桥 | **没有**，最接近的是「TSP 客户端」不是双向桥 |

**一句话：lsp2tsp 不是「翻译层」，是「类型查询侧信道」**——TSP 是主 LSP 之外的旁路，只在主 LSP 类型推断不可信时补位（Pylance 自己就是这么做的）。

## 1. TSP 协议

- **9 条消息**：`getSupportedProtocolVersion` / `getSnapshot` / `snapshotChanged`(S→C 唯一通知) / `connection` / `getPythonSearchPaths` / `resolveImport` / `getComputedType` / `getDeclaredType` / `getExpectedType`。**无** hover/definition/references/symbol/diagnostic/codeAction/completion/signatureHelp。
- **三个类型查询**：`getComputedType`（流敏感推断后，默认用它）、`getDeclaredType`（源码注解）、`getExpectedType`（上下文期望）。
- **会话模型**：复用 LSP 传输与 `didOpen/didChange/didClose`；快照单调递增（开/改/关文件都推进），不符返回 `-32802 ServerCancelled` 客户端重试；双向推送仅 `snapshotChanged`（只推「缓存作废」不推内容）。
- **Type 模型**：10 个 kind（BuiltIn/Declared/Function/Class/Union/Module/TypeVar/Overloaded/Synthesized/TypeReference）。关键坑：`FunctionType` **无参数名**（只有 `parameterTypes: Type[]`）；类型 `id` 是响应局部的不能跨响应比。

## 2. 谁实现了 TSP 服务端

- **pyright-typeserver**（npm，独立可执行）、**pyrefly**（`pyrefly tsp` 子命令）、**Pylance**（消费方）。
- **ty 未实现**（issue 关闭转 [ruff#23432](https://github.com/astral-sh/ruff/discussions/23432)，有原型 + 27 项基准）。
- **basedpyright 明确拒绝**（指控 TSP 让微软外包类型检查、独占特性留 Pylance）。
- **关键纠正：tsserver ≠ TSP**。`microsoft/TypeScript` 的 `tsserverprotocol` 是 TS 私有协议（`command` 字段），不是 TSP；TSP 官方定义文件自述「It's Python specific at the moment」。→ 给 TS/JS 接类型后端目前无 TSP 服务端可用。

## 3. pyrefly 的 TSP 实现

`pyrefly tsp --transport stdio`。文件布局：`lib/tsp/server.rs`（860 行，消息循环+快照+多连接）、`requests/`、`type_conversion.rs`（94KB）、`type_facts.rs`（非标扩展 `pyrefly/typeFacts`，批量查 linter 用，比逐点 `getComputedType` 省，但 pyright 不支持）。快照校验请求前后各一次（`answer_at_snapshot`）。性能证据：未打开文件查询复用分析后 22,294 次 `getComputedType` 从 668s → 3.4s；**TSP 只对「已打开文件」有稳定低延迟保证**。

## 4. lsp2tsp 设计

### 4.1 可行面（Pylance 实录：definition/references 走 `resolveImport` 零类型查询，hover 才是类型主消费）

| LSP 请求 | 能否落 TSP | 做法 / 缺口 |
|---|---|---|
| typeDefinition | ✅ 完全替代 | `getComputedType` → `declaration.node` → LSP Location；Synthesized 走 `stubContent`+`primaryDefinitionOffset` |
| hover | ⚠️ 部分 | `getComputedType` 渲染成 markdown 代码块；**无 docstring，必须与主 LSP merge** |
| signatureHelp | ❌ | 无参数名，需回源码解析，成本>收益 |
| codeAction / definition / references / symbol / diagnostic | ❌ | TSP 均无 |
| **MCP 新增：结构化类型** | ✅ 强项 | 把 `Type` 图直接给模型（`lsp_type_inference` 升级版） |

### 4.2 快照 vs version（核心风险）

LSP `version`（客户端自增）≠ TSP `snapshot`（服务端分析代数）。现有 `client.mjs:110` 每次 `didChange` 都 `++version`，而 `runtime._withOpen` 每次查询调 `didOpenAnd`→无条件 `didChange` → **每次查询推进一次 snapshot** → 引发 `-32802` 重试循环。**修法**：`didChange` 前比对文本 hash，内容相同则跳过。

参考实现：`jelmer/dissolve`（`set_file_content` 版本号只在内容真正替换时 +1）、`trotsky1997/omp-lsp-codex`（记录 generation 前后比对，识别 `-32801`/`-32802`，最多 3 次重试）。

### 4.3 结果合并仲裁（能力互补非优先级覆盖）

```
hover(uri,pos):
  primary = 主LSP(ty).hover()             # 有 docstring/markdown
  tspType = tsp.getComputedType(uri,pos)  # 只有类型
  if primary 类型缺失 且 tspType 非空: primary.contents = 类型渲染 + primary.contents
  return primary
```

三约束：① TSP 永远只「补」不「赢」（信息是主 LSP hover 子集）；② typeDefinition 可完全交 TSP，配置项 `tsp_prefer: always|fallback`；③ **渲染器是最大成本项**（pyright 为此写了 51KB `stubGenerator.ts`），最小版只需 BuiltIn/Class/Union/TypeReference（~100 行），Synthesized 透出 `stubContent`。

### 4.4 现成参考（都不是桥）

`omp-lsp-codex`（TS 零依赖，同 LSP client 发 TSP，架构最同构）、`dissolve`（Rust，快照重试最严谨）、`python-lsp-compare`（基准工具）。**lsp2tsp 是原创层，无现成桥可复用。**

## 5. 落到 kimi-lsp-bridge 的最小改动（三处）

1. `config.mjs` python engine 加 `{ name:'pyrefly-tsp', command:'pyrefly', args:['tsp','--transport','stdio'], roles:['type_inference','type_definition'], priority:2, protocol:'tsp' }`（复用 role 机制，`protocol` 字段区分 server）。
2. `daemon.mjs`+`client.mjs`：`protocol==='tsp'` 走 `TspClient` 薄包装（同一 JsonRpcConnection，initialize 后校验版本，didChange 前 hash 比对）。
3. `runtime.mjs`：`typeInference` 增加 TSP 分支，`typeDefinition` 增加 TSP 回退。**不新写 MCP server**（`lsp_type_inference` 已是出口）。

## 6. 待主会话决策

1. **是否值得做**：TSP 只补「类型文本+类型定义位置」，收益只在 ty 推断明显弱于 pyrefly 的场景（Pydantic/Django/复杂泛型）→ 建议先真实代码 A/B 再决定。
2. **渲染器深度**：先最小版（BuiltIn/Class/Union/TypeReference ~100 行），完整版才需要 TypeVar/sentinel/Literal。
3. **ty 的 TSP 会来**（ruff#23432 有原型）→ 若 ty 实现 TSP，可同进程当主 LSP+TSP 后端，架构大幅简化 → **lsp2tsp 必须设计成 provider 无关**，不硬编码 pyrefly 的 `typeFacts`。

## 7. 未验证

`pyrefly tsp` 本机 Windows 启动延迟/快照频率；`notebookDocument/*` 是否需要；`-32801` 语义（官方 spec 未定义，仅 omp-lsp-codex 并列处理）。
