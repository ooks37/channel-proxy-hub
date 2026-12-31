export const CHANNEL_IDS = [
    'workbuddy-cn',
    'workbuddy-intl',
    'zcode-cn',
    'zcode-intl',
    'raccoon',
    'trae',
    'modelscope-cn',
    'qoder-cn',
    'qoder-intl',
    'doubao',
    'doubao-work',
    'aws-quick',
    'phanthy-work',
    'codex',
    'muse',
    'muse-ai',
    'custom-api',
];
export function isChannelId(value) {
    return CHANNEL_IDS.includes(value);
}
