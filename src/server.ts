import { buildApp } from './app.js';

async function main(): Promise<void> {
  const tomato = await buildApp();
  let keepAliveTimer: NodeJS.Timeout | undefined;

  const shutdown = async (signal: string) => {
    tomato.app.log.info(`Received ${signal}, shutting down gracefully...`);
    if (keepAliveTimer) clearInterval(keepAliveTimer);
    await tomato.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await tomato.app.listen({
    port: tomato.config.PORT,
    host: tomato.config.HOST,
  });

  tomato.app.log.info(
    `Tomato Live listening on http://${tomato.config.HOST}:${tomato.config.PORT} (OpenAPI docs at /docs)`
  );

  // Ping the public URL periodically so Render's free-tier router sees inbound traffic
  // and does not spin down after 15 minutes of inactivity.
  const keepAliveBase = tomato.config.KEEP_ALIVE_URL ?? process.env.RENDER_EXTERNAL_URL;
  if (keepAliveBase) {
    const healthUrl = `${keepAliveBase.replace(/\/+$/, '')}/api/health`;
    const intervalMs = tomato.config.KEEP_ALIVE_INTERVAL_MS;
    keepAliveTimer = setInterval(() => {
      void fetch(healthUrl, { signal: AbortSignal.timeout(10_000) }).catch((err) => {
        tomato.app.log.warn({ err, healthUrl }, 'Keep-alive ping failed');
      });
    }, intervalMs);
    keepAliveTimer.unref();
    tomato.app.log.info({ healthUrl, intervalMs }, 'Keep-alive self-ping enabled');
  }
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
