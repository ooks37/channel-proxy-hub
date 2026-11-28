export class UncertainImageChargeError extends Error {
    statusCode = 502;
    constructor(message) {
        super(message);
        this.name = 'UncertainImageChargeError';
    }
}
/**
 * ModelScope official async image generation & editing flow:
 * 1. Submit with `X-ModelScope-Async-Mode: true` -> receives `task_id` (or immediate `data`)
 * 2. Poll `GET ${base}/tasks/${taskId}` with `X-ModelScope-Task-Type: image_generation`
 * 3. Never retry task submission if polling fails (anti-double-charge guard!)
 */
export async function executeModelScopeAsyncImage(params) {
    const { transport, account, baseUrl, endpointPath, headers, body, signal } = params;
    const submitRes = await transport.requestJson(account, {
        method: 'POST',
        url: `${baseUrl}${endpointPath}`,
        headers: {
            ...headers,
            'X-ModelScope-Async-Mode': 'true',
        },
        body,
        timeoutMs: 45_000,
        signal,
    });
    if (submitRes.status < 200 || submitRes.status >= 300) {
        return {
            status: submitRes.status || 502,
            headers: submitRes.headers,
            data: submitRes.data ?? {
                error: { message: submitRes.rawText.slice(0, 300) },
            },
        };
    }
    // Some endpoints may return synchronous OpenAI `{ data: [...] }` directly
    if (Array.isArray(submitRes.data?.data)) {
        return { status: submitRes.status, headers: submitRes.headers, data: submitRes.data };
    }
    const taskId = String(submitRes.data?.task_id || submitRes.data?.data?.task_id || '').trim();
    if (!taskId) {
        const d = submitRes.data;
        const codeNum = d?.Code !== undefined ? Number(d.Code) : (d?.code !== undefined ? Number(d.code) : 0);
        const isBizErr = Boolean(d?.error || d?.errors || d?.Success === false || d?.success === false || (Number.isFinite(codeNum) && codeNum !== 0 && codeNum !== 200));
        if (isBizErr) {
            return {
                status: codeNum === 429 ? 429 : (codeNum === 401 || codeNum === 403 ? codeNum : 502),
                headers: submitRes.headers,
                data: d,
            };
        }
        return {
            status: 200,
            headers: submitRes.headers,
            data: submitRes.data ?? { created: Math.floor(Date.now() / 1000), data: [] },
        };
    }
    // Strip Content-Type for GET polling requests
    const pollHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() === 'content-type')
            continue;
        pollHeaders[k] = v;
    }
    pollHeaders['X-ModelScope-Task-Type'] = 'image_generation';
    const sleepAbortable = (ms) => new Promise((resolve) => {
        if (signal?.aborted) {
            resolve();
            return;
        }
        const onAbort = () => {
            clearTimeout(t);
            resolve();
        };
        const t = setTimeout(() => {
            signal?.removeEventListener?.('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener?.('abort', onAbort, { once: true });
    });
    // Task has been accepted & potentially billed — poll up to 120s, NEVER re-submit on poll error!
    const deadline = Date.now() + 120_000;
    let consecutivePollErrors = 0;
    while (Date.now() < deadline) {
        if (signal?.aborted) {
            throw new UncertainImageChargeError(`生图任务 ${taskId} 已被客户端中止（为防重复扣费不重试）`);
        }
        await sleepAbortable(2000);
        if (signal?.aborted) {
            throw new UncertainImageChargeError(`生图任务 ${taskId} 已被客户端中止（为防重复扣费不重试）`);
        }
        let pollRes;
        try {
            pollRes = await transport.requestJson(account, {
                method: 'GET',
                url: `${baseUrl}/tasks/${encodeURIComponent(taskId)}`,
                headers: pollHeaders,
                timeoutMs: 20_000,
                signal,
            });
            consecutivePollErrors = 0;
        }
        catch (err) {
            consecutivePollErrors++;
            if (signal?.aborted || consecutivePollErrors >= 3) {
                throw new UncertainImageChargeError(`魔搭生图任务 ${taskId} 轮询网络异常（为防重复扣费已停止重试）: ${err?.message || String(err)}`);
            }
            continue;
        }
        if (pollRes.status === 401 || pollRes.status === 403 || pollRes.status === 404) {
            throw new UncertainImageChargeError(`魔搭生图任务 ${taskId} 查询失败 (HTTP ${pollRes.status}，已提前终止轮询并防止重复扣费)`);
        }
        const taskStatus = String(pollRes.data?.task_status || pollRes.data?.data?.task_status || '').toUpperCase();
        if (taskStatus === 'SUCCEED' || taskStatus === 'SUCCESS') {
            const urls = pollRes.data?.output_images ??
                pollRes.data?.data?.output_images ??
                pollRes.data?.images ??
                [];
            return {
                status: 200,
                data: {
                    created: Math.floor(Date.now() / 1000),
                    task_id: taskId,
                    data: urls.map((u) => (typeof u === 'string' ? { url: u } : u)),
                },
            };
        }
        if (taskStatus === 'FAILED' || taskStatus === 'CANCELED') {
            const errMsg = String(pollRes.data?.errors?.message || pollRes.data?.message || '魔搭生图任务执行失败');
            throw new UncertainImageChargeError(`魔搭生图任务 ${taskId} 失败: ${errMsg}`);
        }
    }
    throw new UncertainImageChargeError(`魔搭生图任务 ${taskId} 轮询超过 120s 超时（为防重复扣费不重试）`);
}
//# sourceMappingURL=modelscope-images.js.map