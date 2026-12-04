// Every 5 minutes: if bookings are waiting (new, or to retry), start the background ARI bot.
// Scheduled functions only get 30 seconds, so this one only checks and hands off.
// Runs on the published production deploy only. Times are UTC.
import { handleCron } from '../../src/netlify.js';

export default (_req, context) => handleCron(context);

export const config = {
  schedule: '*/5 * * * *',
};
