---
name: lsp-bridge
description: How to use LSP-based code intelligence (definition, type inference, diagnostics, code actions, call graph) in this session.
type: prompt
whenToUse: When writing, modifying, or reviewing code, or when the user asks to understand, navigate, or fix code.
disableModelInvocation: false
---

You have LSP-based code intelligence available through two MCP tool groups (see the system prompt for the full list). Use them to work with **ground truth from the language servers** instead of guessing from grep matches.

Working rules:

1. **Check before you edit.** Run `lsp_diagnostics` on the target file first; treat `ERROR`-severity items as must-fix, `WARN` as should-fix.
2. **Resolve symbols precisely.** Use `lsp_definition` / `lsp_type_definition` / `lsp_hover` / `lsp_type_inference`. Do not substitute `grep` when the question is "where is this defined / what is its type".
3. **Judge blast radius with the graph.** Use `graph_callers` / `graph_callees` / `graph_references` before renaming, moving, or changing a signature.
4. **Fix lint/format via the tools.** Use `lsp_lint` to list issues, `lsp_code_action` to fetch quick-fixes, `lsp_format` to reformat.
5. **Read the injected context.** Every user message may carry a `<hook_result hook_event="UserPromptSubmit">` block with the outline and diagnostics of the files you referenced. Use it to avoid re-reading files and to spot type errors early. If you changed a file last turn, the next turn's injected context reflects the new state.

Position arguments are 0-based `{ "line": N, "character": M }`. `uri` accepts `file:///...` or an absolute path.

If a tool returns a `workspace` mismatch or an empty result, pass `"workspace": "<absolute project root>"` explicitly.
