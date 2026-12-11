// Pure Node.js RFC 6455 WebSocket client built on top of ZYAPI's AccountTransport
// agent factory so bound socks5h:// / http:// / https:// proxies, Fail-Closed egress,
// and SSRF DNS guards are strictly enforced on WebSocket upgrades.

import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { createSafeDnsLookup } from '../../core/egress/proxy-agent-factory.js';
import { assertSafeOutboundUrl } from '../../core/egress/ssrf-guard.js';

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function buildClientFrame(opcode, payloadBuf) {
    const len = payloadBuf.length;
    const maskKey = crypto.randomBytes(4);
    let header;
    if (len < 126) {
        header = Buffer.allocUnsafe(6);
        header[0] = 0x80 | opcode;
        header[1] = 0x80 | len;
        maskKey.copy(header, 2);
    }
    else if (len <= 0xffff) {
        header = Buffer.allocUnsafe(8);
        header[0] = 0x80 | opcode;
        header[1] = 0x80 | 126;
        header.writeUInt16BE(len, 2);
        maskKey.copy(header, 4);
    }
    else {
        header = Buffer.allocUnsafe(14);
        header[0] = 0x80 | opcode;
        header[1] = 0x80 | 127;
        header.writeBigUInt64BE(BigInt(len), 2);
        maskKey.copy(header, 10);
    }
    const masked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) {
        masked[i] = payloadBuf[i] ^ maskKey[i & 3];
    }
    return Buffer.concat([header, masked]);
}

function toBuffer(data) {
    if (Buffer.isBuffer(data)) return data;
    if (data instanceof Uint8Array) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    if (data instanceof ArrayBuffer) return Buffer.from(data);
    if (typeof data === 'string') return Buffer.from(data, 'utf8');
    return Buffer.alloc(0);
}

export class AccountWebSocket {
    readyState = 0; // 0 CONNECTING, 1 OPEN, 2 CLOSING, 3 CLOSED
    onopen = null;
    onmessage = null;
    onerror = null;
    onclose = null;

    #req = null;
    #socket = null;
    #rxBuf = Buffer.alloc(0);
    #fragOpcode = null;
    #fragChunks = [];
    #closed = false;

