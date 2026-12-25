# kimi-lsp-bridge

让任意 **stdio LSP** 的能力以两种形态进入 Kimi Code 的模型上下文：**① 可调用工具（2 个 MCP）**，**② 每轮自动注入的上下文（hook 中间件）**。

首发语言：**Python / TypeScript+JavaScript / Rust / Markdown**。Windows-first，多 engine 分区，纯 Node stdlib（原生依赖 `koffi`/`kuzu`/tree-sitter 为可选 FFI，缺失时自动降级）。

## 组件

| 组件 | 入口 | 说明 |
|---|---|---|
| `lsp-actions` MCP | `src/mcp/lsp-actions.mjs` | 薄 LSP 包装：definition / type_definition / references / hover / type_inference / diagnostics / code_action / lint / format / completion / rename / symbols |
| `code-graph` MCP | `src/mcp/code-graph.mjs` | 融合图查询：definition / type_definition / callers / callees / references / find_symbol / subgraph |
| lsp-engine | `src/engine/lsp-engine/index.mjs` | 长驻进程，持有 LSP daemon（惰性 spawn / 崩溃重启 / 管道管理），localhost HTTP + pidfile |
| graph-engine | `src/engine/graph-engine/index.mjs` | 长驻进程，Kùzu 图（可选）+ ctags + tree-sitter，三方融合 |
| hook 中间件 | `hooks/injector.mjs` | 纯 stdlib，UserPromptSubmit / PreToolUse / Stop / PostCompact 四事件 |

## 架构

```
 Kimi Code ──[MCP stdio]──▶ lsp-actions ──▶ lsp-engine ──▶ stdio LSP (ty/ruff/oxc/biome/rust-analyzer/marksman/rumdl)
 Kimi Code ──[MCP stdio]──▶ code-graph ──▶ graph-engine ──▶ ctags + tree-sitter + LSP
 Kimi Code ──[hook]──────▶ injector ──▶ 上述 engine 的 localhost 查询口 → {"message": ...} 注入
```

## 安装（插件）

```bash
# 在 Kimi Code TUI 中
/plugins install <path-to>/kimi-lsp-bridge
/reload
```

或原生兜底：在 `~/.kimi-code/mcp.json` 声明两个 MCP，在 `config.toml` 声明四个 `[[hooks]]`（命令写绝对路径）。

## 配置

`~/.kimi-code/lsp-bridge/config.yaml`（缺失则用内置默认，模板见仓库根 `config.yaml`）。默认 JS/TS 服务器为 TypeScript 7 的 `tsc --lsp --stdio`，Biome 与类型服务器的诊断统一融合。TypeScript 6 项目可使用 `examples/typescript6.config.yaml` 中的 `typescript-language-server` 自定义配置。`models` 三件套留空 → 确定性降级，核心功能全部可用。

诊断通道默认按服务器能力自动协商，也可在服务器条目下覆盖：`diagnostics: { document: auto|pull|push|both|off, workspace: auto|pull|off }`。能力探测缓存同时校验二进制内容、启动参数、初始化选项和客户端诊断能力。

### Python 环境（venv / uv / conda）

`ty server` 与 `ruff server` 都不接受 venv 路径参数（`--python` 只属于 `ty check`），识别解释器环境唯一的通道是子进程的 `VIRTUAL_ENV`。因此引擎在启动 Python 服务器时按以下优先级注入环境变量：

1. `engines.python.venv_path` 显式指定（相对工作区或绝对路径）
2. 父进程的 `VIRTUAL_ENV`，且它落在当前工作区内
3. 工作区下的 `.venv` / `venv` / `env` / `.env`（以 `pyvenv.cfg` 或解释器存在验证）；`.venv` 配合 `uv.lock` 或 `[tool.uv]` 判为 uv
4. 继承的 `VIRTUAL_ENV` / `CONDA_PREFIX`（直接透传，不覆盖）

命中项目 venv 时会前置其 `Scripts/` 到 `PATH`、设置 `VIRTUAL_ENV`，并**删除**继承的 `CONDA_PREFIX`，避免 ty 回退到 conda 的 site-packages。已激活的环境本就通过环境变量继承，无需任何处理。

```yaml
engines:
  python:
    venv_auto: true     # 关闭则只认 env 里已激活的环境
    venv_path: ""       # 指向非标准目录名时用，如 "myenv"
```

### 命令解析

`src/lib/launcher.mjs` 统一处理 `.exe` / `.cmd` / `.bat` / `.ps1` / `.js` / `.py` / `.sh` / 无后缀 shebang 脚本。Windows 的 `.cmd` 会先尝试解包成 `node + 脚本` 或原生 exe（避开 `cmd.exe` 对 `%~dp0` 的错误展开），解不开才退回 shell。参数有两种策略：`direct` 走 argv（不经 shell 重解析），`shell` 才拼命令行并逐参数转义。

## 验收

见 `docs/research.md`（调研结论）与计划文件（`Verification` 节）。测试：`node --test tests/unit.test.mjs`（`e2e-lsp.mjs` 是手动探针，不经测试运行器）。

## 关键工程点

子进程 JSONRPC 管道管理（Content-Length 分帧 / 请求匹配 / `publishDiagnostics` 缓冲）、LSP 项目级配置解析 + `fs.watch`（Windows debounce）、竞态/资源抢占防护（文档版本全量同步 / single-flight / pidfile 锁 / `worker_threads`）、三级性能优化（算法 / 数据结构 / 访存，koffi 指针传参、readtags C API、字符串 interning）。
