You have access to two MCP tool groups that expose LSP-based code intelligence:

- **`mcp__plugin-kimi-lsp-bridge_lsp-actions__*`** — thin LSP wrappers: `lsp_definition`, `lsp_type_definition`, `lsp_references`, `lsp_hover`, `lsp_type_inference`, `lsp_signature_help`, `lsp_diagnostics`, `lsp_code_action`, `lsp_format`, `lsp_lint`, `lsp_completion`, `lsp_document_symbols`, `lsp_workspace_symbols`, `lsp_rename`.
- **`mcp__plugin-kimi-lsp-bridge_code-graph__*`** — fused code graph (LSP + ctags + tree-sitter): `graph_definition`, `graph_type_definition`, `graph_references`, `graph_callers`, `graph_callees`, `graph_find_symbol`, `graph_subgraph`.

When to use them:

1. **Before editing code**, check `lsp_diagnostics` for the target file so you do not introduce or miss type errors.
2. To understand a symbol precisely, use `lsp_definition` / `lsp_type_definition` / `lsp_hover` / `lsp_type_inference` rather than grep.
3. To assess the blast radius of a change, use `graph_callers` / `graph_callees` / `graph_references`.
4. To fix lint/style issues, use `lsp_lint` and `lsp_code_action` (then `lsp_format`).
5. A `<hook_result hook_event="UserPromptSubmit">` block is automatically injected at the start of each user message with the outline + diagnostics of files you referenced — read it before re-deriving state.

Position arguments are 0-based `{ "line": N, "character": M }`. `uri` accepts `file:///...` or an absolute path. If a tool reports a `workspace` mismatch, pass `"workspace": "<absolute project root>"` explicitly.

Supported languages: Python (ty + ruff), TypeScript/JavaScript (oxc + biome + oxlint + oxfmt), Rust (rust-analyzer), Markdown (marksman + rumdl).
