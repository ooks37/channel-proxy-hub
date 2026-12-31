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
 * Maps OpenAI image/video size strings (e.g. `1024x1024`, `1792x1024`, `1280x720`, `720x1280`) to Gemini `aspectRatio`.
 */
export function openAiSizeToGeminiAspectRatio(size) {
    const s = String(size || '').trim().toLowerCase();
    if (!s)
        return undefined;
    if (s === '1024x1024' || s === '512x512' || s === '256x256' || s === '1:1')
        return '1:1';
    if (s === '1792x1024' || s === '1536x1024' || s === '1280x720' || s === '1920x1080' || s === '16:9')
        return '16:9';
    if (s === '1024x1792' || s === '1024x1536' || s === '720x1280' || s === '1080x1920' || s === '9:16')
        return '9:16';
    if (s === '1344x768' || s === '4:3')
        return '4:3';
    if (s === '768x1344' || s === '3:4')
        return '3:4';
    if (s === '3:2' || s === '2:3' || s === '4:5' || s === '5:4' || s === '21:9')
        return s;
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
 * Maps explicit OpenAI image resolution/quality hints into Gemini `imageConfig.imageSize` (`1K` | `2K` | `4K`).
 */
export function openAiQualityToGeminiImageSize(quality, explicitSize) {
    const exp = String(explicitSize || '').trim().toUpperCase();
    if (exp === '1K' || exp === '2K' || exp === '4K')
        return exp;
    const q = String(quality || '').trim().toLowerCase();
    if (q === '4k' || q === 'ultra')
        return '4K';
    if (q === '2k' || q === 'hd' || q === 'high')
        return '2K';
    if (q === '1k')
        return '1K';
    return undefined;
}

/**
 * Extracts a media resource / async task identifier from OpenAI & third-party JSON responses.
 */
export function extractMediaResourceId(data) {
    if (!data || typeof data !== 'object')
        return '';
    const candidates = [
        data.id,
        data.video_id,
        data.task_id,
        data.data?.id,
        data.data?.video_id,
        data.data?.task_id,
    ];
    for (const c of candidates) {
        if (typeof c === 'string' && c.trim())
            return c.trim();
        if (typeof c === 'number' && Number.isFinite(c))
            return String(c);
    }
    return '';
}

const VEO_OP_NAME_RE = /^(?:models\/[A-Za-z0-9._-]+\/operations\/[A-Za-z0-9._-]+|operations\/[A-Za-z0-9._-]+)$/;

export function isVeoVideoModel(model) {
    return /^veo(?:[-_.]|\d|$)/i.test(String(model || '').trim().replace(/^models\//i, ''));
}

/**
 * Encodes a Google Gemini Veo LRO operation name (`models/veo-.../operations/...`)
 * into a single URL-safe OpenAI video ID (`veo_<base64url>`).
 */
export function encodeVeoVideoId(operationName) {
    const op = String(operationName || '').trim().replace(/^\/+/, '');
    if (!op || !VEO_OP_NAME_RE.test(op))
        return '';
    return `veo_${Buffer.from(op, 'utf8').toString('base64url')}`;
}

/**
 * Decodes a `veo_<base64url>` ID back into a validated Gemini LRO operation path, or null.
 */
export function decodeVeoVideoId(videoId) {
    const raw = String(videoId || '').trim();
    if (!raw.startsWith('veo_') || raw.length < 8 || raw.length > 512)
        return null;
    try {
        const op = Buffer.from(raw.slice(4), 'base64url').toString('utf8').trim();
        if (!VEO_OP_NAME_RE.test(op) || op.includes('..'))
            return null;
        return op;
    }
    catch {
        return null;
    }
}

/**
 * Builds a Google Gemini Veo `:predictLongRunning` JSON request body from an OpenAI `/v1/videos`
 * (or `/v1/videos/generations`) JSON or multipart request.
 */
export function buildGeminiVeoRequest(body, multipartParts) {
    const src = body && typeof body === 'object' ? body : {};
    const prompt = String(src.prompt || '').trim();
    const instance = { prompt };

    // Optional reference image for Image-to-Video (I2V): prefer multipart binary part, fallback to data URL
    const mpFiles = Array.isArray(multipartParts)
        ? multipartParts.filter((p) => p && p.isFile && p.buffer && (p.name === 'input_reference' || p.name === 'image' || p.name === 'image[]'))
        : [];
    if (mpFiles.length > 0) {
        const f = mpFiles[0];
        instance.image = {
            bytesBase64Encoded: f.buffer.toString('base64'),
            mimeType: f.contentType || 'image/png',
        };
    }
    else {
        const rawRef = src.input_reference || (Array.isArray(src.image) ? src.image[0] : src.image);
        const parsed = parseBase64DataUrl(rawRef);
        if (parsed) {
            instance.image = {
                bytesBase64Encoded: parsed.data,
                mimeType: parsed.mimeType,
            };
        }
    }

    const parameters = {};
    const rawRatio = openAiSizeToGeminiAspectRatio(src.size || src.aspect_ratio);
    if (rawRatio) {
        // Veo supports 16:9 / 9:16 natively; map landscape/portrait variants cleanly
        parameters.aspectRatio = rawRatio === '9:16' || rawRatio === '3:4' || rawRatio === '2:3' || rawRatio === '4:5'
            ? '9:16'
            : '16:9';
    }
    const rawDuration = Number(src.seconds ?? src.duration ?? src.durationSeconds ?? 0);
    if (Number.isFinite(rawDuration) && rawDuration > 0) {
        parameters.durationSeconds = Math.max(4, Math.min(8, Math.round(rawDuration)));
    }
    const rawRes = String(src.resolution || '').trim().toLowerCase();
    const rawSize = String(src.size || '').trim().toLowerCase();
    if (rawRes === '720p' || rawRes === '1080p') {
        parameters.resolution = rawRes;
    }
    else if (rawSize === '1920x1080' || rawSize === '1080x1920') {
        parameters.resolution = '1080p';
    }
    else if (rawSize === '1280x720' || rawSize === '720x1280') {
        parameters.resolution = '720p';
    }
    const sampleCount = Number(src.n ?? src.sampleCount ?? 0);
    if (Number.isFinite(sampleCount) && sampleCount >= 1) {
        parameters.sampleCount = Math.max(1, Math.min(4, Math.round(sampleCount)));
    }
    if (typeof src.negative_prompt === 'string' && src.negative_prompt.trim()) {
        parameters.negativePrompt = src.negative_prompt.trim();
    }
    if (typeof src.person_generation === 'string' && src.person_generation.trim()) {
        parameters.personGeneration = src.person_generation.trim();
    }
    return {
        instances: [instance],
        ...(Object.keys(parameters).length > 0 ? { parameters } : {}),
    };
}

/**
 * Extracts the upstream downloadable video URI (or inline base64 payload) from a completed Gemini Veo LRO response.
 */
export function extractGeminiVeoVideoAsset(opData) {
    const resp = opData?.response;
    if (!resp || typeof resp !== 'object')
        return null;
    const samples = Array.isArray(resp.generateVideoResponse?.generatedSamples)
        ? resp.generateVideoResponse.generatedSamples
        : [];
    for (const s of samples) {
        const vid = s?.video;
        if (!vid || typeof vid !== 'object')
            continue;
        if (typeof vid.uri === 'string' && vid.uri.trim()) {
            return { uri: vid.uri.trim(), mimeType: String(vid.mimeType || 'video/mp4') };
        }
        if (typeof vid.bytesBase64Encoded === 'string' && vid.bytesBase64Encoded.trim()) {
            return { b64: vid.bytesBase64Encoded.trim(), mimeType: String(vid.mimeType || 'video/mp4') };
        }
    }
    const altList = Array.isArray(resp.videos) ? resp.videos : (Array.isArray(resp.predictions) ? resp.predictions : []);
    for (const v of altList) {
        if (!v || typeof v !== 'object')
            continue;
        const uri = v.gcsUri || v.uri || v.video?.uri;
        if (typeof uri === 'string' && uri.trim()) {
            return { uri: uri.trim(), mimeType: String(v.mimeType || v.video?.mimeType || 'video/mp4') };
        }
        const b64 = v.bytesBase64Encoded || v.video?.bytesBase64Encoded;
        if (typeof b64 === 'string' && b64.trim()) {
            return { b64: b64.trim(), mimeType: String(v.mimeType || v.video?.mimeType || 'video/mp4') };
        }
    }
    return null;
}

/**
 * Translates a Google Gemini Veo LRO JSON object (`operations/*`) into a standard OpenAI Video object.
 */
export function adaptGeminiVeoOperationToOpenAi(opData, meta = {}) {
    const nowSec = Math.floor(Date.now() / 1000);
    const opName = String(opData?.name || meta.operationName || '').trim();
    const id = String(meta.videoId || (opName ? encodeVeoVideoId(opName) : '')).trim();
    const modelFromOp = /^models\/([^/]+)\/operations\//i.exec(opName)?.[1] || '';
    const model = String(meta.model || modelFromOp || 'veo').trim();
    const base = {
        id,
        object: 'video',
        model,
        created_at: Number(meta.createdAt) || nowSec,
        ...(meta.seconds ? { seconds: String(meta.seconds) } : {}),
        ...(meta.size ? { size: String(meta.size) } : {}),
    };
    if (opData?.error && typeof opData.error === 'object') {
        return {
            ...base,
            status: 'failed',
            progress: 0,
            error: {
                code: String(opData.error.code ?? 'veo_error'),
                message: String(opData.error.message || 'Veo 视频生成失败'),
            },
        };
    }
    if (opData?.done === true) {
        const asset = extractGeminiVeoVideoAsset(opData);
        const filteredReasons = opData?.response?.generateVideoResponse?.raiMediaFilteredReasons;
        if (!asset && Array.isArray(filteredReasons) && filteredReasons.length > 0) {
            return {
                ...base,
                status: 'failed',
                progress: 100,
                error: {
                    code: 'content_policy_violation',
                    message: String(filteredReasons.join('; ')),
                },
            };
        }
        return {
            ...base,
            status: 'completed',
            progress: 100,
            completed_at: nowSec,
            ...(asset?.b64 ? { b64_json: asset.b64 } : {}),
        };
    }
    const rawProg = Number(opData?.metadata?.progressPercent ?? opData?.metadata?.progress ?? (meta.isCreate ? 0 : 50));
    const progress = Number.isFinite(rawProg) ? Math.max(0, Math.min(99, Math.round(rawProg))) : (meta.isCreate ? 0 : 50);
    return {
        ...base,
        status: meta.isCreate ? 'queued' : 'in_progress',
        progress,
    };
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
