// LSP client: initialize + document sync + typed query helpers + diagnostics buffer.
// Sits on top of JsonRpcConnection. Uses full-text sync (TextDocumentSyncKind.Full)
// for correctness across agent edits (version-number + full resync).
'use strict';

import path from 'node:path';
import { JsonRpcConnection } from '../../lib/connection.mjs';
import { pathToUri, uriToPath } from '../../lib/uri.mjs';

const FULL_SYNC = 1;

function documentLanguageId(uri, fallback) {
  if (fallback !== 'typescript') return fallback;
  switch (path.extname(uriToPath(uri)).toLowerCase()) {
    case '.js': case '.mjs': case '.cjs': return 'javascript';
    case '.jsx': return 'javascriptreact';
    case '.tsx': return 'typescriptreact';
    default: return fallback;
  }
}

export const CLIENT_DIAGNOSTIC_CAPABILITIES = {
  textDocument: {
    publishDiagnostics: { relatedInformation: true, versionSupport: false },
    diagnostic: { dynamicRegistration: false, relatedDocumentSupport: false },
  },
  workspace: {
    diagnostics: { refreshSupport: true },
  },
};

export class LspClient {
  /**
   * @param {object} opts
   * @param {JsonRpcConnection} opts.connection
   * @param {string} opts.rootPath workspace root (filesystem path)
   * @param {object} opts.initializationOptions
   * @param {string} opts.languageId
   */
  constructor({ connection, rootPath, initializationOptions, languageId }) {
    this.conn = connection;
    this.rootPath = rootPath;
    this.rootUri = pathToUri(rootPath);
    this.initializationOptions = initializationOptions ?? null;
    this.languageId = languageId;
    this.capabilities = {};      // server capabilities (from initialize result)
    this.serverInfo = null;
    this.diagnostics = new Map(); // uri -> latest array, used by codeAction
    this.publishedDiagnostics = new Map(); // uri -> publishDiagnostics only
    this._pulledDiagnostics = new Map(); // uri -> textDocument/diagnostic only
    this._diagnosticResultIds = new Map(); // uri -> previousResultId
    this._registrations = new Map(); // id -> registration (dynamic capability tracking)
    this._version = 0;
    this._openDocs = new Map();   // uri -> { version }
    this._initialized = false;

    connection.onNotification('textDocument/publishDiagnostics', (p) => this._onPublishDiagnostics(p));

    // The candidate LSPs (biome, pyrefly, texlab, tombi) require these
    // client→server request handlers; without them they silently degrade
    // (biome won't emit dynamic registrations; pyrefly resets settings).
    connection.onRequest('workspace/configuration', (params) => {
      const items = params?.items ?? [];
      // Return empty config sections; the server's defaults apply. Config we
      // care about is already passed via initializationOptions.
      return items.map(() => null);
    });
    connection.onRequest('client/registerCapability', (params) => {
      // Record dynamic registrations (no-op storage) and accept.
      for (const reg of params?.registrations ?? []) {
        this._registrations.set(reg.id, reg);
      }
      return null;
    });
    connection.onRequest('client/unregisterCapability', (params) => {
      for (const u of params?.unregisterations ?? []) this._registrations.delete(u.id);
      return null;
    });
    connection.onRequest('workspace/applyEdit', (params) => {
      // We do not auto-apply server-side edits; report not applied.
      return { applied: false };
    });
  }

  async initialize() {
    const params = {
      processId: process.pid,
      rootUri: this.rootUri,
      rootPath: this.rootPath,
      capabilities: {
        textDocument: {
          synchronization: { didSave: true, dynamicRegistration: false },
          hover: { contentFormat: ['markdown', 'plaintext'] },
          completion: { completionItem: { snippetSupport: false } },
          ...CLIENT_DIAGNOSTIC_CAPABILITIES.textDocument,
        },
        workspace: {
          configuration: true,
          workspaceFolders: true,
          ...CLIENT_DIAGNOSTIC_CAPABILITIES.workspace,
        },
      },
      initializationOptions: this.initializationOptions,
    };
    const result = await this.conn.request('initialize', params, { timeoutMs: 60000 });
    this.capabilities = result?.capabilities ?? {};
    this.serverInfo = result?.serverInfo ?? null;
    this.conn.notify('initialized', {});
    this._initialized = true;
    return result;
  }

  get supportsDocumentDiagnostic() {
    const caps = this.capabilities;
    return Boolean(caps?.diagnosticProvider || caps?.textDocument?.diagnosticProvider);
  }

  get supportsWorkspaceDiagnostic() {
    const caps = this.capabilities;
    const dp = caps?.diagnosticProvider || caps?.textDocument?.diagnosticProvider;
    return dp?.workspaceDiagnostics === true;
  }

