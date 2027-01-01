// Pure-Node.js zero-dependency Meta Muse Web (muse.ai) Hatch protocol engine.
// Transport: HTTPS session/token/wake/One-Tap + RFC 6455 WebSocket over AccountTransport Fail-Closed proxy agent
//            + Noise_XX_25519_AESGCM_SHA256 handshake + Hatch Protobuf framing (/chat/subscribe, /chat/stream,
//              /chat/history, /fs/write, /fs/rename, /fs/read, /session/delete).

import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createSafeDnsLookup } from '../egress/proxy-agent-factory.js';
import { assertSafeOutboundUrl } from '../egress/ssrf-guard.js';
import { parseBase64DataUrl } from './multipart.js';

export const MUSE_AI_ORIGIN = 'https://muse.ai';
export const MUSE_AI_WS_HOST = 'wss://hatch.metaaivm.com/v1/noise';
export const MUSE_AI_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

const WSS_RE = /wss?:\/\/[^\s"'|]+/i;
const MAX_WS_PAYLOAD_BYTES = 16 * 1024 * 1024;
const MAX_NOISE_CHUNK_BYTES = 32 * 1024;
const MAX_IMAGE_DOWNLOAD_BYTES = 25 * 1024 * 1024;
const MAX_VIDEO_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const PENDING_FRAME_TTL_MS = 60_000;
const MAX_PENDING_FRAMES = 256;
const VIDEO_JOB_TTL_MS = 30 * 60_000;
const MAX_VIDEO_JOBS = 64;
const MUSE_AI_VIDEO_ID_RE = /^ma_[a-f0-9]{12,48}$/i;
const EPHEMERAL_AUTH_COOKIES = new Set(['hatch_auth_flow', 'hatch_csrf', 'hatch_oauth_state']);

const webCrypto = globalThis.crypto || crypto.webcrypto;

// ── Byte & Noise Crypto Primitives (Noise_XX_25519_AESGCM_SHA256) ──────────

function concatBytes(...arrays) {
    let total = 0;
    for (const a of arrays) total += a.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const a of arrays) {
        out.set(a, offset);
        offset += a.length;
    }
    return out;
}

function toArrayBuffer(u8) {
    return (u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength)
        ? u8.buffer
        : u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
}

function constantTimeEqual(a, b) {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
}

const X25519_LOW_ORDER_POINTS = [
    new Uint8Array(32),
    new Uint8Array([1, ...new Array(31).fill(0)]),
    new Uint8Array([224, 235, 122, 124, 59, 65, 184, 174, 22, 86, 227, 250, 241, 159, 196, 106, 218, 9, 141, 235, 156, 50, 177, 253, 134, 98, 5, 22, 95, 73, 184, 0]),
    new Uint8Array([95, 156, 149, 188, 163, 80, 140, 36, 177, 208, 177, 85, 156, 131, 239, 91, 4, 68, 92, 196, 88, 28, 142, 134, 216, 34, 78, 221, 208, 159, 17, 87]),
    new Uint8Array([236, ...new Array(30).fill(255), 127]),
    new Uint8Array([237, ...new Array(30).fill(255), 127]),
    new Uint8Array([238, ...new Array(30).fill(255), 127]),
];

async function generateX25519() {
    const pair = await webCrypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits']);
    const rawPub = await webCrypto.subtle.exportKey('raw', pair.publicKey);
    return { privateKey: pair.privateKey, publicKeyBytes: new Uint8Array(rawPub) };
}

async function x25519DH(privateKey, pubBytes) {
    if (pubBytes.length !== 32) throw new Error('x25519: invalid public key length');
    for (const bad of X25519_LOW_ORDER_POINTS) {
        if (constantTimeEqual(pubBytes, bad)) throw new Error('x25519: low-order public key');
    }
    const imported = await webCrypto.subtle.importKey('raw', toArrayBuffer(pubBytes), { name: 'X25519' }, false, []);
    const shared = new Uint8Array(await webCrypto.subtle.deriveBits({ name: 'X25519', public: imported }, privateKey, 256));
    if (constantTimeEqual(shared, new Uint8Array(32))) throw new Error('x25519: all-zeros DH');
    return shared;
}

