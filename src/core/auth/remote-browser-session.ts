import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type { ChannelId, ProxyRecord } from '../../types/channel.js';
import { startBrowserProxyBridge, type StartedProxyBridge } from './browser-proxy-bridge.js';

export interface BrowserFramePayload {
  data: string; // base64 jpeg
  width: number;
  height: number;
  url: string;
  title: string;
  ts: number;
}

export interface BrowserInputCommand {
  type: 'click' | 'mousedown' | 'mousemove' | 'mouseup' | 'wheel' | 'text' | 'key' | 'reload' | 'back' | 'navigate';
  x?: number;
  y?: number;
  button?: 'left' | 'right' | 'middle';
  clickCount?: number;
  deltaX?: number;
  deltaY?: number;
  text?: string;
  key?: string;
  url?: string;
}

export interface LaunchRemoteBrowserOptions {
  loginId: string;
  channelId: ChannelId;
  url: string;
  proxy: ProxyRecord | null;
  region?: 'cn' | 'intl';
  callbackMatcher?: (url: string) => boolean;
  onCallbackUrl?: (url: string) => void;
}

const VIEWPORT_WIDTH = 1080;
const VIEWPORT_HEIGHT = 760;
const MAX_CONCURRENT_BROWSERS = 3;
const BROWSER_TTL_MS = 10 * 60_000;

const SPECIAL_KEYS: Record<string, { code: string; keyCode: number }> = {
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

export function findChromiumExecutable(): string | null {
  const candidates = [
    process.env.CHROMIUM_PATH,
    process.env.CHROME_PATH,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter((p): p is string => Boolean(p && p.trim()));

  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      // ignore
    }
  }
  return null;
}

export function isRemoteBrowserAvailable(): boolean {
  return Boolean(findChromiumExecutable()) && typeof WebSocket === 'function';
}

