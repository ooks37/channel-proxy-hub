import crypto from 'node:crypto';
import type { SqliteDatabase } from '../../db/index.js';
import type { ChannelId } from '../../types/channel.js';

export type SanitizerRole = 'system' | 'user' | 'assistant' | 'tool';

export interface PromptSanitizerRule {
  id: string;
  name: string;
  enabled: boolean;
  pattern: string;
  replacement: string;
  isRegex: boolean;
  flags?: string;
  roles: SanitizerRole[];
  channels: ChannelId[];
}

const META_KEY = 'prompt_sanitizer_rules';

export class PromptSanitizer {
  private rules: PromptSanitizerRule[] = [];

  constructor(private readonly db: SqliteDatabase) {
    this.reload();
  }

  reload(): PromptSanitizerRule[] {
    const row = this.db
      .prepare('SELECT value FROM app_meta WHERE key = ?')
      .get<{ value: string }>(META_KEY);
    if (!row?.value) {
      this.rules = [];
      return this.rules;
    }
    try {
      const parsed = JSON.parse(row.value);
      this.rules = Array.isArray(parsed) ? parsed : [];
    } catch {
      this.rules = [];
    }
    return this.rules;
  }

  listRules(): PromptSanitizerRule[] {
    return this.rules.map((r) => ({ ...r, roles: [...r.roles], channels: [...r.channels] }));
  }

  saveRules(input: Array<Partial<PromptSanitizerRule>>): PromptSanitizerRule[] {
    const normalized: PromptSanitizerRule[] = [];
    for (const r of input) {
      const pattern = String(r.pattern ?? '');
      if (!pattern) continue;
      const isRegex = Boolean(r.isRegex);
      const flags = typeof r.flags === 'string' ? r.flags.replace(/[^gimsu]/g, '') || 'gi' : 'gi';
      if (isRegex) {
        // Validate regex syntax up front so broken patterns cannot save
        new RegExp(pattern, flags);
      }
      const roles = Array.isArray(r.roles)
        ? (r.roles.filter((x) => ['system', 'user', 'assistant', 'tool'].includes(String(x))) as SanitizerRole[])
        : [];
      const channels = Array.isArray(r.channels) ? (r.channels.map(String) as ChannelId[]) : [];
      normalized.push({
        id: String(r.id || `san-${crypto.randomBytes(4).toString('hex')}`),
        name: String(r.name || '未命名脱敏规则').trim(),
        enabled: r.enabled !== false,
        pattern,
        replacement: String(r.replacement ?? ''),
        isRegex,
        flags: isRegex ? flags : undefined,
        roles,
        channels,
      });
    }
    this.db
      .prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)')
      .run(META_KEY, JSON.stringify(normalized));
    this.rules = normalized;
    return this.listRules();
  }

  private applyToText(text: string, role: SanitizerRole, channelId: ChannelId): { text: string; hits: number } {
    let out = text;
    let hits = 0;
    for (const rule of this.rules) {
      if (!rule.enabled || !rule.pattern) continue;
      if (rule.channels.length > 0 && !rule.channels.includes(channelId)) continue;
      if (rule.roles.length > 0 && !rule.roles.includes(role)) continue;
      if (rule.isRegex) {
        try {
          const flags = rule.flags?.includes('g') ? rule.flags : `${rule.flags || ''}g`;
          const re = new RegExp(rule.pattern, flags);
          const next = out.replace(re, rule.replacement);
          if (next !== out) {
            hits++;
            out = next;
          }
        } catch {
          // ignore malformed regex at runtime
        }
      } else if (out.includes(rule.pattern)) {
        out = out.split(rule.pattern).join(rule.replacement);
        hits++;
      }
    }
    return { text: out, hits };
  }

  /** Non-destructively clones & sanitizes canonical chat body for a specific target channel */
  sanitizeChatBody(
    body: Record<string, unknown>,
    channelId: ChannelId
  ): { body: Record<string, unknown>; hitCount: number } {
    if (this.rules.length === 0 || !this.rules.some((r) => r.enabled)) {
      return { body, hitCount: 0 };
    }
    let totalHits = 0;
    const cloned: Record<string, unknown> = { ...body };

    if (typeof cloned.system === 'string') {
      const r = this.applyToText(cloned.system, 'system', channelId);
      cloned.system = r.text;
      totalHits += r.hits;
    } else if (Array.isArray(cloned.system)) {
      cloned.system = (cloned.system as unknown[]).map((blk) => {
        if (blk && typeof blk === 'object' && typeof (blk as any).text === 'string') {
          const r = this.applyToText((blk as any).text, 'system', channelId);
          totalHits += r.hits;
          return { ...(blk as Record<string, unknown>), text: r.text };
        }
        return blk;
      });
    }

    if (Array.isArray(cloned.messages)) {
      cloned.messages = (cloned.messages as unknown[]).map((rawMsg) => {
        if (!rawMsg || typeof rawMsg !== 'object') return rawMsg;
        const msg = { ...(rawMsg as Record<string, unknown>) };
        const rawRole = String(msg.role || 'user').toLowerCase();
        const role: SanitizerRole =
          rawRole === 'system' || rawRole === 'developer'
            ? 'system'
            : rawRole === 'assistant'
            ? 'assistant'
            : rawRole === 'tool'
            ? 'tool'
            : 'user';

        if (typeof msg.content === 'string') {
          const r = this.applyToText(msg.content, role, channelId);
          msg.content = r.text;
          totalHits += r.hits;
        } else if (Array.isArray(msg.content)) {
          msg.content = (msg.content as unknown[]).map((part) => {
            if (part && typeof part === 'object' && typeof (part as any).text === 'string') {
              const r = this.applyToText((part as any).text, role, channelId);
              totalHits += r.hits;
              return { ...(part as Record<string, unknown>), text: r.text };
            }
            return part;
          });
        }
        return msg;
      });
    }

    return { body: cloned, hitCount: totalHits };
  }
}
