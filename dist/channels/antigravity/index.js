// Antigravity (agy CLI) first-class ZYAPI channel pod.
// Upstream: Google Cloud Code Assist v1internal (daily-cloudcode-pa endpoint).
// Auth: Google OAuth (antigravity-oauth-token or oauth_creds.json).

import {
    buildCloudCodeTokenCredentials,
    parseCloudCodeAuthInput,
    refreshCloudCodeCredentials,
} from '../cloudcode-shared/core.js';
import { createCloudCodeChannel } from '../cloudcode-shared/pod.js';

export {
    buildCloudCodeTokenCredentials,
    parseCloudCodeAuthInput,
    refreshCloudCodeCredentials,
};

function model(id, displayName, aliases = []) {
    return {
        modelId: id,
        upstreamId: id,
        displayName,
        aliases: [...aliases, `antigravity/${id}`, `agy/${id}`],
        capabilities: {
            chat: true,
            vision: true,
            tools: true,
            reasoning: true,
            protocols: ['chat', 'responses', 'messages'],
            maxInputTokens: 1_000_000,
            maxOutputTokens: 131_072,
        },
    };
}

export const ANTIGRAVITY_DEFAULT_MODELS = [
    model('gemini-4-argon-high', 'Gemini 4 Argon (High)'),
    model('gemini-4-argon-medium', 'Gemini 4 Argon (Medium)'),
    model('gemini-4-argon-low', 'Gemini 4 Argon (Low)'),
    model('gemini-4-carbon-high', 'Gemini 4 Carbon (High)'),
    model('gemini-4-carbon-medium', 'Gemini 4 Carbon (Medium)'),
    model('gemini-4-carbon-low', 'Gemini 4 Carbon (Low)'),
    model('gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (High)'),
    model('gemini-4-hydrogen-medium', 'Gemini 4 Hydrogen (Medium)'),
    model('gemini-4-hydrogen-low', 'Gemini 4 Hydrogen (Low)'),
    model('gemini-4-neon-high', 'Gemini 4 Neon (High)'),
    model('gemini-4-neon-medium', 'Gemini 4 Neon (Medium)'),
    model('gemini-4-neon-low', 'Gemini 4 Neon (Low)'),
    model('gemini-3.8-flash-high', 'Gemini 3.8 Flash (High)'),
    model('gemini-3.8-flash-medium', 'Gemini 3.8 Flash (Medium)'),
    model('gemini-3.8-flash-low', 'Gemini 3.8 Flash (Low)'),
    model('gemini-3.7-flash-high', 'Gemini 3.7 Flash (High)'),
    model('gemini-3.6-flash-high', 'Gemini 3.6 Flash (High)'),
    model('gemini-3.5-flash-high', 'Gemini 3.5 Flash (High)'),
    model('gemini-3.1-pro-preview', 'Gemini 3.1 Pro Preview'),
    model('claude-opus-5-5-high', 'Claude Opus 5.5 (High)'),
    model('claude-opus-5-5-medium', 'Claude Opus 5.5 (Medium)'),
    model('claude-sonnet-5-5-high', 'Claude Sonnet 5.5 (High)'),
    model('claude-sonnet-5-5-medium', 'Claude Sonnet 5.5 (Medium)'),
];

export function createAntigravityChannel(transport) {
    return createCloudCodeChannel(transport, 'antigravity', {
        meta: {
            id: 'antigravity',
            name: 'Antigravity (agy CLI)',
            shortName: 'Antigravity',
            region: 'intl',
            badge: 'daily-cloudcode-pa.googleapis.com',
            description: 'Google Antigravity CLI 独立反代：Google 账号 OAuth 凭据导入与自动续期、Cloud Code Assist v1internal 协议（Gemini 4 / Claude 5.5 模型档位）、Chat/Anthropic/Responses 三协议入口、配额查询',
            defaultEndpoint: 'https://daily-cloudcode-pa.googleapis.com',
            defaultMaxConcurrency: 2,
            supportAutoRefresh: true,
            loginModes: [
                {
                    id: 'paste_callback',
                    label: 'Google OAuth 浏览器登录（推荐，支持云端浏览器自动拦截 / 粘贴回调）',
                    description: '在云端隔离浏览器（自动放行 Google OAuth）或本地浏览器完成 Google 授权并自动拦截回环回调，换取 Refresh Token 入库。',
                },
                {
                    id: 'token',
                    label: '粘贴 antigravity-oauth-token / Refresh Token',
                    description: '支持 agy CLI 的 ~/.gemini/antigravity-cli/antigravity-oauth-token 或 ~/.gemini/oauth_creds.json，也可直接粘贴 Google refresh_token。',
                },
            ],
            authFields: [
                {
                    key: 'sessionJson',
                    label: 'antigravity-oauth-token / 凭据 JSON（推荐）',
                    type: 'textarea',
                    required: false,
                    placeholder: '粘贴 antigravity-oauth-token 或 oauth_creds.json 全文',
                },
                { key: 'refreshToken', label: 'Refresh Token', type: 'password', required: false, placeholder: '也可只粘贴 Google refresh_token' },
                { key: 'accessToken', label: 'Access Token（可选）', type: 'password', required: false, placeholder: '临时 access_token；留空则自动用 refreshToken 换取' },
                { key: 'projectId', label: 'Cloud Code Project（可选）', type: 'text', required: false, placeholder: '留空自动通过 loadCodeAssist 获取' },
                { key: 'clientId', label: 'OAuth Client ID（可选）', type: 'text', required: false, placeholder: '自定义 OAuth 客户端（默认使用 Antigravity 官方客户端）' },
                { key: 'clientSecret', label: 'OAuth Client Secret（可选）', type: 'password', required: false, placeholder: '自定义 OAuth 客户端密钥' },
                { key: 'endpoint', label: 'API 端点覆盖（可选）', type: 'text', required: false, placeholder: '默认 https://daily-cloudcode-pa.googleapis.com' },
            ],
        },
        defaultModels: ANTIGRAVITY_DEFAULT_MODELS,
    });
}
