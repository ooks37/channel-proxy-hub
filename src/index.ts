import { buildApp } from './app.js';
import { CHANNEL_IDS } from './types/channel.js';

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 3070);

async function main() {
  const app = await buildApp();
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[channel-proxy-hub] received ${signal}, closing gracefully...`);
    try {
      await app.close();
      process.exit(0);
    } catch (err) {
      console.error('[channel-proxy-hub] error during shutdown:', err);
      process.exit(1);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ host: HOST, port: PORT });
  console.log(`[channel-proxy-hub] listening on http://${HOST}:${PORT}`);
  console.log(`[channel-proxy-hub] ${CHANNEL_IDS.length} isolated channel pods + global smart router ready.`);
}

main().catch((err) => {
  console.error('[channel-proxy-hub] fatal startup error:', err);
  process.exit(1);
});
