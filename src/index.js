import { config } from './config.js';
import { migrate, pool } from './db.js';
import { createApp } from './server.js';
import { startWorker } from './worker.js';

if (!config.databaseUrl) {
  console.error('DATABASE_URL (or NETLIFY_DB_URL) is not set. Copy .env.example to .env and fill it in.');
  process.exit(1);
}
for (const [key, val] of [['AGENT_TOOL_SECRET', config.agentToolSecret], ['ADMIN_TOKEN', config.adminToken], ['ARI_BOOKING_URL', config.ari.bookingUrl]]) {
  if (!val) console.warn(`[startup] ${key} is empty: ${key === 'ARI_BOOKING_URL' ? 'the ARI bot will flag bookings for manual entry' : 'that endpoint will refuse requests'}`);
}

await migrate();
const server = createApp().listen(config.port, () => {
  console.log(`[startup] ${config.shop.name} voice agent backend on :${config.port}`);
});
if (config.worker.enabled) startWorker();

const shutdown = () => {
  server.close(() => pool.end().finally(() => process.exit(0)));
  setTimeout(() => process.exit(0), 10_000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
