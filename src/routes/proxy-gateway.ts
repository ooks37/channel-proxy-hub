import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  CHANNEL_IDS,
  isChannelId,
  type ChannelId,
  type ChannelPod,
  type ClientProtocol,
  type GatewayApiKeyRecord,
  type GlobalRouteTarget,
  type RequestAttemptTrace,
  type UpstreamProtocol,
} from '../types/channel.js';
import type { AccountRepo } from '../db/repos/account-repo.js';
import type { ProxyRepo } from '../db/repos/proxy-repo.js';
import type { ModelRepo } from '../db/repos/model-repo.js';
import type { ConfigRepo } from '../db/repos/config-repo.js';
import type { RouterRepo } from '../db/repos/router-repo.js';
import type { StatsRepo } from '../db/repos/stats-repo.js';
import type { ApiKeyRepo, GlobalSettingsRepo } from '../db/repos/api-key-repo.js';
import type { AccountTransport } from '../core/egress/account-transport.js';
import {
  GlobalSmartRouter,
  NoAvailableAccountError,
  type RouteLease,
  type RouteOutcome,
} from '../core/router/global-smart-router.js';
import { SingleFlightRefreshMutex } from '../core/router/single-flight-refresh.js';
import type { PromptSanitizer } from '../core/disguise/prompt-sanitizer.js';
import type { AccountLimiter } from '../core/router/account-limiter.js';
import { getAdminPassword, timingSafeEqualStr } from '../core/auth/admin-auth.js';
import {
  estimateAnthropicInputTokens,
  normalizeInboundToCanonicalChat,
} from '../core/protocol/canonical.js';
import {
  aggregateCanonicalStreamToJson,
  formatCanonicalStreamForClient,
  openGatedCanonicalStream,
  parseUpstreamStreamToCanonical,
  UpstreamStreamError,
  withIdleStallGuard,
} from '../core/protocol/stream-translator.js';
import {
  executeModelScopeAsyncImage,
  UncertainImageChargeError,
} from '../core/protocol/modelscope-images.js';

export interface ProxyGatewayDeps {
  registry: Record<ChannelId, ChannelPod>;
  accountRepo: AccountRepo;
  proxyRepo: ProxyRepo;
  modelRepo: ModelRepo;
  configRepo: ConfigRepo;
  routerRepo: RouterRepo;
  statsRepo: StatsRepo;
  apiKeyRepo: ApiKeyRepo;
  globalSettingsRepo: GlobalSettingsRepo;
  transport: AccountTransport;
  router: GlobalSmartRouter;
  refreshMutex: SingleFlightRefreshMutex;
  promptSanitizer?: PromptSanitizer;
  accountLimiter?: AccountLimiter;
}

interface AuthContext {
  ok: boolean;
  apiKey: GatewayApiKeyRecord | null;
  keyLabel: string | null;
}

const STREAM_IDLE_STALL_MS = 60_000;
const SENSITIVE_HEADER_RE = /^(authorization|x-authorization|x-api-key|cookie|set-cookie|x-cloudide-token|x-ide-token|x-refresh-token|proxy-authorization|x-aliyun-captcha-verify-param)$/i;
const JWT_TOKEN_RE = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;

function redactSecretsInText(raw: string, maxLen = 16384): string {
  const scrubbed = raw
    .replace(JWT_TOKEN_RE, 'eyJ***REDACTED_JWT***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***REDACTED***')
    .replace(/(sk-cph-|ms-)[A-Za-z0-9_-]{6,}/g, '$1***REDACTED***');
  return scrubbed.length > maxLen ? `${scrubbed.slice(0, maxLen)}... [truncated]` : scrubbed;
}

function buildRedactedDebugReq(prepared: {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}): string {
  const safeHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(prepared.headers || {})) {
    if (SENSITIVE_HEADER_RE.test(k)) {
      const strVal = String(v || '');
      safeHeaders[k] = strVal
        ? /^bearer\s+/i.test(strVal)
          ? 'Bearer ***REDACTED***'
          : '***REDACTED***'
        : '';
    } else {
      safeHeaders[k] = redactSecretsInText(String(v), 512);
    }
  }
  return redactSecretsInText(
    JSON.stringify(
      {
        method: prepared.method,
        url: prepared.url,
        headers: safeHeaders,
        body: prepared.body,
      },
      null,
      2
    )
  );
}

function buildRedactedDebugRes(statusCode: number, payload: unknown): string {
  const bodyStr =
    typeof payload === 'string'
      ? payload
      : (() => {
          try {
            return JSON.stringify(payload, null, 2);
          } catch {
            return String(payload);
          }
        })();
  return redactSecretsInText(
    JSON.stringify({ statusCode, body: bodyStr.length > 12000 ? bodyStr.slice(0, 12000) : payload }, null, 2)
  );
}

function extractGatewayKey(req: FastifyRequest): string {
  const auth = String(req.headers.authorization || '').trim();
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  const xApiKey = String(req.headers['x-api-key'] || '').trim();
  if (xApiKey) return xApiKey;
  return '';
}

