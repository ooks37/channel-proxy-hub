import { buildApp } from './app.js';

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 3070);

async function main() {
  const app = await buildApp();
  await app.listen({ host: HOST, port: PORT });
  console.log(`[channel-proxy-hub] listening on http://${HOST}:${PORT}`);
  console.log(`[channel-proxy-hub] 8 isolated channel pods + global smart router ready.`);
}

main().catch((err) => {
  console.error('[channel-proxy-hub] fatal startup error:', err);
  process.exit(1);
});