async function hmacSha256(keyBytes, dataBytes) {
    const key = await webCrypto.subtle.importKey('raw', toArrayBuffer(keyBytes), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return new Uint8Array(await webCrypto.subtle.sign('HMAC', key, toArrayBuffer(dataBytes)));
}

async function hkdf2(ck, ikm) {
    const prk = await hmacSha256(ck, ikm);
    const out1 = await hmacSha256(prk, new Uint8Array([1]));
    const out2 = await hmacSha256(prk, concatBytes(out1, new Uint8Array([2])));
    return [out1, out2];
}

function makeNoiseNonce(n) {
    const buf = new Uint8Array(12);
    const dv = new DataView(buf.buffer);
    dv.setUint32(4, Math.floor(n / 0x100000000), false);
    dv.setUint32(8, n >>> 0, false);
    return buf;
}

export class NoiseCipherState {
    #encKey = null;
    #decKey = null;
    #hasKey = false;
    #nonce = 0;

    async initializeKey(rawKey) {
        const keyBuf = toArrayBuffer(rawKey);
        [this.#encKey, this.#decKey] = await Promise.all([
            webCrypto.subtle.importKey('raw', keyBuf, 'AES-GCM', false, ['encrypt']),
            webCrypto.subtle.importKey('raw', keyBuf, 'AES-GCM', false, ['decrypt']),
        ]);
        rawKey.fill(0);
        this.#hasKey = true;
        this.#nonce = 0;
    }

    async encryptWithAd(ad, plaintext) {
        if (!this.#hasKey) return plaintext;
        const iv = makeNoiseNonce(this.#nonce++);
        const ct = await webCrypto.subtle.encrypt(
            { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(ad), tagLength: 128 },
            this.#encKey,
            toArrayBuffer(plaintext),
        );
        return new Uint8Array(ct);
    }

    async decryptWithAd(ad, ciphertext) {
        if (!this.#hasKey) return ciphertext;
        const iv = makeNoiseNonce(this.#nonce++);
        const pt = await webCrypto.subtle.decrypt(
            { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(ad), tagLength: 128 },
            this.#decKey,
            toArrayBuffer(ciphertext),
        );
        return new Uint8Array(pt);
    }
}

export class NoiseSymmetricState {
    #h = new Uint8Array(32);
    #ck = new Uint8Array(32);
    #cs = new NoiseCipherState();

    async initialize() {
        const proto = new TextEncoder().encode('Noise_XX_25519_AESGCM_SHA256');
        const h = new Uint8Array(32);
        h.set(proto);
        this.#h = h;
        this.#ck = new Uint8Array(h);
        await this.mixHash(new Uint8Array(0));
    }

    async mixHash(data) {
        const digest = await webCrypto.subtle.digest('SHA-256', toArrayBuffer(concatBytes(this.#h, data)));
        this.#h = new Uint8Array(digest);
    }

    async mixKey(ikm) {
        const [newCk, tempK] = await hkdf2(this.#ck, ikm);
        this.#ck = newCk;
        this.#cs = new NoiseCipherState();
        await this.#cs.initializeKey(tempK);
    }

    async encryptAndHash(plaintext) {
        const ct = await this.#cs.encryptWithAd(this.#h, plaintext);
        await this.mixHash(ct);
        return ct;
    }

    async decryptAndHash(ciphertext) {
        const pt = await this.#cs.decryptWithAd(this.#h, ciphertext);
        await this.mixHash(ciphertext);
        return pt;
    }

    async split() {
        const [k1, k2] = await hkdf2(this.#ck, new Uint8Array(0));
        const cs1 = new NoiseCipherState();
        const cs2 = new NoiseCipherState();
        await cs1.initializeKey(k1);
        await cs2.initializeKey(k2);
        return [cs1, cs2];
    }
}

export class NoiseXXInitiator {
    #sym = new NoiseSymmetricState();
    #e = null;
    #re = null;
    #rs = null;
    #s = null;
    #phase = 0;

    async initialize() {
        await this.#sym.initialize();
        this.#phase = 1;
    }

    async writeMessage1(payload = new Uint8Array(0)) {
        if (this.#phase !== 1) throw new Error('Noise XX: invalid phase for msg1');
        this.#e = await generateX25519();
        await this.#sym.mixHash(this.#e.publicKeyBytes);
        const ct = await this.#sym.encryptAndHash(payload);
        this.#phase = 2;
        return concatBytes(this.#e.publicKeyBytes, ct);
    }

    async readMessage2(msg2) {
        if (this.#phase !== 2) throw new Error('Noise XX: invalid phase for msg2');
        if (msg2.length < 96) throw new Error(`Noise XX: msg2 too short (${msg2.length})`);
        this.#re = new Uint8Array(msg2.subarray(0, 32));
        await this.#sym.mixHash(this.#re);
        const ee = await x25519DH(this.#e.privateKey, this.#re);
        await this.#sym.mixKey(ee);
        this.#rs = await this.#sym.decryptAndHash(msg2.subarray(32, 80));
        const es = await x25519DH(this.#e.privateKey, this.#rs);
        await this.#sym.mixKey(es);
        const payload = await this.#sym.decryptAndHash(msg2.subarray(80));
        this.#phase = 3;
        return payload;
    }

    async writeMessage3(payload = new Uint8Array(0)) {
        if (this.#phase !== 3) throw new Error('Noise XX: invalid phase for msg3');
        this.#s = await generateX25519();
        const sEnc = await this.#sym.encryptAndHash(this.#s.publicKeyBytes);
        const se = await x25519DH(this.#s.privateKey, this.#re);
        await this.#sym.mixKey(se);
        const ct = await this.#sym.encryptAndHash(payload);
        this.#phase = 4;
        return concatBytes(sEnc, ct);
    }

    async split() {
        if (this.#phase !== 4) throw new Error('Noise XX: invalid phase for split');
        this.#phase = 5;
        return this.#sym.split();
    }
}

// ── Zero-Dependency Hatch Protobuf Framing ─────────────────────────────────

export function writeVarint(val) {
    const bytes = [];
    let n = BigInt(val);
    if (n < 0n) n = BigInt.asUintN(64, n);
    while (n > 0x7fn) {
        bytes.push(Number((n & 0x7fn) | 0x80n));
        n >>= 7n;
    }
    bytes.push(Number(n & 0x7fn));
    return new Uint8Array(bytes);
}

function writeTag(fieldNum, wireType) {
    return writeVarint((fieldNum << 3) | wireType);
}

export function writeStringField(fieldNum, str) {
    const enc = new TextEncoder().encode(String(str ?? ''));
    return concatBytes(writeTag(fieldNum, 2), writeVarint(enc.length), enc);
}

export function writeBytesField(fieldNum, bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    return concatBytes(writeTag(fieldNum, 2), writeVarint(u8.length), u8);
}

export function writeVarintField(fieldNum, val) {
    return concatBytes(writeTag(fieldNum, 0), writeVarint(val));
}

export function encodeApplicationRequest(verb, reqPath, headers = [], body = new Uint8Array(0), endBody = true) {
    const parts = [
        writeStringField(1, verb),
        writeStringField(2, reqPath),
    ];
    for (const h of headers) {
        parts.push(writeBytesField(3, concatBytes(writeStringField(1, h.key), writeStringField(2, h.value))));
    }
    if (body.length > 0) parts.push(writeBytesField(4, body));
    if (endBody) parts.push(writeVarintField(5, 1));
    return concatBytes(...parts);
}

export function encodeServiceFrame(streamId, appRequest) {
    return concatBytes(writeVarintField(1, streamId), writeBytesField(2, appRequest));
}

export function encodeServiceRequest(serviceType, serviceFrameBytes) {
    return concatBytes(writeVarintField(1, serviceType), writeBytesField(2, serviceFrameBytes));
}

export function encodeNoiseTransportFrame(chunkId, chunkIndex, totalChunks, payload) {
    return concatBytes(
        writeVarintField(1, chunkId),
        writeVarintField(2, chunkIndex),
        writeVarintField(3, totalChunks),
        writeBytesField(4, payload),
    );
}

export function decodeProtoFields(buf) {
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let pos = 0;
    const fields = [];
    while (pos < u8.length) {
        let tag = 0;
        let shift = 0;
        while (pos < u8.length) {
            const b = u8[pos++];
            tag |= (b & 0x7f) << shift;
            shift += 7;
            if (!(b & 0x80)) break;
        }
        const fieldNum = tag >>> 3;
        const wireType = tag & 7;
        if (wireType === 0) {
            let val = 0n;
            let s = 0n;
            while (pos < u8.length) {
                const b = BigInt(u8[pos++]);
                val |= (b & 0x7fn) << s;
                s += 7n;
                if (!(b & 0x80n)) break;
            }
            fields.push({ fieldNum, wireType, value: val });
        } else if (wireType === 2) {
            let len = 0;
            let s = 0;
            while (pos < u8.length) {
                const b = u8[pos++];
                len |= (b & 0x7f) << s;
                s += 7;
                if (!(b & 0x80)) break;
            }
            const data = u8.subarray(pos, pos + len);
            pos += len;
            fields.push({ fieldNum, wireType, value: data });
        } else if (wireType === 1) {
            pos += 8;
        } else if (wireType === 5) {
            pos += 4;
        } else {
            break;
        }
    }
    return fields;
}

export class NoiseFrameDecoder {
    constructor() {
        this.pending = new Map();
    }

    _prune(now) {
        for (const [k, entry] of this.pending) {
            if (now - entry.createdAt > PENDING_FRAME_TTL_MS) this.pending.delete(k);
        }
        while (this.pending.size >= MAX_PENDING_FRAMES) {
            const oldest = this.pending.keys().next().value;
            if (oldest === undefined) break;
            this.pending.delete(oldest);
        }
    }

    decode(chunkId, chunkIndex, totalChunks, payload) {
        if (totalChunks <= 1) return payload;
        if (totalChunks > 256 || chunkIndex < 0 || chunkIndex >= totalChunks) {
            throw new Error(`Invalid Noise chunk metadata (${chunkIndex}/${totalChunks})`);
        }
        const key = String(chunkId);
        if (!this.pending.has(key)) {
            const now = Date.now();
            if (this.pending.size > 0) this._prune(now);
            this.pending.set(key, { chunks: new Map(), total: totalChunks, createdAt: now });
        }
        const entry = this.pending.get(key);
        entry.chunks.set(chunkIndex, payload);
        if (entry.chunks.size < entry.total) return null;
        this.pending.delete(key);
        const ordered = [];
        for (let i = 0; i < entry.total; i++) {
            const part = entry.chunks.get(i);
            if (!part) throw new Error(`Missing Noise chunk ${i}/${entry.total}`);
            ordered.push(part);
        }
        return concatBytes(...ordered);
    }
}

// ── Zero-Dependency RFC 6455 WebSocket Client over Node http(s) + Proxy Agent ──

export class RawWebSocket extends EventEmitter {
    constructor(urlStr, options = {}) {
        super();
        this.url = urlStr;
        this.options = options;
        this.readyState = 0; // 0 CONNECTING, 1 OPEN, 2 CLOSING, 3 CLOSED
        this.socket = null;
        this._req = null;
        this._buf = Buffer.alloc(0);
        this._fragOpcode = 0;
        this._fragChunks = [];
        this._fragSize = 0;
        this._connect();
    }

    _connect() {
        let parsed;
        try {
            parsed = new URL(this.url);
            const httpProto = parsed.protocol === 'wss:' ? 'https:' : parsed.protocol === 'ws:' ? 'http:' : parsed.protocol;
            const checkUrl = new URL(parsed.toString().replace(/^ws(s?):/i, 'http$1:'));
            assertSafeOutboundUrl(checkUrl);
            parsed._httpProto = httpProto;
        } catch (err) {
            queueMicrotask(() => this._fail(err));
            return;
        }
        const isSecure = parsed.protocol === 'wss:' || parsed.protocol === 'https:';
        const mod = isSecure ? https : http;
        const wsKey = crypto.randomBytes(16).toString('base64');
        const expectedAccept = crypto.createHash('sha1').update(wsKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        const reqHeaders = {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Key': wsKey,
            'Sec-WebSocket-Version': '13',
            Origin: MUSE_AI_ORIGIN,
            'User-Agent': MUSE_AI_UA,
            ...(this.options.headers || {}),
        };
        const httpUrl = new URL(parsed.toString().replace(/^ws(s?):/i, 'http$1:'));
        const reqOpts = {
            method: 'GET',
            headers: reqHeaders,
            agent: this.options.agent,
            ...(!this.options.agent && !this.options.isBoundProxy ? { lookup: createSafeDnsLookup() } : {}),
            timeout: this.options.handshakeTimeoutMs || 30_000,
        };
        const req = mod.request(httpUrl, reqOpts);
        this._req = req;
        req.on('upgrade', (res, socket, head) => {
            const accept = String(res.headers['sec-websocket-accept'] || '').trim();
            if (accept && accept !== expectedAccept) {
                socket.destroy();
                this._fail(new Error('WebSocket Sec-WebSocket-Accept mismatch'));
                return;
            }
            this.socket = socket;
            this.readyState = 1;
            try {
                socket.setNoDelay(true);
                socket.setKeepAlive(true, 15_000);
                socket.setTimeout(0);
            } catch {}
            socket.on('data', (chunk) => this._onData(chunk));
            socket.on('error', (err) => this._fail(err));
            socket.on('close', () => {
                if (this.readyState !== 3) {
                    this.readyState = 3;
                    this.emit('close', 1006, '');
                }
            });
            this.emit('open');
            if (head && head.length > 0) this._onData(head);
        });
        req.on('response', (res) => {
            const code = res.statusCode || 0;
            res.resume();
            const err = new Error(`Unexpected server response: ${code}`);
            err.statusCode = code;
            this._fail(err);
        });
        req.on('timeout', () => {
            req.destroy(new Error('WebSocket upgrade timeout'));
        });
        req.on('error', (err) => this._fail(err));
        req.end();
    }

    _fail(err) {
        if (this.readyState === 3) return;
        this.readyState = 3;
        try { this.socket?.destroy(); } catch {}
        try { this._req?.destroy(); } catch {}
        if (this.listenerCount('error') > 0) this.emit('error', err);
    }

    _writeFrame(opcode, payloadBuf, cb) {
        if (this.readyState !== 1 || !this.socket || this.socket.destroyed) {
            const err = new Error('WebSocket is not open');
            if (cb) cb(err);
            return;
        }
        const data = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || []);
        const len = data.length;
        const mask = crypto.randomBytes(4);
        let hdr;
        if (len < 126) {
            hdr = Buffer.alloc(6);
            hdr[0] = 0x80 | (opcode & 0x0f);
            hdr[1] = 0x80 | len;
            mask.copy(hdr, 2);
        } else if (len < 65536) {
            hdr = Buffer.alloc(8);
            hdr[0] = 0x80 | (opcode & 0x0f);
            hdr[1] = 0x80 | 126;
            hdr.writeUInt16BE(len, 2);
            mask.copy(hdr, 4);
        } else {
            hdr = Buffer.alloc(14);
            hdr[0] = 0x80 | (opcode & 0x0f);
            hdr[1] = 0x80 | 127;
            hdr.writeBigUInt64BE(BigInt(len), 2);
            mask.copy(hdr, 10);
        }
        const masked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) masked[i] = data[i] ^ mask[i & 3];
        this.socket.write(Buffer.concat([hdr, masked]), cb);
    }

    send(data, cb) {
        const isText = typeof data === 'string';
        const buf = isText ? Buffer.from(data, 'utf8') : Buffer.from(data);
        this._writeFrame(isText ? 0x1 : 0x2, buf, cb);
    }

    ping() {
        if (this.readyState === 1) this._writeFrame(0x9, Buffer.alloc(0));
    }

    close(code = 1000) {
        if (this.readyState >= 2) return;
        this.readyState = 2;
        const sock = this.socket;
        try {
            const payload = Buffer.alloc(2);
            payload.writeUInt16BE(code, 0);
            if (sock && !sock.destroyed) {
                this._writeFrame(0x8, payload, () => {
                    try { sock.destroy(); } catch {}
                });
            }
        } catch {
            try { sock?.destroy(); } catch {}
        }
        this.readyState = 3;
        try { this._req?.destroy(); } catch {}
    }

    _onData(chunk) {
        this._buf = this._buf.length === 0 ? chunk : Buffer.concat([this._buf, chunk]);
        while (this._buf.length >= 2) {
            const b0 = this._buf[0];
            const b1 = this._buf[1];
            const fin = Boolean(b0 & 0x80);
            const opcode = b0 & 0x0f;
            const masked = Boolean(b1 & 0x80);
            let payloadLen = b1 & 0x7f;
            let offset = 2;
            if (payloadLen === 126) {
                if (this._buf.length < 4) return;
                payloadLen = this._buf.readUInt16BE(2);
                offset = 4;
            } else if (payloadLen === 127) {
                if (this._buf.length < 10) return;
                const big = this._buf.readBigUInt64BE(2);
                if (big > BigInt(MAX_WS_PAYLOAD_BYTES)) {
                    this._fail(new Error('WebSocket frame exceeds max payload limit'));
                    return;
                }
                payloadLen = Number(big);
                offset = 10;
            }
            if (payloadLen > MAX_WS_PAYLOAD_BYTES) {
                this._fail(new Error('WebSocket frame exceeds max payload limit'));
                return;
            }
            const maskLen = masked ? 4 : 0;
            if (this._buf.length < offset + maskLen + payloadLen) return;
            let payload = this._buf.subarray(offset + maskLen, offset + maskLen + payloadLen);
            if (masked) {
                const maskKey = this._buf.subarray(offset, offset + 4);
                const unmasked = Buffer.allocUnsafe(payloadLen);
                for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i] ^ maskKey[i & 3];
                payload = unmasked;
            } else {
                payload = Buffer.from(payload);
            }
            this._buf = this._buf.subarray(offset + maskLen + payloadLen);

            if (opcode === 0x9) {
                if (this.readyState === 1) this._writeFrame(0xa, payload);
                continue;
            }
            if (opcode === 0xa) continue;
            if (opcode === 0x8) {
                const closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
                const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
                this.readyState = 3;
                try { this.socket?.end(); } catch {}
                this.emit('close', closeCode, reason);
                return;
            }
            if (opcode === 0x0) {
                this._fragChunks.push(payload);
                this._fragSize += payload.length;
                if (this._fragSize > MAX_WS_PAYLOAD_BYTES) {
                    this._fail(new Error('WebSocket fragmented message exceeds limit'));
                    return;
                }
                if (fin) {
                    const combined = Buffer.concat(this._fragChunks);
                    this._fragChunks = [];
                    this._fragSize = 0;
                    this._fragOpcode = 0;
                    this.emit('message', combined);
                }
            } else if (opcode === 0x1 || opcode === 0x2) {
                if (fin) {
                    this.emit('message', payload);
                } else {
                    this._fragOpcode = opcode;
                    this._fragChunks = [payload];
                    this._fragSize = payload.length;
                }
            }
        }
    }
}

// ── Credentials & Cookie Parsing / Rotation ────────────────────────────────

function b64UrlDecode(s) {
    try {
        const norm = String(s || '').replace(/-/g, '+').replace(/_/g, '/');
        return Buffer.from(norm, 'base64').toString('utf8');
    } catch {
        return '';
    }
}

export function getMuseAiWssExpiry(wsUrl) {
    if (!wsUrl || typeof wsUrl !== 'string') return null;
    let params;
    try { params = new URL(wsUrl).searchParams; } catch { return null; }
    const notary = params.get('notary_token');
    if (notary) {
        const direct = /timeout:(\d{9,11})/.exec(notary);
        if (direct) return Number(direct[1]) * 1000;
        for (const part of notary.split('.')) {
            if (part.length < 16) continue;
            const m = /timeout:(\d{9,11})/.exec(b64UrlDecode(part));
            if (m) return Number(m[1]) * 1000;
        }
    }
    const auth = params.get('auth_token');
    if (auth) {
        const jwt = auth.replace(/^s\d+:/, '');
        const parts = jwt.split('.');
        if (parts.length >= 2) {
            try {
                const payload = JSON.parse(b64UrlDecode(parts[1]));
                if (payload.exp) return Number(payload.exp) * 1000;
                if (payload.iat) return (Number(payload.iat) + 72000) * 1000;
            } catch {}
        }
    }
    return null;
}

export function parseCookieStringToMap(cookieStr) {
    const jar = new Map();
    for (const part of String(cookieStr || '').split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        if (k && v) jar.set(k, v);
    }
    return jar;
}

export function serializeCookieMap(jar) {
    return Array.from(jar.entries()).filter(([k, v]) => k && v).map(([k, v]) => `${k}=${v}`).join('; ');
}

export function mergeMuseAiSetCookies(cookieStr, setCookieHeaders) {
    const list = Array.isArray(setCookieHeaders) ? setCookieHeaders : (setCookieHeaders ? [setCookieHeaders] : []);
    if (!list.length) return cookieStr;
    const jar = parseCookieStringToMap(cookieStr);
    for (const raw of list) {
        const [kv, ...attrs] = String(raw).split(';');
        const idx = kv.indexOf('=');
        if (idx <= 0) continue;
        const k = kv.slice(0, idx).trim();
        const v = kv.slice(idx + 1).trim();
        const isDelete = !v || attrs.some((a) => /max-age\s*=\s*0\b/i.test(a));
        if (isDelete) continue;
        jar.set(k, v);
    }
    return serializeCookieMap(jar);
}

function buildWssFromGatewayInit(init, wsBase = MUSE_AI_WS_HOST) {
    if (!init || typeof init !== 'object') return null;
    const authToken = String(init.authToken || init.auth_token || '').trim();
    if (!authToken) return null;
    let vmId = String(init.vmName || init.vm_name || init.vmId || init.vm_id || '').trim();
    if (!vmId && typeof init.gatewayUrl === 'string') {
        try { vmId = new URL(init.gatewayUrl).hostname.split('.')[0]; } catch {}
    }
    if (!vmId) return null;
    const notary = String(init.noiseNotaryToken || init.notary_token || '').trim();
    const qs = new URLSearchParams({
        vm_id: vmId,
        auth_token: authToken,
        app_id: 'hatch-web',
        request_id: crypto.randomUUID(),
    });
    if (notary) qs.set('notary_token', notary);
    return { wsUrl: `${wsBase}?${qs.toString()}`, vmId };
}

export function parseMuseAiAuthInput(raw = {}) {
    const src = typeof raw === 'string' ? { sessionJson: raw } : (raw && typeof raw === 'object' ? raw : {});
    let cookieHeader = String(src.cookieHeader || src.cookie || '').trim();
    let hatchSess = String(src.hatchSess || src.hatch_sess || '').trim();
    let wsUrl = String(src.wsUrl || src.wssUrl || src.wss_url || '').trim();
    let vmId = String(src.vmId || src.vm_id || '').trim();
    let oneTap = String(src.oneTap || src['__Host-hatch_one_tap'] || '').trim();
    const baseUrl = String(src.baseUrl || MUSE_AI_ORIGIN).trim().replace(/\/+$/, '');
    const wsEndpointOverride = String(src.wsEndpointOverride || '').trim();

    const blobs = [src.sessionJson, src.session_json, src.token, src.accessToken, cookieHeader, wsUrl]
        .filter((v) => typeof v === 'string' && v.trim());

    for (const rawBlob of blobs) {
        let blob = rawBlob.trim();
        if (!wsUrl) {
            const wm = WSS_RE.exec(blob);
            if (wm) wsUrl = wm[0];
        }
        const stripped = blob.replace(WSS_RE, ' ').trim();
        if (stripped.startsWith('[') || stripped.startsWith('{')) {
            try {
                const parsed = JSON.parse(stripped);
                if (Array.isArray(parsed)) {
                    const pairs = [];
                    for (const c of parsed) {
                        if (!c || typeof c.name !== 'string') continue;
                        const val = String(c.value ?? '').trim();
                        if (!val) continue;
                        pairs.push(`${c.name}=${val}`);
                        if (c.name === 'hatch_sess' && !hatchSess) hatchSess = val;
                        if (c.name === '__Host-hatch_one_tap' && !oneTap) oneTap = val;
                    }
                    if (pairs.length > 0 && !cookieHeader.includes('hatch_sess=')) {
                        cookieHeader = pairs.join('; ');
                    }
                    continue;
                } else if (parsed && typeof parsed === 'object') {
                    if (typeof parsed.cookieHeader === 'string' && parsed.cookieHeader.includes('hatch_sess=')) {
                        cookieHeader = parsed.cookieHeader.trim();
                    } else if (typeof parsed.cookie === 'string' && parsed.cookie.includes('hatch_sess=')) {
                        cookieHeader = parsed.cookie.trim();
                    } else if (parsed.cookies && typeof parsed.cookies === 'object' && !Array.isArray(parsed.cookies)) {
                        const pairs = Object.entries(parsed.cookies).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`);
                        if (pairs.length > 0) cookieHeader = pairs.join('; ');
                    }
                    if (typeof parsed.hatch_sess === 'string' && parsed.hatch_sess.trim()) hatchSess = parsed.hatch_sess.trim();
                    if (typeof parsed.hatchSess === 'string' && parsed.hatchSess.trim()) hatchSess = parsed.hatchSess.trim();
                    if (typeof parsed.wsUrl === 'string' && WSS_RE.test(parsed.wsUrl)) wsUrl = parsed.wsUrl.trim();
                    if (!wsUrl) {
                        const built = buildWssFromGatewayInit(parsed, wsEndpointOverride || MUSE_AI_WS_HOST);
                        if (built) {
                            wsUrl = built.wsUrl;
                            if (!vmId) vmId = built.vmId;
                        }
                    }
                    continue;
                }
            } catch {
                // fall through to plain cookie parsing
            }
        }
        // Extract Cookie header from "Copy as cURL" (-H 'cookie: ...' / -b '...') or multi-line HTTP request headers
        const curlCookieMatch =
            /(?:^|\s)(?:-H|--header)\s+['"]cookie:\s*([^'"]+)['"]/i.exec(stripped)
            || /(?:^|\s)(?:-b|--cookie)\s+['"]([^'"]+)['"]/i.exec(stripped);
        if (curlCookieMatch && curlCookieMatch[1] && curlCookieMatch[1].includes('hatch_sess=')) {
            cookieHeader = curlCookieMatch[1].trim();
            continue;
        }
        const headerCookieLine = stripped.split(/\r?\n/).find((ln) => /^\s*cookie\s*:/i.test(ln) && ln.includes('hatch_sess='));
        if (headerCookieLine) {
            cookieHeader = headerCookieLine.replace(/^\s*cookie\s*:\s*/i, '').replace(/^["']|["']$/g, '').trim();
            continue;
        }
        const cleanedLine = stripped.replace(/^cookie:\s*/i, '').replace(/^["']|["']$/g, '').replace(/[\r\n]+/g, '; ').trim();
        if (cleanedLine.includes('hatch_sess=')) {
            cookieHeader = cleanedLine;
        }
    }

    if (cookieHeader) {
        const jar = parseCookieStringToMap(cookieHeader);
        if (jar.get('hatch_sess')) hatchSess = jar.get('hatch_sess');
        if (jar.get('__Host-hatch_one_tap')) oneTap = jar.get('__Host-hatch_one_tap');
        cookieHeader = serializeCookieMap(jar);
    } else if (hatchSess) {
        cookieHeader = `hatch_sess=${hatchSess}`;
    }

    if (wsUrl && !vmId) {
        try { vmId = new URL(wsUrl).searchParams.get('vm_id') || ''; } catch {}
    }

    const hasCredential = Boolean(hatchSess || wsUrl);
    const cleanedRaw = {};
    if (typeof raw === 'object' && raw) {
        const transientKeys = new Set([
            'sessionJson', 'session_json', 'token', 'accessToken', 'cookie',
            'wssUrl', 'wss_url', 'hatch_sess', 'vm_id', 'oneTap', '__Host-hatch_one_tap',
        ]);
        for (const [k, v] of Object.entries(raw)) {
            if (transientKeys.has(k)) continue;
            if (v !== undefined && v !== null && v !== '') cleanedRaw[k] = v;
        }
    }
    return {
        hasCredential,
        credentials: {
            ...cleanedRaw,
            ...(hatchSess ? { hatchSess } : {}),
            ...(cookieHeader ? { cookieHeader } : {}),
            ...(wsUrl ? { wsUrl } : {}),
            ...(vmId ? { vmId } : {}),
            ...(oneTap ? { hasOneTap: true } : {}),
            baseUrl,
            ...(wsEndpointOverride ? { wsEndpointOverride } : {}),
        },
        hatchSess,
        vmId,
    };
}

// ── Pure-HTTP Session Bootstrap, VM Wake & One-Tap Silent Renewal ──────────

function buildMuseAiWebHeaders(cookieHeader, referer = `${MUSE_AI_ORIGIN}/thread/new`, extra = {}) {
    return {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': MUSE_AI_UA,
        Origin: MUSE_AI_ORIGIN,
        Referer: referer,
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Dest': 'empty',
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        ...extra,
    };
}

export async function renewMuseAiOneTap(transport, account, cookieHeader, baseUrl = MUSE_AI_ORIGIN, signal) {
    const baseJar = parseCookieStringToMap(cookieHeader);
    if (!baseJar.get('__Host-hatch_one_tap')) {
        return { ok: false, reason: 'no_one_tap_cookie' };
    }
    const flowJar = new Map();
    for (const [k, v] of baseJar.entries()) {
        if (k !== 'hatch_sess' && k !== 'hatch_vml' && !EPHEMERAL_AUTH_COOKIES.has(k)) {
            flowJar.set(k, v);
        }
    }
    const postNative = async (endpoint, payload, csrfToken = '') => {
        const res = await transport.requestJson(account, {
            method: 'POST',
            url: `${baseUrl}/api/auth/native/${endpoint}`,
            headers: buildMuseAiWebHeaders(
                serializeCookieMap(flowJar),
                `${MUSE_AI_ORIGIN}/login`,
                csrfToken ? { 'X-Hatch-CSRF-Token': csrfToken } : {},
            ),
            body: payload,
            timeoutMs: 20_000,
            signal,
        });
        const merged = mergeMuseAiSetCookies(serializeCookieMap(flowJar), res.headers?.['set-cookie']);
        flowJar.clear();
        for (const [k, v] of parseCookieStringToMap(merged)) flowJar.set(k, v);
        return res;
    };

    const rRestart = await postNative('restart', {});
    if (rRestart.status !== 200 && rRestart.status !== 201) {
        return { ok: false, reason: `restart_http_${rRestart.status}` };
    }
    const csrf = typeof rRestart.data?.csrf_token === 'string' ? rRestart.data.csrf_token : '';
    if (!csrf) return { ok: false, reason: 'missing_csrf' };

    let savedAccounts = Array.isArray(rRestart.data?.saved_accounts) ? rRestart.data.saved_accounts : null;
    if (!savedAccounts || savedAccounts.length === 0) {
        const rSaved = await postNative('saved-accounts', {}, csrf);
        if (rSaved.status !== 200) return { ok: false, reason: `saved_accounts_http_${rSaved.status}` };
        savedAccounts = Array.isArray(rSaved.data?.saved_accounts) ? rSaved.data.saved_accounts : [];
    }
    const candidate = savedAccounts.find((item) => item && typeof item.saved_account_id === 'string' && item.saved_account_id && item.one_tap_available !== false);
    if (!candidate) return { ok: false, reason: 'one_tap_unavailable' };

    const rLogin = await postNative('one-tap-login', {
        saved_account_id: candidate.saved_account_id,
        security_key_related_origins: false,
    }, csrf);
    if (rLogin.status !== 200 && rLogin.status !== 201 && rLogin.status !== 302 && rLogin.status !== 303) {
        return { ok: false, reason: `login_http_${rLogin.status}` };
    }
    if (!flowJar.get('hatch_sess')) {
        return { ok: false, reason: 'missing_new_hatch_sess' };
    }
    const finalJar = new Map();
    for (const [k, v] of baseJar.entries()) {
        if (!EPHEMERAL_AUTH_COOKIES.has(k)) finalJar.set(k, v);
    }
    for (const [k, v] of flowJar.entries()) {
        if (v && !EPHEMERAL_AUTH_COOKIES.has(k)) finalJar.set(k, v);
    }
    return {
        ok: true,
        cookieHeader: serializeCookieMap(finalJar),
        hatchSess: finalJar.get('hatch_sess'),
        displayLabel: candidate.display_label || '',
    };
}

const WAKEABLE_VM_STATES = new Set([
    'STOPPED', 'SLEEPING', 'SUSPENDED', 'PAUSED', 'HIBERNATED', 'STOPPING', 'STARTING', 'OFF', 'COLD', 'PROVISIONING',
]);

export function formatMuseAiResolutionIssue(session) {
    const issue = session?.vm_resolution_issue;
    if (!issue || typeof issue !== 'object') return { kind: '', text: '' };
    const kind = String(issue.kind || '').trim();
    const text = [issue.title, issue.summary].map((s) => String(s || '').trim()).filter(Boolean).join(' — ');
    return { kind, text };
}

export async function renewMuseAiSessionHttp(transport, account, creds, { wakeVm = true, forceWake = false, signal } = {}) {
    const baseUrl = String(creds?.baseUrl || MUSE_AI_ORIGIN).replace(/\/+$/, '');
    let cookieHeader = String(creds?.cookieHeader || (creds?.hatchSess ? `hatch_sess=${creds.hatchSess}` : '')).trim();
    if (!cookieHeader) {
        throw Object.assign(new Error('Muse.ai 账号缺少 hatch_sess Cookie'), { status: 401, code: 'MUSE_AUTH_EXPIRED' });
    }
    let oneTapRenewed = false;
    const fetchSession = async () => {
        const res = await transport.requestJson(account, {
            method: 'GET',
            url: `${baseUrl}/api/session?vm_state=live`,
            headers: buildMuseAiWebHeaders(cookieHeader),
            timeoutMs: 20_000,
            signal,
        });
        cookieHeader = mergeMuseAiSetCookies(cookieHeader, res.headers?.['set-cookie']);
        return res;
    };

    let res = await fetchSession();
    if (res.status === 401 || res.status === 403) {
        const ot = await renewMuseAiOneTap(transport, account, cookieHeader, baseUrl, signal).catch(() => ({ ok: false }));
        if (ot.ok && ot.cookieHeader) {
            cookieHeader = ot.cookieHeader;
            oneTapRenewed = true;
            res = await fetchSession();
        }
    }
    if (res.status === 401 || res.status === 403) {
        throw Object.assign(new Error(`Muse.ai 会话已失效 (HTTP ${res.status})，请在官网重新登录并更新 hatch_sess Cookie`), {
            status: 401,
            code: 'MUSE_AUTH_EXPIRED',
        });
    }
    if (res.status < 200 || res.status >= 300 || !res.data || typeof res.data !== 'object') {
        throw Object.assign(new Error(`Muse.ai /api/session 返回异常 (HTTP ${res.status})`), { status: res.status || 502 });
    }

    let session = res.data;
    let vmId = String(session.vm_id || session.vm_name || '').trim();
    let vmState = String(session.vm_state || '').toUpperCase();
    let wakeHttp = null;

    const shouldPollAfterWake = WAKEABLE_VM_STATES.has(vmState);
    const shouldWake = Boolean(wakeVm && vmId && vmState !== 'RUNNING' && vmState !== 'DISABLED' && (shouldPollAfterWake || forceWake));
    if (shouldWake) {
        try {
            const wakeRes = await transport.requestJson(account, {
                method: 'POST',
                url: `${baseUrl}/api/hatch/vm/wake`,
                headers: buildMuseAiWebHeaders(cookieHeader),
                body: { vm_id: vmId, retry_count: 0, connect_attempt_id: crypto.randomUUID() },
                timeoutMs: 20_000,
                signal,
            });
            wakeHttp = wakeRes.status;
            cookieHeader = mergeMuseAiSetCookies(cookieHeader, wakeRes.headers?.['set-cookie']);
        } catch {}
        if (shouldPollAfterWake) {
            const wakePollDelayMs = (process.env.NODE_ENV === 'test' || process.env.VITEST) ? 30 : 1500;
            for (let i = 0; i < 4; i++) {
                await new Promise((r) => setTimeout(r, wakePollDelayMs));
                const poll = await fetchSession().catch(() => null);
                if (poll && poll.status === 200 && poll.data) {
                    session = poll.data;
                    vmId = String(session.vm_id || session.vm_name || vmId).trim();
                    vmState = String(session.vm_state || '').toUpperCase();
                    if (vmState === 'RUNNING' && session.status === 'assigned') break;
                }
            }
        }
    }

    const issue = formatMuseAiResolutionIssue(session);
    const jar = parseCookieStringToMap(cookieHeader);
    return {
        ok: session.status === 'assigned',
        session,
        vmId,
        vmName: String(session.vm_name || vmId).trim(),
        vmState,
        endpointUrl: String(session.endpoint_url || (vmId ? `wss://${vmId}.metaaivm.com/` : '')).trim(),
        wakeHttp,
        oneTapRenewed,
        issueKind: issue.kind,
        issueText: issue.text,
        cookieHeader,
        hatchSess: jar.get('hatch_sess') || creds?.hatchSess || '',
    };
}

export async function bootstrapMuseAiWss(transport, account, creds, { forceRefresh = false, forceWake = false, signal } = {}) {
    const baseUrl = String(creds?.baseUrl || MUSE_AI_ORIGIN).replace(/\/+$/, '');
    const wsBase = String(creds?.wsEndpointOverride || MUSE_AI_WS_HOST).trim();

    if (creds?.wsUrl && !forceRefresh) {
        const exp = getMuseAiWssExpiry(creds.wsUrl);
        if (!exp || exp - Date.now() > 5 * 60_000) {
            return { wsUrl: creds.wsUrl, vmId: creds.vmId || '', cookieHeader: creds.cookieHeader || '', updated: false };
        }
        if (!creds.cookieHeader && !creds.hatchSess) {
            throw Object.assign(new Error('Muse.ai 直连 wss:// 令牌已过期，请补充 hatch_sess Cookie 以支持自动续签'), {
                status: 401,
                code: 'MUSE_AUTH_EXPIRED',
            });
        }
    }

    const sessInfo = await renewMuseAiSessionHttp(transport, account, creds, { wakeVm: true, forceWake, signal });
    const session = sessInfo.session || {};
    if (session.status !== 'assigned' || !sessInfo.vmId || !sessInfo.endpointUrl) {
        const isNoAccess = sessInfo.issueKind === 'explicit_unavailable' || session.status === 'unavailable';
        const detail = sessInfo.issueText
            ? `${sessInfo.issueText} (status=${session.status || 'unknown'})`
            : `status=${session.status || 'unknown'}, vm_state=${sessInfo.vmState || 'none'}`;
        throw Object.assign(
            new Error(isNoAccess ? `Muse.ai 账号暂无访问权限：${detail}` : `Muse.ai 云端工作区尚未就绪 (${detail})`),
            { status: isNoAccess ? 403 : 503 },
        );
    }
    const vmType = String(session.vm_type || '').toLowerCase();
    if (vmType.includes('confidential')) {
        throw Object.assign(new Error(`Muse.ai 账号分配了机密计算工作区 (${session.vm_type})，当前纯协议通道仅支持标准 hatch_vm`), {
            status: 422,
        });
    }

    const tokenRes = await transport.requestJson(account, {
        method: 'POST',
        url: `${baseUrl}/api/hatch/token`,
        headers: buildMuseAiWebHeaders(sessInfo.cookieHeader),
        body: {
            vmAddress: sessInfo.endpointUrl,
            ...(sessInfo.vmName ? { vmName: sessInfo.vmName } : {}),
        },
        timeoutMs: 20_000,
        signal,
    });
    const cookieHeader = mergeMuseAiSetCookies(sessInfo.cookieHeader, tokenRes.headers?.['set-cookie']);
    if (tokenRes.status === 401 || tokenRes.status === 403) {
        throw Object.assign(new Error(`Muse.ai /api/hatch/token 鉴权失败 (HTTP ${tokenRes.status})`), {
            status: 401,
            code: 'MUSE_AUTH_EXPIRED',
        });
    }
    const authToken = String(tokenRes.data?.token || '').trim();
    const notary = String(tokenRes.data?.notary_token || '').trim();
    if (tokenRes.status !== 200 || !authToken) {
        throw Object.assign(new Error(`Muse.ai /api/hatch/token 未返回有效令牌 (HTTP ${tokenRes.status})`), {
            status: tokenRes.status || 502,
        });
    }
    if (notary.startsWith('delegation.')) {
        throw Object.assign(new Error('Muse.ai 返回了机密 VM delegation 凭证，当前纯协议通道暂不支持机密 VM 证明'), { status: 422 });
    }

    const qs = new URLSearchParams({
        vm_id: sessInfo.vmId,
        auth_token: authToken,
        app_id: 'hatch-web',
        request_id: crypto.randomUUID(),
    });
    if (notary) qs.set('notary_token', notary);
    const sep = wsBase.includes('?') ? '&' : '?';
    const wsUrl = `${wsBase}${sep}${qs.toString()}`;
    return {
        wsUrl,
        vmId: sessInfo.vmId,
        cookieHeader,
        hatchSess: parseCookieStringToMap(cookieHeader).get('hatch_sess') || sessInfo.hatchSess,
        updated: true,
    };
}

// ── Hatch Noise WebSocket RPC Client ───────────────────────────────────────

function normalizeSandboxPath(rawPath) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
    const p = rawPath.trim();
    if (p.startsWith('sandbox://')) {
        const remote = p.slice('sandbox://'.length).replace(/^\/+/, '');
        if (!remote || remote.startsWith('workspace/user/files/')) return null;
        return { uri: `sandbox://${remote}`, remote };
    }
    const noSlash = p.replace(/^\/+/, '');
    if (noSlash.startsWith('workspace/')) {
        if (noSlash.startsWith('workspace/user/files/')) return null;
        return { uri: `sandbox://${noSlash}`, remote: noSlash };
    }
    return null;
}

export function extractMuseMediaCandidates(value, output = []) {
    if (!value) return output;
    if (Array.isArray(value)) {
        for (const child of value) extractMuseMediaCandidates(child, output);
        return output;
    }
    if (typeof value !== 'object') return output;

    let obj = value;
    if (typeof obj.metadata === 'string' && obj.metadata.trim().startsWith('{')) {
        try {
            const parsed = JSON.parse(obj.metadata);
            if (parsed && typeof parsed === 'object') {
                obj = { ...obj, metadata: parsed };
                extractMuseMediaCandidates(parsed, output);
            }
        } catch {}
    }

    const rawPath = obj.path || obj.uri || obj.image_path || obj.video_path
        || (typeof obj.fallback_text === 'string' ? (/sandbox:\/\/([^\s)'"]+)/.exec(obj.fallback_text)?.[0] || '') : '');
    let norm = normalizeSandboxPath(rawPath);
    if (!norm && obj.metadata && typeof obj.metadata === 'object') {
        norm = normalizeSandboxPath(obj.metadata.path || obj.metadata.uri);
    }
    if (norm && !output.some((item) => item.remote === norm.remote)) {
        const mime = String(obj.mime || obj.mime_type || obj.metadata?.mime_type || '').toLowerCase();
        const ext = path.posix.extname(norm.remote).toLowerCase();
        const kind = mime.startsWith('video/') || ['.mp4', '.webm', '.mov'].includes(ext) ? 'video' : 'image';
        output.push({
            uri: norm.uri,
            remote: norm.remote,
            mime: mime || (kind === 'video' ? 'video/mp4' : 'image/png'),
            kind,
            width: obj.width || obj.metadata?.width || null,
            height: obj.height || obj.metadata?.height || null,
        });
    }
    for (const [k, child] of Object.entries(obj)) {
        if (k === 'request' || k === 'data_base64') continue;
        if (child && typeof child === 'object') extractMuseMediaCandidates(child, output);
    }
    return output;
}

export class MuseAiHatchClient extends EventEmitter {
    constructor({ wsUrl, agent, isBoundProxy = false }) {
        super();
        this.wsUrl = wsUrl;
        this.agent = agent;
        this.isBoundProxy = isBoundProxy;
        this.ws = null;
        this.sendCipher = null;
        this.recvCipher = null;
        this.frameDecoder = new NoiseFrameDecoder();
        this.streamCounter = 1n;
        this.pendingStreams = new Map();
        this.sendQueue = Promise.resolve();
        this.deviceId = `hatch-${crypto.randomBytes(5).toString('hex')}`;
        this._pingTimer = null;
        this._globalBuf = '';
    }

    async connect(timeoutMs = 35_000, { autoSubscribe = false } = {}) {
        const noise = new NoiseXXInitiator();
        await noise.initialize();
        const clientNonce = crypto.randomBytes(32);
        const msg1 = await noise.writeMessage1(concatBytes(new Uint8Array([0x0a, 0x20]), clientNonce));

        await new Promise((resolve, reject) => {
            let handshaking = true;
            let settled = false;
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                this.close();
                reject(new Error('Muse.ai Noise WebSocket 握手超时'));
            }, timeoutMs);
            timer.unref?.();

            const ws = new RawWebSocket(this.wsUrl, {
                agent: this.agent,
                isBoundProxy: this.isBoundProxy,
                handshakeTimeoutMs: timeoutMs,
                headers: {
                    Origin: MUSE_AI_ORIGIN,
                    'User-Agent': MUSE_AI_UA,
                    'Accept-Language': 'en-US,en;q=0.9',
                },
            });
            this.ws = ws;

            let msgQueue = Promise.resolve();
            ws.on('open', () => {
                ws.send(msg1);
            });
            ws.on('message', (data) => {
                msgQueue = msgQueue.then(async () => {
                    const u8 = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
                    if (handshaking) {
                        await noise.readMessage2(u8);
                        const msg3 = await noise.writeMessage3(new Uint8Array(0));
                        ws.send(msg3);
                        const [csSend, csRecv] = await noise.split();
                        this.sendCipher = csSend;
                        this.recvCipher = csRecv;
                        handshaking = false;
                        clearTimeout(timer);
                        this._pingTimer = setInterval(() => {
                            try { if (this.ws?.readyState === 1) this.ws.ping(); } catch {}
                        }, 25_000);
                        this._pingTimer.unref?.();
                        if (!settled) {
                            settled = true;
                            resolve();
                        }
                        return;
                    }
                    const plain = await this.recvCipher.decryptWithAd(new Uint8Array(0), u8);
                    this._handleDecryptedFrame(plain);
                }).catch((err) => {
                    if (!settled) {
                        settled = true;
                        clearTimeout(timer);
                        this.close();
                        reject(err);
                    } else {
                        this._failAll(err);
                    }
                });
            });
            ws.on('error', (err) => {
                if (err?.statusCode === 401 || err?.statusCode === 403) {
                    err.code = 'MUSE_AUTH_EXPIRED';
                    err.status = 401;
                }
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    reject(err);
                } else {
                    this._failAll(err);
                }
            });
            ws.on('close', (code) => {
                clearTimeout(timer);
                if (this._pingTimer) { clearInterval(this._pingTimer); this._pingTimer = null; }
                const err = new Error(`Muse.ai Noise 连接已关闭 (code ${code})`);
                if (!settled) {
                    settled = true;
                    reject(err);
                } else {
                    this._failAll(err);
                }
                this.emit('close', code);
            });
        });

        if (autoSubscribe) {
            await this.subscribe();
        }
    }

    _failAll(err) {
        for (const stream of this.pendingStreams.values()) {
            try { stream.reject(err); } catch {}
        }
        this.pendingStreams.clear();
    }

    _handleDecryptedFrame(plain) {
        const fields = decodeProtoFields(plain);
        const chunkId = fields.find((f) => f.fieldNum === 1)?.value ?? 0n;
        const chunkIndex = Number(fields.find((f) => f.fieldNum === 2)?.value ?? 0);
        const totalChunks = Number(fields.find((f) => f.fieldNum === 3)?.value ?? 1);
        const payload = fields.find((f) => f.fieldNum === 4)?.value;
        if (!payload) return;

        const assembled = this.frameDecoder.decode(chunkId, chunkIndex, totalChunks, payload);
        if (!assembled) return;

        const svcResp = decodeProtoFields(assembled);
        const svcFrameBytes = svcResp.find((f) => f.fieldNum === 1)?.value;
        if (!svcFrameBytes) return;

        const frameFields = decodeProtoFields(svcFrameBytes);
        const streamId = String(frameFields.find((f) => f.fieldNum === 1)?.value ?? '');
        const stream = this.pendingStreams.get(streamId);

        const appRespBytes = frameFields.find((f) => f.fieldNum === 3)?.value;
        if (appRespBytes) {
            const respFields = decodeProtoFields(appRespBytes);
            const status = Number(respFields.find((f) => f.fieldNum === 1)?.value ?? 200);
            const body = respFields.find((f) => f.fieldNum === 3)?.value;
            const endBody = Boolean(respFields.find((f) => f.fieldNum === 4)?.value);
            if (stream) {
                stream.status = status;
                if (stream.resolveOnStatus) stream.resolve({ status });
            }
            if (body && body.length > 0) {
                this._processStreamText(stream, (stream?.decoder || new TextDecoder()).decode(body, { stream: !endBody }));
            }
            if (endBody && stream && !stream.resolveOnStatus) {
                stream.resolve({ status: stream.status ?? 200, body: stream.chunks.join('') });
                this.pendingStreams.delete(streamId);
            }
        }

        const chunkBytes = frameFields.find((f) => f.fieldNum === 4)?.value;
        if (chunkBytes) {
            const bcFields = decodeProtoFields(chunkBytes);
            const data = bcFields.find((f) => f.fieldNum === 1)?.value;
            const endBody = Boolean(bcFields.find((f) => f.fieldNum === 2)?.value);
            if (data && data.length > 0) {
                this._processStreamText(stream, (stream?.decoder || new TextDecoder()).decode(data, { stream: !endBody }));
            }
            if (endBody && stream) {
                if (!stream.resolveOnStatus) {
                    stream.resolve({ status: stream.status ?? 200, body: stream.chunks.join('') });
                    this.pendingStreams.delete(streamId);
                }
            }
        }

        const resetBytes = frameFields.find((f) => f.fieldNum === 5)?.value;
        if (resetBytes && stream) {
            const rFields = decodeProtoFields(resetBytes);
            const reasonBytes = rFields.find((f) => f.fieldNum === 2)?.value;
            const reason = reasonBytes ? new TextDecoder().decode(reasonBytes) : 'stream reset';
            stream.reject(new Error(`Hatch stream reset: ${reason}`));
            this.pendingStreams.delete(streamId);
        }
    }

    _processStreamText(stream, text) {
        if (!text) return;
        if (stream) {
            stream.chunks.push(text);
            stream.buffer += text;
        } else {
            this._globalBuf += text;
        }
        const raw = stream ? stream.buffer : this._globalBuf;
        const lines = raw.split('\n');
        const rem = lines.pop() ?? '';
        if (stream) stream.buffer = rem;
        else this._globalBuf = rem;

        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
                const ev = JSON.parse(trimmed);
                if (ev && typeof ev === 'object') this.emit('event', ev);
            } catch {}
        }
    }

    async subscribe(sessionId = '', { signal } = {}) {
        const sid = String(sessionId || '').trim();
        return this.sendRequest('POST', '/chat/subscribe', {
            ...(sid ? { session_id: sid } : {}),
            after_stream_seq: 0,
            after_chat_event_seq: 0,
            capabilities: ['chat_cancel', 'delta_stream'],
        }, { resolveOnStatus: true, timeoutMs: 25_000, signal });
    }

    sendRequest(method, reqPath, bodyObj = null, { resolveOnStatus = false, serviceType = 0, timeoutMs = 60_000, signal } = {}) {
        signal?.throwIfAborted?.();
        const streamId = this.streamCounter++;
        const streamKey = String(streamId);
        const headers = [
            { key: 'accept', value: 'application/json' },
            { key: 'x-request-id', value: crypto.randomUUID() },
            { key: 'x-app-id', value: 'hatch-web' },
            { key: 'accept-encoding', value: 'identity' },
        ];
        let bodyBytes = new Uint8Array(0);
        if (bodyObj !== null && bodyObj !== undefined) {
            bodyBytes = new TextEncoder().encode(JSON.stringify(bodyObj));
            headers.push({ key: 'content-type', value: 'application/json' });
        }
        const appReq = encodeApplicationRequest(method, reqPath, headers, bodyBytes, true);
        const svcFrame = encodeServiceFrame(streamId, appReq);
        const svcReq = encodeServiceRequest(serviceType, svcFrame);
        const totalChunks = Math.max(1, Math.ceil(svcReq.length / MAX_NOISE_CHUNK_BYTES));

        return new Promise((resolve, reject) => {
            const onAbort = () => {
                const p = this.pendingStreams.get(streamKey);
                this.pendingStreams.delete(streamKey);
                p?.reject(signal.reason || new Error('Muse.ai 请求已取消'));
            };
            const timer = setTimeout(() => {
                const p = this.pendingStreams.get(streamKey);
                this.pendingStreams.delete(streamKey);
                p?.reject(new Error(`Muse.ai RPC 超时 (${method} ${reqPath})`));
            }, timeoutMs);
            timer.unref?.();

            this.pendingStreams.set(streamKey, {
                resolve: (val) => {
                    clearTimeout(timer);
                    signal?.removeEventListener('abort', onAbort);
                    resolve(val);
                },
                reject: (err) => {
                    clearTimeout(timer);
                    signal?.removeEventListener('abort', onAbort);
                    reject(err);
                },
                chunks: [],
                buffer: '',
                status: null,
                resolveOnStatus,
                decoder: new TextDecoder(),
            });
            signal?.addEventListener('abort', onAbort, { once: true });

            const doSend = async () => {
                if (!this.pendingStreams.has(streamKey)) return;
                if (!this.ws || this.ws.readyState !== 1 || !this.sendCipher) {
                    throw new Error('Muse.ai Noise 连接未建立');
                }
                for (let i = 0; i < totalChunks; i++) {
                    const slice = svcReq.subarray(i * MAX_NOISE_CHUNK_BYTES, (i + 1) * MAX_NOISE_CHUNK_BYTES);
                    const frame = encodeNoiseTransportFrame(streamId, i, totalChunks, slice);
                    const encrypted = await this.sendCipher.encryptWithAd(new Uint8Array(0), frame);
                    await new Promise((ok, fail) => this.ws.send(encrypted, (err) => (err ? fail(err) : ok())));
                }
            };
            this.sendQueue = this.sendQueue.then(doSend).catch((err) => {
                const p = this.pendingStreams.get(streamKey);
                this.pendingStreams.delete(streamKey);
                p?.reject(err);
            });
        });
    }

    async readFile(filePath, maxBytes = MAX_IMAGE_DOWNLOAD_BYTES, signal) {
        const cleanPath = String(filePath || '').replace(/^sandbox:\/\//, '');
        if (!cleanPath) throw new Error('Muse.ai 生成资源路径为空');
        let offset = 0;
        const chunkSize = 128 * 1024;
        const chunks = [];
        while (offset <= maxBytes) {
            signal?.throwIfAborted?.();
            const res = await this.sendRequest('POST', '/fs/read', {
                path: cleanPath,
                offset,
                len: Math.min(chunkSize, maxBytes - offset + 1),
            }, { timeoutMs: 60_000, signal });
            if (res.status !== 200) throw new Error(`Muse.ai /fs/read 失败 (HTTP ${res.status})`);
            const parsed = JSON.parse(res.body || '{}');
            const result = parsed.result || parsed;
            const b64 = String(result.data_base64 || '');
            if (b64) {
                const buf = Buffer.from(b64, 'base64');
                if (offset + buf.length > maxBytes) throw new Error(`Muse.ai 媒体体积超过上限 (${maxBytes} bytes)`);
                chunks.push(buf);
                offset += buf.length;
            }
            if (result.eof) break;
            if (!b64 || Number(result.len || 0) === 0) throw new Error('Muse.ai /fs/read 返回空块');
        }
        return Buffer.concat(chunks);
    }

    async uploadFileRef(buffer, mime, filename, signal) {
        const safeName = String(filename || 'reference.bin').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+|[._]+$/g, '') || 'reference.bin';
        const ext = path.posix.extname(safeName) || (mime.includes('png') ? '.png' : mime.includes('mp4') ? '.mp4' : '.jpg');
        const stem = path.posix.basename(safeName, ext) || 'ref';
        const finalPath = `workspace/user/files/${stem}_0_${crypto.randomBytes(4).toString('hex')}${ext}`;
        const staging = `workspace/user/files/.upload-${crypto.randomUUID()}.part`;
        const chunkSize = 256 * 1024;
        try {
            for (let offset = 0; offset < buffer.length; offset += chunkSize) {
                const slice = buffer.subarray(offset, offset + chunkSize);
                const res = await this.sendRequest('POST', '/fs/write', {
                    path: staging,
                    data_base64: slice.toString('base64'),
                    overwrite: offset === 0,
                    append: offset > 0,
                    create_parent: offset === 0,
                }, { timeoutMs: 60_000, signal });
                if (res.status !== 200) throw new Error(`Muse.ai /fs/write 失败 (HTTP ${res.status})`);
            }
            const ren = await this.sendRequest('POST', '/fs/rename', {
                source: staging,
                destination: finalPath,
                create_parent: true,
                overwrite: true,
            }, { timeoutMs: 45_000, signal });
            if (ren.status !== 200) throw new Error(`Muse.ai /fs/rename 失败 (HTTP ${ren.status})`);
            return { type: 'file_ref', mime_type: mime, path: finalPath, filename: safeName };
        } catch (err) {
            await this.sendRequest('POST', '/fs/delete', { path: staging, recursive: false }, { timeoutMs: 15_000 }).catch(() => {});
            throw err;
        }
    }

    async deleteSession(sessionId) {
        if (!sessionId) return;
        await this.sendRequest('POST', '/session/delete', {
            method: '/api/session/delete',
            session_id: sessionId,
        }, { timeoutMs: 15_000 }).catch(() => {});
    }

    close() {
        if (this._pingTimer) { clearInterval(this._pingTimer); this._pingTimer = null; }
        this._failAll(new Error('Muse.ai 客户端已关闭'));
        if (this.ws) {
            try { this.ws.close(); } catch {}
            this.ws = null;
        }
    }
}

// ── Prompt & Reference Helpers ─────────────────────────────────────────────

function formatChatMessagesToMusePrompt(body = {}) {
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    const textBlocks = [];
    const refItems = [];
    for (const m of msgs) {
        if (!m || typeof m !== 'object') continue;
        const role = m.role === 'system' ? '[System]' : m.role === 'assistant' ? '[Assistant]' : '';
        if (typeof m.content === 'string') {
            if (m.content.trim()) textBlocks.push(role ? `${role}\n${m.content.trim()}` : m.content.trim());
        } else if (Array.isArray(m.content)) {
            const parts = [];
            for (const p of m.content) {
                if (p?.type === 'text' && typeof p.text === 'string' && p.text.trim()) {
                    parts.push(p.text.trim());
                } else if (p?.type === 'image_url') {
                    const u = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
                    const parsed = parseBase64DataUrl(u);
                    if (parsed) refItems.push({ mime: parsed.mimeType, base64: parsed.data, filename: 'chat-ref.png' });
                }
            }
            if (parts.length > 0) textBlocks.push(role ? `${role}\n${parts.join('\n')}` : parts.join('\n'));
        }
    }
    return {
        prompt: textBlocks.join('\n\n').trim() || String(body.prompt || 'Hello'),
        refs: refItems,
    };
}

function collectReferenceBuffers(body = {}, multipartParts = []) {
    const refs = [];
    const addRaw = (raw, fallbackMime = 'image/png', filename = 'reference.png') => {
        if (!raw) return;
        if (Buffer.isBuffer(raw)) {
            refs.push({ buffer: raw, mime: fallbackMime, filename });
            return;
        }
        if (typeof raw === 'string') {
            const parsed = parseBase64DataUrl(raw);
            if (parsed) {
                refs.push({ buffer: Buffer.from(parsed.data, 'base64'), mime: parsed.mimeType, filename });
                return;
            }
            if (/^[A-Za-z0-9+/=\s]{64,}$/.test(raw) && !raw.startsWith('http')) {
                refs.push({ buffer: Buffer.from(raw.replace(/\s+/g, ''), 'base64'), mime: fallbackMime, filename });
            }
            return;
        }
        if (typeof raw === 'object') {
            const u = raw.image_url?.url || raw.image_url || raw.url || raw.b64_json || raw.data;
            if (u) addRaw(u, raw.mime_type || raw.mime || fallbackMime, raw.filename || filename);
        }
    };
    if (Array.isArray(multipartParts)) {
        for (const p of multipartParts) {
            const pBuf = Buffer.isBuffer(p?.buffer) ? p.buffer : (Buffer.isBuffer(p?.data) ? p.data : null);
            if (p && (p.isFile || p.filename) && pBuf && pBuf.length > 0) {
                if (['image', 'image[]', 'images', 'input_reference', 'reference_image', 'mask'].includes(p.name)) {
                    refs.push({ buffer: pBuf, mime: p.contentType || 'image/png', filename: p.filename || 'reference.png' });
                }
            }
        }
    }
    if (Array.isArray(body.images)) {
        for (const item of body.images) addRaw(item);
    }
    addRaw(body.image);
    addRaw(body.input_reference);
    addRaw(body.reference_image);
    return refs.slice(0, 6);
}

function sizeToAspectRatio(size, aspectRatio) {
    const ar = String(aspectRatio || '').trim();
    if (ar) return ar;
    const s = String(size || '').trim().toLowerCase();
    if (s === '1792x1024' || s === '1280x720' || s === '1920x1080' || s === '16:9') return '16:9';
    if (s === '1024x1792' || s === '720x1280' || s === '1080x1920' || s === '9:16') return '9:16';
    if (s === '1344x768' || s === '4:3') return '4:3';
    if (s === '768x1344' || s === '3:4') return '3:4';
    if (s === '1536x640' || s === '21:9') return '21:9';
    if (s === '1024x1024' || s === '1:1') return '1:1';
    return '';
}

function detectQuotaOrRefusal(text) {
    const low = String(text || '').toLowerCase();
    if (/video_daily_budget_exhausted|limit for the last 7 days|daily.*limit.*reached|quota.*exhausted|rate limit/i.test(low)) {
        return { status: 429, message: `Muse.ai 媒体额度已达上限: ${String(text).slice(0, 220)}` };
    }
    return null;
}

async function openMuseClientForAccount({ transport, account, creds, onCredentialsUpdated, signal }) {
    const attemptConnect = async (forceRefresh = false, forceWake = false) => {
        const boot = await bootstrapMuseAiWss(transport, account, creds, { forceRefresh, forceWake, signal });
        if (boot.updated && typeof onCredentialsUpdated === 'function') {
            onCredentialsUpdated({
                ...creds,
                wsUrl: boot.wsUrl,
                ...(boot.vmId ? { vmId: boot.vmId } : {}),
                ...(boot.cookieHeader ? { cookieHeader: boot.cookieHeader } : {}),
                ...(boot.hatchSess ? { hatchSess: boot.hatchSess } : {}),
            });
        }
        const wsHttpUrl = boot.wsUrl.replace(/^ws(s?):/i, 'http$1:');
        const { agent, isBound } = transport.resolveAgentForAccount(account, wsHttpUrl);
        const client = new MuseAiHatchClient({ wsUrl: boot.wsUrl, agent, isBoundProxy: isBound });
        await client.connect(35_000, { autoSubscribe: false });
        return { client, boot };
    };
    try {
        return (await attemptConnect(false, false)).client;
    } catch (err) {
        // Self-heal stale cached wss:// or sleeping VM with 1 fresh bootstrap + wake
        const canRetry = Boolean((creds?.cookieHeader || creds?.hatchSess) && err?.status !== 403 && !signal?.aborted);
        if (!canRetry) throw err;
        return (await attemptConnect(true, true)).client;
    }
}

async function prepareItemsWithRefs(client, refs, promptText, signal) {
    const items = [];
    for (let i = 0; i < refs.length; i++) {
        const r = refs[i];
        const buf = r.buffer || Buffer.from(r.base64 || '', 'base64');
        const mime = r.mime || 'image/png';
        const filename = r.filename || `reference-${i + 1}.png`;
        if (buf.length >= 6 * 1024 * 1024 || mime.startsWith('video/')) {
            items.push(await client.uploadFileRef(buf, mime, filename, signal));
        } else {
            items.push({
                type: mime.startsWith('image/') ? 'image' : 'file',
                mime_type: mime,
                data_base64: buf.toString('base64'),
                filename,
            });
        }
    }
    items.push({ type: 'text', text: promptText });
    return items;
}

// ── High-Level Chat Stream (Yields Canonical Events for All 3 Protocols) ───

export async function* executeMuseAiChatCanonical({ transport, account, creds, body, onCredentialsUpdated, signal, timeoutMs = 180_000 }) {
    const { prompt, refs } = formatChatMessagesToMusePrompt(body);
    const client = await openMuseClientForAccount({ transport, account, creds, onCredentialsUpdated, signal });
    const sessionId = crypto.randomUUID();
    let activeSessionId = sessionId;
    const queue = [];
    let wake = null;
    let finished = false;
    let fatalErr = null;
    let emittedLen = 0;
    const notify = () => { if (wake) { const fn = wake; wake = null; fn(); } };

    const matchesSession = (ev) => {
        const p = ev?.payload || {};
        const sid = p.session_id || p.chat_context?.chat_id || p.chat_id || ev?.session_id;
        const dev = p.chat_context?.device_id;
        if (sid) return sid === activeSessionId || sid === sessionId;
        if (dev) return dev === client.deviceId;
        return true;
    };

    const onEvent = (ev) => {
        if (finished || !ev || typeof ev !== 'object') return;
        const name = ev.event || ev.type;
        const p = ev.payload || {};
        if (!matchesSession(ev)) return;
        if (name === 'delta.text_append') {
            const delta = String(p.text || '');
            if (delta) {
                emittedLen += delta.length;
                queue.push({ type: 'text', text: delta });
                notify();
            }
        } else if (name === 'delta.message_done') {
            if (p.status && p.status !== 'completed') {
                fatalErr = new Error(`Muse.ai 回复失败: ${p.status}`);
            } else if (emittedLen === 0 && p.transcript?.messages) {
                const txt = p.transcript.messages
                    .filter((m) => m.role === 'assistant')
                    .flatMap((m) => m.content || [])
                    .filter((c) => c.type === 'text' && c.text)
                    .map((c) => c.text)
                    .join('');
                if (txt) {
                    emittedLen += txt.length;
                    queue.push({ type: 'text', text: txt });
                }
            }
            finished = true;
            notify();
        } else if (name === 'delta.message_removed') {
            fatalErr = new Error('Muse.ai 移除了本次生成回复');
            finished = true;
            notify();
        }
    };
    const onClose = () => {
        if (!finished) {
            if (emittedLen === 0) fatalErr = new Error('Muse.ai Noise 连接在回复前意外断开');
            finished = true;
            notify();
        }
    };
    const onAbort = () => {
        fatalErr = signal.reason || new Error('请求已取消');
        finished = true;
        notify();
    };
    const timer = setTimeout(() => {
        if (!finished) {
            fatalErr = new Error(`Muse.ai 对话超时 (${Math.round(timeoutMs / 1000)}s)`);
            finished = true;
            notify();
        }
    }, timeoutMs);
    timer.unref?.();

    client.on('event', onEvent);
    client.on('close', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
        const items = await prepareItemsWithRefs(client, refs, prompt, signal);
        const sendRes = await client.sendRequest('POST', '/chat/stream', {
            items,
            node_id: client.deviceId,
            session_id: sessionId,
            capabilities: ['chat_cancel', 'delta_stream'],
        }, { resolveOnStatus: false, timeoutMs: 45_000, signal });
        if (sendRes.status && sendRes.status >= 400) {
            throw Object.assign(new Error(`Muse.ai /chat/stream 返回 HTTP ${sendRes.status}`), { status: sendRes.status });
        }
        try {
            const parsedSend = JSON.parse(sendRes.body || '{}');
            if (typeof parsedSend?.session_id === 'string' && parsedSend.session_id.trim()) {
                activeSessionId = parsedSend.session_id.trim();
            }
        } catch {}
        if (!finished) {
            const subRes = await client.subscribe(activeSessionId, { signal });
            if (subRes?.status && subRes.status >= 400) {
                throw Object.assign(new Error(`Muse.ai /chat/subscribe 返回 HTTP ${subRes.status}`), { status: subRes.status });
            }
        }

        while (true) {
            while (queue.length > 0) {
                yield queue.shift();
            }
            if (finished) break;
            await new Promise((r) => { wake = r; });
        }
        if (fatalErr) throw fatalErr;
        yield { type: 'done', finishReason: 'stop' };
    } finally {
        clearTimeout(timer);
        client.off('event', onEvent);
        client.off('close', onClose);
        signal?.removeEventListener('abort', onAbort);
        await client.deleteSession(activeSessionId).catch(() => {});
        client.close();
    }
}

// ── High-Level Media Turn Runner (Images & Videos) ─────────────────────────

async function runMuseAiMediaTurn({ transport, account, creds, expect, prompt, refs, onCredentialsUpdated, onProgress, signal, timeoutMs }) {
    const client = await openMuseClientForAccount({ transport, account, creds, onCredentialsUpdated, signal });
    const sessionId = crypto.randomUUID();
    let activeSessionId = sessionId;
    const candidates = [];
    const textParts = [];
    let settled = false;
    let doneAt = 0;

    return new Promise((resolve, reject) => {
        let timer = null;
        let finishCheckTimer = null;

        const cleanup = async () => {
            if (timer) { clearTimeout(timer); timer = null; }
            if (finishCheckTimer) { clearInterval(finishCheckTimer); finishCheckTimer = null; }
            client.off('event', onEvent);
            client.off('close', onClose);
            signal?.removeEventListener('abort', onAbort);
            await client.deleteSession(activeSessionId).catch(() => {});
            client.close();
        };

        const succeed = async (resource) => {
            if (settled) return;
            settled = true;
            try {
                onProgress?.(85);
                const maxBytes = expect === 'video' ? MAX_VIDEO_DOWNLOAD_BYTES : MAX_IMAGE_DOWNLOAD_BYTES;
                const buffer = await client.readFile(resource.remote, maxBytes, signal);
                onProgress?.(100);
                await cleanup();
                resolve({ buffer, resource, text: textParts.join('') });
            } catch (err) {
                await cleanup();
                reject(err);
            }
        };

        const fail = async (err) => {
            if (settled) return;
            settled = true;
            await cleanup();
            reject(err);
        };

        const tryPickCandidate = () => {
            const matching = candidates.filter((c) => c.kind === expect);
            if (matching.length > 0) {
                void succeed(matching[matching.length - 1]);
                return true;
            }
            return false;
        };

        const matchesSession = (ev) => {
            const p = ev?.payload || {};
            const sid = p.session_id || p.chat_context?.chat_id || p.chat_id || ev?.session_id;
            const dev = p.chat_context?.device_id;
            if (sid) return sid === activeSessionId || sid === sessionId;
            if (dev) return dev === client.deviceId;
            return true;
        };

        const onEvent = (ev) => {
            if (settled || !ev || typeof ev !== 'object' || !matchesSession(ev)) return;
            const name = ev.event || ev.type;
            const p = ev.payload || {};
            if (name === 'delta.text_append') {
                const t = String(p.text || '');
                if (t) textParts.push(t);
                const quotaHit = detectQuotaOrRefusal(textParts.join(''));
                if (quotaHit) {
                    void fail(Object.assign(new Error(quotaHit.message), { status: quotaHit.status }));
                }
            } else if (name === 'agent.status') {
                const code = String(p.activity_code || '').toLowerCase();
                if (code === 'making_something' || code === 'working' || code === 'running') onProgress?.(45);
            } else if (name === 'delta.presentation' || name === 'delta.tool_done' || name === 'delta.placeholder') {
                extractMuseMediaCandidates(p, candidates);
                onProgress?.(70);
                tryPickCandidate();
            } else if (name === 'delta.message_done') {
                extractMuseMediaCandidates(p, candidates);
                if (p.status && p.status !== 'completed') {
                    void fail(Object.assign(new Error(`Muse.ai 生成失败: ${p.status}`), { status: 502 }));
                    return;
                }
                if (!tryPickCandidate()) {
                    doneAt = Date.now();
                }
            } else if (name === 'delta.message_removed') {
                void fail(Object.assign(new Error('Muse.ai 移除了本次媒体生成任务'), { status: 502 }));
            }
        };

        const onClose = () => {
            if (!settled) void fail(Object.assign(new Error('Muse.ai Noise 连接意外断开'), { status: 502 }));
        };
        const onAbort = () => {
            void fail(signal.reason || Object.assign(new Error('Muse.ai 生成已取消'), { status: 499 }));
        };

        client.on('event', onEvent);
        client.on('close', onClose);
        signal?.addEventListener('abort', onAbort, { once: true });

        timer = setTimeout(() => {
            void fail(Object.assign(new Error(`Muse.ai ${expect === 'video' ? '视频' : '图片'}生成超时 (${Math.round(timeoutMs / 1000)}s)`), { status: 504 }));
        }, timeoutMs);
        timer.unref?.();

        finishCheckTimer = setInterval(() => {
            if (settled) return;
            if (doneAt > 0 && Date.now() - doneAt >= 10_000) {
                const fullText = textParts.join('').trim();
                const quotaHit = detectQuotaOrRefusal(fullText);
                if (quotaHit) {
                    void fail(Object.assign(new Error(quotaHit.message), { status: quotaHit.status }));
                } else {
                    const msg = fullText
                        ? `Muse.ai 未产出${expect === 'video' ? '视频' : '图片'}，回复: ${fullText.slice(0, 260)}`
                        : `Muse.ai 会话结束但未返回${expect === 'video' ? '视频' : '图片'}资源`;
                    void fail(Object.assign(new Error(msg), { status: 422 }));
                }
            }
        }, 1_000);
        finishCheckTimer.unref?.();

        (async () => {
            try {
                onProgress?.(15);
                const items = await prepareItemsWithRefs(client, refs, prompt, signal);
                const sendRes = await client.sendRequest('POST', '/chat/stream', {
                    items,
                    node_id: client.deviceId,
                    session_id: sessionId,
                    capabilities: ['chat_cancel', 'delta_stream'],
                }, { resolveOnStatus: false, timeoutMs: 45_000, signal });
                if (sendRes.status && sendRes.status >= 400) {
                    throw Object.assign(new Error(`Muse.ai /chat/stream 返回 HTTP ${sendRes.status}`), { status: sendRes.status });
                }
                try {
                    const parsedSend = JSON.parse(sendRes.body || '{}');
                    if (typeof parsedSend?.session_id === 'string' && parsedSend.session_id.trim()) {
                        activeSessionId = parsedSend.session_id.trim();
                    }
                } catch {}
                if (!settled) {
                    const subRes = await client.subscribe(activeSessionId, { signal });
                    if (subRes?.status && subRes.status >= 400) {
                        throw Object.assign(new Error(`Muse.ai /chat/subscribe 返回 HTTP ${subRes.status}`), { status: subRes.status });
                    }
                }
                onProgress?.(25);
            } catch (err) {
                await fail(err);
            }
        })();
    });
}

// ── Public Image Generation / Editing Entry ────────────────────────────────

export async function executeMuseAiImage({ transport, account, creds, model, body = {}, multipartParts = [], onCredentialsUpdated, signal }) {
    const rawPrompt = String(body.prompt || '').trim();
    if (!rawPrompt) {
        return { status: 400, headers: {}, data: { error: { message: 'prompt 不能为空', type: 'invalid_request_error' } } };
    }
    const refs = collectReferenceBuffers(body, multipartParts);
    const ar = sizeToAspectRatio(body.size, body.aspect_ratio);
    const arHint = ar ? `，严格按 ${ar} 画幅比例` : '';
    const formattedPrompt = refs.length > 0
        ? `请直接根据我附带的参考图生成/编辑一张全新图片（直接出图，不要反问确认${arHint}）：${rawPrompt}`
        : `请直接根据以下描述从零生成一张全新高质量图片（直接出图，不要反问确认${arHint}）：${rawPrompt}`;

    try {
        const res = await runMuseAiMediaTurn({
            transport,
            account,
            creds,
            expect: 'image',
            prompt: formattedPrompt,
            refs,
            onCredentialsUpdated,
            signal,
            timeoutMs: 180_000,
        });
        return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            data: {
                created: Math.floor(Date.now() / 1000),
                data: [{
                    b64_json: res.buffer.toString('base64'),
                    revised_prompt: rawPrompt,
                }],
            },
        };
    } catch (err) {
        const status = Number(err?.status || err?.statusCode) || (err?.code === 'MUSE_AUTH_EXPIRED' ? 401 : 502);
        return {
            status,
            headers: {},
            data: { error: { message: err?.message || 'Muse.ai 生图失败', type: status === 401 ? 'authentication_error' : status === 429 ? 'rate_limit_error' : 'server_error' } },
        };
    }
}

// ── Public Async Video Job Store (/v1/videos + /content) ───────────────────

const museVideoJobs = new Map();
const MUSE_VIDEO_TMP_DIR = path.join(os.tmpdir(), 'cph-muse-ai-videos');

function ensureVideoTmpDir() {
    if (!fs.existsSync(MUSE_VIDEO_TMP_DIR)) {
        fs.mkdirSync(MUSE_VIDEO_TMP_DIR, { recursive: true, mode: 0o700 });
    }
}

function cleanupJobFile(job) {
    if (job?.filePath) {
        try { fs.unlinkSync(job.filePath); } catch {}
        job.filePath = null;
    }
}

function pruneMuseVideoJobs() {
    const now = Date.now();
    for (const [id, job] of museVideoJobs) {
        if (now - job.updatedAt > VIDEO_JOB_TTL_MS && job.status !== 'in_progress') {
            cleanupJobFile(job);
            museVideoJobs.delete(id);
        }
    }
    while (museVideoJobs.size >= MAX_VIDEO_JOBS) {
        const oldestKey = museVideoJobs.keys().next().value;
        if (!oldestKey) break;
        cleanupJobFile(museVideoJobs.get(oldestKey));
        museVideoJobs.delete(oldestKey);
    }
}

export function isMuseAiVideoId(videoId) {
    return MUSE_AI_VIDEO_ID_RE.test(String(videoId || '').trim());
}

export function formatMuseAiVideoJob(job) {
    if (!job) return null;
    const out = {
        id: job.id,
        object: 'video',
        model: job.model,
        status: job.status,
        progress: job.progress,
        seconds: String(job.seconds),
        size: job.size,
        created_at: Math.floor(job.createdAt / 1000),
    };
    if (job.completedAt) out.completed_at = Math.floor(job.completedAt / 1000);
    if (job.error) out.error = { message: job.error, code: job.errorCode || 'generation_failed' };
    return out;
}

export function startMuseAiVideoJob({ transport, account, creds, model = 'muse-ai-video', body = {}, multipartParts = [], onCredentialsUpdated }) {
    pruneMuseVideoJobs();
    const rawPrompt = String(body.prompt || '').trim();
    if (!rawPrompt) {
        const err = new Error('视频生成 prompt 不能为空');
        err.status = 400;
        throw err;
    }
    const seconds = Math.max(4, Math.min(30, parseInt(String(body.seconds ?? body.duration ?? 6), 10) || 6));
    const ar = sizeToAspectRatio(body.size, body.aspect_ratio) || '16:9';
    const size = String(body.size || (ar === '9:16' ? '720x1280' : '1280x720'));
    const refs = collectReferenceBuffers(body, multipartParts);
    const mode = String(body.video_mode || '').trim().toLowerCase();
    const modeHint = mode === 'edit' ? '请编辑参考视频并输出新视频' : mode === 'extend' ? '请续拍延展参考素材生成视频' : '';
    const formattedPrompt = refs.length > 0
        ? `基于我本次附带的参考素材${modeHint ? `（${modeHint}）` : ''}直接生成一段带原生音画同步的动态视频（画幅 ${ar}，时长 ${seconds} 秒，直接出片不要反问确认）：${rawPrompt}`
        : `全新文生视频创作（纯文本直接出片，带原生音画同步，画幅 ${ar}，时长 ${seconds} 秒，不要反问确认）：${rawPrompt}`;

    const id = `ma_${crypto.randomBytes(10).toString('hex')}`;
    const now = Date.now();
    const job = {
        id,
        model,
        accountId: account.id,
        status: 'in_progress',
        progress: 5,
        seconds,
        size,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
        filePath: null,
        mimeType: 'video/mp4',
        error: null,
        errorCode: null,
    };
    museVideoJobs.set(id, job);

    // Run video generation asynchronously so HTTP /v1/videos returns immediately and polling tracks live progress
    void (async () => {
        try {
            const res = await runMuseAiMediaTurn({
                transport,
                account,
                creds,
                expect: 'video',
                prompt: formattedPrompt,
                refs,
                onCredentialsUpdated,
                onProgress: (pct) => {
                    job.progress = Math.max(job.progress, Math.min(95, Number(pct) || job.progress));
                    job.updatedAt = Date.now();
                },
                timeoutMs: 300_000,
            });
            ensureVideoTmpDir();
            const filePath = path.join(MUSE_VIDEO_TMP_DIR, `${id}.mp4`);
            fs.writeFileSync(filePath, res.buffer, { mode: 0o600 });
            job.filePath = filePath;
            job.mimeType = res.resource?.mime || 'video/mp4';
            job.status = 'completed';
            job.progress = 100;
            job.completedAt = Date.now();
            job.updatedAt = job.completedAt;
        } catch (err) {
            job.status = 'failed';
            job.error = err?.message || 'Muse.ai 视频生成失败';
            job.errorCode = err?.code || (err?.status === 429 ? 'rate_limit_exceeded' : 'generation_failed');
            job.updatedAt = Date.now();
        }
    })();

    return formatMuseAiVideoJob(job);
}

export function getMuseAiVideoJob(videoId) {
    pruneMuseVideoJobs();
    const job = museVideoJobs.get(String(videoId || '').trim());
    return job ? formatMuseAiVideoJob(job) : null;
}

export function getMuseAiVideoFile(videoId) {
    pruneMuseVideoJobs();
    const job = museVideoJobs.get(String(videoId || '').trim());
    if (!job) return { status: 404, error: '未找到对应的 Muse.ai 视频任务或文件已过期清理' };
    if (job.status === 'failed') return { status: 502, error: job.error || 'Muse.ai 视频生成失败' };
    if (job.status !== 'completed' || !job.filePath || !fs.existsSync(job.filePath)) {
        return { status: 409, error: 'Muse.ai 视频仍在渲染中，请待 status 变为 completed 后再下载' };
    }
    const stat = fs.statSync(job.filePath);
    return {
        status: 200,
        filePath: job.filePath,
        size: stat.size,
        mimeType: job.mimeType || 'video/mp4',
        id: job.id,
        createStream: () => fs.createReadStream(job.filePath),
    };
}
