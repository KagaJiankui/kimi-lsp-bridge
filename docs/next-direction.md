# kimi-lsp-bridge 下一阶段方向（统一设计）

> 四份调研合并定稿。来源：`rust-offload.md`（本地热点/DAG）、`koffi-vs-wasm.md`（技术选型）、`clangd-ranking.md`（排名/融合）、`tsp-lsp2tsp.md`（类型侧信道）。
> 本文只给「做什么、按什么顺序、怎么验收」，不含逐行实现。

## 0. 三个方向的关系与总排序

三条线**相互独立、可并行**，但按「收益/风险」给一个总执行序：

| 优先级 | 方向 | 一句话理由 |
|---|---|---|
| **P0** | 排名/融合改造（clangd 原则落地） | 改动最小、零新依赖、收益即时可见，且是纯 JS 阶段就能做的 |
| **P1** | Rust 下沉 Wave 1（纯叶子 crates） | 测试 1:1 可移植，先把地基打牢；决策已定：koffi dll 为主、wasm 否决 |
| **P2** | lsp2tsp 类型侧信道 | 依赖「ty vs pyrefly 真实 A/B」结果，需先做一次 A/B 再决定 |
| **P3** | Rust 下沉 Wave 2+（ffi/ctags/graph/lsp） | 依次推进，风险递增 |

**关键交叉结论**：P0（clangd ranking）与 P2（lsp2tsp）都**不阻塞** Rust 下沉，且都在纯 JS 层、可直接用现有 10 单测 + e2e 回归。P1（Rust Wave 1）是唯一需要新工具链（cargo）的。

---

## P0 — 排名/融合改造（clangd 原则落地）

### 核心认识（来自 clangd-ranking.md）

clangd 不是「粗排→精排串行」，而是**排名模型二选一 + 四道闸门一趟流式**：结构过滤 → 便宜代理分 TopN → 名字门 → 有界 TopN → 物化。六条原则（P1-P6）中，最该先落地的是 **P1（信号中立默认）、P2（provenance 只记录不评分）、P3（有界 TopN + hasMore）**。

### 三件最值得先做的事

1. **`code-graph`：把 `_inIndex.size` 暴露为 `inDegree` 特征接入排序**（数据已免费存在于 `graph.mjs:19`，只差一次 evaluate）。
2. **`lsp-actions`：停止 completion pass-through**（`runtime.mjs:317-320`），改「server sortText 主序 + bundle 合并 + 分量暴露 `score`/`localScore`」——现在把上游精排成果完全丢弃。
3. **两侧统一 `TopN + hasMore`**（现在全量返回，`find_symbol` 大仓失控）。

### 附带修正（可顺手做）

- `definition` 从「LSP 非空就丢 graph」两级开关改为**评分**（LSP 降为 L1 弱权重 ×1.3，不当硬门槛）。
- `references` 双源改**对账**（`(file,line)` 对齐产出 `agreement: both|lsp-only|graph-only`）。
- `codeAction` 去重键从 `${kind}\0${title}` 改为三级（exact/near/原样）。

### 验收

现有 10 单测 + e2e 不变；新增「排序后 top-5 命中率」对比（真实仓库，排序前 vs 后）。无模型三件套时走 Tier 0/1（纯确定性启发式），**不要返回「未排序」**。

---

## P1 — Rust 下沉 Wave 1（纯叶子 crates）

### 决策（来自 koffi-vs-wasm.md + rust-offload.md）

- **路线 A（cdylib + koffi）为主，明确否决 wasm**（spawn/socket 在 WASI ABI 层缺失）。
- **优先「原生二进制替换」而非 koffi FFI**（已有 MCP stdio / engine HTTP / hook / LSP stdio 四条协议边界，可逐个盒子替换、零 unsafe 跨界、逐 wave 回滚）；koffi/`lspb-ffi` 只作「保留 Node 宿主」的后备。

### Wave 1 内容（rust-offload.md §4）

纯 lib、不接线：`lspb-core` + `lspb-rpc` + `lspb-syntax` + `lspb-graph` + `lspb-jsonrpc`（命名二选一：rust-offload 的 `kbridge-*` vs koffi-vs-wasm 的 `lspb-*`，实现时统一）。

**为什么先做**：现有 10 个单测**恰好 1:1 覆盖**这 5 个 crate（ReadBuffer→rpc、JsonRpcConnection→jsonrpc、YAML/config/uri→core、tree-sitter→syntax、CodeGraph→graph）。

