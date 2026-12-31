/* ============================================================================
 * CPH Media Studio Overlay (Image Generation · Image Editing · Video Generation)
 * Restrained flat native UI — monochrome stroke SVGs, zero emoji chrome/gradients.
 * ============================================================================ */

function injectMediaStudioStyles() {
  if (typeof document === 'undefined' || document.getElementById('cph-media-studio-css')) return;
  const style = document.createElement('style');
  style.id = 'cph-media-studio-css';
  style.textContent = `
.cph-ms-wrap { display: flex; flex-direction: column; gap: 14px; }
.cph-ms-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 14px 16px; background: var(--surface, #fff); border: 1px solid var(--border, #e2e8f0); border-radius: 10px; }
.cph-ms-title-group { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.cph-ms-title { font-size: 14.5px; font-weight: 600; color: var(--ink, #0f172a); margin: 0; }
.cph-ms-sub { font-size: 12px; color: var(--muted, #64748b); margin: 0; }
.cph-ms-grid { display: grid; grid-template-columns: minmax(320px, 430px) minmax(0, 1fr); gap: 14px; align-items: start; }
@media (max-width: 980px) { .cph-ms-grid { grid-template-columns: 1fr; } }
.cph-ms-panel { background: var(--surface, #fff); border: 1px solid var(--border, #e2e8f0); border-radius: 10px; padding: 16px; display: flex; flex-direction: column; gap: 12px; }
.cph-ms-row-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.cph-ms-row-3 { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 8px; }
@media (max-width: 560px) { .cph-ms-row-2, .cph-ms-row-3 { grid-template-columns: 1fr; } }
.cph-ms-chips { display: flex; flex-wrap: wrap; gap: 5px; max-height: 82px; overflow-y: auto; }
.cph-ms-chip { border: 1px solid var(--border, #e2e8f0); background: var(--surface-2, #f8fafc); color: var(--ink, #0f172a); border-radius: 6px; padding: 3px 8px; font-size: 11.5px; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; transition: border-color .15s, background .15s; }
.cph-ms-chip:hover { border-color: var(--accent, #2563eb); }
.cph-ms-chip.active { border-color: var(--accent, #2563eb); background: rgba(37, 99, 235, 0.08); color: var(--accent, #1d4ed8); font-weight: 500; }
.cph-ms-chip.unready { opacity: 0.72; border-style: dashed; }
.cph-ms-ch-strip { display: flex; flex-wrap: wrap; gap: 6px; padding: 10px 14px; background: var(--surface, #fff); border: 1px solid var(--border, #e2e8f0); border-radius: 10px; align-items: center; }
.cph-ms-ch-pill { border: 1px solid var(--border, #e2e8f0); background: var(--surface-2, #f8fafc); color: var(--ink, #0f172a); border-radius: 6px; padding: 4px 9px; font-size: 11.5px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; transition: border-color .15s; }
.cph-ms-ch-pill:hover { border-color: var(--accent, #2563eb); }
.cph-ms-ch-pill.ready { border-color: #bbf7d0; background: #f0fdf4; color: #166534; }
.cph-ms-dot { width: 6px; height: 6px; border-radius: 50%; background: #94a3b8; flex-shrink: 0; }
.cph-ms-ch-pill.ready .cph-ms-dot { background: #16a34a; }
.cph-ms-drop { border: 1px dashed var(--border-strong, #cbd5e1); border-radius: 8px; padding: 10px 12px; background: var(--surface-2, #f8fafc); display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.cph-ms-thumb { width: 52px; height: 52px; object-fit: cover; border-radius: 6px; border: 1px solid var(--border, #e2e8f0); background: #fff; flex-shrink: 0; }
.cph-ms-gallery { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; }
.cph-ms-img-card { border: 1px solid var(--border, #e2e8f0); border-radius: 8px; overflow: hidden; background: var(--surface-2, #f8fafc); display: flex; flex-direction: column; }
.cph-ms-img-card img { width: 100%; aspect-ratio: 1 / 1; object-fit: contain; background: #0f172a08; display: block; cursor: zoom-in; }
.cph-ms-img-foot { padding: 8px 10px; display: flex; flex-direction: column; gap: 6px; border-top: 1px solid var(--border, #e2e8f0); background: var(--surface, #fff); }
.cph-ms-vid-card { border: 1px solid var(--border, #e2e8f0); border-radius: 8px; padding: 12px; background: var(--surface-2, #f8fafc); display: flex; flex-direction: column; gap: 10px; }
.cph-ms-vid-card video { width: 100%; max-height: 420px; border-radius: 6px; background: #000; border: 1px solid var(--border, #e2e8f0); }
.cph-ms-progress { width: 100%; height: 6px; border-radius: 999px; background: var(--border, #e2e8f0); overflow: hidden; }
.cph-ms-progress > span { display: block; height: 100%; background: var(--accent, #2563eb); transition: width .3s ease; }
.cph-ms-empty { padding: 40px 20px; text-align: center; color: var(--muted, #64748b); font-size: 12.5px; border: 1px dashed var(--border, #e2e8f0); border-radius: 8px; }
.cph-ms-meta { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; font-size: 11.5px; color: var(--muted, #64748b); }
.cph-ms-pre { margin: 0; padding: 10px 12px; border-radius: 8px; border: 1px solid var(--border, #e2e8f0); background: var(--surface-2, #f8fafc); font-size: 11.5px; line-height: 1.5; white-space: pre-wrap; word-break: break-all; max-height: 220px; overflow-y: auto; }
`;
  document.head.appendChild(style);
}

const IMAGE_MODEL_RE = /dall-e|gpt-image|flux|sdxl|sd-?3|stable-diffusion|imagen|kolors|cogview|image-gen|recraft|ideogram|seedream|seededit|jimeng(?!.*video)|wanx(?!.*video)|qwen-image|z-image|grok-.*image|grok-imagine|midjourney|hidream|hunyuan-image|step-1x|gemini.*image|nano-banana|gpt-4o-image|mobook-image|muse-image|muse-ai-image/i;
const IMAGE_EDIT_RE = /gpt-image|dall-e-2|image-edit|kontext|flux-.*edit|gemini.*image|nano-banana|gpt-4o-image|qwen-image-edit|seededit|step-1x-edit|bagel|muse-image|muse-ai-image/i;
const VIDEO_MODEL_RE = /^(?:sora|veo|kling|runway|luma|seedance|cogvideo|hailuo|vidu|pixverse|pika|gen-[34]|ltx-video|skyreels|muse-video|muse-ai-video)|(?:minimax|hunyuan|step|grok|jimeng|doubao|muse|wanx?|mochi|allegro)[-_./].*(?:video|seedance)|^wan[-_.]?2\.[12]/i;
const MEDIA_CHANNEL_DEFS = [
  { id: 'codex', label: 'Codex (GPT Image 2)', tag: '生图 / 改图' },
  { id: 'muse-ai', label: 'Muse.ai', tag: '图 / 音画视频' },
  { id: 'jimeng', label: '即梦 AI', tag: '图 / 视频' },
  { id: 'doubao', label: '豆包', tag: '图 / 视频' },
  { id: 'doubao-work', label: '豆包工作', tag: '图 / 视频' },
  { id: 'modelscope-cn', label: '魔搭国内', tag: '生图 / 改图' },
  { id: 'modelscope-intl', label: '魔搭国际', tag: '生图 / 改图' },
  { id: 'muse', label: 'Muse Code', tag: '生图 / 改图' },
  { id: 'gemini', label: 'Gemini Web', tag: '生图' },
  { id: 'mobook', label: '书灵墨宝', tag: '生图' },
  { id: 'custom-api', label: '自定义 API', tag: 'OpenAI / Veo / Sora / 可灵' },
];
function adminAuthHeaders(extra = {}) {
  const tok = typeof localStorage !== 'undefined' ? (localStorage.getItem('cph_admin_token') || '') : '';
  return { ...(tok ? { Authorization: `Bearer ${tok}` } : {}), ...extra };
}

