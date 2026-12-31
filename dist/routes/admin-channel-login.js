import { CHANNEL_INVITE_SUPPORT } from '../core/auth/remote-login-manager.js';

export function registerAdminChannelLoginRoutes(app, deps, helpers) {
    const {
        assertChannelId,
        resolveRequestedProxy,
        commitAutoProxyIfNeeded,
        rotateAutoProxyOnRetryableFailure,
        triggerBestEffortQuotaProbe,
        triggerBestEffortChannelModelSync,
    } = helpers;

    // ── Remote Headless Linux Login (Pre-Login Proxy Binding & Cloud Isolated Browser) ──
    app.get('/api/channels/:channelId/login/capabilities', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        return {
            channelId,
            cloudBrowserAvailable: deps.loginManager.browserManager.isAvailable(),
            inviteSupport: CHANNEL_INVITE_SUPPORT[channelId] || null,
        };
    });
    app.post('/api/channels/:channelId/login/start', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const body = req.body || {};
        let resolvedPx = null;
        try {
            const isModelScopeBatch = (channelId === 'modelscope-cn' || channelId === 'modelscope-intl') && (!body.mode || body.mode === 'token');
            const wantsAuto = String(body.proxyMode || '').trim().toLowerCase() === 'auto' || String(body.proxyId || '').trim() === '__auto__';
            resolvedPx = resolveRequestedProxy(channelId, body, { advance: false });
            const result = await deps.loginManager.start({
                channelId,
                mode: body.mode,
                proxyMode: resolvedPx.proxyMode,
                proxyId: resolvedPx.proxyId,
                autoProxyRotate: Boolean(isModelScopeBatch && wantsAuto),
                accountName: body.accountName ? String(body.accountName) : undefined,
                useCloudBrowser: Boolean(body.useCloudBrowser),
                allowGoogleOAuth: Boolean(body.allowGoogleOAuth),
                oauthVendor: body.oauthVendor === 'google' ? 'google' : body.oauthVendor === 'zai' ? 'zai' : undefined,
                captchaVerifyParam: body.captchaVerifyParam ? String(body.captchaVerifyParam) : undefined,
                deviceId: body.deviceId ? String(body.deviceId) : undefined,
                phone: body.phone ? String(body.phone) : undefined,
                password: body.password ? String(body.password) : undefined,
                accessToken: body.accessToken ? String(body.accessToken) : undefined,
                personalToken: body.personalToken ? String(body.personalToken) : undefined,
                refreshToken: body.refreshToken ? String(body.refreshToken) : undefined,
                jwt: body.jwt ? String(body.jwt) : undefined,
                apiKey: body.apiKey ? String(body.apiKey) : undefined,
                uid: body.uid ? String(body.uid) : undefined,
                domain: body.domain ? String(body.domain) : undefined,
                enterpriseId: body.enterpriseId ? String(body.enterpriseId) : undefined,
                endpoint: body.endpoint ? String(body.endpoint) : undefined,
                appId: body.appId ? String(body.appId) : undefined,
                pin: body.pin ? String(body.pin) : undefined,
                gatewayUrl: body.gatewayUrl ? String(body.gatewayUrl) : undefined,
                machineId: body.machineId ? String(body.machineId) : undefined,
                zcodePlan: body.zcodePlan ? String(body.zcodePlan) : undefined,
                email: body.email ? String(body.email) : undefined,
                baseUrl: body.baseUrl ? String(body.baseUrl) : undefined,
                upstreamProtocol: body.upstreamProtocol ? String(body.upstreamProtocol) : undefined,
                engineMode: body.engineMode ? String(body.engineMode) : undefined,
                engineBaseUrl: body.engineBaseUrl ? String(body.engineBaseUrl) : undefined,
                customHeaders: body.customHeaders ? String(body.customHeaders) : undefined,
                supportedModels: body.supportedModels ? String(body.supportedModels) : undefined,
                sessionJson: body.sessionJson ? String(body.sessionJson) : undefined,
                accessKey: body.accessKey ? String(body.accessKey) : undefined,
                secretKey: body.secretKey ? String(body.secretKey) : undefined,
                securityToken: body.securityToken ? String(body.securityToken) : undefined,
                orgId: body.orgId ? String(body.orgId) : undefined,
                cookieHeader: body.cookieHeader ? String(body.cookieHeader) : undefined,
                cookies: body.cookies && typeof body.cookies === 'object' ? body.cookies : undefined,
                language: body.language ? String(body.language) : undefined,
                modelAppKey: body.modelAppKey ? String(body.modelAppKey) : undefined,
                modelAppSecret: body.modelAppSecret ? String(body.modelAppSecret) : undefined,
                maasBaseUrl: body.maasBaseUrl ? String(body.maasBaseUrl) : undefined,
                profile: body.profile ? String(body.profile) : undefined,
                profileArn: body.profileArn ? String(body.profileArn) : undefined,
                workToken: body.workToken ? String(body.workToken) : undefined,
                webRefreshToken: body.webRefreshToken ? String(body.webRefreshToken) : undefined,
                quickProvider: body.quickProvider ? String(body.quickProvider) : undefined,
                region: body.region ? String(body.region) : undefined,
                tenantUrl: body.tenantUrl ? String(body.tenantUrl) : undefined,
                idToken: body.idToken ? String(body.idToken) : undefined,
                clientId: body.clientId ? String(body.clientId) : undefined,
                clientSecret: body.clientSecret ? String(body.clientSecret) : undefined,
                accountId: body.accountId ? String(body.accountId) : undefined,
                projectId: body.projectId ? String(body.projectId) : undefined,
                brmToken: body.brmToken ? String(body.brmToken) : undefined,
                inviteRef: body.inviteRef ? String(body.inviteRef) : (body.inviteCode ? String(body.inviteCode) : undefined),
                inviteCode: body.inviteCode ? String(body.inviteCode) : (body.inviteRef ? String(body.inviteRef) : undefined),
            });
            if (!(isModelScopeBatch && wantsAuto)) {
                commitAutoProxyIfNeeded(resolvedPx);
            }
            if (result.account) {
                if (['opencode', 'loomy', 'officeace', 'doubao', 'doubao-work', 'stepcode', 'kimi-work', 'kiro', 'aws-quick', 'phanthy-work', 'bohrium', 'codex', 'gemini', 'antigravity', 'muse', 'muse-ai', 'github-copilot', 'minimax-code-cn', 'minimax-code-intl', 'mobook', 'meoo', 'bailucode', 'opendesign', 'cline', 'factory', 'nous', 'jimeng'].includes(channelId)) {
                    triggerBestEffortChannelModelSync(channelId, result.account.id);
                }
                triggerBestEffortQuotaProbe(channelId, result.account.id);
            }
            if (Array.isArray(result.accounts)) {
                for (const a of result.accounts) {
                    triggerBestEffortQuotaProbe(channelId, a.id);
                }
            }
            return {
                ...result,
                ...(resolvedPx.autoAssigned ? {
                    assignedProxy: resolvedPx.proxy
                        ? { id: resolvedPx.proxy.id, label: resolvedPx.proxy.label, protocol: resolvedPx.proxy.protocol, exitIp: resolvedPx.proxy.exitIp }
                        : null,
                } : {}),
                account: result.account ? deps.accountRepo.toPublicAccount(result.account) : undefined,
                accounts: result.accounts ? result.accounts.map((a) => deps.accountRepo.toPublicAccount(a)) : undefined,
            };
        }
        catch (err) {
            const rotated = rotateAutoProxyOnRetryableFailure(resolvedPx, err);
            return reply.code(err?.statusCode || 400).send({
                error: err?.message || '发起远程登录失败',
                ...(err?.captchaFailed ? { captchaFailed: true } : {}),
                ...(rotated ? { proxyRotated: true } : {}),
            });
        }
    });
    app.get('/api/channels/autoclaw-cn/login/captcha-config', async (req, reply) => {
        try {
            const q = req.query || {};
            const resolvedPx = resolveRequestedProxy('autoclaw-cn', { proxyMode: q.proxyMode || 'direct', proxyId: q.proxyId || null }, { advance: false });
            return await deps.loginManager.getAutoClawCnCaptchaConfig(resolvedPx.proxyMode, resolvedPx.proxyId);
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '获取 AutoClaw 国内版滑块配置失败' });
        }
    });
    app.post('/api/channels/autoclaw-cn/login/captcha-config', async (req, reply) => {
        try {
            const body = req.body || {};
            const resolvedPx = resolveRequestedProxy('autoclaw-cn', body, { advance: false });
            return await deps.loginManager.getAutoClawCnCaptchaConfig(resolvedPx.proxyMode, resolvedPx.proxyId);
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '获取 AutoClaw 国内版滑块配置失败' });
        }
    });
    app.post('/api/channels/autoclaw-cn/login/sms/send', async (req, reply) => {
        const body = req.body || {};
        let resolvedPx = null;
        try {
            resolvedPx = resolveRequestedProxy('autoclaw-cn', body, { advance: false });
            const res = await deps.loginManager.sendAutoClawSms({
                proxyMode: resolvedPx.proxyMode,
                proxyId: resolvedPx.proxyId,
                phone: String(body.phone || ''),
                captchaVerifyParam: body.captchaVerifyParam ? String(body.captchaVerifyParam) : undefined,
                inviteCode: body.inviteCode ? String(body.inviteCode) : undefined,
                accountName: body.accountName ? String(body.accountName) : undefined,
            });
            commitAutoProxyIfNeeded(resolvedPx);
            return res;
        }
        catch (err) {
            const rotated = rotateAutoProxyOnRetryableFailure(resolvedPx, err);
            return reply.code(err?.statusCode || 400).send({
                error: err?.message || '发送短信验证码失败',
                ...(err?.captchaFailed ? { captchaFailed: true } : {}),
                ...(rotated ? { proxyRotated: true } : {}),
            });
        }
    });
    app.post('/api/channels/autoclaw-cn/login/sms/verify', async (req, reply) => {
        const body = req.body || {};
        try {
            const res = await deps.loginManager.verifyAutoClawSms({
                loginId: String(body.loginId || ''),
                code: String(body.code || ''),
                inviteCode: body.inviteCode ? String(body.inviteCode) : undefined,
                accountName: body.accountName ? String(body.accountName) : undefined,
            });
            triggerBestEffortQuotaProbe('autoclaw-cn', res.account.id);
            return {
                session: res.session,
                account: deps.accountRepo.toPublicAccount(res.account),
            };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '短信验证码登录失败' });
        }
    });
    app.get('/api/channels/raccoon/login/captcha-config', async (req, reply) => {
        const q = req.query || {};
        try {
            const resolvedPx = resolveRequestedProxy('raccoon', q, { advance: false });
            return await deps.loginManager.getRaccoonCaptchaConfig(resolvedPx.proxyMode, resolvedPx.proxyId);
        }
        catch (err) {
            return reply.code(err?.statusCode || 400).send({ error: err?.message || '拉取小浣熊滑块配置失败' });
        }
    });
    app.post('/api/channels/raccoon/login/captcha-config', async (req, reply) => {
        const body = req.body || {};
        try {
            const resolvedPx = resolveRequestedProxy('raccoon', body, { advance: false });
            return await deps.loginManager.getRaccoonCaptchaConfig(resolvedPx.proxyMode, resolvedPx.proxyId);
        }
        catch (err) {
            return reply.code(err?.statusCode || 400).send({ error: err?.message || '拉取小浣熊滑块配置失败' });
        }
    });
    app.post('/api/channels/raccoon/login/sms/send', async (req, reply) => {
        const body = req.body || {};
        let resolvedPx = null;
        try {
            resolvedPx = resolveRequestedProxy('raccoon', body, { advance: false });
            const res = await deps.loginManager.sendRaccoonSms({
                proxyMode: resolvedPx.proxyMode,
                proxyId: resolvedPx.proxyId,
                phone: String(body.phone || ''),
                nationCode: body.nationCode ? String(body.nationCode) : undefined,
                captchaVerifyParam: String(body.captchaVerifyParam || body.captcha_param || ''),
                inviteCode: body.inviteCode ? String(body.inviteCode) : undefined,
                accountName: body.accountName ? String(body.accountName) : undefined,
            });
            commitAutoProxyIfNeeded(resolvedPx);
            return res;
        }
        catch (err) {
            const rotated = rotateAutoProxyOnRetryableFailure(resolvedPx, err);
            return reply.code(err?.statusCode || 400).send({
                error: err?.message || '发送小浣熊短信验证码失败',
                captchaFailed: Boolean(err?.captchaFailed),
                ...(rotated ? { proxyRotated: true } : {}),
            });
        }
    });
    app.get('/api/channels/loomy/login/captcha-config', async (req, reply) => {
        const q = req.query || {};
        try {
            const resolvedPx = resolveRequestedProxy('loomy', q, { advance: false });
            return await deps.loginManager.getLoomyCaptchaConfig(resolvedPx.proxyMode, resolvedPx.proxyId);
        }
        catch (err) {
            return reply.code(err?.statusCode || 400).send({ error: err?.message || '拉取 Loomy 极验滑块配置失败' });
        }
    });
    app.post('/api/channels/loomy/login/captcha-config', async (req, reply) => {
        const body = req.body || {};
        try {
            const resolvedPx = resolveRequestedProxy('loomy', body, { advance: false });
            return await deps.loginManager.getLoomyCaptchaConfig(resolvedPx.proxyMode, resolvedPx.proxyId);
        }
        catch (err) {
            return reply.code(err?.statusCode || 400).send({ error: err?.message || '拉取 Loomy 极验滑块配置失败' });
        }
    });
    app.post('/api/channels/loomy/login/sms/send', async (req, reply) => {
        const body = req.body || {};
        let resolvedPx = null;
        try {
            resolvedPx = resolveRequestedProxy('loomy', body, { advance: false });
            const res = await deps.loginManager.sendLoomySms({
                proxyMode: resolvedPx.proxyMode,
                proxyId: resolvedPx.proxyId,
                phone: String(body.phone || ''),
                captcha: body.captcha,
                lot_number: body.lot_number,
                captcha_output: body.captcha_output,
                pass_token: body.pass_token,
                gen_time: body.gen_time,
                inviteCode: body.inviteCode ? String(body.inviteCode) : undefined,
                accountName: body.accountName ? String(body.accountName) : undefined,
                endpoint: body.endpoint ? String(body.endpoint) : undefined,
                upstreamProtocol: body.upstreamProtocol ? String(body.upstreamProtocol) : undefined,
            });
            commitAutoProxyIfNeeded(resolvedPx);
            return res;
        }
        catch (err) {
            const rotated = rotateAutoProxyOnRetryableFailure(resolvedPx, err);
            const safeMsg = String(err?.message || '发送讯飞 Loomy 短信验证码失败').replace(/1[3-9]\d{9}/g, '1**********').slice(0, 220);
            console.warn(`[LoomyLogin] sms/send failed: ${safeMsg}${rotated ? ' (auto proxy rotated)' : ''}`);
            return reply.code(err?.statusCode || 400).send({
                error: err?.message || '发送讯飞 Loomy 短信验证码失败',
                captchaFailed: Boolean(err?.captchaFailed),
                ...(rotated ? { proxyRotated: true } : {}),
            });
        }
    });
    app.post('/api/channels/loomy/login/sms/verify', async (req, reply) => {
        const body = req.body || {};
        try {
            const res = await deps.loginManager.verifyLoomySms({
                loginId: String(body.loginId || ''),
                code: String(body.code || ''),
                inviteCode: body.inviteCode ? String(body.inviteCode) : undefined,
                accountName: body.accountName ? String(body.accountName) : undefined,
            });
            triggerBestEffortQuotaProbe('loomy', res.account.id);
            return {
                session: res.session,
                account: deps.accountRepo.toPublicAccount(res.account),
            };
        }
        catch (err) {
            const safeMsg = String(err?.message || '讯飞 Loomy 短信验证码登录失败').replace(/1[3-9]\d{9}/g, '1**********').slice(0, 220);
            console.warn(`[LoomyLogin] sms/verify failed: ${safeMsg}`);
            return reply.code(400).send({ error: err?.message || '讯飞 Loomy 短信验证码登录失败' });
        }
    });
    app.post('/api/channels/raccoon/login/sms/verify', async (req, reply) => {
        const body = req.body || {};
        try {
            const res = await deps.loginManager.verifyRaccoonSms({
                loginId: String(body.loginId || ''),
                code: String(body.code || ''),
                inviteCode: body.inviteCode ? String(body.inviteCode) : undefined,
                accountName: body.accountName ? String(body.accountName) : undefined,
            });
            triggerBestEffortQuotaProbe('raccoon', res.account.id);
            return {
                session: res.session,
                account: deps.accountRepo.toPublicAccount(res.account),
            };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '小浣熊短信验证码登录失败' });
        }
    });
    app.get('/api/channels/phanthy-work/login/captcha-config', async (req, reply) => {
        const q = req.query || {};
        try {
            const resolvedPx = resolveRequestedProxy('phanthy-work', q, { advance: false });
            return await deps.loginManager.getPhanthyWorkCaptchaConfig(resolvedPx.proxyMode, resolvedPx.proxyId, q.baseUrl ? String(q.baseUrl) : '');
        }
        catch (err) {
            return reply.code(err?.statusCode || 400).send({ error: err?.message || '拉取 PhanthyWork 腾讯安全滑块配置失败' });
        }
    });
    app.post('/api/channels/phanthy-work/login/captcha-config', async (req, reply) => {
        const body = req.body || {};
        try {
            const resolvedPx = resolveRequestedProxy('phanthy-work', body, { advance: false });
            return await deps.loginManager.getPhanthyWorkCaptchaConfig(resolvedPx.proxyMode, resolvedPx.proxyId, body.baseUrl ? String(body.baseUrl) : '');
        }
        catch (err) {
            return reply.code(err?.statusCode || 400).send({ error: err?.message || '拉取 PhanthyWork 腾讯安全滑块配置失败' });
        }
    });
    app.post('/api/channels/phanthy-work/login/sms/send', async (req, reply) => {
        const body = req.body || {};
        let resolvedPx = null;
        try {
            resolvedPx = resolveRequestedProxy('phanthy-work', body, { advance: false });
            const res = await deps.loginManager.sendPhanthyWorkSms({
                proxyMode: resolvedPx.proxyMode,
                proxyId: resolvedPx.proxyId,
                phone: String(body.phone || ''),
                captchaTicket: String(body.captchaTicket || body.ticket || ''),
                captchaRandstr: String(body.captchaRandstr || body.randstr || ''),
                inviteCode: body.inviteCode ? String(body.inviteCode) : undefined,
                accountName: body.accountName ? String(body.accountName) : undefined,
                baseUrl: body.baseUrl ? String(body.baseUrl) : undefined,
            });
            commitAutoProxyIfNeeded(resolvedPx);
            return res;
        }
        catch (err) {
            const rotated = rotateAutoProxyOnRetryableFailure(resolvedPx, err);
            const safeMsg = String(err?.message || '发送 PhanthyWork 短信验证码失败').replace(/1[3-9]\d{9}/g, '1**********').slice(0, 220);
            console.warn(`[PhanthyWorkLogin] sms/send failed: ${safeMsg}${rotated ? ' (auto proxy rotated)' : ''}`);
            return reply.code(err?.statusCode || 400).send({
                error: err?.message || '发送 PhanthyWork 短信验证码失败',
                captchaFailed: Boolean(err?.captchaFailed),
                ...(rotated ? { proxyRotated: true } : {}),
            });
        }
    });
    app.post('/api/channels/phanthy-work/login/sms/verify', async (req, reply) => {
        const body = req.body || {};
        try {
            const res = await deps.loginManager.verifyPhanthyWorkSms({
                loginId: String(body.loginId || ''),
                code: String(body.code || ''),
                inviteCode: body.inviteCode !== undefined ? String(body.inviteCode) : undefined,
                accountName: body.accountName ? String(body.accountName) : undefined,
            });
            triggerBestEffortQuotaProbe('phanthy-work', res.account.id);
            return {
                session: res.session,
                account: deps.accountRepo.toPublicAccount(res.account),
            };
        }
        catch (err) {
            const safeMsg = String(err?.message || 'PhanthyWork 短信验证码登录失败').replace(/1[3-9]\d{9}/g, '1**********').slice(0, 220);
            console.warn(`[PhanthyWorkLogin] sms/verify failed: ${safeMsg}`);
            return reply.code(400).send({ error: err?.message || 'PhanthyWork 短信验证码登录失败' });
        }
    });
    app.post('/api/channels/mobook/login/sms/send', async (req, reply) => {
        const body = req.body || {};
        let resolvedPx = null;
        try {
            resolvedPx = resolveRequestedProxy('mobook', body, { advance: false });
            const res = await deps.loginManager.sendMoBookSmsLogin({
                proxyMode: resolvedPx.proxyMode,
                proxyId: resolvedPx.proxyId,
                phone: String(body.phone || ''),
                accountName: body.accountName ? String(body.accountName) : undefined,
            });
            commitAutoProxyIfNeeded(resolvedPx);
            return res;
        }
        catch (err) {
            const rotated = rotateAutoProxyOnRetryableFailure(resolvedPx, err);
            return reply.code(err?.statusCode || 400).send({
                error: err?.message || '发送书灵墨宝短信验证码失败',
                ...(rotated ? { proxyRotated: true } : {}),
            });
        }
    });
    app.post('/api/channels/mobook/login/sms/verify', async (req, reply) => {
        const body = req.body || {};
        try {
            const res = await deps.loginManager.verifyMoBookSmsLogin({
                loginId: String(body.loginId || ''),
                code: String(body.code || ''),
                accountName: body.accountName ? String(body.accountName) : undefined,
            });
            triggerBestEffortChannelModelSync('mobook', res.account.id);
            triggerBestEffortQuotaProbe('mobook', res.account.id);
            return {
                session: res.session,
                account: deps.accountRepo.toPublicAccount(res.account),
            };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '书灵墨宝短信验证码登录失败' });
        }
    });
    app.post('/api/channels/autoclaw-intl/login/oauth-captcha-config', async (req, reply) => {
        const body = req.body || {};
        try {
            const resolvedPx = resolveRequestedProxy('autoclaw-intl', body, { advance: false });
            const cfg = await deps.loginManager.getAutoClawOauthCaptchaConfig(resolvedPx.proxyMode, resolvedPx.proxyId);
            return cfg;
        }
        catch (err) {
            return reply.code(err?.statusCode || 400).send({ error: err?.message || '拉取 AutoClaw 国际版滑块配置失败' });
        }
    });
    app.post('/api/channels/:channelId/login/:loginId/browser/open', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const loginId = String(req.params.loginId);
        const body = req.body || {};
        try {
            const browser = await deps.loginManager.openCloudBrowser(channelId, loginId, {
                allowGoogleOAuth: Boolean(body.allowGoogleOAuth),
            });
            return {
                ok: true,
                session: deps.loginManager.getStatus(loginId),
                browser: browser.getSnapshot(),
            };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '启动云端隔离浏览器失败' });
        }
    });
    app.post('/api/channels/:channelId/login/:loginId/browser/google-oauth', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const loginId = String(req.params.loginId);
        const body = req.body || {};
        try {
            const allow = body.allow !== false;
            const res = deps.loginManager.setCloudBrowserGoogleOAuth(channelId, loginId, allow);
            if (allow && body.reload) {
                const browser = deps.loginManager.browserManager.get(loginId);
                await browser?.dispatchInput?.({ type: 'reload' })?.catch?.(() => {});
            }
            return { ok: true, ...res };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '切换 Google OAuth 放行状态失败' });
        }
    });
    app.get('/api/channels/:channelId/login/:loginId/browser/stream', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const loginId = String(req.params.loginId);
        const status = deps.loginManager.getStatus(loginId);
        if (!status || status.channelId !== channelId) {
            return reply.code(404).send({ error: '登录任务不存在' });
        }
        const browser = deps.loginManager.browserManager.get(loginId);
        if (!browser) {
            return reply.code(404).send({ error: '云端浏览器会话未开启或已关闭' });
        }
        reply.hijack();
        const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
        const sseHeaders = {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
        };
        if (origin && deps.isAllowedAdminOrigin?.(req, origin)) {
            sseHeaders['Access-Control-Allow-Origin'] = origin;
            sseHeaders['Access-Control-Allow-Credentials'] = 'true';
            sseHeaders.Vary = 'Origin';
        }
        req.raw.socket?.setNoDelay?.(true);
        reply.raw.writeHead(200, sseHeaders);
        reply.raw.flushHeaders?.();
        let closed = false;
        let backpressured = false;
        let pendingFrame = null;
        const MAX_BUFFERED_BYTES = 48 * 1024;
        const sendEvent = (event, data) => {
            if (closed || reply.raw.destroyed || reply.raw.writableEnded)
                return;
            try {
                reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
            }
            catch {
                // ignore write race
            }
        };
        const sendFrame = (frame) => {
            if (closed || reply.raw.destroyed || reply.raw.writableEnded)
                return;
            if (backpressured || reply.raw.writableLength > MAX_BUFFERED_BYTES) {
                pendingFrame = frame;
                return;
            }
            try {
                const ok = reply.raw.write(`event: frame\ndata: ${JSON.stringify(frame)}\n\n`);
                if (!ok) {
                    backpressured = true;
                    reply.raw.once('drain', () => {
                        backpressured = false;
                        const next = pendingFrame;
                        pendingFrame = null;
                        if (next && !closed)
                            sendFrame(next);
                    });
                }
            }
            catch {
                cleanup();
            }
        };
        let unsubFrame = null;
        let unsubClose = null;
        let unsubDiag = null;
        let statusTimer = null;
        let keepaliveTimer = null;
        const cleanup = () => {
            if (closed)
                return;
            closed = true;
            pendingFrame = null;
            if (unsubFrame) {
                unsubFrame();
                unsubFrame = null;
            }
            if (unsubClose) {
                unsubClose();
                unsubClose = null;
            }
            if (unsubDiag) {
                unsubDiag();
                unsubDiag = null;
            }
            if (statusTimer) {
                clearInterval(statusTimer);
                statusTimer = null;
            }
            if (keepaliveTimer) {
                clearInterval(keepaliveTimer);
                keepaliveTimer = null;
            }
            try {
                if (!reply.raw.writableEnded)
                    reply.raw.end();
            }
            catch {
                // ignore
            }
        };
        req.raw.once('close', cleanup);
        reply.raw.once('close', cleanup);
        sendEvent('status', status);
        const hadFrame = Boolean(browser.getLatestFrame());
        if (typeof browser.onDiagnostic === 'function') {
            unsubDiag = browser.onDiagnostic((diag) => {
                sendEvent('diagnostic', diag);
            });
        }
        unsubFrame = browser.onFrame((frame) => {
            sendFrame(frame);
        });
        if (!hadFrame) {
            void browser.captureSingleFrame();
        }
        unsubClose = browser.onClose((reason) => {
            const latestStatus = deps.loginManager.getStatus(loginId);
            if (latestStatus)
                sendEvent('status', latestStatus);
            sendEvent('closed', { reason });
            cleanup();
        });
        let lastStatusSig = `${status.status}|${status.hint}|${status.error || ''}`;
        statusTimer = setInterval(() => {
            const cur = deps.loginManager.getStatus(loginId);
            if (!cur) {
                sendEvent('closed', { reason: '会话已失效' });
                cleanup();
                return;
            }
            const sig = `${cur.status}|${cur.hint}|${cur.error || ''}`;
            if (sig !== lastStatusSig) {
                lastStatusSig = sig;
                sendEvent('status', cur);
            }
            if (cur.status !== 'pending') {
                sendEvent('closed', { reason: cur.status });
                cleanup();
            }
        }, 1500);
        keepaliveTimer = setInterval(() => {
            if (closed || backpressured || reply.raw.destroyed || reply.raw.writableEnded)
                return;
            try {
                reply.raw.write(': keepalive\n\n');
            }
            catch {
                cleanup();
            }
        }, 10_000);
    });
    app.post('/api/channels/:channelId/login/:loginId/browser/input', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const loginId = String(req.params.loginId);
        const status = deps.loginManager.getStatus(loginId);
        if (!status || status.channelId !== channelId) {
            return reply.code(404).send({ error: '登录任务不存在' });
        }
        const browser = deps.loginManager.browserManager.get(loginId);
        if (!browser) {
            return reply.code(404).send({ error: '云端浏览器会话未开启或已关闭' });
        }
        const body = req.body || {};
        if (!body.type) {
            return reply.code(400).send({ error: '缺少输入指令 type' });
        }
        try {
            await browser.dispatchInput(body);
            return { ok: true };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '发送交互指令失败' });
        }
    });
    app.post('/api/channels/:channelId/login/submit-callback', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const body = req.body || {};
        try {
            const res = await deps.loginManager.submitCallback(channelId, String(body.loginId || ''), String(body.callbackUrl || ''));
            if (res.account?.id) {
                triggerBestEffortQuotaProbe(channelId, res.account.id);
            }
            return {
                session: res.session,
                account: res.account ? deps.accountRepo.toPublicAccount(res.account) : null,
            };
        }
        catch (err) {
            return reply.code(400).send({ error: err?.message || '提交回调换证失败' });
        }
    });
    app.get('/api/channels/:channelId/login/status/:loginId', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const loginId = String(req.params.loginId);
        const status = deps.loginManager.getStatus(loginId);
        if (!status || status.channelId !== channelId) {
            return reply.code(404).send({ error: '登录任务不存在' });
        }
        return { session: status };
    });
    app.post('/api/channels/:channelId/login/cancel/:loginId', async (req, reply) => {
        const channelId = assertChannelId(req, reply);
        if (!channelId)
            return;
        const loginId = String(req.params.loginId);
        return { canceled: deps.loginManager.cancel(loginId) };
    });
}
