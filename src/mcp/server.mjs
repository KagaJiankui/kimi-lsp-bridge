// Minimal MCP stdio server framework (newline-delimited JSON-RPC).
// Implements initialize / notifications/initialized / tools/list / tools/call
// / ping. Pure Node stdlib; reads stdin, writes frames to stdout.
'use strict';

import { JsonRpcConnection } from '../lib/connection.mjs';

const PROTOCOL_VERSION = '2024-11-05';

export class McpServer {
  constructor({ name, version = '0.1.0', instructions } = {}) {
    this.name = name;
    this.version = version;
    this.instructions = instructions ?? '';
    this.tools = [];
    this._conn = new JsonRpcConnection({
      send: (buf) => process.stdout.write(buf),
      framing: 'newline',
    });

    this._conn.onRequest('initialize', (params) => this._initialize(params));
    this._conn.onRequest('tools/list', () => this._toolsList());
    this._conn.onRequest('tools/call', (params) => this._toolsCall(params));
    this._conn.onRequest('ping', () => ({}));
    this._conn.onNotification('notifications/initialized', () => {});
  }

  registerTool(def) {
    // def: { name, description, inputSchema, handler(params)->result }
    this.tools.push(def);
    return this;
  }

  _initialize(params) {
    const clientVersion = params?.protocolVersion;
    const negotiated = clientVersion ? (supportedVersion(clientVersion) ? clientVersion : PROTOCOL_VERSION) : PROTOCOL_VERSION;
    return {
      protocolVersion: negotiated,
      capabilities: { tools: {} },
      serverInfo: { name: this.name, version: this.version },
      instructions: this.instructions,
    };
  }

  _toolsList() {
    return {
      tools: this.tools.map((t) => ({
        name: t.name,
        description: t.description ?? '',
        inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
      })),
    };
  }

  async _toolsCall(params) {
    const tool = this.tools.find((t) => t.name === params?.name);
    if (!tool) {
      return { content: [{ type: 'text', text: `Unknown tool: ${params?.name}` }], isError: true };
    }
    try {
      const args = params?.arguments ?? {};
      const result = await tool.handler(args);
      return toMcpResult(result);
    } catch (err) {
      return {
        content: [{ type: 'text', text: `${err?.message ?? err}` }],
        isError: true,
      };
    }
  }

  async run() {
    process.stdin.on('data', (chunk) => this._conn.feed(chunk));
    process.stdin.on('end', () => this._conn.dispose());
    process.stdin.on('error', () => {});
  }
}

function supportedVersion(v) {
  // accept any '20xx-xx-xx' version and negotiate down to ours
  return /^20\d\d-\d\d-\d\d$/.test(v);
}

function toMcpResult(result) {
  // Accept: string | { text } | { content: [...] } | { structuredContent, text? }
  if (result === null || result === undefined) {
    return { content: [{ type: 'text', text: '' }] };
  }
  if (typeof result === 'string') {
    return { content: [{ type: 'text', text: result }] };
  }
  const out = {};
  if (result.content) {
    out.content = result.content;
  } else if (result.text !== undefined) {
    out.content = [{ type: 'text', text: String(result.text) }];
  } else {
    // Serialize the whole object as text; also mirror as structuredContent.
    out.content = [{ type: 'text', text: JSON.stringify(result, null, 2) }];
  }
  if (result.structuredContent !== undefined) out.structuredContent = result.structuredContent;
  if (result.isError) out.isError = true;
  return out;
}