function classifyMediaKind(id, caps = {}) {
  const low = String(id || '').trim().toLowerCase();
  const isVideo = Boolean(caps.video || caps.videoGeneration) || VIDEO_MODEL_RE.test(low);
  const isImage = !isVideo && (Boolean(caps.image || caps.imageGeneration || caps.imageEditing) || IMAGE_MODEL_RE.test(low));
  const isEdit = !isVideo && (Boolean(caps.imageEditing) || IMAGE_EDIT_RE.test(low));
  return { isVideo, isImage, isEdit };
}

function getHeaderVal(headers, key) {
  if (!headers) return '';
  const v = typeof headers.get === 'function' ? headers.get(key) : headers[key];
  if (!v) return '';
  try { return decodeURIComponent(String(v)); } catch { return String(v); }
}

function extractVideoUrlFromPayload(obj) {
  if (!obj || typeof obj !== 'object') return '';
  const direct = obj.video_url || obj.url || obj.download_url || obj.data?.video_url || obj.data?.url || obj.output?.video_url;
  if (typeof direct === 'string' && /^https?:\/\//i.test(direct.trim())) return direct.trim();
  if (Array.isArray(obj.data) && typeof obj.data[0]?.url === 'string' && /^https?:\/\//i.test(obj.data[0].url)) {
    return obj.data[0].url.trim();
  }
  return '';
}

function extractVideoIdFromPayload(obj) {
  if (!obj || typeof obj !== 'object') return '';
  for (const c of [obj.id, obj.video_id, obj.task_id, obj.data?.id, obj.data?.video_id, obj.data?.task_id]) {
    if (typeof c === 'string' && c.trim()) return c.trim();
    if (typeof c === 'number' && Number.isFinite(c)) return String(c);
  }
  return '';
}

function normalizeVideoStatus(obj) {
  const raw = String(obj?.status || obj?.state || obj?.task_status || obj?.data?.status || obj?.data?.task_status || 'queued').trim().toLowerCase();
  if (raw === 'succeeded' || raw === 'succeed' || raw === 'success' || raw === 'completed' || raw === 'done') return 'completed';
  if (raw === 'failed' || raw === 'error' || raw === 'canceled' || raw === 'cancelled') return 'failed';
  if (raw === 'processing' || raw === 'running' || raw === 'in_progress') return 'in_progress';
  return 'queued';
}

function dataUrlToFile(dataUrl, filename = 'source.png') {
  const m = /^data:([^;,]+);base64,(.+)$/s.exec(String(dataUrl || '').trim());
  if (!m) return null;
  const mime = m[1] || 'image/png';
  const bin = atob(m[2]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new File([bytes], filename, { type: mime });
}

export function create_MediaStudioView() {
  const R = globalThis.__CPH_RUNTIME__;
  const { defineComponent, ref, computed, watch, onUnmounted, createVNode: h, normalizeClass: wt } = R.vue;
  const copyText = R.copyToClipboard;

  const svgIcon = (paths, size = 14) => h('svg', {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    style: { flexShrink: 0, display: 'inline-block', verticalAlign: 'middle' },
  }, paths.map((d) => h('path', { d })));

  return defineComponent({
    name: 'MediaStudioView',
    props: {
      routes: { type: Array, default: () => [] },
      channelPools: { type: Array, default: () => [] },
      channelModels: { type: Object, default: () => ({}) },
      customApiEndpoints: { type: Array, default: () => [] },
    },
    emits: ['notify', 'open-channel'],
    setup(props, { emit }) {
      injectMediaStudioStyles();

      const mode = ref('images'); // 'images' | 'images-edits' | 'videos'
      const editSubMode = ref('images-edits'); // 'images-edits' | 'images-variations'
      const videoEndpoint = ref('videos'); // 'videos' | 'videos-generations'
      const selectedChannel = ref(''); // '' = auto global route
      const modelId = ref('');
      const showAllModels = ref(false);
      const prompt = ref('A quiet mountain observatory at blue hour, architectural photography, crisp detail');
      const imageSize = ref('1024x1024');
      const imageN = ref(1);
      const imageQuality = ref('');
      const imageRespFmt = ref('');
      const imageOutFmt = ref('');
      const videoSize = ref('1280x720');
      const videoSeconds = ref('5');
      const negativePrompt = ref('');
      const showCurl = ref(false);

      // File inputs (Image Edit / Variations / Image-to-Video)
      const sourceFile = ref(null);
      const sourcePreview = ref('');
      const maskFile = ref(null);
      const maskPreview = ref('');
      const refFrameFile = ref(null);
      const refFramePreview = ref('');

      const running = ref(false);
      const lastError = ref('');
      const imageResults = ref([]);
      const lastMeta = ref(null);
      const videoJobs = ref([]);
      const pollTimers = new Map();

      function revokeIfBlob(url) {
        if (url && url.startsWith('blob:')) {
          try { URL.revokeObjectURL(url); } catch {}
        }
      }

      function stopAllPolls() {
        for (const t of pollTimers.values()) clearInterval(t);
        pollTimers.clear();
      }
      onUnmounted(() => {
        stopAllPolls();
        revokeIfBlob(sourcePreview.value);
        revokeIfBlob(maskPreview.value);
        revokeIfBlob(refFramePreview.value);
      });

      const poolById = computed(() => new Map((props.channelPools || []).map((p) => [p.channelId, p])));
      const mediaChannelsStatus = computed(() => MEDIA_CHANNEL_DEFS.map((def) => {
        const pool = poolById.value.get(def.id);
        const accounts = Number(pool?.enabledAccounts ?? pool?.accounts ?? 0) || 0;
        const models = (props.channelModels?.[def.id] || []).filter((m) => {
          const k = classifyMediaKind(m.modelId, m.capabilities || {});
          return m.enabled !== false && (k.isImage || k.isEdit || k.isVideo);
        }).length;
        return { ...def, accounts, models, ready: accounts > 0 };
      }));

      const allCatalogModels = computed(() => {
        const byId = new Map();
        const add = (id, info) => {
          const clean = String(id || '').trim();
          if (!clean || clean.includes('*')) return;
          const prev = byId.get(clean);
          const kind = classifyMediaKind(clean, info.caps || {});
          const accCount = Number(info.accounts || 0) || 0;
          if (prev) {
            prev.isVideo = prev.isVideo || kind.isVideo;
            prev.isImage = prev.isImage || kind.isImage;
            prev.isEdit = prev.isEdit || kind.isEdit;
            prev.accounts = Math.max(prev.accounts, accCount);
            prev.usable = prev.usable || Boolean(info.isRoute) || accCount > 0;
            if (info.isRoute) prev.isRoute = true;
            if (info.channelId && !prev.channelIds.includes(info.channelId)) prev.channelIds.push(info.channelId);
            if (info.channelName && !prev.channels.includes(info.channelName)) prev.channels.push(info.channelName);
          } else {
            byId.set(clean, {
              id: clean,
              isRoute: Boolean(info.isRoute),
              accounts: accCount,
              usable: Boolean(info.isRoute) || accCount > 0,
              channelIds: info.channelId ? [info.channelId] : [],
              channels: info.channelName ? [info.channelName] : [],
              isVideo: kind.isVideo,
              isImage: kind.isImage,
              isEdit: kind.isEdit,
            });
          }
        };
        for (const r of (props.routes || [])) {
          if (!r || !r.enabled) continue;
          let caps = {};
          for (const t of (r.targets || [])) {
            const list = props.channelModels?.[t.channelId] || [];
            const hit = list.find((m) => m.modelId === t.upstreamModel || m.upstreamId === t.upstreamModel);
            if (hit?.capabilities) { caps = hit.capabilities; break; }
          }
          add(r.unifiedModel, { isRoute: true, channelName: '全局路由', caps, accounts: 1 });
        }
        const poolName = new Map((props.channelPools || []).map((p) => [p.channelId, p.channelName || p.channelId]));
        for (const [cid, list] of Object.entries(props.channelModels || {})) {
          const accCnt = Number(poolById.value.get(cid)?.enabledAccounts ?? poolById.value.get(cid)?.accounts ?? 0) || 0;
          for (const m of (Array.isArray(list) ? list : [])) {
            if (m.enabled === false) continue;
            add(m.modelId, { channelId: cid, channelName: poolName.get(cid) || cid, caps: m.capabilities || {}, accounts: accCnt });
          }
        }
        for (const ep of (props.customApiEndpoints || [])) {
          if (!ep.enabled) continue;
          for (const mid of (ep.discoveredModels || [])) {
            add(mid, { channelId: 'custom-api', channelName: ep.name || '自定义 API', caps: {}, accounts: 1 });
          }
        }
        return Array.from(byId.values()).sort((a, b) =>
          (Number(b.usable) - Number(a.usable)) ||
          (Number(b.isRoute) - Number(a.isRoute)) ||
          (b.accounts - a.accounts) ||
          a.id.localeCompare(b.id)
        );
      });

      const suggestedModels = computed(() => {
        const list = allCatalogModels.value;
        if (showAllModels.value) return list.slice(0, 60);
        if (mode.value === 'videos') {
          return list.filter((m) => m.isVideo);
        }
        if (mode.value === 'images-edits') {
          return list.filter((m) => m.isEdit || m.isImage);
        }
        return list.filter((m) => m.isImage);
      });
      const activeModelEntry = computed(() => allCatalogModels.value.find((m) => m.id === modelId.value) || null);

      watch([mode, suggestedModels], () => {
        const list = suggestedModels.value;
        if (!modelId.value && list.length > 0) {
          modelId.value = list[0].id;
        }
      }, { immediate: true });

      function switchMode(next) {
        mode.value = next;
        lastError.value = '';
        const list = suggestedModels.value;
        const curMatch = list.find((m) => m.id === modelId.value);
        if (!curMatch && list.length > 0) {
          const preferred = next === 'videos'
            ? list.find((m) => m.isVideo)
            : next === 'images-edits'
              ? (list.find((m) => m.isEdit) || list.find((m) => m.isImage))
              : list.find((m) => m.isImage);
          if (preferred) modelId.value = preferred.id;
        }
      }

      function onPickFile(target, ev) {
        const file = ev?.target?.files?.[0] || null;
        if (!file) return;
        const preview = URL.createObjectURL(file);
        if (target === 'source') {
          revokeIfBlob(sourcePreview.value);
          sourceFile.value = file;
          sourcePreview.value = preview;
        } else if (target === 'mask') {
          revokeIfBlob(maskPreview.value);
          maskFile.value = file;
          maskPreview.value = preview;
        } else if (target === 'refFrame') {
          revokeIfBlob(refFramePreview.value);
          refFrameFile.value = file;
          refFramePreview.value = preview;
        }
      }

      function clearFile(target) {
        if (target === 'source') { revokeIfBlob(sourcePreview.value); sourceFile.value = null; sourcePreview.value = ''; }
        else if (target === 'mask') { revokeIfBlob(maskPreview.value); maskFile.value = null; maskPreview.value = ''; }
        else if (target === 'refFrame') { revokeIfBlob(refFramePreview.value); refFrameFile.value = null; refFramePreview.value = ''; }
      }

      async function sendImageToMode(imgItem, targetMode) {
        try {
          let file = null;
          if (imgItem.b64_json) {
            file = dataUrlToFile(`data:image/png;base64,${imgItem.b64_json}`, 'generated.png');
          } else if (imgItem.url) {
            const resp = await fetch(imgItem.url);
            const blob = await resp.blob();
            file = new File([blob], 'generated.png', { type: blob.type || 'image/png' });
          }
          if (!file) return emit('notify', '无法读取该图片内容', 'error');
          const preview = URL.createObjectURL(file);
          if (targetMode === 'images-edits') {
            revokeIfBlob(sourcePreview.value);
            sourceFile.value = file;
            sourcePreview.value = preview;
            switchMode('images-edits');
            emit('notify', '已将图片载入「改图 / 编辑」输入区');
          } else if (targetMode === 'videos') {
            revokeIfBlob(refFramePreview.value);
            refFrameFile.value = file;
            refFramePreview.value = preview;
            switchMode('videos');
            emit('notify', '已将图片载入「生视频」首帧参考图');
          }
        } catch (err) {
          emit('notify', `载入图片失败（可能受远端跨域限制）: ${err?.message || ''}`, 'error');
        }
      }

      function downloadAsset(src, filename) {
        const a = document.createElement('a');
        a.href = src;
        a.download = filename;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        document.body.appendChild(a);
        a.click();
        a.remove();
      }

      async function pollVideoJob(jobId) {
        const idx = videoJobs.value.findIndex((j) => j.id === jobId);
        if (idx < 0) return;
        const job = videoJobs.value[idx];
        try {
          const qs = new URLSearchParams();
          if (job.endpoint === 'videos-generations') qs.set('endpoint', 'videos-generations');
          if (job.channelId) qs.set('channelId', job.channelId);
          if (job.model) qs.set('model', job.model);
          const url = `/api/test-video/${encodeURIComponent(job.id)}${qs.toString() ? `?${qs.toString()}` : ''}`;
          const res = await fetch(url, { credentials: 'include', headers: adminAuthHeaders() });
          const text = await res.text();
          let data = null;
          try { data = JSON.parse(text); } catch { data = null; }
          if (!res.ok) {
            const errMsg = data?.error?.message || data?.error || text.slice(0, 200) || `HTTP ${res.status}`;
            videoJobs.value = videoJobs.value.map((j) => j.id === jobId ? { ...j, pollError: errMsg, updatedAt: Date.now() } : j);
            return;
          }
          const nextStatus = normalizeVideoStatus(data);
          const nextProg = Number(data?.progress ?? (nextStatus === 'completed' ? 100 : job.progress)) || 0;
          const extUrl = extractVideoUrlFromPayload(data);
          const errMsg = data?.error?.message || (typeof data?.error === 'string' ? data.error : '');
          const contentSrc = data?.b64_json
            ? `data:video/mp4;base64,${data.b64_json}`
            : extUrl || `/api/test-video/${encodeURIComponent(job.id)}/content${qs.toString() ? `?${qs.toString()}` : ''}`;
          videoJobs.value = videoJobs.value.map((j) => j.id === jobId ? {
            ...j,
            status: nextStatus,
            progress: Math.min(100, Math.max(0, nextProg)),
            error: errMsg || '',
            pollError: '',
            contentSrc: nextStatus === 'completed' ? contentSrc : j.contentSrc,
            raw: data,
            updatedAt: Date.now(),
          } : j);
          if (nextStatus === 'completed' || nextStatus === 'failed') {
            stopPollJob(jobId);
            emit('notify', nextStatus === 'completed' ? `视频生成完成：${jobId.slice(0, 18)}` : `视频生成失败：${errMsg || jobId}`, nextStatus === 'completed' ? 'success' : 'error');
          }
        } catch (err) {
          videoJobs.value = videoJobs.value.map((j) => j.id === jobId ? { ...j, pollError: err?.message || '轮询网络异常', updatedAt: Date.now() } : j);
        }
      }

      function stopPollJob(jobId) {
        const t = pollTimers.get(jobId);
        if (t) {
          clearInterval(t);
          pollTimers.delete(jobId);
        }
        videoJobs.value = videoJobs.value.map((j) => j.id === jobId ? { ...j, polling: false } : j);
      }

      function startPollJob(jobId) {
        stopPollJob(jobId);
        videoJobs.value = videoJobs.value.map((j) => j.id === jobId ? { ...j, polling: true } : j);
        const t = setInterval(() => { pollVideoJob(jobId); }, 3000);
        pollTimers.set(jobId, t);
      }

      async function runMediaTask() {
        const m = modelId.value.trim();
        if (!m) return emit('notify', '请先选择或输入模型名', 'error');
        if (mode.value === 'images-edits' && !sourceFile.value) {
          return emit('notify', '请先上传一张原始参考图片', 'error');
        }
        if (mode.value !== 'images-edits' || editSubMode.value === 'images-edits') {
          if (!prompt.value.trim()) return emit('notify', '请输入提示词 (Prompt)', 'error');
        }
        running.value = true;
        lastError.value = '';
        const t0 = Date.now();
        try {
          let res;
          if (mode.value === 'images') {
            const payload = {
              protocol: 'images',
              model: m,
              prompt: prompt.value.trim(),
              n: Math.max(1, Math.min(4, Number(imageN.value || 1) || 1)),
              size: imageSize.value,
              ...(selectedChannel.value ? { channelId: selectedChannel.value } : {}),
              ...(imageQuality.value ? { quality: imageQuality.value } : {}),
              ...(imageRespFmt.value ? { response_format: imageRespFmt.value } : {}),
              ...(imageOutFmt.value ? { output_format: imageOutFmt.value } : {}),
            };
            res = await fetch('/api/test-model', {
              method: 'POST',
              credentials: 'include',
              headers: adminAuthHeaders({ 'Content-Type': 'application/json' }),
              body: JSON.stringify(payload),
            });
          } else if (mode.value === 'images-edits') {
            const fd = new FormData();
            fd.append('protocol', editSubMode.value);
            fd.append('model', m);
            if (selectedChannel.value) fd.append('channelId', selectedChannel.value);
            if (editSubMode.value === 'images-edits') fd.append('prompt', prompt.value.trim());
            fd.append('n', String(Math.max(1, Math.min(4, Number(imageN.value || 1) || 1))));
            fd.append('size', imageSize.value);
            if (imageRespFmt.value) fd.append('response_format', imageRespFmt.value);
            fd.append('image', sourceFile.value, sourceFile.value.name || 'image.png');
            if (editSubMode.value === 'images-edits' && maskFile.value) {
              fd.append('mask', maskFile.value, maskFile.value.name || 'mask.png');
            }
            res = await fetch('/api/test-model', {
              method: 'POST',
              credentials: 'include',
              headers: adminAuthHeaders(),
              body: fd,
            });
          } else {
            // Video generation (JSON or multipart when input_reference uploaded)
            const proto = videoEndpoint.value === 'videos-generations' ? 'videos-generations' : 'videos';
            if (refFrameFile.value) {
              const fd = new FormData();
              fd.append('protocol', proto);
              fd.append('model', m);
              if (selectedChannel.value) fd.append('channelId', selectedChannel.value);
              fd.append('prompt', prompt.value.trim());
              fd.append('size', videoSize.value);
              fd.append('seconds', String(videoSeconds.value || '5'));
              if (negativePrompt.value.trim()) fd.append('negative_prompt', negativePrompt.value.trim());
              fd.append('input_reference', refFrameFile.value, refFrameFile.value.name || 'reference.png');
              res = await fetch('/api/test-model', {
                method: 'POST',
                credentials: 'include',
                headers: adminAuthHeaders(),
                body: fd,
              });
            } else {
              const payload = {
                protocol: proto,
                model: m,
                prompt: prompt.value.trim(),
                size: videoSize.value,
                seconds: String(videoSeconds.value || '5'),
                ...(selectedChannel.value ? { channelId: selectedChannel.value } : {}),
                ...(negativePrompt.value.trim() ? { negative_prompt: negativePrompt.value.trim() } : {}),
              };
              res = await fetch('/api/test-model', {
                method: 'POST',
                credentials: 'include',
                headers: adminAuthHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify(payload),
              });
            }
          }

          const latencyMs = Math.max(1, Date.now() - t0);
          const rawText = await res.text();
          let data = null;
          try { data = JSON.parse(rawText); } catch { data = null; }
          const meta = {
            status: res.status,
            latencyMs,
            channel: getHeaderVal(res.headers, 'x-cph-channel'),
            account: getHeaderVal(res.headers, 'x-cph-account'),
            upstreamModel: getHeaderVal(res.headers, 'x-cph-upstream-model'),
            proxy: getHeaderVal(res.headers, 'x-cph-proxy'),
          };
          lastMeta.value = meta;

          if (!res.ok) {
            lastError.value = String(data?.error?.message || data?.error || data?.message || rawText || `HTTP ${res.status}`).slice(0, 600);
            emit('notify', `调用失败 (HTTP ${res.status})`, 'error');
            return;
          }

          if (mode.value === 'videos') {
            const vidId = extractVideoIdFromPayload(data);
            const st = normalizeVideoStatus(data);
            const extUrl = extractVideoUrlFromPayload(data);
            const ep = videoEndpoint.value;
            const qs = new URLSearchParams();
            if (ep === 'videos-generations') qs.set('endpoint', 'videos-generations');
            if (meta.channel || selectedChannel.value) qs.set('channelId', meta.channel || selectedChannel.value);
            qs.set('model', m);
            const contentSrc = data?.b64_json
              ? `data:video/mp4;base64,${data.b64_json}`
              : extUrl || (vidId ? `/api/test-video/${encodeURIComponent(vidId)}/content?${qs.toString()}` : '');
            const job = {
              id: vidId || `vid-${Date.now()}`,
              hasRemoteId: Boolean(vidId),
              model: m,
              prompt: prompt.value.trim(),
              endpoint: ep,
              channelId: meta.channel || selectedChannel.value || '',
              account: meta.account || '',
              status: st,
              progress: Number(data?.progress ?? (st === 'completed' ? 100 : 5)) || 0,
              contentSrc: st === 'completed' ? contentSrc : '',
              error: data?.error?.message || '',
              pollError: '',
              polling: false,
              createdAt: Date.now(),
              updatedAt: Date.now(),
              raw: data,
            };
            videoJobs.value = [job, ...videoJobs.value.filter((j) => j.id !== job.id)].slice(0, 12);
            if (job.hasRemoteId && st !== 'completed' && st !== 'failed') {
              startPollJob(job.id);
              emit('notify', `视频任务已提交 (${job.id.slice(0, 18)})，正在自动轮询进度`);
            } else if (st === 'completed') {
              emit('notify', '视频生成已完成');
            } else {
              emit('notify', '视频接口已返回响应');
            }
          } else {
            const items = Array.isArray(data?.data) ? data.data : [];
            if (items.length === 0) {
              lastError.value = '上游返回 200 但 data 数组为空';
              emit('notify', '未返回图片数据', 'warn');
              return;
            }
            const normalized = items.map((item, i) => ({
              key: `${Date.now()}-${i}`,
              src: item?.b64_json ? `data:image/png;base64,${item.b64_json}` : String(item?.url || ''),
              url: item?.url || '',
              b64_json: item?.b64_json || '',
              revised_prompt: item?.revised_prompt || '',
              model: m,
              channel: meta.channel,
              latencyMs,
            })).filter((x) => x.src);
            imageResults.value = [...normalized, ...imageResults.value].slice(0, 24);
            emit('notify', `成功生成 ${normalized.length} 张图片 (${latencyMs}ms)`);
          }
        } catch (err) {
          lastError.value = err?.message || '网络请求异常';
          emit('notify', lastError.value, 'error');
        } finally {
          running.value = false;
        }
      }

      const curlPreview = computed(() => {
        const origin = typeof window !== 'undefined' ? window.location.origin : 'https://your-gateway';
        const base = selectedChannel.value ? `${origin}/${selectedChannel.value}/v1` : `${origin}/v1`;
        const m = modelId.value.trim() || 'gpt-image-1';
        const p = prompt.value.trim().replace(/"/g, '\\"');
        if (mode.value === 'images') {
          const body = {
            model: m,
            prompt: prompt.value.trim(),
            n: Number(imageN.value || 1),
            size: imageSize.value,
            ...(imageQuality.value ? { quality: imageQuality.value } : {}),
            ...(imageRespFmt.value ? { response_format: imageRespFmt.value } : {}),
            ...(imageOutFmt.value ? { output_format: imageOutFmt.value } : {}),
          };
          return `curl -X POST "${base}/images/generations" \\\n  -H "Authorization: Bearer YOUR_API_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(body, null, 2)}'`;
        }
        if (mode.value === 'images-edits') {
          const ep = editSubMode.value === 'images-variations' ? '/images/variations' : '/images/edits';
          const parts = [
            `curl -X POST "${base}${ep}" \\`,
            `  -H "Authorization: Bearer YOUR_API_KEY" \\`,
            `  -F "model=${m}" \\`,
            `  -F "image=@input.png" \\`,
            ...(editSubMode.value === 'images-edits' ? [`  -F "prompt=${p}" \\`] : []),
            ...(editSubMode.value === 'images-edits' && maskFile.value ? ['  -F "mask=@mask.png" \\'] : []),
            `  -F "size=${imageSize.value}"`,
          ];
          return parts.join('\n');
        }
        const vidPath = videoEndpoint.value === 'videos-generations' ? '/videos/generations' : '/videos';
        if (refFrameFile.value) {
          return [
            `curl -X POST "${base}${vidPath}" \\`,
            `  -H "Authorization: Bearer YOUR_API_KEY" \\`,
            `  -F "model=${m}" \\`,
            `  -F "prompt=${p}" \\`,
            `  -F "size=${videoSize.value}" \\`,
            `  -F "seconds=${videoSeconds.value}" \\`,
            `  -F "input_reference=@reference.png"`,
            ``,
            `# 查询进度 & 下载成品 MP4`,
            `curl -H "Authorization: Bearer YOUR_API_KEY" "${base}${vidPath}/<VIDEO_ID>"`,
            `curl -H "Authorization: Bearer YOUR_API_KEY" "${base}${vidPath}/<VIDEO_ID>/content" -o output.mp4`,
          ].join('\n');
        }
        const vBody = {
          model: m,
          prompt: prompt.value.trim(),
          size: videoSize.value,
          seconds: String(videoSeconds.value || '5'),
          ...(negativePrompt.value.trim() ? { negative_prompt: negativePrompt.value.trim() } : {}),
        };
        return [
          `curl -X POST "${base}${vidPath}" \\`,
          `  -H "Authorization: Bearer YOUR_API_KEY" \\`,
          `  -H "Content-Type: application/json" \\`,
          `  -d '${JSON.stringify(vBody, null, 2)}'`,
          ``,
          `# 查询进度 & 下载成品 MP4`,
          `curl -H "Authorization: Bearer YOUR_API_KEY" "${base}${vidPath}/<VIDEO_ID>"`,
          `curl -H "Authorization: Bearer YOUR_API_KEY" "${base}${vidPath}/<VIDEO_ID>/content" -o output.mp4`,
        ].join('\n');
      });

      return () => h('div', { class: 'cph-ms-wrap' }, [
        h('div', { class: 'cph-ms-head' }, [
          h('div', { class: 'cph-ms-title-group' }, [
            h('h2', { class: 'cph-ms-title' }, '生图 / 改图 / 生视频工坊'),
            h('p', { class: 'cph-ms-sub' }, '直连真实网关链路：兼容 OpenAI Images、Google Imagen/Gemini、ModelScope 异步生图、Gemini Web、OpenAI Sora、Google Veo 与通用 /v1/videos/generations'),
          ]),
          h('div', { class: 'row', style: { gap: '8px', flexWrap: 'wrap' } }, [
            h('div', { class: 'segmented' }, [
              h('button', { type: 'button', class: wt(['seg-btn', { active: mode.value === 'images' }]), onClick: () => switchMode('images') }, [
                svgIcon(['M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5z', 'M8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z', 'M21 15l-5-5L5 21'], 13),
                ' 文生图',
              ]),
              h('button', { type: 'button', class: wt(['seg-btn', { active: mode.value === 'images-edits' }]), onClick: () => switchMode('images-edits') }, [
                svgIcon(['M12 20h9', 'M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z'], 13),
                ' 改图 / 变体',
              ]),
              h('button', { type: 'button', class: wt(['seg-btn', { active: mode.value === 'videos' }]), onClick: () => switchMode('videos') }, [
                svgIcon(['M23 7l-7 5 7 5V7z', 'M1 5a2 2 0 0 1 2-2h11a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V5z'], 13),
                ' 生视频',
              ]),
            ]),
            h('button', { type: 'button', class: 'btn sm', onClick: () => { showCurl.value = !showCurl.value; } }, showCurl.value ? '隐藏 cURL' : '查看 cURL'),
          ]),
        ]),

        h('div', { class: 'cph-ms-ch-strip' }, [
          h('span', { style: { fontSize: '11.5px', fontWeight: 600, color: 'var(--muted)', marginRight: '2px' } }, '支持生图/生视频的渠道：'),
          ...mediaChannelsStatus.value.map((ch) => h('button', {
            key: ch.id,
            type: 'button',
            class: wt(['cph-ms-ch-pill', { ready: ch.ready }]),
            title: ch.ready ? `${ch.label} 已启用 ${ch.accounts} 个账号，点击前往管理` : `${ch.label} 尚未添加账号，点击前往登录或配置 Key`,
            onClick: () => emit('open-channel', ch.id),
          }, [
            h('span', { class: 'cph-ms-dot' }),
            h('span', { style: { fontWeight: 500 } }, ch.label),
            h('span', { style: { fontSize: '10.5px', opacity: 0.78 } }, ch.ready ? `${ch.accounts} 账号 · ${ch.tag}` : `去接入 · ${ch.tag}`),
          ])),
        ]),

        showCurl.value ? h('div', { class: 'cph-ms-panel', style: { gap: '8px' } }, [
          h('div', { class: 'row', style: { justifyContent: 'space-between' } }, [
            h('span', { style: { fontSize: '12px', fontWeight: 600 } }, '当前参数对应的 API 调用示例'),
            h('button', {
              type: 'button', class: 'btn sm',
              onClick: async () => { const ok = await copyText(curlPreview.value); emit('notify', ok ? '已复制 cURL 命令' : '复制失败'); },
            }, '复制 cURL'),
          ]),
          h('pre', { class: 'cph-ms-pre mono' }, curlPreview.value),
        ]) : null,

        h('div', { class: 'cph-ms-grid' }, [
          /* Left Control Panel */
          h('section', { class: 'cph-ms-panel' }, [
            h('div', { class: 'field', style: { margin: 0 } }, [
              h('div', { class: 'row', style: { justifyContent: 'space-between', marginBottom: '4px' } }, [
                h('label', { style: { margin: 0 } }, '目标模型'),
                h('label', { class: 'row', style: { gap: '4px', fontSize: '11.5px', cursor: 'pointer', color: 'var(--muted)' } }, [
                  h('input', { type: 'checkbox', checked: showAllModels.value, onChange: (ev) => { showAllModels.value = ev.target.checked; } }),
                  h('span', null, '显示全部模型'),
                ]),
              ]),
              h('input', {
                class: 'input mono',
                value: modelId.value,
                placeholder: mode.value === 'videos' ? '如 sora-2 / veo-3.0-generate-001 / kling-v2' : '如 gpt-image-1 / imagen-3.0-generate-002 / Qwen/Qwen-Image',
                onInput: (ev) => { modelId.value = ev.target.value; },
              }),
            ]),

            suggestedModels.value.length > 0 ? h('div', { class: 'cph-ms-chips' }, suggestedModels.value.slice(0, 24).map((m) => h('button', {
              key: m.id,
              type: 'button',
              class: wt(['cph-ms-chip mono', { active: modelId.value === m.id, unready: !m.usable }]),
              title: `${m.id} · ${m.channels.join(' / ')}${m.usable ? '（已有可用账号）' : '（暂无启用账号，请点击上方对应渠道登录或配 Key）'}`,
              onClick: () => {
                modelId.value = m.id;
                if (!m.isRoute && m.channelIds.length === 1) selectedChannel.value = m.channelIds[0];
              },
            }, [
              h('span', null, m.id),
              m.usable
                ? h('span', { class: 'pill green', style: { fontSize: '9.5px', padding: '0 4px' } }, '可用')
                : h('span', { class: 'pill slate', style: { fontSize: '9.5px', padding: '0 4px' } }, '待配账号'),
              m.isVideo ? h('span', { class: 'pill slate', style: { fontSize: '9.5px', padding: '0 4px' } }, '视频') :
                m.isEdit ? h('span', { class: 'pill slate', style: { fontSize: '9.5px', padding: '0 4px' } }, '改图') :
                  m.isImage ? h('span', { class: 'pill slate', style: { fontSize: '9.5px', padding: '0 4px' } }, '生图') : null,
            ]))) : h('div', { class: 'text-muted', style: { fontSize: '12px', padding: '6px 8px', borderRadius: '6px', background: 'var(--surface-2, #f8fafc)', border: '1px dashed var(--border)' } }, '当前模式暂无匹配的媒体模型。可点击上方「即梦 AI / 豆包 / 魔搭 / 自定义 API」接入账号，或直接输入模型名调用。'),

            activeModelEntry.value && !activeModelEntry.value.usable && activeModelEntry.value.channelIds[0]
              ? h('div', { class: 'row', style: { justifyContent: 'space-between', padding: '7px 10px', borderRadius: '6px', background: 'var(--surface-2, #f8fafc)', border: '1px solid var(--border)', fontSize: '11.5px', color: 'var(--muted)' } }, [
                  h('span', null, `所选模型所属渠道（${activeModelEntry.value.channels.join(' / ')}）当前未启用账号`),
                  h('button', { type: 'button', class: 'btn sm', onClick: () => emit('open-channel', activeModelEntry.value.channelIds[0]) }, '前往登录 / 配置 →'),
                ])
              : null,

            h('div', { class: 'cph-ms-row-2' }, [
              h('div', { class: 'field', style: { margin: 0 } }, [
                h('label', null, '路由方式'),
                h('select', { class: 'select', value: selectedChannel.value, onChange: (ev) => { selectedChannel.value = ev.target.value; } }, [
                  h('option', { value: '' }, '自动走 /v1 智能路由'),
                  ...(props.channelPools || []).map((p) => h('option', { key: p.channelId, value: p.channelId }, `${p.channelName || p.channelId} (${p.enabledAccounts ?? p.accounts ?? 0} 账号)`)),
                ]),
              ]),
              mode.value === 'images-edits' ? h('div', { class: 'field', style: { margin: 0 } }, [
                h('label', null, '编辑端点'),
                h('select', { class: 'select', value: editSubMode.value, onChange: (ev) => { editSubMode.value = ev.target.value; } }, [
                  h('option', { value: 'images-edits' }, '图生图 / 局部编辑 (/images/edits)'),
                  h('option', { value: 'images-variations' }, '风格变体 (/images/variations)'),
                ]),
              ]) : mode.value === 'videos' ? h('div', { class: 'field', style: { margin: 0 } }, [
                h('label', null, '视频接口协议'),
                h('select', { class: 'select', value: videoEndpoint.value, onChange: (ev) => { videoEndpoint.value = ev.target.value; } }, [
                  h('option', { value: 'videos' }, '/v1/videos (OpenAI Sora / Google Veo)'),
                  h('option', { value: 'videos-generations' }, '/v1/videos/generations (通用中转/Kling/Wan)'),
                ]),
              ]) : h('div', { class: 'field', style: { margin: 0 } }, [
                h('label', null, '画幅尺寸 (size)'),
                h('select', { class: 'select mono', value: imageSize.value, onChange: (ev) => { imageSize.value = ev.target.value; } }, [
                  h('option', { value: '1024x1024' }, '1024x1024 (1:1)'),
                  h('option', { value: '1536x1024' }, '1536x1024 (横屏)'),
                  h('option', { value: '1024x1536' }, '1024x1536 (竖屏)'),
                  h('option', { value: '1792x1024' }, '1792x1024 (16:9)'),
                  h('option', { value: '1024x1792' }, '1024x1792 (9:16)'),
                  h('option', { value: '1344x768' }, '1344x768 (宽屏)'),
                  h('option', { value: '768x1344' }, '768x1344 (竖幅)'),
                  h('option', { value: '512x512' }, '512x512 (快速)'),
                ]),
              ]),
            ]),

            /* Mode-specific parameters */
            mode.value !== 'videos' ? h('div', { class: 'cph-ms-row-3' }, [
              h('div', { class: 'field', style: { margin: 0 } }, [
                h('label', null, '数量 (n)'),
                h('select', { class: 'select tabular', value: String(imageN.value), onChange: (ev) => { imageN.value = Number(ev.target.value) || 1; } }, [
                  h('option', { value: '1' }, '1 张'),
                  h('option', { value: '2' }, '2 张'),
                  h('option', { value: '3' }, '3 张'),
                  h('option', { value: '4' }, '4 张'),
                ]),
              ]),
              h('div', { class: 'field', style: { margin: 0 } }, [
                h('label', null, '画质 / 清晰度'),
                h('select', { class: 'select', value: imageQuality.value, onChange: (ev) => { imageQuality.value = ev.target.value; } }, [
                  h('option', { value: '' }, '默认'),
                  h('option', { value: 'standard' }, 'standard'),
                  h('option', { value: 'hd' }, 'hd / 2K'),
                  h('option', { value: 'high' }, 'high'),
                  h('option', { value: '4k' }, '4K (Gemini)'),
                ]),
              ]),
              h('div', { class: 'field', style: { margin: 0 } }, [
                h('label', null, '返回格式'),
                h('select', { class: 'select', value: imageRespFmt.value, onChange: (ev) => { imageRespFmt.value = ev.target.value; } }, [
                  h('option', { value: '' }, '默认'),
                  h('option', { value: 'url' }, 'url'),
                  h('option', { value: 'b64_json' }, 'b64_json'),
                ]),
              ]),
            ]) : h('div', { class: 'cph-ms-row-2' }, [
              h('div', { class: 'field', style: { margin: 0 } }, [
                h('label', null, '分辨率 / 比例'),
                h('select', { class: 'select mono', value: videoSize.value, onChange: (ev) => { videoSize.value = ev.target.value; } }, [
                  h('option', { value: '1280x720' }, '1280x720 (16:9 · 720p)'),
                  h('option', { value: '720x1280' }, '720x1280 (9:16 · 720p)'),
                  h('option', { value: '1920x1080' }, '1920x1080 (16:9 · 1080p)'),
                  h('option', { value: '1080x1920' }, '1080x1920 (9:16 · 1080p)'),
                ]),
              ]),
              h('div', { class: 'field', style: { margin: 0 } }, [
                h('label', null, '视频时长 (seconds)'),
                h('select', { class: 'select tabular', value: videoSeconds.value, onChange: (ev) => { videoSeconds.value = ev.target.value; } }, [
                  h('option', { value: '4' }, '4 秒'),
                  h('option', { value: '5' }, '5 秒'),
                  h('option', { value: '6' }, '6 秒'),
                  h('option', { value: '8' }, '8 秒'),
                  h('option', { value: '10' }, '10 秒'),
                  h('option', { value: '12' }, '12 秒'),
                ]),
              ]),
            ]),

            /* Upload slots for Image Edit / Variations */
            mode.value === 'images-edits' ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } }, [
              h('div', { class: 'cph-ms-drop' }, [
                h('div', { class: 'row', style: { gap: '10px', minWidth: 0, flex: 1 } }, [
                  sourcePreview.value ? h('img', { src: sourcePreview.value, class: 'cph-ms-thumb', alt: '原图' }) : null,
                  h('div', { style: { minWidth: 0 } }, [
                    h('div', { style: { fontSize: '12.5px', fontWeight: 500 } }, sourceFile.value ? sourceFile.value.name : '原始图片（必选）'),
                    h('div', { class: 'text-muted', style: { fontSize: '11px' } }, '支持 PNG / JPEG / WebP，自动以 multipart 或 Base64 转发'),
                  ]),
                ]),
                h('div', { class: 'row', style: { gap: '6px' } }, [
                  h('label', { class: 'btn sm', style: { cursor: 'pointer', margin: 0 } }, [
                    sourceFile.value ? '更换' : '选择图片',
                    h('input', { type: 'file', accept: 'image/*', style: { display: 'none' }, onChange: (ev) => onPickFile('source', ev) }),
                  ]),
                  sourceFile.value ? h('button', { type: 'button', class: 'btn ghost sm', onClick: () => clearFile('source') }, '清除') : null,
                ]),
              ]),
              editSubMode.value === 'images-edits' ? h('div', { class: 'cph-ms-drop' }, [
                h('div', { class: 'row', style: { gap: '10px', minWidth: 0, flex: 1 } }, [
                  maskPreview.value ? h('img', { src: maskPreview.value, class: 'cph-ms-thumb', alt: '蒙版' }) : null,
                  h('div', { style: { minWidth: 0 } }, [
                    h('div', { style: { fontSize: '12.5px', fontWeight: 500 } }, maskFile.value ? maskFile.value.name : '局部重绘蒙版 Mask（可选）'),
                    h('div', { class: 'text-muted', style: { fontSize: '11px' } }, '透明区域为重绘区域（PNG）'),
                  ]),
                ]),
                h('div', { class: 'row', style: { gap: '6px' } }, [
                  h('label', { class: 'btn sm', style: { cursor: 'pointer', margin: 0 } }, [
                    maskFile.value ? '更换' : '上传蒙版',
                    h('input', { type: 'file', accept: 'image/png,image/*', style: { display: 'none' }, onChange: (ev) => onPickFile('mask', ev) }),
                  ]),
                  maskFile.value ? h('button', { type: 'button', class: 'btn ghost sm', onClick: () => clearFile('mask') }, '清除') : null,
                ]),
              ]) : null,
            ]) : null,

            /* Optional Reference Image for Image-to-Video */
            mode.value === 'videos' ? h('div', { class: 'cph-ms-drop' }, [
              h('div', { class: 'row', style: { gap: '10px', minWidth: 0, flex: 1 } }, [
                refFramePreview.value ? h('img', { src: refFramePreview.value, class: 'cph-ms-thumb', alt: '参考首帧' }) : null,
                h('div', { style: { minWidth: 0 } }, [
                  h('div', { style: { fontSize: '12.5px', fontWeight: 500 } }, refFrameFile.value ? refFrameFile.value.name : '图生视频首帧参考 input_reference（可选）'),
                  h('div', { class: 'text-muted', style: { fontSize: '11px' } }, '留空则纯文生视频；上传图片自动切换为图生视频'),
                ]),
              ]),
              h('div', { class: 'row', style: { gap: '6px' } }, [
                h('label', { class: 'btn sm', style: { cursor: 'pointer', margin: 0 } }, [
                  refFrameFile.value ? '更换' : '上传首帧',
                  h('input', { type: 'file', accept: 'image/*', style: { display: 'none' }, onChange: (ev) => onPickFile('refFrame', ev) }),
                ]),
                refFrameFile.value ? h('button', { type: 'button', class: 'btn ghost sm', onClick: () => clearFile('refFrame') }, '清除') : null,
              ]),
            ]) : null,

            /* Prompt Input */
            (mode.value !== 'images-edits' || editSubMode.value === 'images-edits') ? h('div', { class: 'field', style: { margin: 0 } }, [
              h('label', null, mode.value === 'videos' ? '视频脚本提示词 (Prompt)' : '画面描述提示词 (Prompt)'),
              h('textarea', {
                class: 'textarea',
                rows: 4,
                value: prompt.value,
                placeholder: mode.value === 'videos' ? '描述镜头运动、主体动作、光线氛围…' : '描述主体、构图、材质、光影风格…',
                onInput: (ev) => { prompt.value = ev.target.value; },
              }),
            ]) : null,

            mode.value === 'videos' ? h('div', { class: 'field', style: { margin: 0 } }, [
              h('label', null, '负向提示词 negative_prompt（可选）'),
              h('input', {
                class: 'input',
                value: negativePrompt.value,
                placeholder: '如 blurry, distorted text, watermark',
                onInput: (ev) => { negativePrompt.value = ev.target.value; },
              }),
            ]) : null,

            lastError.value ? h('div', {
              style: { padding: '8px 10px', borderRadius: '6px', border: '1px solid #fecaca', background: '#fef2f2', color: '#991b1b', fontSize: '12px', wordBreak: 'break-word' },
            }, lastError.value) : null,

            h('div', { class: 'row', style: { justifyContent: 'space-between', alignItems: 'center' } }, [
              h('span', { class: 'text-muted', style: { fontSize: '11.5px' } }, mode.value === 'videos' ? '视频任务提交后将自动轮询进度' : '经网关真实链路调用并计入测试日志'),
              h('button', {
                type: 'button',
                class: 'btn primary',
                disabled: running.value || !modelId.value.trim(),
                onClick: runMediaTask,
              }, running.value ? '正在执行…' : (mode.value === 'videos' ? '提交生视频任务' : mode.value === 'images-edits' ? '开始改图 / 变体' : '生成图片')),
            ]),
          ]),

          /* Right Output Stage */
          h('section', { class: 'cph-ms-panel' }, [
            h('div', { class: 'row', style: { justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' } }, [
              h('div', { class: 'row', style: { gap: '8px' } }, [
                h('strong', { style: { fontSize: '13.5px' } }, mode.value === 'videos' ? `视频任务与成品 (${videoJobs.value.length})` : `图像画廊 (${imageResults.value.length})`),
                lastMeta.value ? h('div', { class: 'cph-ms-meta mono' }, [
                  lastMeta.value.channel ? h('span', { class: 'pill slate' }, lastMeta.value.channel) : null,
                  lastMeta.value.account ? h('span', { class: 'pill slate' }, lastMeta.value.account) : null,
                  h('span', { class: 'pill slate' }, `${lastMeta.value.latencyMs}ms`),
                ]) : null,
              ]),
              (mode.value === 'videos' ? videoJobs.value.length > 0 : imageResults.value.length > 0)
                ? h('button', {
                    type: 'button', class: 'btn ghost sm',
                    onClick: () => {
                      if (mode.value === 'videos') { stopAllPolls(); videoJobs.value = []; }
                      else imageResults.value = [];
                    },
                  }, '清空当前列表')
                : null,
            ]),

            mode.value === 'videos'
              ? (videoJobs.value.length === 0
                  ? h('div', { class: 'cph-ms-empty' }, '尚未提交视频生成任务。在左侧选择视频模型（如 sora-2 / veo-3.0-generate-001 / kling / seedance）并填写脚本即可开始。')
                  : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } }, videoJobs.value.map((job) => h('div', { key: job.id, class: 'cph-ms-vid-card' }, [
                      h('div', { class: 'row', style: { justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px' } }, [
                        h('div', { class: 'row', style: { gap: '6px', flexWrap: 'wrap' } }, [
                          h('span', {
                            class: wt(['pill', job.status === 'completed' ? 'green' : job.status === 'failed' ? 'red' : 'blue']),
                          }, job.status === 'completed' ? '已完成' : job.status === 'failed' ? '失败' : job.status === 'in_progress' ? `渲染中 ${job.progress}%` : '排队中'),
                          h('span', { class: 'mono', style: { fontSize: '12px', fontWeight: 600 } }, job.model),
                          h('span', { class: 'text-muted mono', style: { fontSize: '11px' } }, job.id),
                          job.channelId ? h('span', { class: 'pill slate', style: { fontSize: '10.5px' } }, job.channelId) : null,
                        ]),
                        h('div', { class: 'row', style: { gap: '6px' } }, [
                          job.hasRemoteId && job.status !== 'completed' && job.status !== 'failed'
                            ? h('button', { type: 'button', class: 'btn sm', onClick: () => pollVideoJob(job.id) }, '立即刷新')
                            : null,
                          job.polling
                            ? h('button', { type: 'button', class: 'btn ghost sm', onClick: () => stopPollJob(job.id) }, '停止轮询')
                            : (job.hasRemoteId && job.status !== 'completed' && job.status !== 'failed'
                                ? h('button', { type: 'button', class: 'btn ghost sm', onClick: () => startPollJob(job.id) }, '继续轮询')
                                : null),
                          job.contentSrc
                            ? h('button', { type: 'button', class: 'btn sm', onClick: () => downloadAsset(job.contentSrc, `${job.id.slice(0, 24)}.mp4`) }, '下载 MP4')
                            : null,
                        ]),
                      ]),
                      job.status !== 'completed' && job.status !== 'failed' ? h('div', { class: 'cph-ms-progress' }, [
                        h('span', { style: { width: `${Math.max(6, Math.min(99, job.progress || 10))}%` } }),
                      ]) : null,
                      h('div', { class: 'text-muted', style: { fontSize: '12px' } }, job.prompt),
                      job.error || job.pollError ? h('div', { style: { fontSize: '12px', color: '#b91c1c' } }, job.error || job.pollError) : null,
                      job.status === 'completed' && job.contentSrc
                        ? h('video', { src: job.contentSrc, controls: true, playsinline: true, preload: 'metadata' })
                        : null,
                    ]))))
              : (imageResults.value.length === 0
                  ? h('div', { class: 'cph-ms-empty' }, '尚未生成图片。左侧选择生图或改图模型并提交提示词后，结果会实时呈现在此画廊中。')
                  : h('div', { class: 'cph-ms-gallery' }, imageResults.value.map((img) => h('div', { key: img.key, class: 'cph-ms-img-card' }, [
                      h('img', {
                        src: img.src,
                        alt: img.revised_prompt || 'generated image',
                        loading: 'lazy',
                        onClick: () => window.open(img.src, '_blank', 'noopener,noreferrer'),
                      }),
                      h('div', { class: 'cph-ms-img-foot' }, [
                        h('div', { class: 'row', style: { justifyContent: 'space-between', fontSize: '11px', color: 'var(--muted)' } }, [
                          h('span', { class: 'mono', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, img.model),
                          h('span', { class: 'tabular' }, `${img.latencyMs}ms`),
                        ]),
                        img.revised_prompt ? h('div', { class: 'text-muted', style: { fontSize: '11px', lineHeight: 1.4, display: '-webkit-box', '-webkit-line-clamp': '2', '-webkit-box-orient': 'vertical', overflow: 'hidden' }, title: img.revised_prompt }, img.revised_prompt) : null,
                        h('div', { class: 'row', style: { gap: '4px', flexWrap: 'wrap' } }, [
                          h('button', { type: 'button', class: 'btn sm', style: { height: '24px', fontSize: '11px', padding: '0 7px' }, onClick: () => downloadAsset(img.src, `${img.model.replace(/[^a-zA-Z0-9._-]/g, '_')}.png`) }, '下载'),
                          h('button', { type: 'button', class: 'btn sm', style: { height: '24px', fontSize: '11px', padding: '0 7px' }, onClick: () => sendImageToMode(img, 'images-edits') }, '送入改图'),
                          h('button', { type: 'button', class: 'btn sm', style: { height: '24px', fontSize: '11px', padding: '0 7px' }, onClick: () => sendImageToMode(img, 'videos') }, '送入生视频'),
                        ]),
                      ]),
                    ])))),
          ]),
        ]),
      ]);
    },
  });
}
