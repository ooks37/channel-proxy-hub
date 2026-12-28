import crypto from 'node:crypto';

function sanitizeDispositionValue(val) {
    return String(val || '').replace(/[\r\n"\\]+/g, '_');
}

function sanitizeMimeType(val) {
    const clean = String(val || '').replace(/[\r\n]+/g, '').trim();
    return clean || 'application/octet-stream';
}

/**
 * Rebuilds a spec-compliant `multipart/form-data` binary Buffer from parsed multipart parts,
 * allowing specific text fields (e.g. `model`) to be rewritten cleanly without corrupting binary files.
 */
export function buildMultipartFormData(parts, overrides = {}) {
    const boundary = `----cphBoundary${crypto.randomBytes(12).toString('hex')}`;
    const chunks = [];
    const overrideEntries = Object.entries(overrides || {}).filter(([, v]) => v !== undefined);
    const overrideMap = new Map(overrideEntries);
    const seenOverrides = new Set();

    const appendTextPart = (name, value) => {
        const safeName = sanitizeDispositionValue(name);
        const header = `--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"\r\n\r\n`;
        chunks.push(Buffer.from(header, 'utf8'));
        chunks.push(Buffer.from(String(value ?? ''), 'utf8'));
        chunks.push(Buffer.from('\r\n', 'utf8'));
    };

    const appendFilePart = (name, filename, contentType, buffer) => {
        const safeName = sanitizeDispositionValue(name);
        const safeFilename = sanitizeDispositionValue(filename || 'upload.bin');
        const safeMime = sanitizeMimeType(contentType);
        const header =
            `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="${safeName}"; filename="${safeFilename}"\r\n` +
            `Content-Type: ${safeMime}\r\n\r\n`;
        chunks.push(Buffer.from(header, 'utf8'));
        chunks.push(Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer));
        chunks.push(Buffer.from('\r\n', 'utf8'));
    };

    for (const part of Array.isArray(parts) ? parts : []) {
        if (!part || !part.name)
            continue;
        if (!part.isFile && overrideMap.has(part.name)) {
            if (!seenOverrides.has(part.name)) {
                seenOverrides.add(part.name);
                const nextVal = overrideMap.get(part.name);
                if (nextVal !== null && nextVal !== '') {
                    appendTextPart(part.name, nextVal);
                }
            }
            continue;
        }
        if (part.isFile && part.buffer) {
            appendFilePart(part.name, part.filename, part.contentType, part.buffer);
        }
        else {
            appendTextPart(part.name, part.value);
        }
    }

    for (const [k, v] of overrideMap.entries()) {
        if (!seenOverrides.has(k) && v !== null && v !== '') {
            appendTextPart(k, v);
        }
    }

    chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
    return {
        body: Buffer.concat(chunks),
        contentType: `multipart/form-data; boundary=${boundary}`,
    };
}

/**
 * Converts a data URL (`data:image/png;base64,...`) into `{ mimeType, data }`, or null.
 */
export function parseBase64DataUrl(raw) {
    const s = String(raw || '').trim();
    const m = /^data:([^;,]+)(?:;[^,]*?)?;base64,(.+)$/s.exec(s);
    if (!m)
        return null;
    return { mimeType: m[1].trim() || 'image/png', data: m[2].trim() };
}

/**
 * Maps OpenAI image size strings (e.g. `1024x1024`, `1792x1024`, `1024x1536`) to Gemini `aspectRatio`.
 */
export function openAiSizeToGeminiAspectRatio(size) {
    const s = String(size || '').trim().toLowerCase();
    if (!s)
        return undefined;
    if (s === '1024x1024' || s === '512x512' || s === '256x256' || s === '1:1')
        return '1:1';
    if (s === '1792x1024' || s === '1536x1024' || s === '16:9')
        return '16:9';
    if (s === '1024x1792' || s === '1024x1536' || s === '9:16')
        return '9:16';
    if (s === '1344x768' || s === '4:3')
        return '4:3';
    if (s === '768x1344' || s === '3:4')
        return '3:4';
    const m = /^(\d+)x(\d+)$/.exec(s);
    if (m) {
        const w = Number(m[1]);
        const h = Number(m[2]);
        if (w > 0 && h > 0) {
            const ratio = w / h;
            if (Math.abs(ratio - 1) < 0.1)
                return '1:1';
            if (ratio >= 1.55)
                return '16:9';
            if (ratio > 1.15)
                return '4:3';
            if (ratio <= 0.65)
                return '9:16';
            if (ratio < 0.87)
                return '3:4';
        }
    }
    return undefined;
}

/**
 * Translates Google Gemini Imagen (`:predict`) or native multimodal (`:generateContent`)
 * JSON responses into standard OpenAI `/v1/images/generations` & `/v1/images/edits` JSON format.
 */
export function adaptGeminiImageResponseToOpenAi(adapterKind, data) {
    const created = Math.floor(Date.now() / 1000);
    if (!data || typeof data !== 'object') {
        return { created, data: [] };
    }
    if (adapterKind === 'gemini-imagen') {
        const preds = Array.isArray(data.predictions) ? data.predictions : [];
        const out = [];
        for (const p of preds) {
            if (!p || typeof p !== 'object')
                continue;
            const b64 = p.bytesBase64Encoded || p.b64_json || p.image?.bytesBase64Encoded;
            if (typeof b64 === 'string' && b64) {
                out.push({
                    b64_json: b64,
                    ...(typeof p.prompt === 'string' && p.prompt ? { revised_prompt: p.prompt } : {}),
                });
            }
        }
        return { created, data: out };
    }
    // gemini-inline-image (`:generateContent` with `responseModalities: ["TEXT", "IMAGE"]`)
    const cands = Array.isArray(data.candidates) ? data.candidates : [];
    const out = [];
    let revisedPrompt = '';
    for (const cand of cands) {
        const parts = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
        for (const p of parts) {
            if (!p || typeof p !== 'object')
                continue;
            if (typeof p.text === 'string' && p.text.trim() && !p.thought) {
                revisedPrompt = revisedPrompt ? `${revisedPrompt}\n${p.text.trim()}` : p.text.trim();
            }
            const inline = p.inlineData || p.inline_data;
            if (inline && typeof inline.data === 'string' && inline.data) {
                const mime = String(inline.mimeType || inline.mime_type || 'image/png');
                if (mime.startsWith('image/')) {
                    out.push({
                        b64_json: inline.data,
                        ...(revisedPrompt ? { revised_prompt: revisedPrompt } : {}),
                    });
                }
            }
        }
    }
    if (revisedPrompt && out.length > 0) {
        for (const item of out) {
            if (!item.revised_prompt)
                item.revised_prompt = revisedPrompt;
        }
    }
    const um = data.usageMetadata;
    const usage = um && typeof um === 'object'
        ? {
            input_tokens: Number(um.promptTokenCount ?? 0) || 0,
            output_tokens: Number(um.candidatesTokenCount ?? 0) || 0,
            total_tokens: (Number(um.promptTokenCount ?? 0) || 0) + (Number(um.candidatesTokenCount ?? 0) || 0),
        }
        : undefined;
    return {
        created,
        data: out,
        ...(usage && usage.total_tokens > 0 ? { usage } : {}),
    };
}
