# Rust 下沉：热点、进程边界、crate DAG 与迁移 wave

> 来源：deepseek-flash 只读子代理（已读完 `kimi-lsp-bridge` 全部 3250 行源码）。
> 本文件是「纯 JS 版跑通后 → Rust 下沉」的**设计输入**，不是已执行的实现。
> 状态：待整合（与 TSP / clangd decision-forest / koffi-vs-wasm 三条外部调研合并后定稿）。

## 0. 一句话结论

代码里**已有四处现成的「进程/协议边界」**（kimi-code↔MCP stdio、MCP↔engine localhost HTTP、hook↔engine、engine↔LSP stdio），因此**不需要 per-call FFI 就能逐个盒子替换成 Rust 二进制**——这是比 koffi 更省、风险更低的路线。koffi/cdylib 只作「保留 Node 宿主、只替换热叶子」的并行可选。CPU 收益集中在 graph 侧（`lineOf` 的 O(n·m) + 每调用重建 Set），延迟收益集中在 hook 侧（Node 冷启动）。

## 1. 性能热点（按下沉收益排序，量级为结构推断、未实测）

| # | 位置 | 症状 | 下沉到 |
|---|---|---|---|
| 1 | `tree-sitter.mjs:98` `lineOf()` | 每个匹配 `slice(0,index).split('\n')` — 全文副本+数组 | `kbridge-syntax` |
| 2 | `graph.mjs:26` `nodeKey()` 等 | 三段字符串拼接当 Map key | `kbridge-graph`（interned u32 id） |
| 3 | `readbuffer.mjs` 分帧 | O(n²)：逐字节 feed 全量 concat + `Array.shift` O(n) | `kbridge-frame` |
| 4 | `readbuffer.mjs:64` + `connection.mjs:53` | 正文 3 趟 UTF-8 编解码 | `kbridge-frame` |
| 5 | `ctags.mjs:43/66` `spawnSync` | 同步阻塞 + 每查询一个进程 | `kbridge-ctags`（readtags 常驻） |
| 6 | `ctags.mjs:51/88` | 同一文件读 2–3 次全量驻留 | `kbridge-ctags` |
| 7 | `graph-engine/runtime.mjs:77` 同步索引 | 索引期间 `/health` 无法应答 → 竞态 | `kbridge-graph-host`（rayon/tokio） |
| 8 | `tree-sitter.mjs:102-110` `isKeyword` | 每调用建 4 个 Set | `kbridge-syntax`（`phf`/`OnceLock`） |
| 9 | 多处重复读同一文件 | 一次 references/callers 读 2 次 | `kbridge-graph-host`（缓存） |
| 10 | `yaml.mjs` 逐行 3 次扫描 | 每进程一次，可整段删 | `kbridge-core`（serde_yaml） |
| 11 | `lsp-engine/runtime.mjs:134/185` `setTimeout(50)` | 诊断查询固定 50ms 等待 | `kbridge-lsp`（订阅+超时） |
| 12 | `inject.mjs:137-148` 动态 RegExp | 每次提示词 2 次正则编译 | `kbridge-core` |

**并发隐形热点**：同步索引期间 `/health` 800ms 超时 → `ensureEngine` 判定已死再 spawn 第二个，两进程写同一 registry 目录后写覆盖先写。可复现竞态。

## 2. 不可下沉到 wasm 的清单（理由：Node WASI preview1 无 sock_* / 无进程 / 无 kill / 无跨树 watch / 无 detached）

spawn+管道、taskkill 树清理、崩溃重启退避、detached spawn、localhost 监听/客户端、pidfile+存活探测、ctags/readtags 子进程、`fs.watch`、MCP stdio 服务端、全盘走查——全部 native。

**理论可 wasm 的只有 5 个纯计算模块**（~700 行，占 CPU 收益绝大部分）：`readbuffer`/`yaml`/`uri`/`tree-sitter`/`graph`。但为它们维护第二条 wasm ABI 不划算 → 直接用同一 cdylib 或搬进原生二进制。

## 3. crate DAG（12 crate，前缀 `kbridge-`）

```
L0   core  frame
L1   ├─syntax  └─jsonrpc
     ├─ctags
L2   ├─graph ──┐   lsp ──┐
L3   │         graph-host │
L4   │         host ──────┘
L5   ├─hook  ├─mcp  └─ffi(→core,frame,syntax,graph)
```

- `ffi` 是唯一 `unsafe` 集中点（cdylib），只依赖 L0–L2，可被 Node dlopen 而不带 tokio 进程管理。
- 二进制归属：`host`→`lsp-bridged`/`graph-bridged`；`mcp`→`mcp-lsp-actions`/`mcp-code-graph`；`hook`→`lsp-bridge-hook`。
- **`kuzu` 现在不存在**：`toKuzu()` 零调用、`config.graph_db` 被解析但无运行时代码读它 → Wave 1 不建 `kbridge-kuzu`，确有需求再做 `kbridge-graph` 的 `kuzu` feature。

## 4. 迁移 wave（每波后 10 单测 + e2e 必须照旧）

- **W1** 纯叶子 crates（core/frame/syntax/graph/jsonrpc），现有 10 单测恰好 1:1 覆盖 → 逐条移植成 `#[test]`。
- **W2**（可选）`ffi` cdylib + koffi，只换 syntax/graph 热路径。
- **W3** `hook` 原生二进制——**最高性价比**（频率最高、改动最小、纯客户端）。
- **W4** `ctags`+`graph-host` 原生——**最高 CPU 收益**（热点 1/2/5/6/7/8/9）。
- **W5** `lsp` 原生——**最高风险**（进程生命周期 + 各家 LSP 怪癖）。
- **W6** `mcp` 原生 + 退役 Node。

## 5. FFI 边界（若走 koffi 路线）

三条铁律：边界在「查询」不在「帧/节点」；有状态用不透明句柄、无状态用纯函数；大 payload 只单向只原样（文件正文走 `(ptr,len)` 裸字节，不 JSON 化）。单 .dll 单 tokio；panic 必须 `catch_unwind`；dll 路径相对 `__dirname`（插件是拷贝语义）。

## 6. 必须原样保留的行为怪癖（否则「修好了」= 回归）

- `addEdge` `from===to` 直接 return → `define` 自环边从不产生。
- TS `class X` 被记为 `'definition'` kind，`typeDefinition()` 只认 `type/class/struct` → **TS 的 `graph_type_definition` 永远空**。
- `calls` 被裁剪为同文件已定义子集，跨文件调用丢弃；`print/len/range` 当关键字排除。
- `tryLoadKoffi`/`treeSitterAvailable` 零调用；`package.json` 的 `bin` 指向不存在的 `src/cli.mjs`。
- `config.hook.inject_timeout_ms` 仍未接线：hook 侧走 `MAX_MS=4000` 常量，引擎冷启动窗口由 `ENGINE_START_MS=3000` 约束（MCP 路径仍是 15000）。
- `renderFileBlock` 的 `deepRules` 已生效（`deepRuleHints`，仅基于已有 outline/diagnostics 推导，无额外往返）。

## 7. 未验证项

所有「量级」为结构推断无实测；建议 W1 落地后补 `hyperfine`/`--cpu-prof` 基线再校正 W4 优先级；W3 的「p50 < 15ms」是待实测目标值。