function getFreePort(): Promise<number> {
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

function inferTimezoneFromProxy(proxy: ProxyRecord | null, region: 'cn' | 'intl'): string {
  const hint = `${proxy?.exitRegion || ''} ${proxy?.label || ''} ${proxy?.groupTag || ''}`.toUpperCase();
  if (/\bJP\b|TOKYO|OSAKA|日本|东京/.test(hint)) return 'Asia/Tokyo';
  if (/\bKR\b|SEOUL|韩国|首尔/.test(hint)) return 'Asia/Seoul';
  if (/\bSG\b|SINGAPORE|新加坡/.test(hint)) return 'Asia/Singapore';
  if (/\bHK\b|HONG KONG|香港/.test(hint)) return 'Asia/Hong_Kong';
  if (/\bTW\b|TAIWAN|台湾/.test(hint)) return 'Asia/Taipei';
  if (/\bUS\b|LOS ANGELES|SAN JOSE|CALIFORNIA|美西|洛杉矶/.test(hint)) return 'America/Los_Angeles';
  if (/\bNEW YORK|VIRGINIA|ASHBURN|美东/.test(hint)) return 'America/New_York';
  if (/\bGB\b|\bUK\b|LONDON|英国/.test(hint)) return 'Europe/London';
  if (/\bDE\b|FRANKFURT|德国/.test(hint)) return 'Europe/Berlin';
  return region === 'intl' ? 'America/Los_Angeles' : 'Asia/Shanghai';
}

function buildStealthInitScript(channelId: ChannelId, lang: string): string {
  const langs = lang.startsWith('en') ? "['en-US', 'en']" : "['zh-CN', 'zh', 'en-US', 'en']";
  const workbuddySocialRestore =
    channelId === 'workbuddy-intl'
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
    if (!window.chrome) {
      Object.defineProperty(window, 'chrome', { value: { runtime: {} }, configurable: true });
    }
    const origQuery = window.navigator.permissions?.query?.bind(window.navigator.permissions);
    if (origQuery) {
      window.navigator.permissions.query = (p) =>
        p && p.name === 'notifications'
          ? Promise.resolve({ state: Notification.permission })
          : origQuery(p);
    }
  } catch {}
  ${workbuddySocialRestore}
})();`;
}

class CdpClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly listeners = new Map<string, Set<(params: any) => void>>();

  async connect(wsUrl: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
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
              if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
              else p.resolve(msg.result);
            }
          } else if (typeof msg.method === 'string') {
            const set = this.listeners.get(msg.method);
            if (set) {
              for (const fn of set) fn(msg.params);
            }
          }
        } catch {
          // ignore malformed event
        }
      });
      ws.addEventListener('close', () => {
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error('CDP 连接已关闭'));
        }
        this.pending.clear();
      });
    });
  }

  on(method: string, handler: (params: any) => void): void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(handler);
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<any> {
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
      this.ws!.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('CDP closed'));
    }
    this.pending.clear();
    this.listeners.clear();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }
}

export class RemoteBrowserSession {
  readonly loginId: string;
  readonly channelId: ChannelId;
  readonly width = VIEWPORT_WIDTH;
  readonly height = VIEWPORT_HEIGHT;
  readonly createdAt = Date.now();
  readonly exitLabel: string;

  private bridge: StartedProxyBridge | null = null;
  private xvfbProc: ChildProcess | null = null;
  private chromeProc: ChildProcess | null = null;
  private userDataDir = '';
  private debugPort = 0;
  private cdp: CdpClient | null = null;
  private activeTargetId = '';
  private mainTargetId = '';
  private currentUrl = 'about:blank';
  private currentTitle = '';
  private lastFrame: BrowserFramePayload | null = null;
  private readonly frameListeners = new Set<(frame: BrowserFramePayload) => void>();
  private readonly closeListeners = new Set<(reason: string) => void>();
  private callbackFired = false;
  private closed = false;
  private ttlTimer: ReturnType<typeof setTimeout> | null = null;
  private targetWatchTimer: ReturnType<typeof setInterval> | null = null;
  private screenshotTimer: ReturnType<typeof setInterval> | null = null;
  private lastScreencastTs = 0;
  private inputQueue: Promise<void> = Promise.resolve();

  constructor(private readonly opts: LaunchRemoteBrowserOptions) {
    this.loginId = opts.loginId;
    this.channelId = opts.channelId;
    this.exitLabel = opts.proxy
      ? `[${opts.proxy.protocol}] ${opts.proxy.label}${opts.proxy.exitIp ? ` (${opts.proxy.exitIp})` : ''}`
      : '服务器直连 (Direct)';
  }

  get isClosed(): boolean {
    return this.closed;
  }

  getLatestFrame(): BrowserFramePayload | null {
    return this.lastFrame;
  }

  getSnapshot(): {
    active: boolean;
    width: number;
    height: number;
    url: string;
    title: string;
    exitLabel: string;
    hasFrame: boolean;
  } {
    return {
      active: !this.closed,
      width: this.width,
      height: this.height,
      url: this.currentUrl,
      title: this.currentTitle,
      exitLabel: this.exitLabel,
      hasFrame: Boolean(this.lastFrame),
    };
  }

  onFrame(listener: (frame: BrowserFramePayload) => void): () => void {
    this.frameListeners.add(listener);
    if (this.lastFrame) {
      try {
        listener(this.lastFrame);
      } catch {
        // ignore
      }
    }
    return () => this.frameListeners.delete(listener);
  }

  onClose(listener: (reason: string) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  private emitFrame(frame: BrowserFramePayload): void {
    this.lastFrame = frame;
    for (const fn of this.frameListeners) {
      try {
        fn(frame);
      } catch {
        // ignore
      }
    }
  }

  private checkCallbackUrl(rawUrl: string): void {
    if (this.callbackFired || !rawUrl || !this.opts.callbackMatcher) return;
    if (this.opts.callbackMatcher(rawUrl)) {
      this.callbackFired = true;
      try {
        this.opts.onCallbackUrl?.(rawUrl);
      } catch {
        // ignore
      }
    }
  }

  async start(): Promise<void> {
    const exe = findChromiumExecutable();
    if (!exe) {
      throw new Error('服务器未找到 Chromium/Chrome 可执行文件，无法启动云端隔离浏览器');
    }

    const region = this.opts.region ?? (this.channelId.endsWith('-intl') ? 'intl' : 'cn');
    const lang = region === 'intl' ? 'en-US' : 'zh-CN';
    const tz = inferTimezoneFromProxy(this.opts.proxy, region);

    try {
      // 1. Start Fail-Closed local proxy bridge bound to the exact same ProxyRecord
      if (this.opts.proxy) {
        this.bridge = await startBrowserProxyBridge(this.opts.proxy);
      }

      // 2. Fresh isolated temporary profile dir (zero cross-account cookie/fingerprint contamination)
      this.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `cph-login-${crypto.randomBytes(4).toString('hex')}-`));
      this.debugPort = await getFreePort();

      // 3. On Linux, launch real headed Chromium under Xvfb so there is NO HeadlessChrome UA/fingerprint!
      const env: NodeJS.ProcessEnv = { ...process.env, TZ: tz, LANG: region === 'intl' ? 'en_US.UTF-8' : 'zh_CN.UTF-8' };
      let useHeadlessFallback = true;
      if (process.platform === 'linux' && fs.existsSync('/usr/bin/Xvfb')) {
        const displayNum = 110 + crypto.randomInt(0, 80);
        const displayStr = `:${displayNum}`;
        this.xvfbProc = spawn(
          '/usr/bin/Xvfb',
          [displayStr, '-screen', '0', `${VIEWPORT_WIDTH}x${VIEWPORT_HEIGHT}x24`, '-nolisten', 'tcp'],
          { stdio: 'ignore' }
        );
        await new Promise((r) => setTimeout(r, 350));
        if (this.xvfbProc.exitCode === null) {
          env.DISPLAY = displayStr;
          useHeadlessFallback = false;
        }
      }

      const args: string[] = [
        ...(useHeadlessFallback ? ['--headless=new'] : []),
        ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-setuid-sandbox'] : []),
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-sync',
        '--disable-default-apps',
        '--disable-extensions',
        '--disable-component-update',
        '--disable-background-networking',
        '--disable-blink-features=AutomationControlled',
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
        // Prevent any local DNS leak while still allowing loopback debugging & 127.0.0.1 OAuth callback interception
        args.push('--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1');
      }

      args.push('about:blank');

      this.chromeProc = spawn(exe, args, { env, stdio: 'ignore' });
      this.chromeProc.once('exit', () => {
        if (!this.closed) {
          void this.close('Chromium 进程已退出');
        }
      });

      // 4. Wait for CDP endpoint to be ready and attach to initial page target
      const pageTarget = await this.waitForFirstPageTarget();
      this.mainTargetId = pageTarget.id;
      await this.attachToTarget(pageTarget, lang, tz);

      // 5. Navigate to official auth URL AFTER stealth & callback hooks are armed
      await this.cdp!.send('Page.navigate', { url: this.opts.url });
      this.currentUrl = this.opts.url;

      // 6. Auto-follow OAuth popups (e.g. WeChat/Google popup windows) & fallback screenshot heartbeat
      this.targetWatchTimer = setInterval(() => {
        void this.syncActiveTarget(lang, tz);
      }, 1200);

      this.screenshotTimer = setInterval(() => {
        if (this.closed || !this.cdp) return;
        if (Date.now() - this.lastScreencastTs > 2200) {
          void this.captureSingleFrame();
        }
      }, 2000);

      this.ttlTimer = setTimeout(() => {
        void this.close('云端隔离浏览器会话已超时自动关闭');
      }, BROWSER_TTL_MS);

      // Grab first frame quickly after initial navigation starts
      setTimeout(() => void this.captureSingleFrame(), 900);
    } catch (err) {
      await this.close('启动失败清理');
      throw err;
    }
  }

  private async fetchTargets(): Promise<Array<{ id: string; type: string; url: string; title: string; webSocketDebuggerUrl?: string }>> {
    const res = await fetch(`http://127.0.0.1:${this.debugPort}/json/list`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  }

  private async waitForFirstPageTarget() {
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline && !this.closed) {
      try {
        const targets = await this.fetchTargets();
        const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) return page;
      } catch {
        // still starting
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error('云端 Chromium CDP 启动超时');
  }

  private async attachToTarget(
    target: { id: string; url: string; title: string; webSocketDebuggerUrl?: string },
    lang: string,
    tz: string
  ): Promise<void> {
    if (!target.webSocketDebuggerUrl || this.closed) return;
    if (this.cdp) {
      this.cdp.close();
      this.cdp = null;
    }

    const client = new CdpClient();
    await client.connect(target.webSocketDebuggerUrl);
    this.cdp = client;
    this.activeTargetId = target.id;
    this.currentUrl = target.url || this.currentUrl;
    this.currentTitle = target.title || '';

    await client.send('Page.enable');
    await client.send('Network.enable');
    await client.send('Runtime.enable');
    await client
      .send('Emulation.setDeviceMetricsOverride', {
        width: VIEWPORT_WIDTH,
        height: VIEWPORT_HEIGHT,
        deviceScaleFactor: 1,
        mobile: false,
      })
      .catch(() => {});
    await client.send('Emulation.setTimezoneOverride', { timezoneId: tz }).catch(() => {});
    await client.send('Emulation.setLocaleOverride', { locale: lang.replace('-', '_') }).catch(() => {});
    await client
      .send('Page.addScriptToEvaluateOnNewDocument', {
        source: buildStealthInitScript(this.channelId, lang),
      })
      .catch(() => {});

    client.on('Page.frameNavigated', (p) => {
      const u = String(p?.frame?.url || '');
      if (u && !p?.frame?.parentId) {
        this.currentUrl = u;
      }
      if (u) this.checkCallbackUrl(u);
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
      if (u) this.checkCallbackUrl(u);
    });

    client.on('Network.requestWillBeSent', (p) => {
      const u = String(p?.request?.url || '');
      if (u) this.checkCallbackUrl(u);
      const redir = String(p?.redirectResponse?.headers?.location || p?.redirectResponse?.headers?.Location || '');
      if (redir) this.checkCallbackUrl(redir);
    });

    client.on('Page.screencastFrame', (p) => {
      this.lastScreencastTs = Date.now();
      const sid = p?.sessionId;
      if (sid != null) {
        void client.send('Page.screencastFrameAck', { sessionId: sid }).catch(() => {});
      }
      if (typeof p?.data === 'string' && p.data) {
        this.emitFrame({
          data: p.data,
          width: Number(p?.metadata?.deviceWidth || VIEWPORT_WIDTH),
          height: Number(p?.metadata?.deviceHeight || VIEWPORT_HEIGHT),
          url: this.currentUrl,
          title: this.currentTitle,
          ts: Date.now(),
        });
      }
    });

    await client
      .send('Page.startScreencast', {
        format: 'jpeg',
        quality: 74,
        maxWidth: VIEWPORT_WIDTH,
        maxHeight: VIEWPORT_HEIGHT,
        everyNthFrame: 1,
      })
      .catch(() => {});
  }

  private async syncActiveTarget(lang: string, tz: string): Promise<void> {
    if (this.closed) return;
    try {
      const targets = await this.fetchTargets();
      const pages = targets.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (pages.length === 0) return;

      // Check every open page URL for callbacks too (covers popups & custom schemes)
      for (const p of pages) {
        if (p.url) this.checkCallbackUrl(p.url);
      }

      // If a popup page opened (e.g. OAuth popup), focus it automatically; if active target closed, return to main
      const current = pages.find((p) => p.id === this.activeTargetId);
      const popup = pages.find((p) => p.id !== this.mainTargetId && p.url && p.url !== 'about:blank');

      if (popup && popup.id !== this.activeTargetId) {
        await this.attachToTarget(popup, lang, tz);
        await this.captureSingleFrame();
      } else if (!current) {
        const fallback = pages.find((p) => p.id === this.mainTargetId) || pages[0];
        if (fallback) {
          await this.attachToTarget(fallback, lang, tz);
          await this.captureSingleFrame();
        }
      } else {
        if (current.url && current.url !== 'about:blank') this.currentUrl = current.url;
        if (current.title) this.currentTitle = current.title;
      }
    } catch {
      // ignore transient CDP list error
    }
  }

  async captureSingleFrame(): Promise<void> {
    if (this.closed || !this.cdp) return;
    try {
      const res = await this.cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 74 });
      if (typeof res?.data === 'string' && res.data) {
        this.emitFrame({
          data: res.data,
          width: VIEWPORT_WIDTH,
          height: VIEWPORT_HEIGHT,
          url: this.currentUrl,
          title: this.currentTitle,
          ts: Date.now(),
        });
      }
    } catch {
      // ignore
    }
  }

  dispatchInput(cmd: BrowserInputCommand): Promise<void> {
    const run = this.inputQueue.then(() => this.dispatchInputInner(cmd));
    this.inputQueue = run.catch(() => {});
    return run;
  }

  private async dispatchInputInner(cmd: BrowserInputCommand): Promise<void> {
    if (this.closed || !this.cdp) {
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
    } else if (cmd.type === 'mousedown') {
      await this.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: 1, buttons: 1 });
    } else if (cmd.type === 'mousemove') {
      await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: cmd.button || 'left', buttons: cmd.button ? 1 : 0 });
    } else if (cmd.type === 'mouseup') {
      await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: 1, buttons: 0 });
    } else if (cmd.type === 'wheel') {
      await this.cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x,
        y,
        deltaX: Number(cmd.deltaX ?? 0),
        deltaY: Number(cmd.deltaY ?? 0),
      });
    } else if (cmd.type === 'text' && typeof cmd.text === 'string' && cmd.text.length > 0) {
      await this.cdp.send('Input.insertText', { text: cmd.text });
    } else if (cmd.type === 'key' && typeof cmd.key === 'string' && cmd.key) {
      const spec = SPECIAL_KEYS[cmd.key];
      if (spec) {
        await this.cdp.send('Input.dispatchKeyEvent', {
          type: 'rawKeyDown',
          key: cmd.key,
          code: spec.code,
          windowsVirtualKeyCode: spec.keyCode,
          nativeVirtualKeyCode: spec.keyCode,
        });
        if (cmd.key === 'Enter') {
          await this.cdp.send('Input.dispatchKeyEvent', {
            type: 'char',
            text: '\r',
            unmodifiedText: '\r',
            key: 'Enter',
            code: 'Enter',
            windowsVirtualKeyCode: 13,
          });
        }
        await this.cdp.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: cmd.key,
          code: spec.code,
          windowsVirtualKeyCode: spec.keyCode,
          nativeVirtualKeyCode: spec.keyCode,
        });
      } else if (cmd.key.length === 1) {
        await this.cdp.send('Input.insertText', { text: cmd.key });
      }
    } else if (cmd.type === 'reload') {
      await this.cdp.send('Page.reload', {});
    } else if (cmd.type === 'back') {
      const hist = await this.cdp.send('Page.getNavigationHistory', {});
      const idx = Number(hist?.currentIndex ?? 0);
      if (idx > 0 && Array.isArray(hist?.entries) && hist.entries[idx - 1]?.id != null) {
        await this.cdp.send('Page.navigateToHistoryEntry', { entryId: hist.entries[idx - 1].id });
      }
    }

    // Trigger an immediate fresh frame for snappy visual feedback on non-mousemove events
    if (cmd.type !== 'mousemove') {
      setTimeout(() => void this.captureSingleFrame(), 180);
    }
  }

  async close(reason = 'closed'): Promise<void> {
    if (this.closed) return;
    this.closed = true;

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

    if (this.chromeProc) {
      const p = this.chromeProc;
      this.chromeProc = null;
      try {
        p.kill('SIGTERM');
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (p.exitCode === null) {
          try {
            p.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }, 1500);
    }

    if (this.xvfbProc) {
      const x = this.xvfbProc;
      this.xvfbProc = null;
      try {
        x.kill('SIGTERM');
      } catch {
        // ignore
      }
    }

    if (this.bridge) {
      const b = this.bridge;
      this.bridge = null;
      await b.close().catch(() => {});
    }

    if (this.userDataDir) {
      const dir = this.userDataDir;
      this.userDataDir = '';
      setTimeout(() => {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }, 600);
    }

    for (const fn of this.closeListeners) {
      try {
        fn(reason);
      } catch {
        // ignore
      }
    }
    this.frameListeners.clear();
    this.closeListeners.clear();
  }
}

export class RemoteBrowserManager {
  private readonly sessions = new Map<string, RemoteBrowserSession>();

  isAvailable(): boolean {
    return isRemoteBrowserAvailable();
  }

  get(loginId: string): RemoteBrowserSession | null {
    const s = this.sessions.get(loginId);
    if (!s || s.isClosed) {
      this.sessions.delete(loginId);
      return null;
    }
    return s;
  }

  async launch(opts: LaunchRemoteBrowserOptions): Promise<RemoteBrowserSession> {
    // Reap closed entries first
    for (const [id, s] of Array.from(this.sessions.entries())) {
      if (s.isClosed) this.sessions.delete(id);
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
    await session.start();
    return session;
  }

  async close(loginId: string, reason?: string): Promise<void> {
    const s = this.sessions.get(loginId);
    if (!s) return;
    this.sessions.delete(loginId);
    await s.close(reason);
  }

  async shutdownAll(): Promise<void> {
    const all = Array.from(this.sessions.values());
    this.sessions.clear();
    await Promise.all(all.map((s) => s.close('server shutdown')));
  }
}