  get supportsCallHierarchy() {
    return this.capabilities?.textDocument?.callHierarchy?.dynamicRegistration !== undefined
      || Boolean(this.capabilities?.textDocument?.callHierarchy);
  }

  async _ensureOpen(uri, text, languageId = this.languageId) {
    if (!this._openDocs.has(uri)) {
      this._openDocs.set(uri, { version: ++this._version });
      this.conn.notify('textDocument/didOpen', {
        textDocument: {
          uri, languageId, version: this._version, text,
        },
      });
    }
  }

  didChange(uri, text) {
    const v = ++this._version;
    this._openDocs.set(uri, { version: v });
    // Invalidate only the push buffer: listeners must see a publish for this
    // round, while pulled results/resultIds stay valid for LSP unchanged.
    this.publishedDiagnostics.delete(uri);
    this.conn.notify('textDocument/didChange', {
      textDocument: { uri, version: v },
      contentChanges: [{ text }],
    });
  }

  didClose(uri) {
    if (this._openDocs.delete(uri)) {
      this.conn.notify('textDocument/didClose', { textDocument: { uri } });
      this._diagnosticResultIds.delete(uri);
    }
  }

  async didOpenAnd(uri, text, fn) {
    await this._ensureOpen(uri, text, documentLanguageId(uri, this.languageId));
    // Refresh to full text in case a prior agent edit desynced the buffer.
    this.didChange(uri, text);
    return fn();
  }

  _onPublishDiagnostics(params) {
    const list = Array.isArray(params?.diagnostics) ? params.diagnostics : [];
    if (params?.uri) {
      this.publishedDiagnostics.set(params.uri, list);
      this.diagnostics.set(params.uri, list);
    }
  }

  // ---- typed queries ----
  definition(uri, position) { return this.conn.request('textDocument/definition', { textDocument: { uri }, position }); }
  typeDefinition(uri, position) { return this.conn.request('textDocument/typeDefinition', { textDocument: { uri }, position }); }
  references(uri, position, context) {
    return this.conn.request('textDocument/references', {
      textDocument: { uri }, position, context: context ?? { includeDeclaration: true },
    });
  }
  hover(uri, position) { return this.conn.request('textDocument/hover', { textDocument: { uri }, position }); }
  documentSymbol(uri) { return this.conn.request('textDocument/documentSymbol', { textDocument: { uri } }); }
  workspaceSymbol(query) { return this.conn.request('workspace/symbol', { query }); }
  completion(uri, position) {
    return this.conn.request('textDocument/completion', { textDocument: { uri }, position, context: { triggerKind: 1 } });
  }
  codeAction(uri, range, only) {
    const params = { textDocument: { uri }, range, context: { diagnostics: this.diagnostics.get(uri) ?? [] } };
    if (only) params.context.only = Array.isArray(only) ? only : [only];
    return this.conn.request('textDocument/codeAction', params);
  }
  formatting(uri) { return this.conn.request('textDocument/formatting', { textDocument: { uri }, options: { tabSize: 4, insertSpaces: true } }); }
  rangeFormatting(uri, range) {
    return this.conn.request('textDocument/rangeFormatting', { textDocument: { uri }, range, options: { tabSize: 4, insertSpaces: true } });
  }
  signatureHelp(uri, position) {
    return this.conn.request('textDocument/signatureHelp', { textDocument: { uri }, position, context: { triggerKind: 1 } });
  }
  prepareRename(uri, position) { return this.conn.request('textDocument/prepareRename', { textDocument: { uri }, position }); }
  rename(uri, position, newName) {
    return this.conn.request('textDocument/rename', { textDocument: { uri }, position, newName });
  }
  async documentDiagnostic(uri) {
    const params = { textDocument: { uri } };
    const previousResultId = this._diagnosticResultIds.get(uri);
    if (previousResultId != null) params.previousResultId = previousResultId;
    const res = await this.conn.request('textDocument/diagnostic', params);
    if (!res || res.kind === 'unchanged') {
      if (res?.resultId != null) this._diagnosticResultIds.set(uri, res.resultId);
      return this._pulledDiagnostics.get(uri) ?? [];
    }
    const items = Array.isArray(res.items) ? res.items : [];
    this._pulledDiagnostics.set(uri, items);
    this.diagnostics.set(uri, items);
    if (res.resultId != null) this._diagnosticResultIds.set(uri, res.resultId);
    else this._diagnosticResultIds.delete(uri);
    return items;
  }
  workspaceDiagnostic() {
    return this.conn.request('workspace/diagnostic', { previousResultIds: [] });
  }
  shutdown() { return this.conn.request('shutdown', null, { timeoutMs: 10000 }); }
  exit() { this.conn.notify('exit', null); }
}
