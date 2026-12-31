import crypto from 'node:crypto';
import { readAllBuffer } from '../egress/account-transport.js';
import { UncertainImageChargeError } from './modelscope-images.js';

export const JIMENG_ORIGIN = 'https://jimeng.jianying.com';
export const JIMENG_APP_ID = '513695';
export const JIMENG_APP_VER = '5.8.0';
export const JIMENG_PF = '7';
export const JIMENG_DA_VERSION = '3.2.8';
export const JIMENG_SIGN_PREFIX = '9e2c';
export const JIMENG_SIGN_SUFFIX = '11ac';
export const JIMENG_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

export const JIMENG_IMAGE_MODEL_MAP = {
    'jimeng-4.0': 'high_aes_general_v40',
    'seedream-4.0': 'high_aes_general_v40',
    'jimeng-3.1': 'high_aes_general_v30l_art_fangzhou:general_v3.0_18b',
    'seedream-3.1': 'high_aes_general_v30l_art_fangzhou:general_v3.0_18b',
    'jimeng-3.0': 'high_aes_general_v30l:general_v3.0_18b',
    'seedream-3.0': 'high_aes_general_v30l:general_v3.0_18b',
    'jimeng-2.1': 'high_aes_general_v21_L:general_v2.1',
};

export const JIMENG_VIDEO_MODEL_MAP = {
    'jimeng-video-3.0': { modelReqKey: 'dreamina_ic_generate_video_model_vgfm_3.0', benefitType: 'dreamina_video_generation_30' },
    'seedance-1.0': { modelReqKey: 'dreamina_ic_generate_video_model_vgfm_3.0', benefitType: 'dreamina_video_generation_30' },
    'jimeng-video-3.0-pro': { modelReqKey: 'dreamina_ic_generate_video_model_vgfm_3.0_pro', benefitType: 'dreamina_video_generation_30_pro' },
    'seedance-1.0-pro': { modelReqKey: 'dreamina_ic_generate_video_model_vgfm_3.0_pro', benefitType: 'dreamina_video_generation_30_pro' },
    'jimeng-video-2.0-pro': { modelReqKey: 'dreamina_ic_generate_video_model_vgfm_lite', benefitType: 'basic_video_operation_vgfm_v_two' },
};

const MAX_B64_IMAGE_BYTES = 25 * 1024 * 1024;
const JIMENG_HISTORY_ID_RE = /^[A-Za-z0-9_-]{4,128}$/;

export function encodeJimengVideoId(historyId) {
    const id = String(historyId || '').trim();
    if (!JIMENG_HISTORY_ID_RE.test(id))
        return '';
    return id.startsWith('jm_') ? id : `jm_${id}`;
}

export function decodeJimengVideoId(videoId) {
    const raw = String(videoId || '').trim();
    if (!raw.startsWith('jm_'))
        return null;
    const inner = raw.slice(3).trim();
    if (!JIMENG_HISTORY_ID_RE.test(inner))
        return null;
    return inner;
}

export function parseJimengSessionInput(input = {}) {
    const raw = typeof input === 'string'
        ? input.trim()
        : String(input.sessionid || input.sessionId || input.cookieHeader || input.accessToken || input.sessionJson || '').trim();
    let sessionid = '';
    let cookieHeader = '';
    let uid = String(input.uid || input.userId || '').trim();
    if (raw.startsWith('[') || raw.startsWith('{')) {
        try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
                const pairs = [];
                for (const c of parsed) {
                    if (!c || typeof c.name !== 'string')
                        continue;
                    const val = String(c.value ?? '').trim();
                    if (!val)
                        continue;
                    pairs.push(`${c.name}=${val}`);
                    if ((c.name === 'sessionid' || c.name === 'sessionid_ss') && !sessionid)
                        sessionid = val;
                    if (c.name === 'uid_tt' && !uid)
                        uid = val;
                }
                cookieHeader = pairs.join('; ');
            }
            else if (parsed && typeof parsed === 'object') {
                sessionid = String(parsed.sessionid || parsed.sessionId || parsed.sessionid_ss || '').trim();
                cookieHeader = String(parsed.cookieHeader || parsed.cookie || '').trim();
                if (!uid && (parsed.uid || parsed.userId))
                    uid = String(parsed.uid || parsed.userId).trim();
            }
        }
        catch {
            // fall through to plain text parsing
        }
    }
    if (!sessionid && raw) {
        const m = /(?:^|;\s*)(?:sessionid|sessionid_ss)=([^;\s]+)/i.exec(raw);
        if (m) {
            sessionid = m[1].trim();
            cookieHeader = raw;
        }
        else if (!raw.includes('=') && /^[A-Za-z0-9._-]{12,180}$/.test(raw)) {
            sessionid = raw;
            cookieHeader = `sessionid=${sessionid}; sessionid_ss=${sessionid}`;
        }
    }
    if (sessionid && !cookieHeader) {
        cookieHeader = `sessionid=${sessionid}; sessionid_ss=${sessionid}`;
    }
    const baseUrl = String((typeof input === 'object' && input?.baseUrl) || JIMENG_ORIGIN).trim().replace(/\/+$/, '');
    return {
        hasCredential: Boolean(sessionid),
        credentials: {
            ...(typeof input === 'object' && input ? input : {}),
            sessionid,
            cookieHeader,
            ...(uid ? { uid } : {}),
            baseUrl,
        },
    };
}

