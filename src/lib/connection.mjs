// JSON-RPC connection over a byte stream, supporting two framings:
//   - 'content-length' (LSP): `Content-Length: N\r\n\r\n<body>`
//   - 'newline'       (MCP stdio): one JSON object per `\n`
// Pure Node stdlib. The connection owns request/response matching and
// notification routing; the caller supplies a `send(Buffer)` sink and feeds
// incoming bytes via `feed(chunk)`.
'use strict';

import { ReadBuffer, encodeMessage } from './readbuffer.mjs';

export class RpcError extends Error {
  constructor(payload) {
    super(payload?.message ?? 'JSON-RPC error');
    this.name = 'RpcError';
    this.code = payload?.code ?? -32603;
    this.data = payload?.data;
  }
}

export class JsonRpcConnection {
  constructor({ send, framing = 'content-length', defaultTimeoutMs = 30000 } = {}) {
    this._send = send;
    this._framing = framing;
    this._timeoutMs = defaultTimeoutMs;
    this._nextId = 1;
    this._pending = new Map();
    this._notificationHandlers = new Map();
    this._requestHandlers = new Map();
    this._closed = false;

    this._rb = new ReadBuffer();
    this._lineBuf = ''; // for newline framing
  }

  /** Feed raw bytes read from the underlying stream. */
  feed(chunk) {
    if (this._closed) return;
    const raws = this._framing === 'newline' ? this._drainLines(chunk) : this._drainFramed(chunk);
    for (const raw of raws) {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        continue; // skip malformed frames (fail-open)
      }
      this._dispatch(msg);
    }
  }

  _drainFramed(chunk) {
    this._rb.append(chunk);
    const out = [];
    for (const raw of this._rb.readMessages()) out.push(raw.toString('utf8'));
    return out;
  }

  _drainLines(chunk) {
    this._lineBuf += chunk.toString('utf8');
    const out = [];
    let idx;
    while ((idx = this._lineBuf.indexOf('\n')) !== -1) {
      const line = this._lineBuf.slice(0, idx).replace(/\r$/, '').trim();
      this._lineBuf = this._lineBuf.slice(idx + 1);
      if (line.length > 0) out.push(line);
    }
    return out;
  }

  request(method, params, { timeoutMs } = {}) {
    if (this._closed) return Promise.reject(new Error('connection closed'));
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`JSON-RPC timeout: ${method} (${timeoutMs ?? this._timeoutMs}ms)`));
      }, timeoutMs ?? this._timeoutMs);
      this._pending.set(id, { resolve, reject, timer, method });
      this._write({ jsonrpc: '2.0', id, method, params: params ?? null });
    });
  }

  notify(method, params) {
    if (this._closed) return;
    this._write({ jsonrpc: '2.0', method, params: params ?? null });
  }

  respond(id, result) {
    this._write({ jsonrpc: '2.0', id, result: result ?? null });
  }

  respondError(id, code, message, data) {
    this._write({ jsonrpc: '2.0', id, error: { code, message, data } });
  }

  onNotification(method, handler) {
    let set = this._notificationHandlers.get(method);
    if (!set) this._notificationHandlers.set(method, (set = new Set()));
    set.add(handler);
    return () => set.delete(handler);
  }

  onRequest(method, handler) {
    this._requestHandlers.set(method, handler);
  }

  _dispatch(msg) {
    const isRequest = msg.id !== undefined && msg.method !== undefined;
    const isResponse = msg.id !== undefined && msg.method === undefined;
    const isNotification = msg.id === undefined && msg.method !== undefined;

    if (isRequest) {
      const handler = this._requestHandlers.get(msg.method);
      if (handler) {
        Promise.resolve()
          .then(() => handler(msg.params))
          .then((result) => this.respond(msg.id, result))
          .catch((err) => this.respondError(msg.id, -32603, String(err?.message ?? err)));
      } else {
        this.respondError(msg.id, -32601, `Method not found: ${msg.method}`);
      }
    } else if (isResponse) {
      const p = this._pending.get(msg.id);
      if (!p) return;
      this._pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new RpcError(msg.error));
      else p.resolve(msg.result);
    } else if (isNotification) {
      const set = this._notificationHandlers.get(msg.method);
      if (set) {
        for (const h of set) {
          try {
            h(msg.params);
          } catch {
            /* notification handlers must never throw into the read loop */
          }
        }
      }
    }
    // unknown shapes are ignored
  }

  _write(msg) {
    if (this._closed) return;
    const frame = this._framing === 'newline'
      ? Buffer.from(JSON.stringify(msg) + '\n', 'utf8')
      : encodeMessage(msg);
    try {
      this._send(frame);
    } catch {
      /* sink closed */
    }
  }

  get closed() {
    return this._closed;
  }

  dispose() {
    if (this._closed) return;
    this._closed = true;
    for (const p of this._pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('connection closed'));
    }
    this._pending.clear();
    this._notificationHandlers.clear();
    this._requestHandlers.clear();
  }
}
