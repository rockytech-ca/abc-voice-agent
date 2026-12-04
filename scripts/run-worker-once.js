#!/usr/bin/env node
// Processes the pending phone-booking queue once and exits (handy for testing or an external cron).
import { migrate, pool } from '../src/db.js';
import { runOnce } from '../src/worker.js';

await migrate();
const summary = await runOnce();
console.log(summary);
await pool.end();