    constructor(urlStr, options = {}) {
        const { headers = {}, transport, account, handshakeTimeoutMs = 20_000 } = options;
        let parsed;
        try {
            parsed = new URL(urlStr);
        }
        catch (err) {
            queueMicrotask(() => this.#failConnection(new Error(`invalid WebSocket URL: ${err?.message || urlStr}`), 0));
            return;
        }
        const httpUrlStr = urlStr.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:');
        let httpParsed;
        try {
            httpParsed = new URL(httpUrlStr);
            assertSafeOutboundUrl(httpParsed);
        }
        catch (err) {
            queueMicrotask(() => this.#failConnection(err, 0));
            return;
        }

        let agentInfo;
        try {
            agentInfo = transport
                ? transport.resolveAgentForAccount(account, httpUrlStr)
                : { agent: undefined, isBound: false, proxyLabel: 'direct' };
        }
        catch (err) {
            queueMicrotask(() => this.#failConnection(err, 0));
            return;
        }

        const isTls = parsed.protocol === 'wss:' || parsed.protocol === 'https:';
        const mod = isTls ? https : http;
        const secKey = crypto.randomBytes(16).toString('base64');
        const expectedAccept = crypto.createHash('sha1').update(secKey + WS_MAGIC).digest('base64');

        const reqHeaders = {
            ...headers,
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Key': secKey,
        };
        if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'host')) {
            reqHeaders.Host = httpParsed.host;
        }

        const req = mod.request(httpParsed, {
            method: 'GET',
            headers: reqHeaders,
            agent: agentInfo.agent,
            ...(!agentInfo.agent && !agentInfo.isBound ? { lookup: createSafeDnsLookup() } : {}),
            timeout: handshakeTimeoutMs,
        });
        this.#req = req;

        req.on('upgrade', (res, socket, head) => {
            if (this.#closed) {
                socket.destroy();
                return;
            }
            const accept = String(res.headers['sec-websocket-accept'] || '').trim();
            if (accept && accept !== expectedAccept) {
                socket.destroy();
                this.#failConnection(new Error('WebSocket handshake Sec-WebSocket-Accept mismatch'), 502);
                return;
            }
            try {
                req.setTimeout(0);
                socket.setTimeout(0);
                socket.setNoDelay(true);
                socket.setKeepAlive(true, 15_000);
            }
            catch {
                // ignore
            }
            this.#socket = socket;
            this.readyState = 1;
            if (head && head.length > 0) {
                this.#rxBuf = Buffer.from(head);
            }
            socket.on('data', (chunk) => this.#onData(chunk));
            socket.on('error', (err) => {
                if (this.#closed) return;
                this.onerror?.({ message: err?.message || 'WebSocket socket error', error: err });
            });
            socket.on('close', (hadError) => {
                this.#finishClose(hadError ? 1006 : 1000, '');
            });
            this.onopen?.();
            if (this.#rxBuf.length > 0) {
                this.#drainFrames();
            }
        });

        req.on('response', (res) => {
            const chunks = [];
            let size = 0;
            res.on('data', (c) => {
                if (size < 16384) {
                    chunks.push(c);
                    size += c.length;
                }
            });
            res.on('end', () => {
                const body = Buffer.concat(chunks).toString('utf8').trim();
                const status = res.statusCode || 502;
                const msg = body
                    ? `Unexpected server response: ${status} (${body.slice(0, 240)})`
                    : `Unexpected server response: ${status}`;
                this.#failConnection(new Error(msg), status, res.headers);
            });
        });

        req.on('timeout', () => {
            req.destroy(new Error(`WebSocket handshake timed out (${handshakeTimeoutMs}ms)`));
        });

        req.on('error', (err) => {
            if (this.#closed) return;
            const msg = agentInfo.isBound
                ? `绑定代理 [${agentInfo.proxyLabel}] WebSocket 连接失败（Fail-Closed 已阻断）: ${err?.message || err}`
                : (err?.message || 'WebSocket connection failed');
            this.#failConnection(new Error(msg), 0);
        });

        req.end();
    }

    #failConnection(err, status = 0, headers = {}) {
        if (this.#closed) return;
        this.#closed = true;
        this.readyState = 3;
        this.onerror?.({ message: err?.message || String(err), status, headers, error: err });
    }

    #finishClose(code = 1000, reason = '') {
        if (this.#closed) return;
        this.#closed = true;
        this.readyState = 3;
        this.onclose?.({ code, reason });
    }

    #onData(chunk) {
        if (this.#closed) return;
        this.#rxBuf = this.#rxBuf.length > 0 ? Buffer.concat([this.#rxBuf, chunk]) : chunk;
        this.#drainFrames();
    }

    #drainFrames() {
        while (!this.#closed && this.#rxBuf.length >= 2) {
            const b0 = this.#rxBuf[0];
            const b1 = this.#rxBuf[1];
            const fin = (b0 & 0x80) !== 0;
            const opcode = b0 & 0x0f;
            const masked = (b1 & 0x80) !== 0;
            let len = b1 & 0x7f;
            let offset = 2;

            if (len === 126) {
                if (this.#rxBuf.length < 4) return;
                len = this.#rxBuf.readUInt16BE(2);
                offset = 4;
            }
            else if (len === 127) {
                if (this.#rxBuf.length < 10) return;
                const big = this.#rxBuf.readBigUInt64BE(2);
                if (big > 64n * 1024n * 1024n) {
                    this.close(1009, 'frame too large');
                    return;
                }
                len = Number(big);
                offset = 10;
            }

            const maskLen = masked ? 4 : 0;
            if (this.#rxBuf.length < offset + maskLen + len) return;

            let payload = this.#rxBuf.subarray(offset + maskLen, offset + maskLen + len);
            if (masked) {
                const key = this.#rxBuf.subarray(offset, offset + 4);
                const unmasked = Buffer.allocUnsafe(len);
                for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ key[i & 3];
                payload = unmasked;
            }
            else {
                payload = Buffer.from(payload);
            }

            this.#rxBuf = this.#rxBuf.subarray(offset + maskLen + len);

            if (opcode === 0x8) {
                const closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
                const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
                if (this.readyState === 1 && this.#socket && !this.#socket.destroyed) {
                    try {
                        this.#socket.write(buildClientFrame(0x8, payload.subarray(0, 2)));
                    }
                    catch {
                        // ignore
                    }
                }
                try {
                    this.#socket?.destroy();
                }
                catch {
                    // ignore
                }
                this.#finishClose(closeCode, reason);
                return;
            }
            if (opcode === 0x9) {
                if (this.readyState === 1 && this.#socket && !this.#socket.destroyed) {
                    try {
                        this.#socket.write(buildClientFrame(0xA, payload));
                    }
                    catch {
                        // ignore
                    }
                }
                continue;
            }
            if (opcode === 0xA) {
                continue;
            }

            let effectiveOpcode = opcode;
            let fullPayload = payload;
            if (opcode === 0x0) {
                if (this.#fragOpcode === null) continue;
                this.#fragChunks.push(payload);
                if (!fin) continue;
                effectiveOpcode = this.#fragOpcode;
                fullPayload = Buffer.concat(this.#fragChunks);
                this.#fragOpcode = null;
                this.#fragChunks = [];
            }
            else if (!fin) {
                this.#fragOpcode = opcode;
                this.#fragChunks = [payload];
                continue;
            }

            if (effectiveOpcode === 0x1) {
                this.onmessage?.({ data: fullPayload.toString('utf8') });
            }
            else if (effectiveOpcode === 0x2) {
                this.onmessage?.({ data: new Uint8Array(fullPayload.buffer, fullPayload.byteOffset, fullPayload.byteLength) });
            }
        }
    }

    send(data) {
        if (this.readyState !== 1 || !this.#socket || this.#socket.destroyed) {
            throw new Error('WebSocket is not open');
        }
        const opcode = typeof data === 'string' ? 0x1 : 0x2;
        this.#socket.write(buildClientFrame(opcode, toBuffer(data)));
    }

    ping(data = '') {
        if (this.readyState !== 1 || !this.#socket || this.#socket.destroyed) return;
        try {
            this.#socket.write(buildClientFrame(0x9, toBuffer(data)));
        }
        catch {
            // ignore
        }
    }

    close(code = 1000, reason = '') {
        if (this.#closed) return;
        this.readyState = 2;
        if (this.#req && !this.#socket) {
            try {
                this.#req.destroy();
            }
            catch {
                // ignore
            }
            this.#finishClose(code, reason);
            return;
        }
        if (this.#socket && !this.#socket.destroyed) {
            try {
                const rb = Buffer.from(String(reason || ''), 'utf8').subarray(0, 123);
                const body = Buffer.allocUnsafe(2 + rb.length);
                body.writeUInt16BE(code, 0);
                rb.copy(body, 2);
                this.#socket.write(buildClientFrame(0x8, body));
                this.#socket.end();
            }
            catch {
                // ignore
            }
            const t = setTimeout(() => {
                try {
                    this.#socket?.destroy();
                }
                catch {
                    // ignore
                }
            }, 300);
            t.unref?.();
        }
        this.#finishClose(code, reason);
    }
}