export function signJimengRequest(uriPath, deviceTimeSec) {
    const cleanPath = String(uriPath || '').split('?')[0];
    const last7 = cleanPath.slice(-7);
    const plain = `${JIMENG_SIGN_PREFIX}|${last7}|${JIMENG_PF}|${JIMENG_APP_VER}|${deviceTimeSec}||${JIMENG_SIGN_SUFFIX}`;
    return crypto.createHash('md5').update(plain, 'utf8').digest('hex');
}

export function buildJimengHeaders(creds, uriPath) {
    const deviceTime = Math.floor(Date.now() / 1000);
    const sign = signJimengRequest(uriPath, deviceTime);
    const cookie = creds?.cookieHeader || (creds?.sessionid ? `sessionid=${creds.sessionid}; sessionid_ss=${creds.sessionid}` : '');
    return {
        Accept: 'application/json, text/plain, */*',
        'Content-Type': 'application/json',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        Appid: JIMENG_APP_ID,
        Appvr: JIMENG_APP_VER,
        Pf: JIMENG_PF,
        'Device-Time': String(deviceTime),
        Sign: sign,
        'Sign-Ver': '1',
        Origin: JIMENG_ORIGIN,
        Referer: `${JIMENG_ORIGIN}/ai-tool/image/generate`,
        'User-Agent': JIMENG_UA,
        ...(cookie ? { Cookie: cookie } : {}),
    };
}

export function buildJimengUrl(creds, uriPath) {
    const base = String(creds?.baseUrl || JIMENG_ORIGIN).trim().replace(/\/+$/, '');
    const qs = new URLSearchParams({
        aid: JIMENG_APP_ID,
        da_version: JIMENG_DA_VERSION,
        aigc_features: 'app_lip_sync',
    }).toString();
    return `${base}${uriPath}?${qs}`;
}

export function parseSizeToJimengImageDims(size) {
    const s = String(size || '').trim().toLowerCase();
    if (s === '1792x1024' || s === '1280x720' || s === '1920x1080' || s === '16:9')
        return { width: 1664, height: 936, imageRatio: 3 };
    if (s === '1024x1792' || s === '720x1280' || s === '1080x1920' || s === '9:16')
        return { width: 936, height: 1664, imageRatio: 5 };
    if (s === '1536x1024' || s === '3:2')
        return { width: 1472, height: 980, imageRatio: 2 };
    if (s === '1024x1536' || s === '2:3')
        return { width: 980, height: 1472, imageRatio: 6 };
    if (s === '1344x768' || s === '4:3')
        return { width: 1472, height: 1104, imageRatio: 4 };
    if (s === '768x1344' || s === '3:4')
        return { width: 1104, height: 1472, imageRatio: 2 };
    const m = /^(\d+)x(\d+)$/.exec(s);
    if (m) {
        const w = Math.max(512, Math.min(2048, Number(m[1])));
        const h = Math.max(512, Math.min(2048, Number(m[2])));
        const r = w / h;
        return { width: w, height: h, imageRatio: Math.abs(r - 1) < 0.1 ? 1 : (r > 1.45 ? 3 : r > 1.1 ? 4 : r < 0.7 ? 5 : 2) };
    }
    return { width: 1328, height: 1328, imageRatio: 1 };
}

