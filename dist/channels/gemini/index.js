// Gemini CLI (Google Cloud Code Assist) first-class ZYAPI channel pod.
// Upstream: POST https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse
// Auth: Google OAuth (Gemini CLI oauth_creds.json or refresh_token).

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

const GEMINI_SEED = [
    ['gemini-2.5-pro', 'Gemini 2.5 Pro', ['gemini-2.5-pro']],
    ['gemini-3-pro-preview', 'Gemini 3 Pro Preview', ['gemini-3-pro-preview']],
    ['gemini-3.1-pro-preview', 'Gemini 3.1 Pro Preview', ['gemini-3.1-pro-preview']],
    ['gemini-3-flash', 'Gemini 3 Flash', ['gemini-3-flash']],
    ['gemini-3.5-flash', 'Gemini 3.5 Flash', ['gemini-3.5-flash']],
    ['gemini-3.8-flash', 'Gemini 3.8 Flash', ['gemini-3.8-flash']],
    ['gemini-3.1-flash-lite', 'Gemini 3.1 Flash Lite', ['gemini-3.1-flash-lite']],
];

export const GEMINI_DEFAULT_MODELS = GEMINI_SEED.map(([id, displayName, aliases]) => ({
    modelId: id,
    upstreamId: id,
    displayName,
    aliases: [...aliases, `gemini/${id}`],
    capabilities: {
        chat: true,
        vision: true,
        tools: true,
        reasoning: true,
        protocols: ['chat', 'responses', 'messages'],
        maxInputTokens: 1_048_576,
        maxOutputTokens: 65_536,
    },
}));

export function createGeminiChannel(transport) {
    return createCloudCodeChannel(transport, 'gemini', {
        meta: {
            id: 'gemini',
            name: 'Gemini CLI (Google 账号)',
            shortName: 'Gemini',
            region: 'intl',
            badge: 'cloudcode-pa.googleapis.com',
            description: 'Google Gemini CLI 独立反代：Google 账号 OAuth 凭据导入与自动续期、Cloud Code Assist v1internal 协议、Chat/Anthropic/Responses 三协议入口、配额查询',
            defaultEndpoint: 'https://cloudcode-pa.googleapis.com',
            defaultMaxConcurrency: 2,
            supportAutoRefresh: true,
            loginModes: [
                {
                    id: 'token',
                    label: '粘贴 oauth_creds.json / Refresh Token',
                    description: '支持 Gemini CLI 的 ~/.gemini/oauth_creds.json 全文，或直接粘贴 Google refresh_token。自动读取 project / tier 并续期。',
                },
            ],
            authFields: [
                {
                    key: 'sessionJson',
                    label: 'oauth_creds.json / 凭据 JSON（推荐）',
                    type: 'textarea',
                    required: false,
                    placeholder: '粘贴 ~/.gemini/oauth_creds.json 全文（access_token / refresh_token / id_token / expiry_date）',
                },
                { key: 'refreshToken', label: 'Refresh Token', type: 'password', required: false, placeholder: '也可只粘贴 Google refresh_token' },
                { key: 'accessToken', label: 'Access Token（可选）', type: 'password', required: false, placeholder: '临时 access_token；留空则自动用 refreshToken 换取' },
                { key: 'projectId', label: 'Cloud Code Project（可选）', type: 'text', required: false, placeholder: '留空自动通过 loadCodeAssist 获取' },
                { key: 'clientId', label: 'OAuth Client ID（可选）', type: 'text', required: false, placeholder: '自定义 OAuth 客户端（默认使用 Gemini CLI 公共客户端）' },
                { key: 'clientSecret', label: 'OAuth Client Secret（可选）', type: 'password', required: false, placeholder: '自定义 OAuth 客户端密钥' },
                { key: 'endpoint', label: 'API 端点覆盖（可选）', type: 'text', required: false, placeholder: '默认 https://cloudcode-pa.googleapis.com' },
            ],
        },
        defaultModels: GEMINI_DEFAULT_MODELS,
    });
}
