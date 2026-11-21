import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isChannelId, type ChannelId, type ChannelPod } from '../types/channel.js';
import type { AccountRepo } from '../db/repos/account-repo.js';
import type { ProxyRepo } from '../db/repos/proxy-repo.js';
import type { ModelRepo } from '../db/repos/model-repo.js';
import type { ConfigRepo } from '../db/repos/config-repo.js';
import type { RouterRepo } from '../db/repos/router-repo.js';
import type { StatsRepo } from '../db/repos/stats-repo.js';
import type { AccountTransport } from '../core/egress/account-transport.js';
import {
  GlobalSmartRouter,
  NoAvailableAccountError,
  type RouteLease,
} from '../core/router/global-smart-router.js';
import { SingleFlightRefreshMutex } from '../core/router/single-flight-refresh.js';
import { getAdminPassword, timingSafeEqualStr } from '../core/auth/admin-auth.js';

export interface ProxyGatewayDeps {
  registry: Record<ChannelId, ChannelPod>;
  accountRepo: AccountRepo;
  proxyRepo: ProxyRepo;
  modelRepo: ModelRepo;
  configRepo: ConfigRepo;
  routerRepo: RouterRepo;
  statsRepo: StatsRepo;
  transport: AccountTransport;
  router: GlobalSmartRouter;
  refreshMutex: SingleFlightRefreshMutex;
}

function extractGatewayKey(req: FastifyRequest): string {
  const auth = String(req.headers.authorization || '').trim();
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  const xApiKey = String(req.headers['x-api-key'] || '').trim();
  if (xApiKey) return xApiKey;
  return '';
}