export function buildJimengImagePayload(modelId, body = {}) {
    const cleanModel = String(modelId || 'jimeng-4.0').replace(/^jimeng\//i, '').trim().toLowerCase();
    const modelReqKey = JIMENG_IMAGE_MODEL_MAP[cleanModel] || JIMENG_IMAGE_MODEL_MAP['jimeng-4.0'];
    const prompt = String(body.prompt || '').trim();
    const negPrompt = String(body.negative_prompt || '').trim();
    const { width, height, imageRatio } = parseSizeToJimengImageDims(body.size || body.aspect_ratio);
    const submitId = crypto.randomUUID();
    const compId = crypto.randomUUID();
    const draftId = crypto.randomUUID();
    const seed = Number.isFinite(Number(body.seed)) ? Number(body.seed) : Math.floor(Math.random() * 2147483647);

    const draftContent = {
        type: 'draft',
        id: draftId,
        min_version: '3.0.2',
        min_features: [],
        is_from_tsn: true,
        version: JIMENG_DA_VERSION,
        main_component_id: compId,
        component_list: [
            {
                type: 'image_base_component',
                id: compId,
                min_version: '3.0.2',
                generate_type: 'generate',
                aigc_mode: 'workbench',
                abilities: {
                    type: '',
                    id: crypto.randomUUID(),
                    generate: {
                        type: '',
                        id: crypto.randomUUID(),
                        core_param: {
                            type: '',
                            id: crypto.randomUUID(),
                            model: modelReqKey,
                            prompt,
                            negative_prompt: negPrompt,
                            seed,
                            sample_strength: 0.5,
                            image_ratio: imageRatio,
                            large_image_info: {
                                type: '',
                                id: crypto.randomUUID(),
                                height,
                                width,
                                resolution_type: '2k',
                            },
                        },
                        history_option: { type: '', id: crypto.randomUUID() },
                    },
                },
            },
        ],
    };

    return {
        extend: {
            root_model: modelReqKey,
            template_id: '',
        },
        submit_id: submitId,
        metrics_extra: JSON.stringify({
            promptSource: 'custom',
            generateCount: 1,
            enterFrom: 'click',
            generateId: submitId,
            isRegenerate: false,
        }),
        draft_content: JSON.stringify(draftContent),
        http_common_info: { aid: Number(JIMENG_APP_ID) },
    };
}

export function buildJimengVideoPayload(modelId, body = {}) {
    const cleanModel = String(modelId || 'jimeng-video-3.0').replace(/^jimeng\//i, '').trim().toLowerCase();
    const spec = JIMENG_VIDEO_MODEL_MAP[cleanModel] || JIMENG_VIDEO_MODEL_MAP['jimeng-video-3.0'];
    const prompt = String(body.prompt || '').trim();
    const rawSize = String(body.size || body.aspect_ratio || '1280x720').toLowerCase();
    const isPortrait = rawSize === '720x1280' || rawSize === '1080x1920' || rawSize === '9:16';
    const durationSec = Math.max(5, Math.min(10, Math.round(Number(body.seconds ?? body.duration ?? 5) || 5)));
    const submitId = crypto.randomUUID();
    const compId = crypto.randomUUID();
    const draftId = crypto.randomUUID();
    const seed = Number.isFinite(Number(body.seed)) ? Number(body.seed) : Math.floor(Math.random() * 2147483647);

    const draftContent = {
        type: 'draft',
        id: draftId,
        min_version: '3.0.5',
        min_features: [],
        is_from_tsn: true,
        version: JIMENG_DA_VERSION,
        main_component_id: compId,
        component_list: [
            {
                type: 'video_base_component',
                id: compId,
                min_version: '1.0.0',
                aigc_mode: 'workbench',
                abilities: {
                    type: '',
                    id: crypto.randomUUID(),
                    gen_video: {
                        type: '',
                        id: crypto.randomUUID(),
                        text_to_video_params: {
                            type: '',
                            id: crypto.randomUUID(),
                            video_gen_inputs: [
                                {
                                    type: '',
                                    id: crypto.randomUUID(),
                                    min_version: '3.0.5',
                                    prompt,
                                    video_mode: 2,
                                    fps: 24,
                                    duration_ms: durationSec * 1000,
                                    resolution: rawSize.includes('1080') ? '1080p' : '720p',
                                    video_aspect_ratio: isPortrait ? '9:16' : '16:9',
                                },
                            ],
                            video_aspect_ratio: isPortrait ? '9:16' : '16:9',
                            seed,
                            model_req_key: spec.modelReqKey,
                        },
                    },
                },
            },
        ],
    };

    return {
        extend: {
            root_model: spec.modelReqKey,
            m_video_commerce_info: {
                benefit_type: spec.benefitType,
                resource_id: 'generate_video',
                resource_id_type: 'str',
                resource_sub_type: 'aigc',
            },
        },
        submit_id: submitId,
        metrics_extra: JSON.stringify({
            isDefaultSeed: 1,
            functionMode: 'text_to_video',
            sceneOptions: JSON.stringify([{
                type: 'video',
                scene: 'BasicVideoGenerateButton',
                modelReqKey: spec.modelReqKey,
                videoDuration: durationSec,
            }]),
        }),
        draft_content: JSON.stringify(draftContent),
        http_common_info: { aid: Number(JIMENG_APP_ID) },
    };
}

export function extractJimengHistoryId(data) {
    return String(
        data?.data?.aigc_data?.history_record_id ||
        data?.aigc_data?.history_record_id ||
        data?.data?.history_record_id ||
        data?.history_record_id ||
        ''
    ).trim();
}

export function extractJimengHistoryRecord(data, historyId) {
    const root = data?.data && typeof data.data === 'object' ? data.data : data;
    if (!root || typeof root !== 'object')
        return null;
    if (historyId && root[historyId] && typeof root[historyId] === 'object')
        return root[historyId];
    for (const val of Object.values(root)) {
        if (val && typeof val === 'object' && ('status' in val || 'item_list' in val))
            return val;
    }
    return null;
}

export function extractJimengImagesFromRecord(record) {
    const items = Array.isArray(record?.item_list) ? record.item_list : [];
    const urls = [];
    for (const it of items) {
        const u = it?.image?.large_images?.[0]?.image_url ||
            it?.image?.image_url ||
            it?.common_attr?.cover_url ||
            '';
        if (typeof u === 'string' && u.trim() && !urls.includes(u.trim())) {
            urls.push(u.trim());
        }
    }
    return urls;
}

export function extractJimengVideoUrlFromRecord(record) {
    const items = Array.isArray(record?.item_list) ? record.item_list : [];
    for (const it of items) {
        const v = it?.video;
        if (!v || typeof v !== 'object')
            continue;
        const candidates = [
            v.transcoded_video?.origin?.video_url,
            v.transcoded_video?.hd?.video_url,
            v.play_url,
            v.download_url,
            v.url,
            v.video_url,
        ];
        for (const c of candidates) {
            if (typeof c === 'string' && /^https?:\/\//i.test(c.trim()))
                return c.trim();
        }
    }
    return '';
}

export function adaptJimengHistoryToOpenAiVideo(data, meta = {}) {
    const nowSec = Math.floor(Date.now() / 1000);
    const historyId = String(meta.historyId || extractJimengHistoryId(data) || '').trim();
    const id = String(meta.videoId || (historyId ? encodeJimengVideoId(historyId) : '')).trim();
    const base = {
        id,
        object: 'video',
        model: String(meta.model || 'jimeng-video-3.0'),
        created_at: Number(meta.createdAt) || nowSec,
        ...(meta.seconds ? { seconds: String(meta.seconds) } : {}),
        ...(meta.size ? { size: String(meta.size) } : {}),
    };
    if (meta.isCreate) {
        return { ...base, status: 'queued', progress: 0 };
    }
    const rec = extractJimengHistoryRecord(data, historyId);
    const statusNum = Number(rec?.status ?? 20);
    const failCode = Number(rec?.fail_code ?? 0);
    if (statusNum === 30 || failCode !== 0) {
        return {
            ...base,
            status: 'failed',
            progress: 100,
            error: {
                code: String(failCode || 'jimeng_video_failed'),
                message: String(rec?.fail_msg || rec?.fail_reason || `即梦视频生成失败 (status=${statusNum}, code=${failCode})`),
            },
        };
    }
    if (statusNum === 50) {
        const videoUrl = extractJimengVideoUrlFromRecord(rec);
        return {
            ...base,
            status: 'completed',
            progress: 100,
            completed_at: nowSec,
            ...(videoUrl ? { video_url: videoUrl } : {}),
        };
    }
    const prog = statusNum === 45 ? 75 : statusNum === 42 ? 45 : 20;
    return {
        ...base,
        status: 'in_progress',
        progress: prog,
    };
}

export async function executeJimengAsyncImage({ transport, account, creds, model, body, signal }) {
    const genPath = '/mweb/v1/aigc_draft/generate';
    const submitRes = await transport.requestJson(account, {
        method: 'POST',
        url: buildJimengUrl(creds, genPath),
        headers: buildJimengHeaders(creds, genPath),
        body: buildJimengImagePayload(model, body),
        timeoutMs: 45_000,
        signal,
    });
    const retCode = String(submitRes.data?.ret ?? '');
    if (submitRes.status < 200 || submitRes.status >= 300 || (retCode && retCode !== '0')) {
        const errMsg = String(submitRes.data?.errmsg || submitRes.data?.message || submitRes.rawText.slice(0, 240) || `HTTP ${submitRes.status}`);
        const mappedStatus = retCode === '1006' || /login|session|auth/i.test(errMsg) ? 401 : (retCode === '1006' ? 401 : /credit|积分|limit/i.test(errMsg) ? 429 : (submitRes.status >= 400 ? submitRes.status : 502));
        return {
            status: mappedStatus,
            headers: submitRes.headers,
            data: { error: { message: `即梦生图提交失败 (ret=${retCode || submitRes.status}): ${errMsg}`, type: 'jimeng_error' } },
        };
    }
    const historyId = extractJimengHistoryId(submitRes.data);
    if (!historyId) {
        return {
            status: 502,
            headers: submitRes.headers,
            data: { error: { message: '即梦生图未返回 history_record_id，请检查 sessionid 是否有效', type: 'jimeng_error' } },
        };
    }

    const wantsB64 = String(body?.response_format || '').trim().toLowerCase() === 'b64_json';
    const nLimit = Math.max(1, Math.min(4, Number(body?.n || 4) || 4));
    const pollPath = '/mweb/v1/get_history_by_ids';
    const deadline = Date.now() + 120_000;
    let consecutiveErrs = 0;

    const sleepAbortable = (ms) => new Promise((resolve) => {
        if (signal?.aborted) { resolve(); return; }
        const onAbort = () => { clearTimeout(t); resolve(); };
        const t = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve(); }, ms);
        signal?.addEventListener?.('abort', onAbort, { once: true });
    });

    while (Date.now() < deadline) {
        if (signal?.aborted)
            throw new UncertainImageChargeError(`即梦生图任务 ${historyId} 已被客户端中止（为防重复扣积分不重试）`);
        await sleepAbortable(2000);
        if (signal?.aborted)
            throw new UncertainImageChargeError(`即梦生图任务 ${historyId} 已被客户端中止（为防重复扣积分不重试）`);
        let pollRes;
        try {
            pollRes = await transport.requestJson(account, {
                method: 'POST',
                url: buildJimengUrl(creds, pollPath),
                headers: buildJimengHeaders(creds, pollPath),
                body: { history_ids: [historyId], image_info: { width: 2048, height: 2048, format: 'webp', image_scene_list: [{ scene: 'normal', width: 2400, height: 2400, uniq_key: '2400', format: 'webp' }] } },
                timeoutMs: 20_000,
                signal,
            });
            consecutiveErrs = 0;
        }
        catch (err) {
            consecutiveErrs++;
            if (signal?.aborted || consecutiveErrs >= 3) {
                throw new UncertainImageChargeError(`即梦生图任务 ${historyId} 轮询异常（为防重复扣积分已停止重试）: ${err?.message || String(err)}`);
            }
            continue;
        }
        const rec = extractJimengHistoryRecord(pollRes.data, historyId);
        const st = Number(rec?.status ?? 20);
        if (st === 50) {
            const urls = extractJimengImagesFromRecord(rec).slice(0, nLimit);
            const items = [];
            for (const u of urls) {
                if (wantsB64 && typeof transport?.requestRaw === 'function') {
                    try {
                        const raw = await transport.requestRaw(account, {
                            method: 'GET',
                            url: u,
                            headers: { Accept: 'image/*,*/*' },
                            timeoutMs: 30_000,
                            signal,
                            skipProtocolOverrides: true,
                        });
                        if (raw.status >= 200 && raw.status < 300 && raw.stream) {
                            const buf = await readAllBuffer(raw.stream, MAX_B64_IMAGE_BYTES);
                            if (buf.length > 0) {
                                items.push({ url: u, b64_json: buf.toString('base64') });
                                continue;
                            }
                        }
                    }
                    catch {
                        // fallback to url
                    }
                }
                items.push({ url: u });
            }
            return {
                status: 200,
                data: {
                    created: Math.floor(Date.now() / 1000),
                    task_id: historyId,
                    data: items,
                },
            };
        }
        if (st === 30) {
            throw new UncertainImageChargeError(`即梦生图任务 ${historyId} 失败: ${String(rec?.fail_msg || rec?.fail_reason || '审核未通过或生成失败')}`);
        }
    }
    throw new UncertainImageChargeError(`即梦生图任务 ${historyId} 轮询超过 120s 超时（为防重复扣积分不重试）`);
}
