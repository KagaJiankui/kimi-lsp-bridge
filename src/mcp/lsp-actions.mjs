// MCP1 `lsp-actions`: thin LSP wrapper. Each tool forwards to the lsp-engine
// with an optional `workspace` override. Pure Node stdlib.
'use strict';

import { McpServer } from './server.mjs';
import { lspQuery, resolveWorkspace } from '../engine/client.mjs';

const server = new McpServer({
  name: 'lsp-actions',
  version: '0.1.0',
  instructions: 'Thin wrapper over stdio LSP servers (definition, type inference, diagnostics, code actions, lint/format). Pass `uri` as file:// or a plain path; `position` as {line, character} (0-based). Optional `workspace` overrides the project root.',
});

function posSchema() {
  return {
    type: 'object',
    properties: {
      line: { type: 'number', description: '0-based line' },
      character: { type: 'number', description: '0-based character/column' },
    },
    required: ['line', 'character'],
  };
}

function rangeSchema() {
  return {
    type: 'object',
    properties: { start: posSchema(), end: posSchema() },
    required: ['start', 'end'],
  };
}

const workspaceProp = { type: 'string', description: 'Project root. Defaults to session workspace.' };
const uriProp = { type: 'string', description: 'file:// URI or absolute path.' };

function tool(name, description, extraProps, required, handler) {
  server.registerTool({
    name,
    description,
    inputSchema: {
      type: 'object',
      properties: { workspace: workspaceProp, ...extraProps },
      required,
    },
    handler,
  });
}

tool('lsp_definition', 'Go to definition of the symbol at position.', { uri: uriProp, position: posSchema() },
  ['uri', 'position'],
  (a) => lspQuery(resolveWorkspace(a.workspace), { method: 'definition', uri: a.uri, position: a.position }));

tool('lsp_type_definition', 'Go to the type definition of the symbol at position.', { uri: uriProp, position: posSchema() },
  ['uri', 'position'],
  (a) => lspQuery(resolveWorkspace(a.workspace), { method: 'type_definition', uri: a.uri, position: a.position }));

tool('lsp_references', 'Find all references to the symbol at position.', { uri: uriProp, position: posSchema() },
  ['uri', 'position'],
  (a) => lspQuery(resolveWorkspace(a.workspace), { method: 'references', uri: a.uri, position: a.position }));

tool('lsp_hover', 'Hover documentation/type at position.', { uri: uriProp, position: posSchema() },
  ['uri', 'position'],
  (a) => lspQuery(resolveWorkspace(a.workspace), { method: 'hover', uri: a.uri, position: a.position }));

tool('lsp_type_inference', 'Infer the type of the expression at position (hover + typeDefinition).',
  { uri: uriProp, position: posSchema() },
  ['uri', 'position'],
  (a) => lspQuery(resolveWorkspace(a.workspace), { method: 'type_inference', uri: a.uri, position: a.position }));

tool('lsp_signature_help', 'Signature help for the call at position.', { uri: uriProp, position: posSchema() },
  ['uri', 'position'],
  (a) => lspQuery(resolveWorkspace(a.workspace), { method: 'signature_help', uri: a.uri, position: a.position }));

tool('lsp_diagnostics', 'Diagnostics for a file (fused across servers; errors first).', { uri: uriProp },
  ['uri'],
  (a) => lspQuery(resolveWorkspace(a.workspace), { method: 'diagnostics', uri: a.uri }));

tool('lsp_code_action', 'Code actions / quick-fixes in a range.', { uri: uriProp, range: rangeSchema(), only: { type: 'string', description: 'optional action kind filter' } },
  ['uri', 'range'],
  (a) => lspQuery(resolveWorkspace(a.workspace), { method: 'code_action', uri: a.uri, range: a.range, only: a.only }));

tool('lsp_format', 'Format the file (or a range).', { uri: uriProp, range: rangeSchema() },
  ['uri'],
  (a) => lspQuery(resolveWorkspace(a.workspace), { method: 'format', uri: a.uri, range: a.range }));

tool('lsp_lint', 'Lint the file with the configured default linter.', { uri: uriProp },
  ['uri'],
  (a) => lspQuery(resolveWorkspace(a.workspace), { method: 'lint', uri: a.uri }));

tool('lsp_completion', 'Completion items at position.', { uri: uriProp, position: posSchema() },
  ['uri', 'position'],
  (a) => lspQuery(resolveWorkspace(a.workspace), { method: 'completion', uri: a.uri, position: a.position }));

tool('lsp_document_symbols', 'Document outline (symbols with hierarchy).', { uri: uriProp },
  ['uri'],
  (a) => lspQuery(resolveWorkspace(a.workspace), { method: 'document_symbols', uri: a.uri }));

tool('lsp_workspace_symbols', 'Search symbols across the workspace by name.', { query: { type: 'string' } },
  ['query'],
  (a) => lspQuery(resolveWorkspace(a.workspace), { method: 'workspace_symbols', query: a.query }));

tool('lsp_rename', 'Rename the symbol at position across the project.', { uri: uriProp, position: posSchema(), newName: { type: 'string' } },
  ['uri', 'position', 'newName'],
  (a) => lspQuery(resolveWorkspace(a.workspace), { method: 'rename', uri: a.uri, position: a.position, newName: a.newName }));

server.run();
