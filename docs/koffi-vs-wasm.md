# Rust 下沉技术选型：koffi dll vs wasm（及 win32/ctags/tree-sitter SDK）

> 来源：deepseek-flash 只读子代理（koffi 官网 + crates.io 实测 + Rust std 源码 + 官方文档）。
> 状态：设计输入。与 `rust-offload.md`（本地热点/DAG）、`clangd-ranking.md`、`tsp-lsp2tsp.md` 合并成统一方向。

## 0. 明确推荐

**路线 A（cdylib + koffi）为主，明确否决路线 B（wasm）。**

| 判断 | 依据 |
|---|---|
| ✅ 走 A | koffi 3.3.8 活跃、Windows x64 零构建（npm 预编译）、C ABI 稳定、换 dll 不改 JS |
| ❌ wasm 不做 | `spawn` 与 `socket` 在 WASI ABI 层缺失（非运行时能力问题），LSP bridge 核心（进程 + localhost TCP）一个都做不了 |
| ❌ ctags 不追库形态 | `libctags.a` 从未合入主线（PR #2088 停 2019）；只有 `libreadtags` 可查询直调；生成 tags 仍 spawn |
| ✅ tree-sitter 编译进 dll | grammar crate = `cc` + C 源码，零外部二进制，对应「无配置二进制」 |
| ⚠️ napi-rs 备选 | 若 koffi 的 Electron 打包坑 / 8192 回调上限成为阻塞，切 napi-rs（代价：放弃「换 dll 不改 JS」） |

## 1. koffi（Node FFI）关键事实

- 版本 3.3.8，MIT，Node ≥16，Windows x64 官方支持、npm 预编译无 C++ 编译器。
- 回调：transient（仅同步调用期间）vs registered（`koffi.register`，最多 8192）；跨线程回调排队回主线程，**主线程同步阻塞等结果 = 死锁**。
- 内存所有权陷阱：跨 CRT/heap `koffi.free()` 是 UB → **Rust 侧必须自带 `lspb_free_string()`**。
- `koffi.view()` 零拷贝 external buffer，但 **Electron 可能禁用 external buffer**。
- **Electron 打包坑**：`Cannot find the native Koffi module`（issue #222/#224/#233），需 `external: ['koffi']` + `asarUnpack` → **路线 A 唯一结构性风险**。
- koffi vs napi-rs：本项目「每次工具调用几十次 FFI」，性能差异无意义；取舍在回调语义（高频双向流 napi-rs TSFN 更省心）和打包（koffi 零构建）。

## 2. wasm 路线否决的证据链（Rust std 源码级）

- Rust std 进程实现按 target 分发，只有 unix/windows/uefi/motor 四支，其余落 `unsupported`（`Command::spawn()` 直接 `unsupported()`）。
- wasip1 网络层 `TcpStream::connect`/`TcpListener::bind`/`UdpSocket::bind` 全部 `unsupported()`。
- Node `node:wasi` 只支持 preopens/env/stdin，**无进程创建、无 socket 绑定**；`@wasmer/wasi` 受同一 W3C/WASI 接口限制；Wasmtime 也不因运行时更强而多出 spawn/socket。

**结论**：wasm 只能用于「纯计算热点」子集（分帧/tree-sitter/图算法），但宿主必须把整文件树读进内存再喂进去 + 额外 wasm-bindgen 胶水 → 同样 Rust 代码编 dll 收益更高。Kimi Code 是本地 Electron/CLI，不需要 wasm 的浏览器沙箱价值。

## 3. win32/winnt 下沉

- crate：`windows` 0.62.2（**crates.io 实装最高，别照 docs.rs 的 0.100 写**，rust-version 1.82）、`win32job` 2.1.0（Job Object 安全封装）、`tokio::net::windows::named_pipe`；**不用** `named_pipe`（停更 6 年）、`winapi`（废弃）。
- Rust 进程管理对照现有 Node 代码：
  - `CREATE_NO_WINDOW`：Rust std 默认**不加**，必须 `cmd.creation_flags(CREATE_NO_WINDOW.0)`，否则每个 LSP 弹黑框。
  - 句柄继承：Rust std 已用 `STARTUPINFOEXW` + `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` 限制，比自己写 `CreateProcessW` 安全。
  - 进程树杀：**Job Object 优于 `taskkill /F /T`**（`Job::create()` + `limit_kill_on_job_close()` + `assign_process`，无 shell 开销、无 PID 复用竞态、支持嵌套）。
  - PATH/PATHEXT 解析：Rust std Windows 上自动解析，现有手写 `_resolveCommand` 可直接删（只有 `.CMD`/`.BAT` 需显式处理）。
- Named Pipe vs TCP：**不换**。TCP 已工作、跨语言、`curl` 可测 `/health`；要下沉的是「进程与协议」不是「传输方式」。

## 4. ctags / tree-sitter SDK 直调