function extractSessionKey(req: FastifyRequest, body: Record<string, unknown>): string | undefined {
  for (const h of ['x-session-id', 'x-conversation-id', 'x-client-session-id']) {
    const val = req.headers[h];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  if (typeof body.prompt_cache_key === 'string' && body.prompt_cache_key.trim()) {
    return body.prompt_cache_key.trim();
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

class SseUsageAccumulator {
  private lineBuf = '';
  usage = { input: 0, output: 0, cached: 0 };

  feed(chunk: string): void {
    this.lineBuf += chunk;
    const lines = this.lineBuf.split('\n');
    this.lineBuf = lines.pop() ?? '';
    for (const line of lines) {
      this.processLine(line);
    }
  }

  flush(): void {
    if (this.lineBuf.trim()) {
      this.processLine(this.lineBuf);
      this.lineBuf = '';
    }
  }

  private processLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const jsonPart = trimmed.slice(5).trim();
    if (!jsonPart || jsonPart === '[DONE]') return;
    try {
      const obj = JSON.parse(jsonPart);
      const u = obj?.usage ? extractUsageTokens(obj) : obj?.message?.usage ? extractUsageTokens(obj.message) : null;
      if (u) {
        // Merge non-zero values so Anthropic message_delta never zeroes input_tokens from message_start
        if (u.input > 0) this.usage.input = u.input;
        if (u.output > 0) this.usage.output = u.output;
        if (u.cached > 0) this.usage.cached = u.cached;
      }
    } catch {
      // ignore non-JSON data line
    }
  }
}

export function registerProxyGatewayRoutes(app: FastifyInstance, deps: ProxyGatewayDeps): void {
  const safeRecordRequest = (entry: Parameters<StatsRepo['recordRequest']>[0]) => {
    try {
      deps.statsRepo.recordRequest(entry);
    } catch {
      // Never let SQLite write error skip releasing concurrency lease
    }
  };

  const enforceGlobalKey = (req: FastifyRequest, reply: FastifyReply): boolean => {
    const required = (process.env.GLOBAL_GATEWAY_KEY || '').trim();
    if (required) {
      const got = extractGatewayKey(req);
      if (!got || !timingSafeEqualStr(got, required)) {
        reply.code(401).send({ error: { message: '全局网关 API Key 无效', type: 'authentication_error' } });
        return false;
      }
      return true;
    }
    // On public Linux deployments where ADMIN_PASSWORD is set, fail-safe unless ALLOW_PUBLIC_GATEWAY=true
    if (getAdminPassword() && process.env.ALLOW_PUBLIC_GATEWAY !== 'true') {
      reply.code(401).send({
        error: {
          message: '服务器已启用安全模式，请设置 GLOBAL_GATEWAY_KEY（或显式设置 ALLOW_PUBLIC_GATEWAY=true）',
          type: 'authentication_error',
        },
      });
      return false;
    }
    return true;
  };

  const enforceChannelKey = (channelId: ChannelId, req: FastifyRequest, reply: FastifyReply): boolean => {
    const requireAuth =
      process.env.REQUIRE_CHANNEL_API_KEY === 'true' ||
      (Boolean(getAdminPassword()) && process.env.ALLOW_PUBLIC_GATEWAY !== 'true');
    if (!requireAuth) return true;
    const cfg = deps.configRepo.getOrCreate(channelId);
    const got = extractGatewayKey(req);
    if (!got || !timingSafeEqualStr(got, cfg.apiKey)) {
      reply.code(401).send({ error: { message: `专区 [${channelId}] API Key 无效`, type: 'authentication_error' } });
      return false;
    }
    return true;
  };

  async function dispatchRequest(params: {
    req: FastifyRequest;
    reply: FastifyReply;
    routeSource: 'channel' | 'global';
    forcedChannelId?: ChannelId;
    protocol: 'openai' | 'anthropic' | 'images';
  }): Promise<void> {
    const { req, reply, routeSource, forcedChannelId, protocol } = params;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const requestedModel = String(body.model || '').trim();
    if (!requestedModel) {
      reply.code(400).send({ error: { message: '请求体缺少 model 字段', type: 'invalid_request_error' } });
      return;
    }

    // If channel direct endpoint, enforce disabled model checks cleanly
    let forcedUpstreamModel = requestedModel;
    if (forcedChannelId) {
      const anyMatch = deps.modelRepo.findAnyByModelOrAlias(forcedChannelId, requestedModel);
      if (anyMatch && !anyMatch.enabled) {
        reply.code(404).send({
          error: { message: `模型 "${requestedModel}" 在专区 [${forcedChannelId}] 中已被禁用`, type: 'not_found_error' },
        });
        return;
      }
      if (anyMatch) forcedUpstreamModel = anyMatch.upstreamId;
    }

    const stream = protocol === 'images' ? false : Boolean(body.stream);
    const sessionKey = extractSessionKey(req, body);
    const excludedAccountIds = new Set<string>();
    const refreshedAccountIds = new Set<string>();
    const maxAttempts = 4;
    let lastErrorStatus = 502;
    let lastErrorBody: unknown = { error: { message: '无可用上游账号' } };

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let lease: RouteLease;
      try {
        if (forcedChannelId) {
          const cfg = deps.configRepo.getOrCreate(forcedChannelId);
          lease = await deps.router.acquireChannelLease(forcedChannelId, forcedUpstreamModel, {
            strategy: cfg.loadBalanceStrategy,
            stickyTtlSec: cfg.sessionAffinityTtlSec,
            sessionKey,
            messages: Array.isArray(body.messages) ? body.messages : undefined,
            system: body.system,
            excludeAccountIds: excludedAccountIds,
            queueTimeoutMsOverride: attempt > 0 ? 0 : undefined,
          });
        } else {
          lease = await deps.router.acquireRouteLease(requestedModel, {
            sessionKey,
            messages: Array.isArray(body.messages) ? body.messages : undefined,
            system: body.system,
            excludeAccountIds: excludedAccountIds,
            queueTimeoutMsOverride: attempt > 0 ? 0 : undefined,
          });
        }
      } catch (err: any) {
        if (err instanceof NoAvailableAccountError) {
          reply.code(attempt > 0 ? lastErrorStatus : err.statusCode).send(
            attempt > 0
              ? lastErrorBody
              : { error: { message: err.message, type: 'rate_limit_or_unavailable' } }
          );
          return;
        }
        throw err;
      }

      const pod = deps.registry[lease.channelId];
      const proxy =
        lease.account.proxyMode === 'bound' && lease.account.proxyId
          ? deps.proxyRepo.getById(lease.channelId, lease.account.proxyId)
          : null;
      const startMs = Date.now();
      let leaseTransferredToStream = false;
      let releaseOutcome: { rateLimited?: boolean; cooldownMs?: number; breakSticky?: boolean } | undefined;

      const buildPrepared = (degradedMode: boolean) =>
        pod.prepareChatRequest(lease.account, {
          model: requestedModel,
          upstreamModel: lease.upstreamModel,
          body,
          stream,
          protocol,
          degraded: degradedMode,
        });

      const tryRefreshToken = async (): Promise<boolean> => {
        if (!pod.refreshCredentials || refreshedAccountIds.has(lease.account.id)) return false;
        refreshedAccountIds.add(lease.account.id);
        const refreshed = await deps.refreshMutex.runExclusive(lease.account.id, () =>
          pod.refreshCredentials!(lease.account)
        );
        if (refreshed) {
          deps.accountRepo.update(lease.channelId, lease.account.id, { credentials: refreshed.credentials });
          lease.account.credentials = refreshed.credentials;
          return true;
        }
        return false;
      };

      try {
        let prepared = buildPrepared(false);

        if (stream) {
          const abortController = new AbortController();
          const onClientClose = () => abortController.abort();
          req.raw.once('close', onClientClose);

          let upstreamRes = await deps.transport.requestStream(lease.account, {
            method: prepared.method,
            url: prepared.url,
            headers: prepared.headers,
            body: prepared.body,
            signal: abortController.signal,
          });

          if (upstreamRes.status < 200 || upstreamRes.status >= 300) {
            let parsedErr: unknown = upstreamRes.rawErrorText || '';
            try {
              parsedErr = JSON.parse(upstreamRes.rawErrorText || '{}');
            } catch {
              // keep raw text
            }
            const errKind = pod.classifyUpstreamError(upstreamRes.status, parsedErr);

            // Auto WAF neutral system retry on same account
            if (errKind === 'content_blocked') {
              prepared = buildPrepared(true);
              upstreamRes = await deps.transport.requestStream(lease.account, {
                method: prepared.method,
                url: prepared.url,
                headers: prepared.headers,
                body: prepared.body,
                signal: abortController.signal,
              });
            } else if (errKind === 'token_expired' && (await tryRefreshToken())) {
              // Retry SAME account once immediately with refreshed token
              prepared = buildPrepared(false);
              upstreamRes = await deps.transport.requestStream(lease.account, {
                method: prepared.method,
                url: prepared.url,
                headers: prepared.headers,
                body: prepared.body,
                signal: abortController.signal,
              });
            }

            if (upstreamRes.status < 200 || upstreamRes.status >= 300) {
              req.raw.off('close', onClientClose);
              safeRecordRequest({
                channelId: lease.channelId,
                accountId: lease.account.id,
                proxyId: lease.account.proxyId,
                proxyLabel: proxy?.label ?? 'direct',
                model: requestedModel,
                upstreamModel: lease.upstreamModel,
                routeSource,
                statusCode: upstreamRes.status,
                inputTokens: 0,
                outputTokens: 0,
                cachedTokens: 0,
                latencyMs: Date.now() - startMs,
                disguiseReport: prepared.disguiseReport,
                errorMsg: String(upstreamRes.rawErrorText || '').slice(0, 300),
              });
              excludedAccountIds.add(lease.account.id);
              lastErrorStatus = upstreamRes.status || 502;
              lastErrorBody = parsedErr;
              releaseOutcome = {
                rateLimited: errKind === 'quota_limited' || errKind === 'token_expired',
                cooldownMs: errKind === 'quota_limited' ? 60_000 : 30_000,
                breakSticky: true,
              };
              continue;
            }
          }

          leaseTransferredToStream = true;
          await pipeStreamToReply({
            stream: upstreamRes.stream,
            req,
            reply,
            abortController,
            onClientClose,
            lease,
            proxy,
            requestedModel,
            routeSource,
            disguiseReport: prepared.disguiseReport,
            startMs,
          });
          return;
        }

        // Non-streaming JSON mode
        let res = await deps.transport.requestJson<any>(lease.account, {
          method: prepared.method,
          url: prepared.url,
          headers: prepared.headers,
          body: prepared.body,
        });

        if (res.status < 200 || res.status >= 300) {
          const errKind = pod.classifyUpstreamError(res.status, res.data ?? res.rawText);
          if (errKind === 'content_blocked') {
            prepared = buildPrepared(true);
            res = await deps.transport.requestJson<any>(lease.account, {
              method: prepared.method,
              url: prepared.url,
              headers: prepared.headers,
              body: prepared.body,
            });
          } else if (errKind === 'token_expired' && (await tryRefreshToken())) {
            prepared = buildPrepared(false);
            res = await deps.transport.requestJson<any>(lease.account, {
              method: prepared.method,
              url: prepared.url,
              headers: prepared.headers,
              body: prepared.body,
            });
          }

          if (res.status < 200 || res.status >= 300) {
            safeRecordRequest({
              channelId: lease.channelId,
              accountId: lease.account.id,
              proxyId: lease.account.proxyId,
              proxyLabel: proxy?.label ?? 'direct',
              model: requestedModel,
              upstreamModel: lease.upstreamModel,
              routeSource,
              statusCode: res.status,
              inputTokens: 0,
              outputTokens: 0,
              cachedTokens: 0,
              latencyMs: Date.now() - startMs,
              disguiseReport: prepared.disguiseReport,
              errorMsg: res.rawText.slice(0, 300),
            });
            excludedAccountIds.add(lease.account.id);
            lastErrorStatus = res.status || 502;
            lastErrorBody = res.data ?? { error: { message: res.rawText } };
            releaseOutcome = {
              rateLimited: errKind === 'quota_limited' || errKind === 'token_expired',
              cooldownMs: errKind === 'quota_limited' ? 60_000 : 30_000,
              breakSticky: true,
            };
            continue;
          }
        }

        const usage = extractUsageTokens(res.data);
        safeRecordRequest({
          channelId: lease.channelId,
          accountId: lease.account.id,
          proxyId: lease.account.proxyId,
          proxyLabel: proxy?.label ?? 'direct',
          model: requestedModel,
          upstreamModel: lease.upstreamModel,
          routeSource,
          statusCode: res.status,
          inputTokens: usage.input,
          outputTokens: usage.output,
          cachedTokens: usage.cached,
          latencyMs: Date.now() - startMs,
          disguiseReport: prepared.disguiseReport,
          errorMsg: null,
        });
        reply
          .code(res.status)
          .header('X-CPH-Channel', lease.channelId)
          .header('X-CPH-Account', lease.account.name)
          .header('X-CPH-Sticky', lease.stickyHit ? 'hit' : 'miss')
          .send(res.data ?? res.rawText);
        return;
      } catch (err: any) {
        safeRecordRequest({
          channelId: lease.channelId,
          accountId: lease.account.id,
          proxyId: lease.account.proxyId,
          proxyLabel: proxy?.label ?? 'direct',
          model: requestedModel,
          upstreamModel: lease.upstreamModel,
          routeSource,
          statusCode: 502,
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          latencyMs: Date.now() - startMs,
          disguiseReport: null,
          errorMsg: err?.message || String(err),
        });
        excludedAccountIds.add(lease.account.id);
        lastErrorStatus = 502;
        lastErrorBody = { error: { message: err?.message || '上游或代理连接失败' } };
        releaseOutcome = {
          rateLimited: err?.name === 'EgressProxyUnreachableError' || err?.name === 'EgressProxyMissingError',
          cooldownMs: 30_000,
          breakSticky: true,
        };
      } finally {
        if (!leaseTransferredToStream) {
          deps.router.releaseLease(lease, releaseOutcome);
        }
      }
    }

    reply.code(lastErrorStatus).send(lastErrorBody);
  }

  async function pipeStreamToReply(ctx: {
    stream: AsyncIterable<string>;
    req: FastifyRequest;
    reply: FastifyReply;
    abortController: AbortController;
    onClientClose: () => void;
    lease: RouteLease;
    proxy: { label: string } | null;
    requestedModel: string;
    routeSource: 'channel' | 'global';
    disguiseReport: string;
    startMs: number;
  }): Promise<void> {
    const {
      stream,
      req,
      reply,
      abortController,
      onClientClose,
      lease,
      proxy,
      requestedModel,
      routeSource,
      disguiseReport,
      startMs,
    } = ctx;

    const origin = String(req.headers.origin || '*');
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Credentials': 'true',
      'X-CPH-Channel': lease.channelId,
      'X-CPH-Account': lease.account.name,
      'X-CPH-Sticky': lease.stickyHit ? 'hit' : 'miss',
    });

    const onReplyClose = () => abortController.abort();
    reply.raw.once('close', onReplyClose);

    const acc = new SseUsageAccumulator();
    let streamErr: string | null = null;

    try {
      for await (const chunk of stream) {
        if (reply.raw.destroyed || abortController.signal.aborted) break;
        reply.raw.write(chunk);
        acc.feed(chunk);
      }
      acc.flush();
    } catch (err: any) {
      if (!abortController.signal.aborted) {
        streamErr = err?.message || String(err);
      }
    } finally {
      req.raw.off('close', onClientClose);
      reply.raw.off('close', onReplyClose);
      try {
        if (!reply.raw.writableEnded) {
          reply.raw.end();
        }
      } catch {
        // ignore close race
      }
      // ALWAYS release lease FIRST before recording stats so DB failure can NEVER leak inFlight
      deps.router.releaseLease(lease);
      safeRecordRequest({
        channelId: lease.channelId,
        accountId: lease.account.id,
        proxyId: lease.account.proxyId,
        proxyLabel: proxy?.label ?? 'direct',
        model: requestedModel,
        upstreamModel: lease.upstreamModel,
        routeSource,
        statusCode: streamErr ? 502 : 200,
        inputTokens: acc.usage.input,
        outputTokens: acc.usage.output,
        cachedTokens: acc.usage.cached,
        latencyMs: Date.now() - startMs,
        disguiseReport,
        errorMsg: streamErr,
      });
    }
  }

  // ── 1. Global Smart Router Unified Endpoints (/v1/*) ────────────────
  app.get('/v1/models', async (req, reply) => {
    if (!enforceGlobalKey(req, reply)) return;
    const routes = deps.routerRepo.listAll().filter((r) => r.enabled);
    return {
      object: 'list',
      data: routes.map((r) => ({
        id: r.unifiedModel,
        object: 'model',
        created: Math.floor(r.createdAt / 1000),
        owned_by: 'channel-proxy-hub',
      })),
    };
  });

  app.post('/v1/chat/completions', async (req, reply) => {
    if (!enforceGlobalKey(req, reply)) return;
    await dispatchRequest({ req, reply, routeSource: 'global', protocol: 'openai' });
  });

  app.post('/v1/messages', async (req, reply) => {
    if (!enforceGlobalKey(req, reply)) return;
    await dispatchRequest({ req, reply, routeSource: 'global', protocol: 'anthropic' });
  });

  app.post('/v1/images/generations', async (req, reply) => {
    if (!enforceGlobalKey(req, reply)) return;
    await dispatchRequest({ req, reply, routeSource: 'global', protocol: 'images' });
  });

  // ── 2. Isolated Per-Channel Reverse-Proxy Endpoints (/:channelId/v1/*) ──
  app.get('/:channelId/v1/models', async (req, reply) => {
    const cid = String((req.params as Record<string, string>).channelId || '');
    if (!isChannelId(cid)) return reply.code(404).send({ error: `未知专区: ${cid}` });
    if (!enforceChannelKey(cid, req, reply)) return;
    const models = deps.modelRepo.listByChannel(cid).filter((m) => m.enabled);
    return {
      object: 'list',
      data: models.map((m) => ({
        id: m.modelId,
        object: 'model',
        owned_by: cid,
      })),
    };
  });

  app.post('/:channelId/v1/chat/completions', async (req, reply) => {
    const cid = String((req.params as Record<string, string>).channelId || '');
    if (!isChannelId(cid)) return reply.code(404).send({ error: `未知专区: ${cid}` });
    if (!enforceChannelKey(cid, req, reply)) return;
    await dispatchRequest({ req, reply, routeSource: 'channel', forcedChannelId: cid, protocol: 'openai' });
  });

  app.post('/:channelId/v1/messages', async (req, reply) => {
    const cid = String((req.params as Record<string, string>).channelId || '');
    if (!isChannelId(cid)) return reply.code(404).send({ error: `未知专区: ${cid}` });
    if (!enforceChannelKey(cid, req, reply)) return;
    await dispatchRequest({ req, reply, routeSource: 'channel', forcedChannelId: cid, protocol: 'anthropic' });
  });

  app.post('/:channelId/v1/images/generations', async (req, reply) => {
    const cid = String((req.params as Record<string, string>).channelId || '');
    if (!isChannelId(cid)) return reply.code(404).send({ error: `未知专区: ${cid}` });
    if (!enforceChannelKey(cid, req, reply)) return;
    await dispatchRequest({ req, reply, routeSource: 'channel', forcedChannelId: cid, protocol: 'images' });
  });
}
