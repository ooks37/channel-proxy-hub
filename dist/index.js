import { buildApp } from './app.js';
import { CHANNEL_IDS } from './types/channel.js';
import { getAdminPasswordConfig } from './core/auth/admin-auth.js';
const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 3070);
async function main() {
    const app = await buildApp();
    let shuttingDown = false;
    const shutdown = async (signal) => {
        if (shuttingDown)
            return;
        shuttingDown = true;
        console.log(`[channel-proxy-hub] received ${signal}, closing gracefully...`);
        try {
            await app.close();
            process.exit(0);
        }
        catch (err) {
            console.error('[channel-proxy-hub] error during shutdown:', err);
            process.exit(1);
        }
    };
    process.on('SIGINT', () => void shutdown('SIGINT'));
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
    await app.listen({ host: HOST, port: PORT });
    console.log(`[channel-proxy-hub] listening on http://${HOST}:${PORT}`);
    console.log(`[channel-proxy-hub] ${CHANNEL_IDS.length} isolated channel pods + global smart router ready.`);
    if (HOST !== '127.0.0.1' && HOST !== '::1' && !getAdminPasswordConfig().enabled) {
        console.warn('[channel-proxy-hub] SECURITY WARNING: listening on non-loopback host without admin password configured!');
    }
}
process.on('unhandledRejection', (reason) => {
    console.error('[channel-proxy-hub] unhandledRejection:', reason instanceof Error ? reason.stack || reason.message : reason);
});
main().catch((err) => {
    console.error('[channel-proxy-hub] fatal startup error:', err);
    process.exit(1);
});
//# sourceMappingURL=index.js.map