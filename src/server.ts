import { buildApp } from './app.js';

async function main(): Promise<void> {
  const tomato = await buildApp();

  const shutdown = async (signal: string) => {
    tomato.app.log.info(`Received ${signal}, shutting down gracefully...`);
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
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
