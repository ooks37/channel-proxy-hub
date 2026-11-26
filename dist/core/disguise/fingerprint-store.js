import crypto from 'node:crypto';
const DESKTOP_MODELS = [
    '83DG',
    'Latitude 5440',
    'ThinkPad X1 Carbon Gen 11',
    'ROG Strix G16',
    'Surface Laptop 5',
    'MateBook 14',
    'Inspiron 15 3530',
    'ProBook 450 G10',
];
const SCREEN_RESOLUTIONS = [
    '1920x1080',
    '2560x1440',
    '1920x1200',
    '2560x1600',
    '1680x1050',
];
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
export function randomDesktopDeviceName() {
    let suffix = '';
    const bytes = crypto.randomBytes(7);
    for (let i = 0; i < 7; i++) {
        suffix += ALNUM[bytes[i] % ALNUM.length];
    }
    return `DESKTOP-${suffix}`;
}
export function randomDesktopModel() {
    return DESKTOP_MODELS[crypto.randomInt(0, DESKTOP_MODELS.length)];
}
export function randomScreenResolution() {
    return SCREEN_RESOLUTIONS[crypto.randomInt(0, SCREEN_RESOLUTIONS.length)];
}
export function randomDigits(length) {
    let out = '';
    while (out.length < length) {
        const bytes = crypto.randomBytes(32);
        for (const b of bytes) {
            if (b < 250) {
                out += String(b % 10);
                if (out.length === length)
                    break;
            }
        }
    }
    return out;
}
export function timeOrderedHex(dashed) {
    const buf = Buffer.alloc(16);
    const nowNs = BigInt(Date.now()) * 1000000n;
    buf.writeBigUInt64BE(nowNs & 0xffffffffffffffffn, 0);
    crypto.randomBytes(8).copy(buf, 8);
    const hex = buf.toString('hex');
    if (!dashed)
        return hex;
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
export function generateTraceIds() {
    const conversationId = timeOrderedHex(true);
    const requestId = timeOrderedHex(false);
    const messageId = timeOrderedHex(false);
    const traceId = timeOrderedHex(false);
    const spanId = crypto.randomBytes(8).toString('hex');
    return {
        conversationId,
        requestId,
        messageId,
        traceId,
        spanId,
        traceparent: `00-${traceId}-${spanId}-01`,
        b3: `${traceId}-${spanId}-1`,
    };
}
export function ensureAccountFingerprint(account) {
    const fp = { ...(account.fingerprint ?? {}) };
    let mutated = false;
    if (!fp.deviceId) {
        const credDeviceId = typeof account.credentials?.deviceId === 'string' && account.credentials.deviceId.trim()
            ? account.credentials.deviceId.trim()
            : typeof account.credentials?.device_id === 'string' && account.credentials.device_id.trim()
                ? account.credentials.device_id.trim()
                : '';
        fp.deviceId = credDeviceId || (account.channelId === 'trae' ? randomDigits(16) : crypto.randomUUID());
        mutated = true;
    }
    if (!fp.machineId) {
        const credMachineId = typeof account.credentials?.machineId === 'string' && account.credentials.machineId.trim()
            ? account.credentials.machineId.trim()
            : '';
        fp.machineId = credMachineId || crypto.randomUUID();
        mutated = true;
    }
    if (!fp.deviceMid) {
        const credMid = typeof account.credentials?.device_mid === 'string' && account.credentials.device_mid.trim()
            ? account.credentials.device_mid.trim()
            : typeof account.credentials?.deviceMid === 'string' && account.credentials.deviceMid.trim()
                ? account.credentials.deviceMid.trim()
                : '';
        fp.deviceMid = credMid || crypto.randomUUID();
        mutated = true;
    }
    if (!fp.installationId) {
        fp.installationId = crypto.randomUUID();
        mutated = true;
    }
    if (!fp.deviceName) {
        fp.deviceName = randomDesktopDeviceName();
        mutated = true;
    }
    if (!fp.deviceModel) {
        fp.deviceModel = randomDesktopModel();
        mutated = true;
    }
    if (!fp.screenResolution) {
        fp.screenResolution = randomScreenResolution();
        mutated = true;
    }
    if (mutated) {
        account.fingerprint = fp;
    }
    return fp;
}
//# sourceMappingURL=fingerprint-store.js.map