### 验收

逐条移植成 `#[test]`，断言值一字不改（含 `!s.calls.has('print')`、`servers[0].name == 'ty'`）；`cargo test --all` 全绿 + `clippy -D warnings`；纯 crate 加 `#![forbid(unsafe_code)]`。

### 注意（rust-offload.md §6 的行为怪癖必须保真）

`addEdge` 自环不产生；TS `class` 记 `definition` 导致 `graph_type_definition` 永远空；`calls` 裁成同文件已定义；`print/len/range` 当关键字；`deepRules`/`inject_timeout_ms` 从未被读；`kuzu`/`koffi`/`tryLoadKoffi` 是死代码。

---

## P2 — lsp2tsp 类型侧信道（先 A/B，后实现）

### 结论（来自 tsp-lsp2tsp.md）

lsp2tsp 是「类型查询侧信道」不是「翻译层」。TSP 只有 9 条消息，**只能补「类型文本 + 类型定义位置」**；definition/references/signatureHelp/codeAction/diagnostic 都不能走 TSP。tsserver ≠ TSP（TS/JS 无 TSP 服务端可用）。

### 第一步：先做 ty vs pyrefly 真实 A/B

在 Pydantic/Django/复杂泛型代码上，对比 `ty` 的 hover 类型 vs `pyrefly tsp` 的 `getComputedType`，判断 ty 是否明显弱于 pyrefly。**收益只在 ty 推断弱的场景才成立**，A/B 不达标就放弃 P2。

### 若要做：三处最小改动（不新写 MCP）

1. `config.mjs` python engine 加 `pyrefly-tsp` server（`protocol:'tsp'` 字段区分）。
2. `daemon.mjs`/`client.mjs` 加 `TspClient` 薄包装（同一 JsonRpcConnection，didChange 前 hash 比对——**核心坑：现有每次查询推进 snapshot 会触发 -32802 重试循环**）。
3. `runtime.mjs` 的 typeInference/typeDefinition 加 TSP 分支。

### 必须设计成 provider 无关

ty 的 TSP 会来（ruff#23432 有原型），不要硬编码 pyrefly 的 `typeFacts` 扩展。

---

## P3 — Rust 下沉 Wave 2+（按 rust-offload §4 / koffi-vs-wasm §7 顺序）

```
Wave 2: lspb-ffi cdylib + koffi（可选，只换 syntax/graph 热路径）
Wave 3: lspb-hook 原生 bin（最高性价比：频率最高、改动最小）
Wave 4: lspb-ctags + lspb-graph-host（最高 CPU 收益：lineOf O(n·m) + sync ctags + 同步索引阻塞）
Wave 5: lspb-lsp 原生（最高风险：LSP 生命周期 + 各家怪癖）
Wave 6: lspb-mcp 原生 + 退役 Node
```

### 已确认的关键技术事实（实现时直接引用）

- `libreadtags` 可 vendored（`cc::Build` 编静态库 + 手写 extern，不需 bindgen），生成 tags 仍 spawn ctags。
- tree-sitter 纯 Cargo 可编进 dll（grammar crate = cc + C 源码）。
- Job Object（`win32job`）替代 `taskkill /F /T`；`windows` crate 锁 0.62.2；`CREATE_NO_WINDOW` 要手动 `creation_flags`。
- koffi 在 Electron 需 `asarUnpack` + `external`（唯一结构性风险）；dll 里不放 tokio；`catch_unwind` 全覆盖。
- **dll 单实例陷阱**：hook 与 MCP 共享热 daemon 仍必须走 localhost HTTP，下沉时不能丢。

---

## 附：已修复/已归档的当前状态

- 插件上下文验证通过（隔离 headless）：systemPrompt + sessionStart + 21 个 MCP 工具全部注入正常；hook 后端正常；`-p` headless 下 hook stdout 注入未复现（冷启动 fast-path 首轮静默 + print-mode 差异），记为未覆盖。
- 调研四份已归档：`docs/rust-offload.md`、`docs/koffi-vs-wasm.md`、`docs/clangd-ranking.md`、`docs/tsp-lsp2tsp.md`。
- 已知死代码（待清理，需单独提交）：`kuzu`/`koffi`/`tryLoadKoffi`、`tree-sitter.mjs:51` 未用 `lines`、`package.json` 的 `bin` 指向不存在的 `src/cli.mjs`。
