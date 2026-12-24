import { buildApp } from './app.js';
import { loadConfig } from './config.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const { app } = await buildApp(config, { startPoller: true });

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await app.listen({ port: config.port, host: config.host });
  console.log(
    `[agy-dashboard] listening on http://${config.host}:${config.port}${config.basePath || '/'} (GEMINI_DIR=${config.geminiDir})`,
  );
}

main().catch((err) => {
  console.error('[agy-dashboard] fatal startup error:', err);
  process.exit(1);
});