- **universal-ctags**：`libreadtags` 存在（单文件 `readtags.c` + `.h`，public domain，CMake 出 .dll），C API `tagsOpen/tagsFind/tagsNext/tagsField/tagsClose`。**无 crates.io 绑定**，但 `build.rs` 用 `cc::Build` 编静态库 + 手写 5~6 个 `extern "C"` 即可（不需 bindgen）。**「生成 tags」仍 spawn ctags，「查询 tags」下沉 `libreadtags` 直调**（省掉每次 `spawnSync('readtags')`）。
  - Windows 坑：`readtags -C` 不接受盘符开头路径 → 用 `-A` 或 Rust 侧规范化。
- **tree-sitter**：core 0.27.2（rust-version 1.90，`cc` 编译 C、bindgen 可选）。grammar crate = `cc` + C 源码，导出 `pub const LANGUAGE`，**纯 Cargo 可编进 dll**。版本：`tree-sitter-python` 0.25 / `-typescript` 0.23.2 / `-rust` 0.24.2 / `-javascript` 0.25 / `-cpp` 0.23.4 / `-json` 0.24.8 / `-yaml` 0.7.2 / `-toml-ng` 0.7.0 / **`tree-sitter-md` 0.5.4**（用这个，别用停更 5 年的 `tree-sitter-markdown`）。

## 5. crate 划分建议（Cargo workspace）

```
crates/
├── lspb-core/     lib   URI↔path、Position/Range、JSON value、workspace hash
├── lspb-rpc/      lib   content-length+newline 双向分帧、id 关联、超时、通知扇出
├── lspb-winproc/  lib   PATH/PATHEXT、CREATE_NO_WINDOW、stdio 三通、Job Object 整树杀
├── lspb-config/   lib   YAML+默认引擎表+serversFor+pidfile/port 注册表（排他锁）
├── lspb-lsp/      lib   initialize/full-sync/诊断缓存/workspace.configuration 应答/多 server 融合/TTL/退避
├── lspb-ctags/    lib   spawn ctags 生成 + vendored readtags.c 直调查询
├── lspb-graph/    lib   tree-sitter 解析→结构边 + petgraph 邻接图 + 入/出度
├── lspb-ffi/      cdylib  ★ C ABI：open/close/call/dispatch/subscribe/free_string，单 worker 线程
├── lspb-daemon/   bin   localhost HTTP(/health/query/inject) + 生命周期 + 注册表
└── lspb-hook/     bin(可选) stdin→HTTP→{"message"}，900ms 硬超时
```

**留在 mjs 的薄层**（目标 <400 行）：`src/mcp/server.mjs`（协议胶水，改 manifest 动 `node` 命令风险高）、`src/mcp/*.mjs`（tool 定义 + koffi 调用 + 格式化）、`hooks/injector.mjs`（hook 契约窄、Node 冷启动 ~40ms 可接受）。**删除**：`yaml.mjs`（209 行手写 YAML 纯负担）、`readbuffer.mjs`+`connection.mjs`（288 行状态机+定时器）。

## 6. FFI 边界（lspb.h，6 个符号）

```c
LspbHandle* lspb_open(const char* config_json, char** err_out);
void        lspb_close(LspbHandle*);
char*       lspb_call(LspbHandle*, const char* req_json);      // 阻塞，owned JSON
void        lspb_free_string(char*);                           // ★ Rust 侧释放
int         lspb_dispatch(LspbHandle*, const char* req_json, uint64_t* out_id);
int         lspb_subscribe(LspbHandle*, lspb_event_cb cb, void* user);
```

设计要点：① 只有两种入口 `lspb_call`（同步、绝不回调 JS）+ `lspb_dispatch`（异步、registered callback 通知）——彻底避开「同步调用期间跨线程回调→主线程死锁」；② 字符串一律 Rust 分配 Rust 释放；③ 回调数恒定（每 handle 1 个，远低于 8192）；④ 不用 `koffi.view()`（Electron 可能禁 external buffer）；⑤ **dll 里不放 tokio**（std::thread + crossbeam-channel worker，tokio 只在 `lspb-daemon` 独立 bin）；⑥ `catch_unwind` 全覆盖（panic 跨 FFI 是 UB）。

## 7. 分阶段落地顺序（热点密度 ÷ 风险）

1. `lspb-rpc`+`lspb-winproc`+`lspb-lsp` → 打包 `lspb.dll` 的 `call` 入口（最大热点 ~825 行，Job Object 最大收益）。
2. `lspb-config`（顺手删 209 行 YAML + 155 行 config）。
3. `lspb-ctags`（libreadtags 直调，消除每查询进程启动）。
4. `lspb-graph`（tree-sitter 替换 135 行正则，保留正则作 no-native 兜底）。
5. `lspb-daemon`/`lspb-hook` bin（收益最小，最后；需确认 kimi manifest 对非 node 命令的支持，`__plugin_run_node` 是否覆盖 hook 的 `shell:true` 路径）。

## 8. 主要风险

1. **koffi Electron 打包**（路线 A 唯一结构性风险，需 asarUnpack + external）。
2. `windows` crate 版本锁定 0.62.2（别写 0.100）。
3. tree-sitter 0.27 要求 Rust 1.90（抬高整个 workspace MSRV）。
4. **dll 单实例陷阱**：MCP 两进程各 load 一份 dll，daemon 状态不共享（与现状一致）；hook 与 MCP 共享热 daemon 仍必须走 `lspb-daemon` 的 localhost HTTP，下沉时不能丢掉这条。
