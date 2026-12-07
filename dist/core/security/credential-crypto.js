import crypto from 'node:crypto';

const ENVELOPE_ALG = 'aes-256-gcm-v1';
const KEY_SALT = 'cph-credential-master-v1';
let cachedRawKey = '';
let cachedDerivedKey = null;

function getMasterKeyBuffer() {
    const raw = String(process.env.CREDENTIAL_MASTER_KEY || '').trim();
    if (!raw)
        return null;
    if (raw === cachedRawKey && cachedDerivedKey)
        return cachedDerivedKey;
    cachedDerivedKey = crypto.scryptSync(raw, KEY_SALT, 32);
    cachedRawKey = raw;
    return cachedDerivedKey;
}

export function isCredentialEncryptionEnabled() {
    return Boolean(getMasterKeyBuffer());
}

export function isEncryptedCredentialsString(raw) {
    if (typeof raw !== 'string' || !raw.includes(ENVELOPE_ALG))
        return false;
    try {
        const parsed = JSON.parse(raw);
        return Boolean(parsed && typeof parsed === 'object' && parsed.__enc === ENVELOPE_ALG && typeof parsed.iv === 'string' && typeof parsed.tag === 'string' && typeof parsed.ct === 'string');
    }
    catch {
        return false;
    }
}

export function encryptCredentialsJson(creds) {
    const plain = JSON.stringify(creds && typeof creds === 'object' ? creds : {});
    const key = getMasterKeyBuffer();
    if (!key)
        return plain;
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return JSON.stringify({
        __enc: ENVELOPE_ALG,
        iv: iv.toString('base64'),
        tag: tag.toString('base64'),
        ct: enc.toString('base64'),
    });
}

export function decryptCredentialsJson(raw) {
    if (typeof raw !== 'string' || !raw.trim())
        return {};
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        return {};
    }
    if (!parsed || typeof parsed !== 'object' || parsed.__enc !== ENVELOPE_ALG) {
        return parsed && typeof parsed === 'object' ? parsed : {};
    }
    const key = getMasterKeyBuffer();
    if (!key) {
        return { __decryptionError: 'CREDENTIAL_MASTER_KEY_MISSING' };
    }
    try {
        const iv = Buffer.from(String(parsed.iv || ''), 'base64');
        const tag = Buffer.from(String(parsed.tag || ''), 'base64');
        const ct = Buffer.from(String(parsed.ct || ''), 'base64');
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(tag);
        const dec = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
        const obj = JSON.parse(dec);
        return obj && typeof obj === 'object' ? obj : {};
    }
    catch {
        return { __decryptionError: 'CREDENTIAL_DECRYPT_FAILED' };
    }
}
