import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startBrowserProxyBridge } from './browser-proxy-bridge.js';
const VIEWPORT_WIDTH = 1080;
const VIEWPORT_HEIGHT = 760;
const SCREENCAST_QUALITY = 52;
const SCREENCAST_MAX_WIDTH = 972;
const SCREENCAST_MAX_HEIGHT = 684;
const ACTIVE_FRAME_INTERVAL_MS = 180;
const IDLE_FRAME_INTERVAL_MS = 450;
const INPUT_ACTIVE_WINDOW_MS = 3500;
const MAX_CONCURRENT_BROWSERS = 3;
const BROWSER_TTL_MS = 10 * 60_000;
const SPECIAL_KEYS = {
    Backspace: { code: 'Backspace', keyCode: 8 },
    Tab: { code: 'Tab', keyCode: 9 },
    Enter: { code: 'Enter', keyCode: 13 },
    Escape: { code: 'Escape', keyCode: 27 },
    Space: { code: 'Space', keyCode: 32 },
    ' ': { code: 'Space', keyCode: 32 },
    ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
    ArrowUp: { code: 'ArrowUp', keyCode: 38 },
    ArrowRight: { code: 'ArrowRight', keyCode: 39 },
    ArrowDown: { code: 'ArrowDown', keyCode: 40 },
    Delete: { code: 'Delete', keyCode: 46 },
    Home: { code: 'Home', keyCode: 36 },
    End: { code: 'End', keyCode: 35 },
};
export function findChromiumExecutable() {
    const candidates = [
        process.env.CHROMIUM_PATH,
        process.env.CHROME_PATH,
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    ].filter((p) => Boolean(p && p.trim()));
    for (const p of candidates) {
        try {
            if (fs.existsSync(p))
                return p;
        }
        catch {
            // ignore
        }
    }
    return null;
}
export function isRemoteBrowserAvailable() {
    return Boolean(findChromiumExecutable()) && typeof WebSocket === 'function';
}
function getFreePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address();
            const port = typeof addr === 'object' && addr ? addr.port : 0;
            srv.close(() => resolve(port));
        });
    });
}
function inferTimezoneFromProxy(proxy, region) {
    const hint = `${proxy?.exitRegion || ''} ${proxy?.label || ''} ${proxy?.groupTag || ''}`.toUpperCase();
    if (/\bJP\b|TOKYO|OSAKA|日本|东京/.test(hint))
        return 'Asia/Tokyo';
    if (/\bKR\b|SEOUL|韩国|首尔/.test(hint))
        return 'Asia/Seoul';
    if (/\bSG\b|SINGAPORE|新加坡/.test(hint))
        return 'Asia/Singapore';
    if (/\bHK\b|HONG KONG|香港/.test(hint))
        return 'Asia/Hong_Kong';
    if (/\bTW\b|TAIWAN|台湾/.test(hint))
        return 'Asia/Taipei';
    if (/\bUS\b|LOS ANGELES|SAN JOSE|CALIFORNIA|美西|洛杉矶/.test(hint))
        return 'America/Los_Angeles';
    if (/\bNEW YORK|VIRGINIA|ASHBURN|美东/.test(hint))
        return 'America/New_York';
    if (/\bGB\b|\bUK\b|LONDON|英国/.test(hint))
        return 'Europe/London';
    if (/\bDE\b|FRANKFURT|德国/.test(hint))
        return 'Europe/Berlin';
    return region === 'intl' ? 'America/Los_Angeles' : 'Asia/Shanghai';
}
function buildStealthInitScript(channelId, lang) {
    const langs = lang.startsWith('en') ? "['en-US', 'en']" : "['zh-CN', 'zh', 'en-US', 'en']";
    const workbuddySocialRestore = channelId === 'workbuddy-intl'
        ? `
  try {
    if (/(^|\\.)workbuddy\\.ai$/.test(location.hostname)) {
      const strip = () => {
        const el = document.getElementById('oneid-only-login-style');
        if (el && el.parentNode) el.parentNode.removeChild(el);
      };
      strip();
      setInterval(strip, 250);
    }
  } catch {}`
        : '';
    return `(() => {
  try {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined, configurable: true });
    Object.defineProperty(navigator, 'languages', { get: () => ${langs}, configurable: true });
    Object.defineProperty(navigator, 'vendor', { get: () => 'Google Inc.', configurable: true });
    if (!navigator.plugins || navigator.plugins.length === 0) {
      Object.defineProperty(navigator, 'plugins', { get: () => [{ name: 'Chrome PDF Plugin' }, { name: 'Chrome PDF Viewer' }, { name: 'Native Client' }], configurable: true });
    }
    if (!window.chrome) {
      Object.defineProperty(window, 'chrome', { value: { runtime: {}, app: { isInstalled: false } }, configurable: true });
    }
    const origQuery = window.navigator.permissions?.query?.bind(window.navigator.permissions);
    if (origQuery) {
      window.navigator.permissions.query = (p) =>
        p && p.name === 'notifications'
          ? Promise.resolve({ state: Notification.permission })
          : origQuery(p);
    }
    const recordCb = (u) => {
      if (typeof u !== 'string') return;
      const s = u.trim();
      if (/^(office-raccoon|zcode|trae|cursor|codearts-agent|loomy-desktop|loomy):\\/\\//i.test(s) || /^https?:\\/\\/(localhost|127\\.0\\.0\\.1)(:\\d+)?\\/(authorize|auth\\/callback|oauth\\/callback)/i.test(s)) {
        window.__cphCaughtCallbackUrl = s;
      }
    };
    document.addEventListener('click', (ev) => {
      try {
        const a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
        if (a && a.href) recordCb(a.href);
      } catch {}
    }, true);
    const origOpen = window.open;
    if (typeof origOpen === 'function') {
      window.open = function(u, ...rest) {
        recordCb(typeof u === 'string' ? u : String(u || ''));
        return origOpen.call(this, u, ...rest);
      };
    }
    if (window.location) {
      const origAssign = window.location.assign?.bind(window.location);
      if (origAssign) {
        window.location.assign = (u) => { recordCb(String(u || '')); return origAssign(u); };
      }
      const origReplace = window.location.replace?.bind(window.location);
      if (origReplace) {
        window.location.replace = (u) => { recordCb(String(u || '')); return origReplace(u); };
      }
    }
    if (window.navigation && typeof window.navigation.addEventListener === 'function') {
      window.navigation.addEventListener('navigate', (ev) => {
        try {
          const destUrl = ev && ev.destination && ev.destination.url;
          if (destUrl) recordCb(String(destUrl));
        } catch {}
      });
    }
  } catch {}
  ${workbuddySocialRestore}
})();`;
}
class CdpClient {
    ws = null;
    nextId = 1;
    pending = new Map();
    listeners = new Map();
    async connect(wsUrl) {
        await new Promise((resolve, reject) => {
            const ws = new WebSocket(wsUrl);
            const timer = setTimeout(() => {
                try {
                    ws.close();
                }
                catch {
                    // ignore
                }
                reject(new Error('CDP WebSocket 连接超时'));
            }, 10_000);
            ws.addEventListener('open', () => {
                clearTimeout(timer);
                this.ws = ws;
                resolve();
            });
            ws.addEventListener('error', () => {
                clearTimeout(timer);
                reject(new Error('CDP WebSocket 连接失败'));
            });
            ws.addEventListener('message', (ev) => {
                try {
                    const msg = JSON.parse(String(ev.data));
                    if (typeof msg.id === 'number') {
                        const p = this.pending.get(msg.id);
                        if (p) {
                            clearTimeout(p.timer);
                            this.pending.delete(msg.id);
                            if (msg.error)
                                p.reject(new Error(msg.error.message || 'CDP error'));
                            else
                                p.resolve(msg.result);
                        }
                    }
                    else if (typeof msg.method === 'string') {
                        const set = this.listeners.get(msg.method);
                        if (set) {
                            for (const fn of set)
                                fn(msg.params);
                        }
                    }
                }
                catch {
                    // ignore malformed event
                }
            });
            ws.addEventListener('close', () => {
                if (this.ws === ws)
                    this.ws = null;
                for (const p of this.pending.values()) {
                    clearTimeout(p.timer);
                    p.reject(new Error('CDP 连接已关闭'));
                }
                this.pending.clear();
            });
        });
    }
    get isOpen() {
        return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
    }
    on(method, handler) {
        let set = this.listeners.get(method);
        if (!set) {
            set = new Set();
            this.listeners.set(method, set);
        }
        set.add(handler);
    }
    send(method, params = {}, timeoutMs = 10_000) {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            return Promise.reject(new Error('CDP 未连接'));
        }
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`CDP ${method} 超时`));
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, timer });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }
    close() {
        for (const p of this.pending.values()) {
            clearTimeout(p.timer);
            p.reject(new Error('CDP closed'));
        }
        this.pending.clear();
        this.listeners.clear();
        if (this.ws) {
            try {
                this.ws.close();
            }
            catch {
                // ignore
            }
            this.ws = null;
        }
    }
}
export class RemoteBrowserSession {
    opts;
    loginId;
    channelId;
    width = VIEWPORT_WIDTH;
    height = VIEWPORT_HEIGHT;
    createdAt = Date.now();
    exitLabel;
    bridge = null;
    xvfbProc = null;
    chromeProc = null;
    userDataDir = '';
    debugPort = 0;
    cdp = null;
    activeTargetId = '';
    mainTargetId = '';
    currentUrl = 'about:blank';
    currentTitle = '';
    lastFrame = null;
    frameListeners = new Set();
    closeListeners = new Set();
    diagnosticListeners = new Set();
    googleDiagnostic = null;
    allowGoogleOAuth = false;
    callbackFired = false;
    closed = false;
    ttlTimer = null;
    targetWatchTimer = null;
    screenshotTimer = null;
    lastScreencastTs = 0;
    lastInputTs = 0;
    lastFrameEmitTs = 0;
    lastFrameSig = '';
    ackTimer = null;
    pendingAck = null;
    inputFrameTimer = null;
    syncingTarget = false;
    constructor(opts) {
        this.opts = opts;
        this.loginId = opts.loginId;
        this.channelId = opts.channelId;
        this.allowGoogleOAuth = Boolean(opts.allowGoogleOAuth) || opts.proxy?.protocol === 'https';
        this.exitLabel = opts.proxy
            ? `[${opts.proxy.protocol}] ${opts.proxy.label}${opts.proxy.exitIp ? ` (${opts.proxy.exitIp})` : ''}`
            : '服务器直连 (Direct)';
    }
    get isClosed() {
        return this.closed;
    }
    getLatestFrame() {
        return this.lastFrame;
    }
    getSnapshot() {
        return {
            active: !this.closed,
            width: this.width,
            height: this.height,
            url: this.currentUrl,
            title: this.currentTitle,
            exitLabel: this.exitLabel,
            hasFrame: Boolean(this.lastFrame),
            allowGoogleOAuth: this.bridge ? this.bridge.getAllowGoogleOAuth() : this.allowGoogleOAuth,
            googleDiagnostic: this.googleDiagnostic,
        };
    }
    onDiagnostic(listener) {
        this.diagnosticListeners.add(listener);
        if (this.googleDiagnostic) {
            try {
                listener(this.googleDiagnostic);
            }
            catch {
                // ignore
            }
        }
        return () => this.diagnosticListeners.delete(listener);
    }
    emitDiagnostic(diag) {
        this.googleDiagnostic = diag;
        for (const fn of this.diagnosticListeners) {
            try {
                fn(diag);
            }
            catch {
                // ignore
            }
        }
    }
    setAllowGoogleOAuth(allow) {
        const next = Boolean(allow);
        this.allowGoogleOAuth = next;
        this.bridge?.setAllowGoogleOAuth?.(next);
        if (next && this.googleDiagnostic?.type === 'blocked_local') {
            this.emitDiagnostic({
                type: 'info',
                host: 'accounts.google.com',
                message: '已放行 Google OAuth 域名，正在刷新/重试页面。如仍受 Google 安全策略拦截，请点「外部链接兜底」使用本地浏览器完成授权。',
                ts: Date.now(),
            });
        }
        return this.getSnapshot();
    }
    onFrame(listener) {
        this.frameListeners.add(listener);
        if (this.lastFrame) {
            try {
                listener(this.lastFrame);
            }
            catch {
                // ignore
            }
        }
        return () => this.frameListeners.delete(listener);
    }
    onClose(listener) {
        this.closeListeners.add(listener);
        return () => this.closeListeners.delete(listener);
    }
    computeFrameSig(data) {
        const len = data.length;
        if (len <= 192)
            return `${len}:${data}`;
        const mid = len >> 1;
        return `${len}:${data.slice(0, 64)}:${data.slice(mid, mid + 64)}:${data.slice(-64)}`;
    }
    clearScreencastAck() {
        if (this.ackTimer) {
            clearTimeout(this.ackTimer);
            this.ackTimer = null;
        }
        this.pendingAck = null;
    }
    scheduleScreencastAck(client, sessionId, delayMs) {
        this.clearScreencastAck();
        const flush = () => {
            this.ackTimer = null;
            this.pendingAck = null;
            if (this.closed || this.cdp !== client || !client.isOpen)
                return;
            void client.send('Page.screencastFrameAck', { sessionId }).catch(() => { });
        };
        if (delayMs <= 0) {
            flush();
            return;
        }
        this.pendingAck = { flush, scheduledAt: Date.now() };
        this.ackTimer = setTimeout(flush, delayMs);
    }
    markInputActivity() {
        this.lastInputTs = Date.now();
        if (this.pendingAck && (this.lastInputTs - this.pendingAck.scheduledAt) >= ACTIVE_FRAME_INTERVAL_MS) {
            const fn = this.pendingAck.flush;
            this.clearScreencastAck();
            fn();
        }
    }
    async ensureEditableIframeFocus() {
        if (this.closed || !this.cdp || !this.cdp.isOpen)
            return;
        try {
            await this.cdp.send('Runtime.evaluate', {
                expression: `(() => {
  try {
    const ae = document.activeElement;
    if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'IFRAME' || ae.isContentEditable)) return false;
    const iframes = Array.from(document.querySelectorAll('iframe'));
    for (const fr of iframes) {
      try {
        const rect = fr.getBoundingClientRect();
        if (rect.width < 100 || rect.height < 100) continue;
        const st = window.getComputedStyle(fr);
        if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') continue;
        const doc = fr.contentDocument;
        if (!doc) continue;
        const iae = doc.activeElement;
        if (iae && (iae.tagName === 'INPUT' || iae.tagName === 'TEXTAREA' || iae.isContentEditable)) {
          fr.focus();
          if (typeof iae.focus === 'function') iae.focus();
          return true;
        }
        const first = doc.querySelector('input:not([type="hidden"]):not([disabled]), textarea:not([disabled]), [contenteditable="true"]');
        if (first) {
          fr.focus();
          if (typeof first.focus === 'function') first.focus();
          return true;
        }
      } catch {}
    }
  } catch {}
  return false;
})()`,
                returnByValue: true,
            }, 500);
        }
        catch {
            // best effort
        }
    }
    emitFrame(frame) {
        this.lastFrame = frame;
        for (const fn of this.frameListeners) {
            try {
                fn(frame);
            }
            catch {
                // ignore
            }
        }
    }
    checkCallbackUrl(rawUrl) {
        if (this.callbackFired || !rawUrl || !this.opts.callbackMatcher)
            return;
        if (this.opts.callbackMatcher(rawUrl)) {
            this.callbackFired = true;
            try {
                this.opts.onCallbackUrl?.(rawUrl);
            }
            catch {
                // ignore
            }
        }
    }
    async start() {
        const exe = findChromiumExecutable();
        if (!exe) {
            throw new Error('服务器未找到 Chromium/Chrome 可执行文件，无法启动云端隔离浏览器');
        }
        const assertNotClosed = () => {
            if (this.closed) {
                throw new Error('云端隔离浏览器会话已在启动过程中关闭');
            }
        };
        const region = this.opts.region ?? (this.channelId.endsWith('-intl') ? 'intl' : 'cn');
        const lang = region === 'intl' ? 'en-US' : 'zh-CN';
        const tz = inferTimezoneFromProxy(this.opts.proxy, region);
        try {
            assertNotClosed();
            // 1. Start Fail-Closed local proxy bridge bound to the exact same ProxyRecord
            if (this.opts.proxy) {
                this.bridge = await startBrowserProxyBridge(this.opts.proxy, {
                    allowGoogleOAuth: Boolean(this.allowGoogleOAuth),
                    onGoogleEvent: (ev) => {
                        this.emitDiagnostic(ev);
                    },
                });
                this.allowGoogleOAuth = this.bridge.getAllowGoogleOAuth();
                assertNotClosed();
            }
            // 2. Fresh isolated temporary profile dir (zero cross-account cookie/fingerprint contamination)
            this.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `cph-login-${crypto.randomBytes(4).toString('hex')}-`));
            this.debugPort = await getFreePort();
            assertNotClosed();
            // 3. On Linux, launch real headed Chromium under Xvfb so there is NO HeadlessChrome UA/fingerprint!
            const env = {
                ...process.env,
                TZ: tz,
                LANG: 'C.UTF-8',
                LC_ALL: 'C.UTF-8',
                DBUS_SESSION_BUS_ADDRESS: '/dev/null',
            };
            let useHeadlessFallback = true;
            if (process.platform === 'linux' && fs.existsSync('/usr/bin/Xvfb')) {
                let displayNum = 110 + crypto.randomInt(0, 80);
                for (let tries = 0; tries < 20; tries++) {
                    const cand = 110 + crypto.randomInt(0, 180);
                    if (!fs.existsSync(`/tmp/.X${cand}-lock`) && !fs.existsSync(`/tmp/.X11-unix/X${cand}`)) {
                        displayNum = cand;
                        break;
                    }
                }
                const displayStr = `:${displayNum}`;
                this.xvfbProc = spawn('/usr/bin/Xvfb', [displayStr, '-screen', '0', `${VIEWPORT_WIDTH}x${VIEWPORT_HEIGHT}x24`, '-nolisten', 'tcp'], {
                    stdio: 'ignore',
                    detached: true,
                });
                let xvfbFailed = false;
                this.xvfbProc.on('error', () => {
                    xvfbFailed = true;
                });
                await new Promise((r) => setTimeout(r, 350));
                assertNotClosed();
                if (!xvfbFailed && this.xvfbProc && this.xvfbProc.exitCode === null) {
                    env.DISPLAY = displayStr;
                    useHeadlessFallback = false;
                }
            }
            const args = [
                ...(useHeadlessFallback ? ['--headless=new'] : []),
                ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-setuid-sandbox', '--password-store=basic', '--use-mock-keychain'] : []),
                '--disable-gpu',
                '--disable-dev-shm-usage',
                '--no-first-run',
                '--no-default-browser-check',
                '--disable-sync',
                '--disable-default-apps',
                '--disable-extensions',
                '--disable-component-update',
                '--disable-background-networking',
                '--disable-component-extensions-with-background-pages',
                '--disable-domain-reliability',
                '--disable-client-side-phishing-detection',
                '--disable-breakpad',
                '--metrics-recording-only',
                '--no-pings',
                '--disable-blink-features=AutomationControlled',
                '--disable-features=BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessRespectPreflightResults,NetworkTimeServiceQuerying,OptimizationHints,MediaRouter',
                '--webrtc-ip-handling-policy=disable_non_proxied_udp',
                '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
                `--lang=${lang}`,
                `--window-size=${VIEWPORT_WIDTH},${VIEWPORT_HEIGHT}`,
                `--user-data-dir=${this.userDataDir}`,
                '--remote-debugging-address=127.0.0.1',
                `--remote-debugging-port=${this.debugPort}`,
            ];
            if (this.bridge) {
                args.push(`--proxy-server=${this.bridge.proxyUrl}`);
                // Prevent any local DNS leak while still allowing loopback debugging & 127.0.0.1/localhost OAuth callback interception
                args.push('--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE ::1 , EXCLUDE localhost');
                args.push('--proxy-bypass-list=127.0.0.1,[::1],localhost');
            }
            args.push('about:blank');
            assertNotClosed();
            this.chromeProc = spawn(exe, args, { env, stdio: 'ignore', detached: process.platform === 'linux' });
            this.chromeProc.on('error', (err) => {
                if (!this.closed) {
                    void this.close(`Chromium 进程异常: ${err?.message || err}`);
                }
            });
            this.chromeProc.once('exit', () => {
                if (!this.closed) {
                    void this.close('Chromium 进程已退出');
                }
            });
            // 4. Wait for CDP endpoint to be ready and attach to initial page target
            const pageTarget = await this.waitForFirstPageTarget();
            assertNotClosed();
            this.mainTargetId = pageTarget.id;
            await this.attachToTarget(pageTarget, lang, tz);
            assertNotClosed();
            // 5. Navigate to official auth URL AFTER stealth & callback hooks are armed
            // Never kill Chromium on slow/proxied initial navigation; return within 4s so SSE shows live loading
            this.currentUrl = this.opts.url;
            await Promise.race([
                this.cdp.send('Page.navigate', { url: this.opts.url }, 30_000).catch((err) => {
                    if (!this.closed) {
                        console.warn(`[remote-browser] initial Page.navigate warning (${this.channelId}):`, err?.message || err);
                    }
                }),
                new Promise((r) => setTimeout(r, 4_000)),
            ]);
            assertNotClosed();
            // 6. Auto-follow OAuth popups (e.g. WeChat/Google popup windows) & fallback screenshot heartbeat
            this.targetWatchTimer = setInterval(() => {
                void this.syncActiveTarget(lang, tz);
            }, 450);
            this.screenshotTimer = setInterval(() => {
                if (this.closed || !this.cdp || !this.cdp.isOpen)
                    return;
                if (Date.now() - this.lastScreencastTs > 3500) {
                    void this.captureSingleFrame();
                }
            }, 3000);
            this.ttlTimer = setTimeout(() => {
                void this.close('云端隔离浏览器会话已超时自动关闭');
            }, BROWSER_TTL_MS);
            // Grab first frame quickly after initial navigation starts (tracked for cleanup)
            this.initialFrameTimer = setTimeout(() => {
                this.initialFrameTimer = null;
                void this.captureSingleFrame();
            }, 900);
        }
        catch (err) {
            await this.close('启动失败清理');
            throw err;
        }
    }
    async fetchTargets() {
        const res = await fetch(`http://127.0.0.1:${this.debugPort}/json/list`, {
            signal: AbortSignal.timeout(3000),
        });
        if (!res.ok)
            return [];
        const data = await res.json();
        return Array.isArray(data) ? data : [];
    }
    async waitForFirstPageTarget() {
        const deadline = Date.now() + 12_000;
        while (Date.now() < deadline && !this.closed) {
            try {
                const targets = await this.fetchTargets();
                const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
                if (page)
                    return page;
            }
            catch {
                // still starting
            }
            await new Promise((r) => setTimeout(r, 250));
        }
        throw new Error('云端 Chromium CDP 启动超时');
    }
    async attachToTarget(target, lang, tz) {
        if (!target.webSocketDebuggerUrl || this.closed)
            return;
        this.clearScreencastAck();
        this.lastFrameSig = '';
        if (this.cdp) {
            this.cdp.close();
            this.cdp = null;
        }
        const client = new CdpClient();
        await client.connect(target.webSocketDebuggerUrl);
        if (this.closed) {
            client.close();
            return;
        }
        this.cdp = client;
        this.activeTargetId = target.id;
        this.currentUrl = target.url || this.currentUrl;
        this.currentTitle = target.title || '';
        await client.send('Page.enable');
        await client.send('Network.enable');
        await client.send('Page.bringToFront').catch(() => { });
        await client
            .send('Emulation.setDeviceMetricsOverride', {
            width: VIEWPORT_WIDTH,
            height: VIEWPORT_HEIGHT,
            deviceScaleFactor: 1,
            mobile: false,
        })
            .catch(() => { });
        await client.send('Emulation.setTimezoneOverride', { timezoneId: tz }).catch(() => { });
        await client.send('Emulation.setLocaleOverride', { locale: lang.replace('-', '_') }).catch(() => { });
        await client
            .send('Page.addScriptToEvaluateOnNewDocument', {
            source: buildStealthInitScript(this.channelId, lang),
        })
            .catch(() => { });
        client.on('Page.frameNavigated', (p) => {
            const u = String(p?.frame?.url || '');
            if (u && !p?.frame?.parentId) {
                this.currentUrl = u;
                if (/accounts\.google\.com\/.*(rejected|denied|signin\/v2\/deniedsigninrejected)/i.test(u)) {
                    this.emitDiagnostic({
                        type: 'google_rejected',
                        host: 'accounts.google.com',
                        message: 'Google 主动拒绝了云端受控浏览器登录（「此浏览器或应用可能不安全」）。这是 Google 官方安全策略，请点击右上角「外部链接兜底 → 外部打开」在您本机正常浏览器完成 Google 授权并回传回调链接。',
                        ts: Date.now(),
                    });
                }
            }
            if (u)
                this.checkCallbackUrl(u);
        });
        client.on('Page.navigatedWithinDocument', (p) => {
            const u = String(p?.url || '');
            if (u) {
                this.currentUrl = u;
                this.checkCallbackUrl(u);
            }
        });
        client.on('Page.frameRequestedNavigation', (p) => {
            const u = String(p?.url || '');
            if (u)
                this.checkCallbackUrl(u);
        });
        client.on('Network.requestWillBeSent', (p) => {
            const u = String(p?.request?.url || '');
            if (u)
                this.checkCallbackUrl(u);
            const redir = String(p?.redirectResponse?.headers?.location || p?.redirectResponse?.headers?.Location || '');
            if (redir)
                this.checkCallbackUrl(redir);
        });
        client.on('Page.screencastFrame', (p) => {
            const now = Date.now();
            this.lastScreencastTs = now;
            const sid = p?.sessionId;
            const minInterval = (now - this.lastInputTs < INPUT_ACTIVE_WINDOW_MS)
                ? ACTIVE_FRAME_INTERVAL_MS
                : IDLE_FRAME_INTERVAL_MS;
            if (typeof p?.data === 'string' && p.data) {
                const sig = this.computeFrameSig(p.data);
                if (sig !== this.lastFrameSig || !this.lastFrame || (now - this.lastFrameEmitTs >= 6000)) {
                    this.lastFrameSig = sig;
                    this.lastFrameEmitTs = now;
                    this.emitFrame({
                        data: p.data,
                        width: VIEWPORT_WIDTH,
                        height: VIEWPORT_HEIGHT,
                        url: this.currentUrl,
                        title: this.currentTitle,
                        ts: now,
                    });
                }
            }
            if (sid != null) {
                this.scheduleScreencastAck(client, sid, minInterval);
            }
        });
        await client
            .send('Page.startScreencast', {
            format: 'jpeg',
            quality: SCREENCAST_QUALITY,
            maxWidth: SCREENCAST_MAX_WIDTH,
            maxHeight: SCREENCAST_MAX_HEIGHT,
            everyNthFrame: 2,
        })
            .catch(() => { });
    }
    async syncActiveTarget(lang, tz) {
        if (this.closed || this.syncingTarget)
            return;
        this.syncingTarget = true;
        try {
            const targets = await this.fetchTargets();
            const pages = targets.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
            if (pages.length === 0)
                return;
            // Check every open page URL for callbacks too (covers popups & custom schemes)
            for (const p of pages) {
                if (p.url)
                    this.checkCallbackUrl(p.url);
            }
            const cdpAlive = Boolean(this.cdp && this.cdp.isOpen);
            if (!this.callbackFired && this.opts.callbackMatcher && cdpAlive) {
                try {
                    const evalRes = await this.cdp.send('Runtime.evaluate', {
                        expression: 'window.__cphCaughtCallbackUrl || window.location.href || ""',
                        returnByValue: true,
                    }, 1200);
                    const caught = String(evalRes?.result?.value || '').trim();
                    if (caught)
                        this.checkCallbackUrl(caught);
                }
                catch {
                    // ignore transient eval error during navigation
                }
            }
            // If a popup page opened (e.g. OAuth popup), focus the newest one automatically; if active target or CDP WS dropped, re-attach
            const current = pages.find((p) => p.id === this.activeTargetId);
            const popups = pages.filter((p) => p.id !== this.mainTargetId && p.url && p.url !== 'about:blank');
            const popup = popups.length > 0 ? popups[popups.length - 1] : undefined;
            if (popup && popup.id !== this.activeTargetId) {
                await this.attachToTarget(popup, lang, tz);
                await this.captureSingleFrame();
            }
            else if (!current || !cdpAlive) {
                const fallback = current || pages.find((p) => p.id === this.mainTargetId) || pages[0];
                if (fallback) {
                    await this.attachToTarget(fallback, lang, tz);
                    await this.captureSingleFrame();
                }
            }
            else {
                if (current.url && current.url !== 'about:blank')
                    this.currentUrl = current.url;
                if (current.title)
                    this.currentTitle = current.title;
            }
        }
        catch {
            // ignore transient CDP list error
        }
        finally {
            this.syncingTarget = false;
        }
    }
    async captureSingleFrame() {
        if (this.closed || !this.cdp || !this.cdp.isOpen)
            return;
        try {
            const res = await this.cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: SCREENCAST_QUALITY });
            if (typeof res?.data === 'string' && res.data) {
                const sig = this.computeFrameSig(res.data);
                if (sig === this.lastFrameSig && this.lastFrame)
                    return;
                const now = Date.now();
                this.lastFrameSig = sig;
                this.lastFrameEmitTs = now;
                this.emitFrame({
                    data: res.data,
                    width: VIEWPORT_WIDTH,
                    height: VIEWPORT_HEIGHT,
                    url: this.currentUrl,
                    title: this.currentTitle,
                    ts: now,
                });
            }
        }
        catch {
            // ignore
        }
    }
    dispatchInput(cmd) {
        const prev = this._inputQueue || Promise.resolve();
        const run = prev.then(() => this._dispatchInputInner(cmd));
        this._inputQueue = run.catch(() => {});
        return run;
    }
    async _dispatchInputInner(cmd) {
        if (this.closed || !this.cdp || !this.cdp.isOpen) {
            throw new Error('云端浏览器会话未就绪或已关闭');
        }
        const x = Math.max(0, Math.min(VIEWPORT_WIDTH, Math.round(Number(cmd.x ?? 0))));
        const y = Math.max(0, Math.min(VIEWPORT_HEIGHT, Math.round(Number(cmd.y ?? 0))));
        const button = cmd.button || 'left';
        if (cmd.type === 'click') {
            const count = Math.max(1, Number(cmd.clickCount || 1));
            await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
            await this.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: count, buttons: 1 });
            await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: count, buttons: 0 });
        }
        else if (cmd.type === 'mousedown') {
            const count = Math.max(1, Number(cmd.clickCount || 1));
            const btns = button === 'right' ? 2 : button === 'middle' ? 4 : 1;
            await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
            await this.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: count, buttons: btns });
        }
        else if (cmd.type === 'mousemove') {
            const moveBtn = cmd.button || 'none';
            const moveButtons = moveBtn === 'left' ? 1 : moveBtn === 'right' ? 2 : moveBtn === 'middle' ? 4 : 0;
            await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: moveBtn, buttons: moveButtons });
        }
        else if (cmd.type === 'mouseup') {
            const count = Math.max(1, Number(cmd.clickCount || 1));
            await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: count, buttons: 0 });
        }
        else if (cmd.type === 'wheel') {
            await this.cdp.send('Input.dispatchMouseEvent', {
                type: 'mouseWheel',
                x,
                y,
                deltaX: Number(cmd.deltaX ?? 0),
                deltaY: Number(cmd.deltaY ?? 0),
            });
        }
        else if (cmd.type === 'text' && typeof cmd.text === 'string' && cmd.text.length > 0) {
            await this.ensureEditableIframeFocus();
            if (cmd.text.length <= 24 && /^[\x20-\x7e]+$/.test(cmd.text)) {
                for (const ch of cmd.text) {
                    const upper = ch.toUpperCase();
                    const vk = ch === ' ' ? 32 : upper.charCodeAt(0);
                    const code = /^[A-Z]$/.test(upper) ? `Key${upper}` : /^[0-9]$/.test(ch) ? `Digit${ch}` : ch === ' ' ? 'Space' : undefined;
                    await this.cdp.send('Input.dispatchKeyEvent', {
                        type: 'rawKeyDown',
                        key: ch,
                        ...(code ? { code } : {}),
                        windowsVirtualKeyCode: vk,
                        nativeVirtualKeyCode: vk,
                    });
                    await this.cdp.send('Input.dispatchKeyEvent', {
                        type: 'char',
                        text: ch,
                        unmodifiedText: ch,
                        key: ch,
                        ...(code ? { code } : {}),
                        windowsVirtualKeyCode: vk,
                    });
                    await this.cdp.send('Input.dispatchKeyEvent', {
                        type: 'keyUp',
                        key: ch,
                        ...(code ? { code } : {}),
                        windowsVirtualKeyCode: vk,
                        nativeVirtualKeyCode: vk,
                    });
                }
            }
            else {
                await this.cdp.send('Input.insertText', { text: cmd.text });
            }
        }
        else if (cmd.type === 'key' && typeof cmd.key === 'string' && cmd.key) {
            await this.ensureEditableIframeFocus();
            const modifiers = Number(cmd.modifiers || 0) ||
                ((cmd.altKey ? 1 : 0) | (cmd.ctrlKey ? 2 : 0) | (cmd.metaKey ? 4 : 0) | (cmd.shiftKey ? 8 : 0));
            const spec = SPECIAL_KEYS[cmd.key];
            if (spec) {
                await this.cdp.send('Input.dispatchKeyEvent', {
                    type: 'rawKeyDown',
                    key: cmd.key,
                    code: spec.code,
                    modifiers,
                    windowsVirtualKeyCode: spec.keyCode,
                    nativeVirtualKeyCode: spec.keyCode,
                });
                if (!modifiers && (cmd.key === 'Enter' || cmd.key === 'Space' || cmd.key === ' ')) {
                    const ch = cmd.key === 'Enter' ? '\r' : ' ';
                    await this.cdp.send('Input.dispatchKeyEvent', {
                        type: 'char',
                        text: ch,
                        unmodifiedText: ch,
                        key: cmd.key === 'Enter' ? 'Enter' : ' ',
                        code: spec.code,
                        windowsVirtualKeyCode: spec.keyCode,
                    });
                }
                await this.cdp.send('Input.dispatchKeyEvent', {
                    type: 'keyUp',
                    key: cmd.key,
                    code: spec.code,
                    modifiers,
                    windowsVirtualKeyCode: spec.keyCode,
                    nativeVirtualKeyCode: spec.keyCode,
                });
            }
            else if (modifiers && cmd.key.length === 1) {
                const upper = cmd.key.toUpperCase();
                const vk = upper.charCodeAt(0);
                const code = /^[A-Z]$/.test(upper) ? `Key${upper}` : /^[0-9]$/.test(upper) ? `Digit${upper}` : undefined;
                const commands = [];
                if ((modifiers & 2) || (modifiers & 4)) {
                    if (upper === 'A') commands.push('selectAll');
                    else if (upper === 'C') commands.push('copy');
                    else if (upper === 'X') commands.push('cut');
                    else if (upper === 'Z') commands.push((modifiers & 8) ? 'redo' : 'undo');
                }
                await this.cdp.send('Input.dispatchKeyEvent', {
                    type: 'rawKeyDown',
                    key: cmd.key,
                    ...(code ? { code } : {}),
                    modifiers,
                    windowsVirtualKeyCode: vk,
                    nativeVirtualKeyCode: vk,
                    ...(commands.length ? { commands } : {}),
                });
                await this.cdp.send('Input.dispatchKeyEvent', {
                    type: 'keyUp',
                    key: cmd.key,
                    ...(code ? { code } : {}),
                    modifiers,
                    windowsVirtualKeyCode: vk,
                    nativeVirtualKeyCode: vk,
                });
            }
            else if (cmd.key.length === 1) {
                await this.cdp.send('Input.insertText', { text: cmd.key });
            }
        }
        else if (cmd.type === 'reload') {
            await this.cdp.send('Page.reload', { ignoreCache: true });
        }
        else if (cmd.type === 'back') {
            const hist = await this.cdp.send('Page.getNavigationHistory', {});
            const idx = Number(hist?.currentIndex ?? 0);
            if (idx > 0 && Array.isArray(hist?.entries) && hist.entries[idx - 1]?.id != null) {
                await this.cdp.send('Page.navigateToHistoryEntry', { entryId: hist.entries[idx - 1].id });
            }
        }
        // Wake paced screencast & schedule a single debounced fallback frame on non-mousemove events
        if (cmd.type !== 'mousemove') {
            this.markInputActivity();
            if (this.inputFrameTimer) {
                clearTimeout(this.inputFrameTimer);
            }
            this.inputFrameTimer = setTimeout(() => {
                this.inputFrameTimer = null;
                if (!this.closed && Date.now() - this.lastFrameEmitTs > 260) {
                    void this.captureSingleFrame();
                }
            }, 300);
        }
    }
    async cleanupResources() {
        this.clearScreencastAck();
        if (this.inputFrameTimer) {
            clearTimeout(this.inputFrameTimer);
            this.inputFrameTimer = null;
        }
        if (this.initialFrameTimer) {
            clearTimeout(this.initialFrameTimer);
            this.initialFrameTimer = null;
        }
        if (this.ttlTimer) {
            clearTimeout(this.ttlTimer);
            this.ttlTimer = null;
        }
        if (this.targetWatchTimer) {
            clearInterval(this.targetWatchTimer);
            this.targetWatchTimer = null;
        }
        if (this.screenshotTimer) {
            clearInterval(this.screenshotTimer);
            this.screenshotTimer = null;
        }
        if (this.cdp) {
            this.cdp.close();
            this.cdp = null;
        }
        const killProc = (proc, sig) => {
            if (!proc)
                return;
            if (process.platform === 'linux' && typeof proc.pid === 'number' && proc.pid > 0) {
                try {
                    process.kill(-proc.pid, sig);
                    return;
                }
                catch {
                    // fall back to direct child kill
                }
            }
            try {
                proc.kill(sig);
            }
            catch {
                // ignore
            }
        };
        const dirToRemove = this.userDataDir;
        this.userDataDir = '';
        let dirRemoved = false;
        const removeUserDir = () => {
            if (dirRemoved || !dirToRemove)
                return;
            dirRemoved = true;
            try {
                fs.rmSync(dirToRemove, { recursive: true, force: true });
            }
            catch {
                // ignore
            }
        };
        if (this.chromeProc) {
            const p = this.chromeProc;
            this.chromeProc = null;
            p.once('exit', () => {
                const t = setTimeout(removeUserDir, 200);
                t.unref?.();
            });
            killProc(p, 'SIGTERM');
            const killTimer = setTimeout(() => {
                if (p.exitCode === null) {
                    killProc(p, 'SIGKILL');
                }
                const t = setTimeout(removeUserDir, 400);
                t.unref?.();
            }, 1500);
            killTimer.unref?.();
        }
        else if (dirToRemove) {
            const rmTimer = setTimeout(removeUserDir, 300);
            rmTimer.unref?.();
        }
        if (this.xvfbProc) {
            const x = this.xvfbProc;
            this.xvfbProc = null;
            killProc(x, 'SIGTERM');
            const xKillTimer = setTimeout(() => {
                if (x.exitCode === null) {
                    killProc(x, 'SIGKILL');
                }
            }, 1500);
            xKillTimer.unref?.();
        }
        if (this.bridge) {
            const b = this.bridge;
            this.bridge = null;
            await b.close().catch(() => { });
        }
    }
    async close(reason = 'closed') {
        const alreadyClosed = this.closed;
        this.closed = true;
        await this.cleanupResources();
        if (alreadyClosed)
            return;
        for (const fn of this.closeListeners) {
            try {
                fn(reason);
            }
            catch {
                // ignore
            }
        }
        this.frameListeners.clear();
        this.closeListeners.clear();
        this.diagnosticListeners.clear();
    }
}
export class RemoteBrowserManager {
    sessions = new Map();
    isAvailable() {
        return isRemoteBrowserAvailable();
    }
    get(loginId) {
        const s = this.sessions.get(loginId);
        if (!s || s.isClosed) {
            this.sessions.delete(loginId);
            return null;
        }
        return s;
    }
    async launch(opts) {
        // Reap closed entries first
        for (const [id, s] of Array.from(this.sessions.entries())) {
            if (s.isClosed)
                this.sessions.delete(id);
        }
        const existing = this.sessions.get(opts.loginId);
        if (existing && !existing.isClosed) {
            return existing;
        }
        if (this.sessions.size >= MAX_CONCURRENT_BROWSERS) {
            // Evict oldest session to avoid resource exhaustion
            const oldest = Array.from(this.sessions.values()).sort((a, b) => a.createdAt - b.createdAt)[0];
            if (oldest) {
                await oldest.close('并发云端浏览器数达上限，已自动回收最早会话');
                this.sessions.delete(oldest.loginId);
            }
        }
        const session = new RemoteBrowserSession(opts);
        this.sessions.set(opts.loginId, session);
        session.onClose(() => {
            if (this.sessions.get(opts.loginId) === session) {
                this.sessions.delete(opts.loginId);
            }
        });
        try {
            await session.start();
            return session;
        }
        catch (err) {
            if (this.sessions.get(opts.loginId) === session) {
                this.sessions.delete(opts.loginId);
            }
            await session.close('启动失败自动清理').catch(() => { });
            throw err;
        }
    }
    async close(loginId, reason) {
        const s = this.sessions.get(loginId);
        if (!s)
            return;
        this.sessions.delete(loginId);
        await s.close(reason);
    }
    async shutdownAll() {
        const all = Array.from(this.sessions.values());
        this.sessions.clear();
        await Promise.all(all.map((s) => s.close('server shutdown')));
    }
}
//# sourceMappingURL=remote-browser-session.js.map