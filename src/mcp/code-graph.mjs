// MCP2 `code-graph`: fused code-graph queries (LSP + ctags + tree-sitter).
// Pure Node stdlib.
'use strict';

import { McpServer } from './server.mjs';
import { graphQuery, resolveWorkspace } from '../engine/client.mjs';

const server = new McpServer({
  name: 'code-graph',
  version: '0.1.0',
  instructions: 'Fused code graph (LSP + ctags + tree-sitter): definition, type definition, callers/callees, references, symbol search, neighborhood subgraph. Pass `uri` and `position` {line, character} (0-based); optional `workspace` overrides the root.',
});

function posSchema() {
  return {
    type: 'object',
    properties: { line: { type: 'number' }, character: { type: 'number' } },
    required: ['line', 'character'],
  };
}

const workspaceProp = { type: 'string', description: 'Project root. Defaults to session workspace.' };
const uriProp = { type: 'string', description: 'file:// URI or absolute path.' };

function tool(name, description, extraProps, required, handler) {
  server.registerTool({
    name,
    description,
    inputSchema: { type: 'object', properties: { workspace: workspaceProp, ...extraProps }, required },
    handler,
  });
}

tool('graph_definition', 'Definition of the symbol (LSP-first, graph fallback).', { uri: uriProp, position: posSchema() },
  ['uri', 'position'],
  (a) => graphQuery(resolveWorkspace(a.workspace), { method: 'definition', uri: a.uri, position: a.position }));

tool('graph_type_definition', 'Type definition of the symbol.', { uri: uriProp, position: posSchema() },
  ['uri', 'position'],
  (a) => graphQuery(resolveWorkspace(a.workspace), { method: 'type_definition', uri: a.uri, position: a.position }));

tool('graph_references', 'All references to the symbol (LSP + graph).', { uri: uriProp, position: posSchema() },
  ['uri', 'position'],
  (a) => graphQuery(resolveWorkspace(a.workspace), { method: 'references', uri: a.uri, position: a.position }));

tool('graph_callers', 'Callers of the function at position.', { uri: uriProp, position: posSchema() },
  ['uri', 'position'],
  (a) => graphQuery(resolveWorkspace(a.workspace), { method: 'callers', uri: a.uri, position: a.position }));

tool('graph_callees', 'Functions called by the function at position.', { uri: uriProp, position: posSchema() },
  ['uri', 'position'],
  (a) => graphQuery(resolveWorkspace(a.workspace), { method: 'callees', uri: a.uri, position: a.position }));

tool('graph_find_symbol', 'Find symbols by name across the workspace.', { name: { type: 'string' } },
  ['name'],
  (a) => graphQuery(resolveWorkspace(a.workspace), { method: 'find_symbol', name: a.name }));

tool('graph_subgraph', 'Neighborhood subgraph (N hops) around the symbol.', { uri: uriProp, position: posSchema(), hops: { type: 'number' } },
  ['uri', 'position'],
  (a) => graphQuery(resolveWorkspace(a.workspace), { method: 'subgraph', uri: a.uri, position: a.position, hops: a.hops ?? 1 }));

server.run();
