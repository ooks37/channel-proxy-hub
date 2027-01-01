// Both the legacy Zen URLs and the current Console URLs expose a public
// catalog. A successful GET does not validate the workspace key or plan.
export function openCodePlan(baseUrl) {
    if (!/^https:\/\/opencode\.ai(?:\/|:443\/)/i.test(baseUrl)) return null;
    try {
        const u = new URL(baseUrl);
        const match = /^\/(?:zen|inference)(\/go)?(?:\/|$)/.exec(u.pathname);
        return u.origin === 'https://opencode.ai' && match ? (match[1] ? 'Go' : 'Zen') : null;
    } catch {
        return null;
    }
}

export function isOpenCodeFreeModel(id) {
    return /^(?:big-pickle|.+-free)$/i.test(String(id || '').trim());
}

// /models can contain bare IDs as well as OpenAI or Gemini model objects.
export function readCustomCatalog(data, baseUrl) {
    const rows = [data?.data, data?.models, data].find(Array.isArray);
    if (!rows) throw new Error('远端 /models 未返回有效的模型列表，已保留原目录');
    const byId = new Map();
    const plan = openCodePlan(baseUrl);
    let excluded = 0;
    for (const row of rows) {
        const raw = typeof row === 'string' ? row : row?.id || row?.model || row?.name;
        if (typeof raw !== 'string') continue;
        const id = raw.trim().replace(/^models\//i, '').trim();
        if (!id || byId.has(id.toLowerCase())) continue;
        if (plan && isOpenCodeFreeModel(id)) {
            excluded++;
            continue;
        }
        byId.set(id.toLowerCase(), typeof row === 'string' ? { id } : { ...row, id });
    }
    if (rows.length && !byId.size && !excluded)
        throw new Error('远端 /models 没有可识别的模型 ID，已保留原目录');
    return { models: [...byId.values()], excluded, plan };
}
