import type { AccountRecord } from '../../types/channel.js';
import type { AccountTransport } from '../egress/account-transport.js';

export class UncertainImageChargeError extends Error {
  readonly statusCode = 502;
  constructor(message: string) {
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
export async function executeModelScopeAsyncImage(params: {
  transport: AccountTransport;
  account: AccountRecord;
  baseUrl: string;
  endpointPath: '/images/generations' | '/images/edits';
  headers: Record<string, string>;
  body: Record<string, unknown>;
  signal?: AbortSignal;
}): Promise<{ status: number; data: Record<string, unknown> }> {
  const { transport, account, baseUrl, endpointPath, headers, body, signal } = params;
  const submitRes = await transport.requestJson<Record<string, any>>(account, {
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
      data: (submitRes.data as Record<string, unknown>) ?? {
        error: { message: submitRes.rawText.slice(0, 300) },
      },
    };
  }

  // Some endpoints may return synchronous OpenAI `{ data: [...] }` directly
  if (Array.isArray(submitRes.data?.data)) {
    return { status: submitRes.status, data: submitRes.data };
  }

  const taskId = String(submitRes.data?.task_id || submitRes.data?.data?.task_id || '').trim();
  if (!taskId) {
    return {
      status: 200,
      data: submitRes.data ?? { created: Math.floor(Date.now() / 1000), data: [] },
    };
  }

  // Strip Content-Type for GET polling requests
  const pollHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'content-type') continue;
    pollHeaders[k] = v;
  }
  pollHeaders['X-ModelScope-Task-Type'] = 'image_generation';

  // Task has been accepted & potentially billed — poll up to 120s, NEVER re-submit on poll error!
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      throw new UncertainImageChargeError(`生图任务 ${taskId} 已被客户端中止（为防重复扣费不重试）`);
    }
    await new Promise((r) => setTimeout(r, 2000));
    const pollRes = await transport.requestJson<Record<string, any>>(account, {
      method: 'GET',
      url: `${baseUrl}/tasks/${encodeURIComponent(taskId)}`,
      headers: pollHeaders,
      timeoutMs: 20_000,
      signal,
    });

    if (pollRes.status === 401 || pollRes.status === 403 || pollRes.status === 404) {
      throw new UncertainImageChargeError(
        `魔搭生图任务 ${taskId} 查询失败 (HTTP ${pollRes.status}，已提前终止轮询并防止重复扣费)`
      );
    }

    const taskStatus = String(
      pollRes.data?.task_status || pollRes.data?.data?.task_status || ''
    ).toUpperCase();

    if (taskStatus === 'SUCCEED' || taskStatus === 'SUCCESS') {
      const urls: string[] =
        pollRes.data?.output_images ??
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
