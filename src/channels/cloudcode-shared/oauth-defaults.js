// Google OAuth client lookup for installed applications (Gemini CLI + Antigravity CLI).
//
// These are public installed-app OAuth clients embedded inside the official CLI
// distributions (per Google's installed-app OAuth model they are not confidential).
// They are NOT committed to the repository: load them from (in priority order)
//   1. account credentials `clientId` + `clientSecret` (per-account override),
//   2. environment variables CPH_GEMINI_CLIENT_ID/SECRET, CPH_ANTIGRAVITY_CLIENT_ID/SECRET
//      (or CPH_CLOUDCODE_CLIENT_ID/SECRET shared fallback),
//   3. data/oauth-defaults.json  { gemini: {id,secret}, antigravity: {id,secret} }
//   4. <root>/oauth-defaults.json (same shape, for deployments outside the repo)
// Missing values simply fall through: refresh will fail with a clear error asking
// the admin to provide clientId/clientSecret or configure data/oauth-defaults.json.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CANDIDATE_PATHS = [
    path.resolve(__dirname, '../../../../data/oauth-defaults.json'),
    path.resolve(__dirname, '../../../data/oauth-defaults.json'),
    path.resolve(process.cwd(), 'data/oauth-defaults.json'),
    path.resolve(process.cwd(), 'oauth-defaults.json'),
];

let cachedDefaults = null;
let cachedMtime = 0;

function readDefaultsFile() {
    for (const p of CANDIDATE_PATHS) {
        try {
            const st = fs.statSync(p);
            if (!st.isFile())
                continue;
            if (cachedDefaults && st.mtimeMs === cachedMtime)
                return cachedDefaults;
            const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
            if (parsed && typeof parsed === 'object') {
                cachedDefaults = parsed;
                cachedMtime = st.mtimeMs;
                return parsed;
            }
        }
        catch {
            // try next candidate
        }
    }
    return null;
}

function envPair(prefix) {
    const id = String(process.env[`${prefix}_CLIENT_ID`] || '').trim();
    const secret = String(process.env[`${prefix}_CLIENT_SECRET`] || '').trim();
    return id && secret ? { id, secret } : null;
}

/** Returns `{ id, secret }` or `null` when no default client is configured. */
export function cloudCodeOAuthClient(profile, credentials = {}) {
    const id = String(credentials.clientId || credentials.client_id || '').trim();
    const secret = String(credentials.clientSecret || credentials.client_secret || '').trim();
    if (id && secret)
        return { id, secret };
    const key = profile === 'antigravity' ? 'antigravity' : 'gemini';
    const env = envPair(`CPH_${key.toUpperCase()}`) || envPair('CPH_CLOUDCODE');
    if (env)
        return env;
    const file = readDefaultsFile();
    const entry = file?.[key];
    if (entry && typeof entry.id === 'string' && entry.id.trim() && typeof entry.secret === 'string' && entry.secret.trim()) {
        return { id: entry.id.trim(), secret: entry.secret.trim() };
    }
    throw new Error(`${key === 'antigravity' ? 'Antigravity' : 'Gemini CLI'} 未配置默认 OAuth 客户端：请在账号凭据中填写 clientId/clientSecret，或设置 CPH_${key.toUpperCase()}_CLIENT_ID / CPH_${key.toUpperCase()}_CLIENT_SECRET，或在 data/oauth-defaults.json 中配置`);
}
