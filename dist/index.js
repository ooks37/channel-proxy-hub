import { buildApp } from './app.js';
import { CHANNEL_IDS } from './types/channel.js';
import { getAdminPasswordConfig } from './core/auth/admin-auth.js';
const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 3070);
const CLOSE_TIMEOUT_MS = Math.max(2_000, Number(process.env.CLOSE_TIMEOUT_MS || 10_000));
async function main() {
    const app = await buildApp();
    let closing = false;
    const gracefulClose = async (signal, exitCode = 0) => {
        if (closing)
            return;
        closing = true;
        console.log(`[zyapi] received ${signal}, closing gracefully (timeout ${CLOSE_TIMEOUT_MS}ms)...`);
        const forceTimer = setTimeout(() => {
            console.error(`[zyapi] graceful close timed out after ${CLOSE_TIMEOUT_MS}ms, forcing exit`);
            process.exit(exitCode || 1);
        }, CLOSE_TIMEOUT_MS);
        forceTimer.unref?.();
        try {
            await app.close();
            clearTimeout(forceTimer);
            process.exit(exitCode);
        }
        catch (err) {
            clearTimeout(forceTimer);
            console.error('[zyapi] error during close:', err);
            process.exit(1);
        }
    };
    process.on('SIGINT', () => void gracefulClose('SIGINT', 0));
    process.on('SIGTERM', () => void gracefulClose('SIGTERM', 0));
    process.on('uncaughtException', (err) => {
        console.error('[zyapi] uncaughtException:', err instanceof Error ? err.stack || err.message : err);
        void gracefulClose('uncaughtException', 1);
    });
    await app.listen({ host: HOST, port: PORT });
    console.log(`[zyapi] listening on http://${HOST}:${PORT}`);
    console.log(`[zyapi] ${CHANNEL_IDS.length} isolated channel pods + global smart router ready.`);
    if (HOST !== '127.0.0.1' && HOST !== '::1' && !getAdminPasswordConfig().enabled) {
        console.warn('[zyapi] SECURITY WARNING: listening on non-loopback host without admin password configured!');
    }
}
process.on('unhandledRejection', (reason) => {
    console.error('[zyapi] unhandledRejection:', reason instanceof Error ? reason.stack || reason.message : reason);
});
main().catch((err) => {
    console.error('[zyapi] fatal startup error:', err);
    process.exit(1);
});
//# sourceMappingURL=index.js.map
