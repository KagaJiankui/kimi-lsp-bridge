// Streaming frame decoder for JSON-RPC over stdio (Content-Length framing).
// Pure Node stdlib. Handles partial reads, split headers, and multiple
// messages arriving in a single chunk.
'use strict';

const LF = 0x0a;
const CR = 0x0d;

const STATE_HEADER = 0;
const STATE_BODY = 1;

export class ReadBuffer {
  constructor() {
    this._chunks = [];
    this._length = 0;
    this._state = STATE_HEADER;
    this._contentLength = 0;
    this._header = '';
  }

  append(chunk) {
    if (!chunk || chunk.length === 0) return;
    this._chunks.push(chunk);
    this._length += chunk.length;
  }

  /** Drain as many complete messages as currently available. */
  *readMessages() {
    for (;;) {
      const msg = this._tryReadOne();
      if (msg === null) return;
      yield msg;
    }
  }

  _tryReadOne() {
    if (this._state === STATE_HEADER) {
      const headerEnd = this._findHeaderEnd();
      if (headerEnd === -1) return null;
      // header text (including trailing \r\n\r\n) spans [0, headerEnd)
      this._header += this._consumeText(headerEnd + 4);
      const m = /Content-Length:\s*(\d+)/i.exec(this._header);
      if (!m) {
        // Malformed header: drop it and keep scanning (fail-open per hook
        // philosophy; but for LSP/MCP a bad header is fatal, so throw).
        this._header = '';
        const err = new Error(`JSONRPC: missing Content-Length header`);
        err.code = 'BAD_HEADER';
        throw err;
      }
      this._contentLength = parseInt(m[1], 10);
      if (!Number.isFinite(this._contentLength) || this._contentLength < 0) {
        this._header = '';
        const err = new Error(`JSONRPC: invalid Content-Length`);
        err.code = 'BAD_HEADER';
        throw err;
      }
      this._header = '';
      this._state = STATE_BODY;
    }

    if (this._length < this._contentLength) return null;

    const body = Buffer.from(this._consume(this._contentLength), 'utf8');
    this._state = STATE_HEADER;
    this._contentLength = 0;
    return body;
  }

  _findHeaderEnd() {
    // Search buffered bytes for \r\n\r\n (the header terminator).
    const needle = Buffer.from('\r\n\r\n', 'ascii');
    // Build a contiguous view only over the buffered region.
    const view = this._view();
    return view.indexOf(needle);
  }

  _view() {
    if (this._chunks.length === 0) return Buffer.alloc(0);
    if (this._chunks.length === 1) return this._chunks[0];
    return Buffer.concat(this._chunks);
  }

  _consumeText(n) {
    // Consume exactly n bytes and return as latin1 string (header is ASCII).
    const buf = this._consume(n);
    return buf.toString('latin1');
  }

  _consume(n) {
    if (n === 0) return Buffer.alloc(0);
    let out = [];
    let remaining = n;
    while (remaining > 0) {
      const head = this._chunks[0];
      if (head.length <= remaining) {
        out.push(head);
        this._chunks.shift();
        this._length -= head.length;
        remaining -= head.length;
      } else {
        out.push(head.subarray(0, remaining));
        this._chunks[0] = head.subarray(remaining);
        this._length -= remaining;
        remaining = 0;
      }
    }
    if (out.length === 1) return out[0];
    return Buffer.concat(out, n);
  }
}

/** Encode a JSON-RPC message into a stdio frame. */
export function encodeMessage(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
  return Buffer.concat([header, body]);
}