function extractSessionKey(req: FastifyRequest, body: Record<string, unknown>): string | undefined {
  for (const h of [
    'x-session-id',
    'x-conversation-id',
    'x-client-session-id',
    'session_id',
    'session-id',
    'x-codex-session-id',
    'openai-conversation-id',
    'x-axonhub-session-id',
    'x-axonhub-conversation-id',
    'x-opencode-session',
    'x-opencode-session-id',
    'x-claude-code-session-id',
  ]) {
    const val = req.headers[h];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  if (typeof body.prompt_cache_key === 'string' && body.prompt_cache_key.trim()) {
    return body.prompt_cache_key.trim();
  }
  if (typeof body.conversation === 'string' && body.conversation.trim()) {
    return body.conversation.trim();
  }
  if (typeof body.previous_response_id === 'string' && body.previous_response_id.trim()) {
    return body.previous_response_id.trim();
  }
  const meta = body.metadata as Record<string, unknown> | undefined;
  if (meta && typeof meta.user_id === 'string' && meta.user_id.trim()) {
    return meta.user_id.trim();
  }
  return undefined;
}

function extractUsageTokens(data: any): { input: number; output: number; cached: number } {
  const u = data?.usage;
  if (!u || typeof u !== 'object') return { input: 0, output: 0, cached: 0 };
  const input = Number(u.prompt_tokens ?? u.input_tokens ?? 0);
  const output = Number(u.completion_tokens ?? u.output_tokens ?? 0);
  const cached = Number(
    u.prompt_tokens_details?.cached_tokens ??
      u.cache_read_input_tokens ??
      u.cached_tokens ??
      0
  );
  return { input, output, cached };
}

function formatProtocolError(protocol: ClientProtocol, message: string, type = 'api_error') {
  if (protocol === 'anthropic') {
    return { type: 'error', error: { type, message } };
  }
  return { error: { message, type } };
}

export function registerProxyGatewayRoutes(app: FastifyInstance, deps: ProxyGatewayDeps): void {
    const safeRecordRequest = (
    entry: Parameters<StatsRepo['recordRequest']>[0],
    apiKey: GatewayApiKeyRecord | null
  ) => {
    try {
      deps.statsRepo.recordRequest(entry);
      deps.accountLimiter?.invalidateUsage(entry.accountId);
      if (apiKey && !entry.isTest) {
        deps.apiKeyRepo.recordUsage(apiKey.id, entry.inputTokens + entry.outputTokens);
      }
    } catch {
      // Never let SQLite write error skip releasing concurrency lease
    }
  };

  /** Unified Global Gateway Key Auth: accepts DB managed multi-keys OR GLOBAL_GATEWAY_KEY env var */
  const authenticateGlobalGateway = (req: FastifyRequest, reply: FastifyReply): AuthContext => {
    const got = extractGatewayKey(req);
    const envRequired = (process.env.GLOBAL_GATEWAY_KEY || '').trim();
    const settings = deps.globalSettingsRepo.get();

    if (got) {
      const matchedDbKey = deps.apiKeyRepo.findMatchingEnabledKey(got);
      if (matchedDbKey) {
        return { ok: true, apiKey: matchedDbKey, keyLabel: matchedDbKey.name };
      }
      if (envRequired && timingSafeEqualStr(got, envRequired)) {
        return { ok: true, apiKey: null, keyLabel: 'GLOBAL_GATEWAY_KEY' };
      }
    }

    const strictRequired =
      Boolean(envRequired) ||
      settings.requireApiKey ||
      (Boolean(getAdminPassword()) && process.env.ALLOW_PUBLIC_GATEWAY !== 'true');

    if (strictRequired) {
      reply.code(401).send({
        error: {
          message: '全局网关 API Key 无效或未提供，请在「系统设置 → 全局 API Keys」中创建/复制密钥',
          type: 'authentication_error',
        },
      });
      return { ok: false, apiKey: null, keyLabel: null };
    }

    return { ok: true, apiKey: null, keyLabel: null };
  };

  const enforceChannelKey = (channelId: ChannelId, req: FastifyRequest, reply: FastifyReply): AuthContext => {
    const got = extractGatewayKey(req);
    if (got) {
      const matchedDbKey = deps.apiKeyRepo.findMatchingEnabledKey(got);
      if (matchedDbKey) return { ok: true, apiKey: matchedDbKey, keyLabel: matchedDbKey.name };
    }
    const requireAuth =
      process.env.REQUIRE_CHANNEL_API_KEY === 'true' ||
      deps.globalSettingsRepo.get().requireApiKey ||
      (Boolean(getAdminPassword()) && process.env.ALLOW_PUBLIC_GATEWAY !== 'true');
    if (!requireAuth) return { ok: true, apiKey: null, keyLabel: null };

    const envRequired = (process.env.GLOBAL_GATEWAY_KEY || '').trim();
    if (envRequired && got && timingSafeEqualStr(got, envRequired)) {
      return { ok: true, apiKey: null, keyLabel: 'GLOBAL_GATEWAY_KEY' };
    }
    const cfg = deps.configRepo.getOrCreate(channelId);
    if (!got || !timingSafeEqualStr(got, cfg.apiKey)) {
      reply.code(401).send({ error: { message: 'API Key 无效', type: 'authentication_error' } });
      return { ok: false, apiKey: null, keyLabel: null };
    }
    return { ok: true, apiKey: null, keyLabel: `channel:${channelId}` };
  };

  const buildFallbackTargetsForModel = (requestedModel: string): GlobalRouteTarget[] => {
    const targets: GlobalRouteTarget[] = [];
    let prio = 1;
    for (const cid of CHANNEL_IDS) {
      const m = deps.modelRepo.findAnyByModelOrAlias(cid, requestedModel);
      if (m && m.enabled) {
        targets.push({ channelId: cid, upstreamModel: m.upstreamId, priority: prio++, enabled: true });
      }
    }
    return targets;
  };

  async function dispatchRequest(params: {
    req: FastifyRequest;
    reply: FastifyReply;
    routeSource: 'channel' | 'global' | 'test';
    forcedChannelId?: ChannelId;
    pinnedAccountId?: string;
    ignoreModelGate?: boolean;
    isTest?: boolean;
    protocol: ClientProtocol;
    auth?: AuthContext;
  }): Promise<void> {
    const {
      req,
      reply,
      routeSource,
      forcedChannelId,
      pinnedAccountId,
      ignoreModelGate,
      isTest,
      protocol,
      auth,
    } = params;
    const rawBody = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const requestedModel = String(rawBody.model || '').trim();
    if (!requestedModel) {
      reply.code(400).send(formatProtocolError(protocol, '请求体缺少 model 字段', 'invalid_request_error'));
      return;
    }

    const isImageReq = protocol === 'images' || protocol === 'images-edits';
    const canonicalBody = isImageReq
      ? rawBody
      : normalizeInboundToCanonicalChat(protocol, rawBody);

    // Enforce API Key model allowlist scope
    const apiKey = auth?.apiKey ?? null;
    if (apiKey && apiKey.allowedModels.length > 0) {
      const lower = requestedModel.toLowerCase();
      const allowed = apiKey.allowedModels.some((m) => m.toLowerCase() === lower);
      if (!allowed) {
        reply
          .code(403)
          .send(
            formatProtocolError(
              protocol,
              `当前 API Key (${apiKey.name}) 未授权调用模型 "${requestedModel}"`,
              'permission_error'
            )
          );
        return;
      }
    }
    const allowedChannels =
      apiKey && apiKey.allowedChannels.length > 0 ? new Set<ChannelId>(apiKey.allowedChannels) : undefined;
    if (forcedChannelId && allowedChannels && !allowedChannels.has(forcedChannelId)) {
      reply
        .code(403)
        .send(
          formatProtocolError(
            protocol,
            `当前 API Key (${apiKey?.name}) 未授权访问专区 "${forcedChannelId}"`,
            'permission_error'
          )
        );
      return;
    }

    let forcedUpstreamModel = requestedModel;
    if (forcedChannelId) {
      const anyMatch = deps.modelRepo.findAnyByModelOrAlias(forcedChannelId, requestedModel);
      if (anyMatch && !anyMatch.enabled && !ignoreModelGate) {
        reply
          .code(404)
          .send(
            formatProtocolError(
              protocol,
              `模型 "${requestedModel}" 在专区 [${forcedChannelId}] 中已被禁用`,
              'not_found_error'
            )
          );
        return;
      }
      if (anyMatch) forcedUpstreamModel = anyMatch.upstreamId;
    }

    const globalSettings = deps.globalSettingsRepo.get();
    const clientWantsStream = isImageReq ? false : Boolean(rawBody.stream);
    const sessionKey = extractSessionKey(req, rawBody);
    const excludedAccountIds = new Set<string>();
    const refreshedAccountIds = new Set<string>();
    const attemptsTrace: RequestAttemptTrace[] = [];
    const maxAttempts = pinnedAccountId ? 1 : 4;
    let lastErrorStatus = 502;
    let lastErrorBody: unknown = formatProtocolError(protocol, '无可用上游账号');

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (req.raw.destroyed || req.raw.aborted) return;
      let lease: RouteLease;
      try {
        if (forcedChannelId && pinnedAccountId) {
          lease = deps.router.acquirePinnedLease(forcedChannelId, forcedUpstreamModel, pinnedAccountId);
        } else if (forcedChannelId) {
          const cfg = deps.configRepo.getOrCreate(forcedChannelId);
          lease = await deps.router.acquireChannelLease(forcedChannelId, forcedUpstreamModel, {
            strategy: cfg.loadBalanceStrategy,
            stickyTtlSec: globalSettings.defaultStickyTtlSec || cfg.sessionAffinityTtlSec,
            queueTimeoutMs: globalSettings.defaultQueueTimeoutMs,
            sessionKey,
            messages: Array.isArray(canonicalBody.messages) ? canonicalBody.messages : undefined,
            system: rawBody.system,
            excludeAccountIds: excludedAccountIds,
            queueTimeoutMsOverride: attempt > 0 ? 0 : undefined,
          });
        } else {
          const fallbackTargets = buildFallbackTargetsForModel(requestedModel);
          lease = await deps.router.acquireRouteLease(requestedModel, {
            sessionKey,
            messages: Array.isArray(canonicalBody.messages) ? canonicalBody.messages : undefined,
            system: rawBody.system,
            excludeAccountIds: excludedAccountIds,
            allowedChannels,
            fallbackTargets,
            fallbackDefaults: {
              strategy: globalSettings.defaultStrategy,
              stickyTtlSec: globalSettings.defaultStickyTtlSec,
              queueTimeoutMs: globalSettings.defaultQueueTimeoutMs,
            },
            queueTimeoutMsOverride: attempt > 0 ? 0 : undefined,
          });
        }
      } catch (err: any) {
        if (err instanceof NoAvailableAccountError) {
          reply
            .code(attempt > 0 ? lastErrorStatus : err.statusCode)
            .send(
              attempt > 0
                ? lastErrorBody
                : formatProtocolError(protocol, err.message, 'rate_limit_or_unavailable')
            );
          return;
        }
        throw err;
      }

      const pod = deps.registry[lease.channelId];
      const proxy =
        lease.account.proxyMode === 'bound' && lease.account.proxyId
          ? deps.proxyRepo.getById(lease.account.proxyId)
          : null;
      const proxyLabel = proxy ? `${proxy.label} (${proxy.protocol})` : 'direct';
      const startMs = Date.now();
      let leaseTransferredToStream = false;
      let releaseOutcome: RouteOutcome | undefined;

      const abortController = new AbortController();
      const onClientClose = () => abortController.abort();
      req.raw.once('close', onClientClose);
      const inFlightId = deps.router.registerInFlightRequest({
        leaseId: lease.leaseId,
        channelId: lease.channelId,
        accountId: lease.account.id,
        accountName: lease.account.name,
        proxyLabel,
        model: requestedModel,
        upstreamModel: lease.upstreamModel,
        routeSource,
        protocol,
        startedAt: startMs,
        abort: () => abortController.abort(),
      });
      const captureMode = globalSettings.debugCaptureMode ?? 'errors-only';
      const shouldCaptureDebug = (isErr: boolean) =>
        captureMode === 'all' || (captureMode === 'errors-only' && isErr);

      const sanitized =
        !isImageReq && deps.promptSanitizer
          ? deps.promptSanitizer.sanitizeChatBody(canonicalBody, lease.channelId)
          : { body: canonicalBody, hitCount: 0 };

      const buildPrepared = (degradedMode: boolean) => {
        const passthroughHeaders: Record<string, string> = {};
        for (const hk of [
          'anthropic-beta',
          'x-autoclaw-session-id',
          'x-autoclaw-agent-id',
          'x-autoclaw-zcode-invocation-id',
        ]) {
          const val = req.headers[hk];
          if (typeof val === 'string' && val.trim()) passthroughHeaders[hk] = val.trim();
        }
        const modelRec =
          deps.modelRepo.findAnyByModelOrAlias(lease.channelId, lease.upstreamModel) ||
          deps.modelRepo.findAnyByModelOrAlias(lease.channelId, requestedModel);
        let outboundBody = sanitized.body;
        const configuredEffort =
          typeof modelRec?.capabilities?.reasoningEffort === 'string'
            ? modelRec.capabilities.reasoningEffort.trim()
            : '';
        const clientSpecifiedReasoning =
          outboundBody.reasoning_effort !== undefined ||
          outboundBody.reasoning !== undefined ||
          outboundBody.thinking !== undefined;
        if (!isImageReq && configuredEffort && !clientSpecifiedReasoning) {
          outboundBody = { ...outboundBody, reasoning_effort: configuredEffort };
        }
        const p = pod.prepareChatRequest(lease.account, {
          model: requestedModel,
          upstreamModel: lease.upstreamModel,
          body: outboundBody,
          stream: clientWantsStream,
          protocol,
          degraded: degradedMode,
          clientHeaders: Object.keys(passthroughHeaders).length > 0 ? passthroughHeaders : undefined,
        });
        if (sanitized.hitCount > 0) {
          p.disguiseReport = `${p.disguiseReport} [脱敏命中 ${sanitized.hitCount} 处]`;
        }
        return p;
      };

      const tryRefreshToken = async (): Promise<boolean> => {
        if (!pod.refreshCredentials || refreshedAccountIds.has(lease.account.id)) return false;
        refreshedAccountIds.add(lease.account.id);
        const failedToken = String(
          lease.account.credentials.accessToken ||
            lease.account.credentials.access_token ||
            lease.account.credentials.jwt ||
            ''
        );
        try {
          return await deps.refreshMutex.runExclusive(lease.account.id, async () => {
            const latest = deps.accountRepo.getById(lease.channelId, lease.account.id);
            const latestToken = latest
              ? String(
                  latest.credentials.accessToken ||
                    latest.credentials.access_token ||
                    latest.credentials.jwt ||
                    ''
                )
              : '';
            if (latest && latestToken && latestToken !== failedToken) {
              lease.account.credentials = latest.credentials;
              return true;
            }
            const refreshed = await pod.refreshCredentials!(latest ?? lease.account);
            if (refreshed) {
              deps.accountRepo.update(lease.channelId, lease.account.id, { credentials: refreshed.credentials });
              lease.account.credentials = refreshed.credentials;
              return true;
            }
            return false;
          });
        } catch {
          return false;
        }
      };

      const exposeHeaders = (r: FastifyReply, attemptsCount: number) =>
        r
          .header('X-CPH-Channel', lease.channelId)
          .header('X-CPH-Account', encodeURIComponent(lease.account.name))
          .header('X-CPH-Proxy', encodeURIComponent(proxyLabel))
          .header('X-CPH-Upstream-Model', lease.upstreamModel)
          .header('X-CPH-Sticky', lease.stickyHit ? 'hit' : 'miss')
          .header('X-CPH-Attempts', String(attemptsCount))
          .header(
            'Access-Control-Expose-Headers',
            'X-CPH-Channel,X-CPH-Account,X-CPH-Proxy,X-CPH-Upstream-Model,X-CPH-Sticky,X-CPH-Attempts'
          );

      try {
        let prepared = buildPrepared(false);
        const upstreamProto: UpstreamProtocol = prepared.upstreamProtocol ?? 'openai-chat';

        // ── Path A: ModelScope Official Async Image Generation / Edit ──────────
        if (isImageReq && (lease.channelId === 'modelscope-cn' || lease.channelId === 'modelscope-intl')) {
          const base = prepared.url.replace(/\/images\/(generations|edits)$/, '');
          const ep: '/images/generations' | '/images/edits' =
            protocol === 'images-edits' ? '/images/edits' : '/images/generations';
          const imgRes = await executeModelScopeAsyncImage({
            transport: deps.transport,
            account: lease.account,
            baseUrl: base,
            endpointPath: ep,
            headers: prepared.headers,
            body: prepared.body,
            signal: abortController.signal,
          });
          const latencyMs = Date.now() - startMs;
          attemptsTrace.push({
            attempt: attempt + 1,
            channelId: lease.channelId,
            accountId: lease.account.id,
            accountName: lease.account.name,
            proxyLabel,
            statusCode: imgRes.status,
            latencyMs,
            error: imgRes.status >= 400 ? JSON.stringify(imgRes.data).slice(0, 200) : null,
            stickyHit: lease.stickyHit,
          });
          safeRecordRequest(
            {
              channelId: lease.channelId,
              accountId: lease.account.id,
              proxyId: lease.account.proxyId,
              proxyLabel,
              model: requestedModel,
              upstreamModel: lease.upstreamModel,
              routeSource,
              statusCode: imgRes.status,
              inputTokens: 0,
              outputTokens: 0,
              cachedTokens: 0,
              latencyMs,
              ttftMs: latencyMs,
              apiKeyId: apiKey?.id ?? null,
              apiKeyName: auth?.keyLabel ?? null,
              isTest,
              trace: [...attemptsTrace],
              disguiseReport: `${prepared.disguiseReport} [Async Image Poll]`,
              errorMsg: imgRes.status >= 400 ? JSON.stringify(imgRes.data).slice(0, 200) : null,
            },
            apiKey
          );
          if (imgRes.status >= 200 && imgRes.status < 300) {
            exposeHeaders(reply.code(imgRes.status), attemptsTrace.length).send(imgRes.data);
            return;
          }
          // Non-uncertain submit error (e.g. 429/401) can rotate; 400 returns immediately
          if (imgRes.status >= 400 && imgRes.status < 500 && imgRes.status !== 401 && imgRes.status !== 403 && imgRes.status !== 429) {
            releaseOutcome = { cancelled: true };
            reply.code(imgRes.status).send(imgRes.data);
            return;
          }
          excludedAccountIds.add(lease.account.id);
          lastErrorStatus = imgRes.status;
          lastErrorBody = imgRes.data;
          releaseOutcome = isTest
            ? { cancelled: true }
            : { failed: true, is429: imgRes.status === 429, rateLimited: imgRes.status === 429, cooldownMs: 60_000, breakSticky: true };
          continue;
        }

        // ── Path B: Unified Streaming / Translated / Stream-Aggregated Pipeline ─
        const needsCrossProtocolTranslation =
          !isImageReq &&
          ((protocol === 'anthropic' && upstreamProto !== 'anthropic-messages') ||
            (protocol === 'openai' && upstreamProto !== 'openai-chat') ||
            protocol === 'responses');
        const useStreamPipeline =
          !isImageReq &&
          (clientWantsStream || Boolean(prepared.forceUpstreamStream) || needsCrossProtocolTranslation);

        if (useStreamPipeline) {
          // Ensure upstream body requests stream:true and accepts SSE when streaming pipeline is active
          const streamPrepared = (p: ReturnType<typeof buildPrepared>) => ({
            ...p,
            headers: { ...p.headers, Accept: 'text/event-stream' },
            body: { ...p.body, stream: true },
          });
          prepared = streamPrepared(prepared);

          let upstreamRes = await deps.transport.requestStream(lease.account, {
            method: prepared.method,
            url: prepared.url,
            headers: prepared.headers,
            body: prepared.body,
            signal: abortController.signal,
          });

          if (upstreamRes.status < 200 || upstreamRes.status >= 300) {
            const parseStreamErr = (raw?: string): unknown => {
              try {
                return JSON.parse(raw || '{}');
              } catch {
                return raw || '';
              }
            };
            let parsedErr: unknown = parseStreamErr(upstreamRes.rawErrorText);
            let errKind = pod.classifyUpstreamError(upstreamRes.status, parsedErr);

            if (errKind === 'content_blocked') {
              prepared = streamPrepared(buildPrepared(true));
              upstreamRes = await deps.transport.requestStream(lease.account, {
                method: prepared.method,
                url: prepared.url,
                headers: prepared.headers,
                body: prepared.body,
                signal: abortController.signal,
              });
            } else if (errKind === 'token_expired' && (await tryRefreshToken())) {
              prepared = streamPrepared(buildPrepared(false));
              upstreamRes = await deps.transport.requestStream(lease.account, {
                method: prepared.method,
                url: prepared.url,
                headers: prepared.headers,
                body: prepared.body,
                signal: abortController.signal,
              });
            }

            if (upstreamRes.status < 200 || upstreamRes.status >= 300) {
              parsedErr = parseStreamErr(upstreamRes.rawErrorText);
              errKind = pod.classifyUpstreamError(upstreamRes.status, parsedErr);
              const errSnippet = String(upstreamRes.rawErrorText || '').slice(0, 300);
              attemptsTrace.push({
                attempt: attempt + 1,
                channelId: lease.channelId,
                accountId: lease.account.id,
                accountName: lease.account.name,
                proxyLabel,
                statusCode: upstreamRes.status,
                latencyMs: Date.now() - startMs,
                error: errSnippet,
                stickyHit: lease.stickyHit,
              });
              safeRecordRequest(
                {
                  channelId: lease.channelId,
                  accountId: lease.account.id,
                  proxyId: lease.account.proxyId,
                  proxyLabel,
                  model: requestedModel,
                  upstreamModel: lease.upstreamModel,
                  routeSource,
                  statusCode: upstreamRes.status,
                  inputTokens: 0,
                  outputTokens: 0,
                  cachedTokens: 0,
                  latencyMs: Date.now() - startMs,
                  apiKeyId: apiKey?.id ?? null,
                  apiKeyName: auth?.keyLabel ?? null,
                  isTest,
                  trace: [...attemptsTrace],
                  disguiseReport: prepared.disguiseReport,
                  errorMsg: errSnippet,
                  debugReqJson: shouldCaptureDebug(true) ? buildRedactedDebugReq(prepared) : null,
                  debugResJson: shouldCaptureDebug(true)
                    ? buildRedactedDebugRes(upstreamRes.status, parsedErr)
                    : null,
                },
                apiKey
              );
              // Do NOT blindly retry 4 accounts on fatal client 400/404/422 errors
              if (
                errKind === 'fatal' &&
                upstreamRes.status >= 400 &&
                upstreamRes.status < 500 &&
                upstreamRes.status !== 408 &&
                upstreamRes.status !== 429
              ) {
                releaseOutcome = { cancelled: true };
                reply
                  .code(upstreamRes.status)
                  .send(typeof parsedErr === 'object' && parsedErr ? parsedErr : formatProtocolError(protocol, errSnippet));
                return;
              }
              excludedAccountIds.add(lease.account.id);
              lastErrorStatus = upstreamRes.status || 502;
              lastErrorBody = typeof parsedErr === 'object' && parsedErr ? parsedErr : formatProtocolError(protocol, errSnippet);
              releaseOutcome = isTest
                ? { cancelled: true }
                : {
                    rateLimited: errKind === 'quota_limited' || errKind === 'token_expired',
                    is429: upstreamRes.status === 429 || errKind === 'quota_limited',
                    failed: true,
                    cooldownMs: errKind === 'quota_limited' ? 60_000 : 30_000,
                    reason: errSnippet.slice(0, 120),
                    breakSticky: true,
                  };
              continue;
            }
          }

          // Parse upstream wire SSE into canonical events + Idle Stall Guard + First-Chunk Gate!
          const guardedChunks = withIdleStallGuard(upstreamRes.stream, STREAM_IDLE_STALL_MS, () =>
            abortController.abort()
          );
          const stripNewlineHeartbeats =
            lease.channelId === 'workbuddy-cn' ||
            lease.channelId === 'workbuddy-intl' ||
            lease.channelId === 'autoclaw-cn' ||
            lease.channelId === 'autoclaw-intl';
          const canonicalEvents = parseUpstreamStreamToCanonical(upstreamProto, guardedChunks, {
            filterLeadingNewlineHeartbeats: stripNewlineHeartbeats,
          });
          const gated = await openGatedCanonicalStream(canonicalEvents);
          const ttftMs = Date.now() - startMs;

          if (!clientWantsStream) {
            // Non-streaming client: aggregate canonical stream cleanly into OpenAI / Anthropic / Responses JSON
            const { payload, usage } = await aggregateCanonicalStreamToJson(
              protocol,
              gated.stream,
              requestedModel
            );
            const latencyMs = Date.now() - startMs;
            attemptsTrace.push({
              attempt: attempt + 1,
              channelId: lease.channelId,
              accountId: lease.account.id,
              accountName: lease.account.name,
              proxyLabel,
              statusCode: 200,
              latencyMs,
              stickyHit: lease.stickyHit,
            });
            safeRecordRequest(
              {
                channelId: lease.channelId,
                accountId: lease.account.id,
                proxyId: lease.account.proxyId,
                proxyLabel,
                model: requestedModel,
                upstreamModel: lease.upstreamModel,
                routeSource,
                statusCode: 200,
                inputTokens: usage.input,
                outputTokens: usage.output,
                cachedTokens: usage.cached,
                latencyMs,
                ttftMs,
                apiKeyId: apiKey?.id ?? null,
                apiKeyName: auth?.keyLabel ?? null,
                isTest,
                trace: [...attemptsTrace],
                disguiseReport: prepared.disguiseReport,
                errorMsg: null,
                debugReqJson: shouldCaptureDebug(false) ? buildRedactedDebugReq(prepared) : null,
                debugResJson: shouldCaptureDebug(false) ? buildRedactedDebugRes(200, payload) : null,
              },
              apiKey
            );
            exposeHeaders(reply.code(200), attemptsTrace.length).send(payload);
            return;
          }

          // Streaming client: now that First-Chunk Gate passed, commit HTTP 200 SSE headers & stream translated frames
          leaseTransferredToStream = true;
          const usageState = { input: 0, output: 0, cached: 0 };
          const formattedOut = formatCanonicalStreamForClient(
            protocol,
            gated.stream,
            requestedModel,
            (u) => {
              usageState.input = u.input;
              usageState.output = u.output;
              usageState.cached = u.cached;
            }
          );
          await pipeFormattedStreamToReply({
            stream: formattedOut,
            req,
            reply,
            abortController,
            onClientClose,
            inFlightId,
            lease,
            proxyLabel,
            requestedModel,
            routeSource,
            disguiseReport: prepared.disguiseReport,
            startMs,
            ttftMs,
            usageState,
            apiKey,
            keyLabel: auth?.keyLabel ?? null,
            isTest: Boolean(isTest),
            priorAttempts: attemptsTrace,
          });
          return;
        }

        // ── Path C: Direct Non-Streaming Same-Protocol JSON ──────────────────
        let res = await deps.transport.requestJson<any>(lease.account, {
          method: prepared.method,
          url: prepared.url,
          headers: prepared.headers,
          body: prepared.body,
          signal: abortController.signal,
        });

        if (res.status < 200 || res.status >= 300) {
          let errKind = pod.classifyUpstreamError(res.status, res.data ?? res.rawText);
          if (errKind === 'content_blocked') {
            prepared = buildPrepared(true);
            res = await deps.transport.requestJson<any>(lease.account, {
              method: prepared.method,
              url: prepared.url,
              headers: prepared.headers,
              body: prepared.body,
              signal: abortController.signal,
            });
          } else if (errKind === 'token_expired' && (await tryRefreshToken())) {
            prepared = buildPrepared(false);
            res = await deps.transport.requestJson<any>(lease.account, {
              method: prepared.method,
              url: prepared.url,
              headers: prepared.headers,
              body: prepared.body,
              signal: abortController.signal,
            });
          }

          if (res.status < 200 || res.status >= 300) {
            errKind = pod.classifyUpstreamError(res.status, res.data ?? res.rawText);
            const errSnippet = res.rawText.slice(0, 300);
            attemptsTrace.push({
              attempt: attempt + 1,
              channelId: lease.channelId,
              accountId: lease.account.id,
              accountName: lease.account.name,
              proxyLabel,
              statusCode: res.status,
              latencyMs: Date.now() - startMs,
              error: errSnippet,
              stickyHit: lease.stickyHit,
            });
            safeRecordRequest(
              {
                channelId: lease.channelId,
                accountId: lease.account.id,
                proxyId: lease.account.proxyId,
                proxyLabel,
                model: requestedModel,
                upstreamModel: lease.upstreamModel,
                routeSource,
                statusCode: res.status,
                inputTokens: 0,
                outputTokens: 0,
                cachedTokens: 0,
                latencyMs: Date.now() - startMs,
                apiKeyId: apiKey?.id ?? null,
                apiKeyName: auth?.keyLabel ?? null,
                isTest,
                trace: [...attemptsTrace],
                disguiseReport: prepared.disguiseReport,
                errorMsg: errSnippet,
                debugReqJson: shouldCaptureDebug(true) ? buildRedactedDebugReq(prepared) : null,
                debugResJson: shouldCaptureDebug(true)
                  ? buildRedactedDebugRes(res.status, res.data ?? res.rawText)
                  : null,
              },
              apiKey
            );
            if (
              errKind === 'fatal' &&
              res.status >= 400 &&
              res.status < 500 &&
              res.status !== 408 &&
              res.status !== 429
            ) {
              releaseOutcome = { cancelled: true };
              reply.code(res.status).send(res.data ?? formatProtocolError(protocol, errSnippet));
              return;
            }
            excludedAccountIds.add(lease.account.id);
            lastErrorStatus = res.status || 502;
            lastErrorBody = res.data ?? formatProtocolError(protocol, errSnippet);
            releaseOutcome = isTest
              ? { cancelled: true }
              : {
                  rateLimited: errKind === 'quota_limited' || errKind === 'token_expired',
                  is429: res.status === 429 || errKind === 'quota_limited',
                  failed: true,
                  cooldownMs: errKind === 'quota_limited' ? 60_000 : 30_000,
                  reason: errSnippet.slice(0, 120),
                  breakSticky: true,
                };
            continue;
          }
        }

        const latencyMs = Date.now() - startMs;
        const usage = extractUsageTokens(res.data);
        const outPayload =
          res.data && typeof res.data === 'object' && !Array.isArray(res.data) && !isImageReq
            ? { ...res.data, model: requestedModel }
            : res.data ?? res.rawText;

        attemptsTrace.push({
          attempt: attempt + 1,
          channelId: lease.channelId,
          accountId: lease.account.id,
          accountName: lease.account.name,
          proxyLabel,
          statusCode: res.status,
          latencyMs,
          stickyHit: lease.stickyHit,
        });
        safeRecordRequest(
          {
            channelId: lease.channelId,
            accountId: lease.account.id,
            proxyId: lease.account.proxyId,
            proxyLabel,
            model: requestedModel,
            upstreamModel: lease.upstreamModel,
            routeSource,
            statusCode: res.status,
            inputTokens: usage.input,
            outputTokens: usage.output,
            cachedTokens: usage.cached,
            latencyMs,
            ttftMs: latencyMs,
            apiKeyId: apiKey?.id ?? null,
            apiKeyName: auth?.keyLabel ?? null,
            isTest,
            trace: [...attemptsTrace],
            disguiseReport: prepared.disguiseReport,
            errorMsg: null,
            debugReqJson: shouldCaptureDebug(false) ? buildRedactedDebugReq(prepared) : null,
            debugResJson: shouldCaptureDebug(false) ? buildRedactedDebugRes(res.status, outPayload) : null,
          },
          apiKey
        );
        exposeHeaders(reply.code(res.status), attemptsTrace.length).send(outPayload);
        return;
      } catch (err: any) {
        if (err?.name === 'AbortError' || abortController.signal.aborted || req.raw.destroyed || req.raw.aborted) {
          releaseOutcome = { cancelled: true };
          return;
        }
        const msg = err?.message || String(err);
        const statusCode =
          err instanceof UpstreamStreamError || err instanceof UncertainImageChargeError
            ? err.statusCode
            : 502;
        attemptsTrace.push({
          attempt: attempt + 1,
          channelId: lease.channelId,
          accountId: lease.account.id,
          accountName: lease.account.name,
          proxyLabel,
          statusCode,
          latencyMs: Date.now() - startMs,
          error: msg,
          stickyHit: lease.stickyHit,
        });
        safeRecordRequest(
          {
            channelId: lease.channelId,
            accountId: lease.account.id,
            proxyId: lease.account.proxyId,
            proxyLabel,
            model: requestedModel,
            upstreamModel: lease.upstreamModel,
            routeSource,
            statusCode,
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            latencyMs: Date.now() - startMs,
            apiKeyId: apiKey?.id ?? null,
            apiKeyName: auth?.keyLabel ?? null,
            isTest,
            trace: [...attemptsTrace],
            disguiseReport: null,
            errorMsg: msg,
          },
          apiKey
        );
        // Anti-double-charge guard: NEVER retry an uncertain image generation/edit task!
        if (err instanceof UncertainImageChargeError) {
          releaseOutcome = { cancelled: true };
          reply.code(502).send(formatProtocolError(protocol, msg));
          return;
        }
        excludedAccountIds.add(lease.account.id);
        lastErrorStatus = statusCode;
        lastErrorBody = formatProtocolError(protocol, msg || '上游或代理连接失败');
        releaseOutcome = isTest
          ? { cancelled: true }
          : {
              failed: true,
              is429: statusCode === 429,
              rateLimited:
                statusCode === 429 ||
                err?.name === 'EgressProxyUnreachableError' ||
                err?.name === 'EgressProxyMissingError',
              cooldownMs: 30_000,
              reason: msg.slice(0, 120),
              breakSticky: true,
            };
      } finally {
        if (!leaseTransferredToStream) {
          deps.router.unregisterInFlightRequest(inFlightId);
          req.raw.off('close', onClientClose);
          deps.router.releaseLease(lease, releaseOutcome);
        }
      }
    }

    reply.code(lastErrorStatus).send(lastErrorBody);
  }

  async function pipeFormattedStreamToReply(ctx: {
    stream: AsyncIterable<string>;
    req: FastifyRequest;
    reply: FastifyReply;
    abortController: AbortController;
    onClientClose: () => void;
    inFlightId: string;
    lease: RouteLease;
    proxyLabel: string;
    requestedModel: string;
    routeSource: 'channel' | 'global' | 'test';
    disguiseReport: string;
    startMs: number;
    ttftMs: number;
    usageState: { input: number; output: number; cached: number };
    apiKey: GatewayApiKeyRecord | null;
    keyLabel: string | null;
    isTest: boolean;
    priorAttempts: RequestAttemptTrace[];
  }): Promise<void> {
    const {
      stream,
      req,
      reply,
      abortController,
      onClientClose,
      inFlightId,
      lease,
      proxyLabel,
      requestedModel,
      routeSource,
      disguiseReport,
      startMs,
      ttftMs,
      usageState,
      apiKey,
      keyLabel,
      isTest,
      priorAttempts,
    } = ctx;

    const reqOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    const onReplyClose = () => abortController.abort();
    let streamErr: string | null = null;

    try {
      const sseHeaders: Record<string, string> = {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'Access-Control-Allow-Origin': reqOrigin || '*',
        'Access-Control-Expose-Headers':
          'X-CPH-Channel,X-CPH-Account,X-CPH-Proxy,X-CPH-Upstream-Model,X-CPH-Sticky,X-CPH-Attempts',
        'X-CPH-Channel': lease.channelId,
        'X-CPH-Account': encodeURIComponent(lease.account.name),
        'X-CPH-Proxy': encodeURIComponent(proxyLabel),
        'X-CPH-Upstream-Model': lease.upstreamModel,
        'X-CPH-Sticky': lease.stickyHit ? 'hit' : 'miss',
        'X-CPH-Attempts': String(priorAttempts.length + 1),
      };
      if (reqOrigin && reqOrigin !== '*') {
        sseHeaders['Access-Control-Allow-Credentials'] = 'true';
      }
      reply.hijack();
      reply.raw.writeHead(200, sseHeaders);
      reply.raw.once('close', onReplyClose);

      for await (const chunk of stream) {
        if (reply.raw.destroyed || abortController.signal.aborted) break;
        reply.raw.write(chunk);
      }
    } catch (err: any) {
      if (!abortController.signal.aborted) {
        streamErr = err?.message || String(err);
      }
    } finally {
      deps.router.unregisterInFlightRequest(inFlightId);
      req.raw.off('close', onClientClose);
      reply.raw.off('close', onReplyClose);
      try {
        if (!reply.raw.writableEnded) {
          reply.raw.end();
        }
      } catch {
        // ignore close race
      }
      const totalLatency = Date.now() - startMs;
      const finalTrace: RequestAttemptTrace[] = [
        ...priorAttempts,
        {
          attempt: priorAttempts.length + 1,
          channelId: lease.channelId,
          accountId: lease.account.id,
          accountName: lease.account.name,
          proxyLabel,
          statusCode: streamErr ? 502 : 200,
          latencyMs: totalLatency,
          error: streamErr,
          stickyHit: lease.stickyHit,
        },
      ];
      deps.router.releaseLease(
        lease,
        streamErr
          ? isTest
            ? { cancelled: true }
            : { failed: true, breakSticky: true, reason: streamErr.slice(0, 120) }
          : undefined
      );
      safeRecordRequest(
        {
          channelId: lease.channelId,
          accountId: lease.account.id,
          proxyId: lease.account.proxyId,
          proxyLabel,
          model: requestedModel,
          upstreamModel: lease.upstreamModel,
          routeSource,
          statusCode: streamErr ? 502 : 200,
          inputTokens: usageState.input,
          outputTokens: usageState.output,
          cachedTokens: usageState.cached,
          latencyMs: totalLatency,
          ttftMs,
          apiKeyId: apiKey?.id ?? null,
          apiKeyName: keyLabel,
          isTest,
          trace: finalTrace,
          disguiseReport,
          errorMsg: streamErr,
        },
        apiKey
      );
    }
  }

  // ── 1. Unified Global Smart Router Gateway (/v1/*) ──────────────────
  app.get('/v1/models', async (req, reply) => {
    const auth = authenticateGlobalGateway(req, reply);
    if (!auth.ok) return;

    const seen = new Set<string>();
    const list: Array<Record<string, unknown>> = [];
    const allowedCh =
      auth.apiKey && auth.apiKey.allowedChannels.length > 0 ? new Set(auth.apiKey.allowedChannels) : null;
    const allowedMod =
      auth.apiKey && auth.apiKey.allowedModels.length > 0
        ? new Set(auth.apiKey.allowedModels.map((m) => m.toLowerCase()))
        : null;

    for (const r of deps.routerRepo.listAll()) {
      if (!r.enabled) continue;
      if (allowedCh && !r.targets.some((t) => t.enabled && allowedCh.has(t.channelId))) continue;
      if (allowedMod && !allowedMod.has(r.unifiedModel.toLowerCase())) continue;
      if (!seen.has(r.unifiedModel)) {
        seen.add(r.unifiedModel);
        list.push({
          id: r.unifiedModel,
          object: 'model',
          created: Math.floor(r.createdAt / 1000),
          owned_by: 'channel-proxy-hub',
        });
      }
    }

    for (const cid of CHANNEL_IDS) {
      if (allowedCh && !allowedCh.has(cid)) continue;
      for (const m of deps.modelRepo.listByChannel(cid)) {
        if (!m.enabled) continue;
        if (allowedMod && !allowedMod.has(m.modelId.toLowerCase())) continue;
        if (!seen.has(m.modelId)) {
          seen.add(m.modelId);
          const caps = m.capabilities || {};
          list.push({
            id: m.modelId,
            object: 'model',
            created: Math.floor(Date.now() / 1000),
            owned_by: cid,
            ...(m.displayName && m.displayName !== m.modelId ? { name: m.displayName } : {}),
            ...(caps.credits ? { credits: caps.credits } : {}),
            ...(caps.maxInputTokens ? { max_input_tokens: caps.maxInputTokens } : {}),
            ...(caps.maxOutputTokens ? { max_output_tokens: caps.maxOutputTokens } : {}),
            ...(typeof caps.vision === 'boolean' ? { supports_images: caps.vision } : {}),
            ...(typeof caps.reasoning === 'boolean' ? { supports_reasoning: caps.reasoning } : {}),
            ...(typeof caps.tools === 'boolean' ? { supports_tool_call: caps.tools } : {}),
          });
        }
      }
    }

    return { object: 'list', data: list };
  });

  app.post('/v1/chat/completions', async (req, reply) => {
    const auth = authenticateGlobalGateway(req, reply);
    if (!auth.ok) return;
    await dispatchRequest({ req, reply, routeSource: 'global', protocol: 'openai', auth });
  });

  app.post('/v1/messages', async (req, reply) => {
    const auth = authenticateGlobalGateway(req, reply);
    if (!auth.ok) return;
    await dispatchRequest({ req, reply, routeSource: 'global', protocol: 'anthropic', auth });
  });

  app.post('/v1/messages/count_tokens', async (req, reply) => {
    const auth = authenticateGlobalGateway(req, reply);
    if (!auth.ok) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    return { input_tokens: estimateAnthropicInputTokens(body) };
  });

  app.post('/v1/responses', async (req, reply) => {
    const auth = authenticateGlobalGateway(req, reply);
    if (!auth.ok) return;
    await dispatchRequest({ req, reply, routeSource: 'global', protocol: 'responses', auth });
  });

  app.post('/v1/images/generations', async (req, reply) => {
    const auth = authenticateGlobalGateway(req, reply);
    if (!auth.ok) return;
    await dispatchRequest({ req, reply, routeSource: 'global', protocol: 'images', auth });
  });

  app.post('/v1/images/edits', async (req, reply) => {
    const auth = authenticateGlobalGateway(req, reply);
    if (!auth.ok) return;
    await dispatchRequest({ req, reply, routeSource: 'global', protocol: 'images-edits', auth });
  });

  // ── 2. Real-Pipeline Interactive Model Tester (Admin Console API) ───
  app.post('/api/test-model', async (req, reply) => {
    const body = (req.body as Record<string, any>) || {};
    const rawChannel = body.channelId ? String(body.channelId).trim() : '';
    const forcedChannelId = rawChannel && isChannelId(rawChannel) ? rawChannel : undefined;
    const pinnedAccountId = body.accountId ? String(body.accountId).trim() : undefined;
    if (pinnedAccountId && !forcedChannelId) {
      return reply.code(400).send({ error: '指定测试账号 accountId 时必须同时提供有效的 channelId' });
    }
    const protocol: ClientProtocol =
      body.protocol === 'anthropic'
        ? 'anthropic'
        : body.protocol === 'responses'
        ? 'responses'
        : body.protocol === 'images'
        ? 'images'
        : 'openai';

    await dispatchRequest({
      req,
      reply,
      routeSource: 'test',
      forcedChannelId,
      pinnedAccountId,
      ignoreModelGate: true,
      isTest: true,
      protocol,
      auth: { ok: true, apiKey: null, keyLabel: '控制台实测' },
    });
  });

  // ── 3. Backward-Compatible Channel Routes (/:channelId/v1/*) ────────
  app.get('/:channelId/v1/models', async (req, reply) => {
    const cid = String((req.params as Record<string, string>).channelId || '');
    if (!isChannelId(cid)) return reply.code(404).send({ error: `未知专区: ${cid}` });
    const auth = enforceChannelKey(cid, req, reply);
    if (!auth.ok) return;
    if (
      auth.apiKey &&
      auth.apiKey.allowedChannels.length > 0 &&
      !auth.apiKey.allowedChannels.includes(cid)
    ) {
      return reply
        .code(403)
        .send(formatProtocolError('openai', `当前 API Key (${auth.apiKey.name}) 未授权访问专区 "${cid}"`, 'permission_error'));
    }
    const allowedMod =
      auth.apiKey && auth.apiKey.allowedModels.length > 0
        ? new Set(auth.apiKey.allowedModels.map((m) => m.toLowerCase()))
        : null;
    const models = deps.modelRepo
      .listByChannel(cid)
      .filter((m) => m.enabled && (!allowedMod || allowedMod.has(m.modelId.toLowerCase())));
    return {
      object: 'list',
      data: models.map((m) => {
        const caps = m.capabilities || {};
        return {
          id: m.modelId,
          object: 'model',
          owned_by: cid,
          ...(m.displayName && m.displayName !== m.modelId ? { name: m.displayName } : {}),
          ...(caps.credits ? { credits: caps.credits } : {}),
          ...(caps.maxInputTokens ? { max_input_tokens: caps.maxInputTokens } : {}),
          ...(caps.maxOutputTokens ? { max_output_tokens: caps.maxOutputTokens } : {}),
          ...(typeof caps.vision === 'boolean' ? { supports_images: caps.vision } : {}),
          ...(typeof caps.reasoning === 'boolean' ? { supports_reasoning: caps.reasoning } : {}),
          ...(typeof caps.tools === 'boolean' ? { supports_tool_call: caps.tools } : {}),
        };
      }),
    };
  });

  app.post('/:channelId/v1/chat/completions', async (req, reply) => {
    const cid = String((req.params as Record<string, string>).channelId || '');
    if (!isChannelId(cid)) return reply.code(404).send({ error: `未知专区: ${cid}` });
    const auth = enforceChannelKey(cid, req, reply);
    if (!auth.ok) return;
    await dispatchRequest({ req, reply, routeSource: 'channel', forcedChannelId: cid, protocol: 'openai', auth });
  });

  app.post('/:channelId/v1/messages', async (req, reply) => {
    const cid = String((req.params as Record<string, string>).channelId || '');
    if (!isChannelId(cid)) return reply.code(404).send({ error: `未知专区: ${cid}` });
    const auth = enforceChannelKey(cid, req, reply);
    if (!auth.ok) return;
    await dispatchRequest({ req, reply, routeSource: 'channel', forcedChannelId: cid, protocol: 'anthropic', auth });
  });

  app.post('/:channelId/v1/messages/count_tokens', async (req, reply) => {
    const cid = String((req.params as Record<string, string>).channelId || '');
    if (!isChannelId(cid)) return reply.code(404).send({ error: `未知专区: ${cid}` });
    const auth = enforceChannelKey(cid, req, reply);
    if (!auth.ok) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    return { input_tokens: estimateAnthropicInputTokens(body) };
  });

  app.post('/:channelId/v1/responses', async (req, reply) => {
    const cid = String((req.params as Record<string, string>).channelId || '');
    if (!isChannelId(cid)) return reply.code(404).send({ error: `未知专区: ${cid}` });
    const auth = enforceChannelKey(cid, req, reply);
    if (!auth.ok) return;
    await dispatchRequest({ req, reply, routeSource: 'channel', forcedChannelId: cid, protocol: 'responses', auth });
  });

  app.post('/:channelId/v1/images/generations', async (req, reply) => {
    const cid = String((req.params as Record<string, string>).channelId || '');
    if (!isChannelId(cid)) return reply.code(404).send({ error: `未知专区: ${cid}` });
    const auth = enforceChannelKey(cid, req, reply);
    if (!auth.ok) return;
    await dispatchRequest({ req, reply, routeSource: 'channel', forcedChannelId: cid, protocol: 'images', auth });
  });

  app.post('/:channelId/v1/images/edits', async (req, reply) => {
    const cid = String((req.params as Record<string, string>).channelId || '');
    if (!isChannelId(cid)) return reply.code(404).send({ error: `未知专区: ${cid}` });
    const auth = enforceChannelKey(cid, req, reply);
    if (!auth.ok) return;
    await dispatchRequest({ req, reply, routeSource: 'channel', forcedChannelId: cid, protocol: 'images-edits', auth });
  });
}
