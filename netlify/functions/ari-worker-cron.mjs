// Safety net, twice a day: if any booking was left over (the bot crashed mid-run, or ran out of
// time before its retries), start the background ARI bot. New bookings don't wait for this: the
// api function starts the bot right after each call, and the bot retries failures itself.
//
// Why not every few minutes: each run queries the database, which keeps Netlify Database awake
// (it only sleeps after 5 idle minutes and bills every minute it's awake). Every 5 minutes meant
// it never slept, around 7,000 credits a month. Twice a day is about 1 credit per run.
//
// Times are UTC: 14:30 and 20:30 = 7:30 AM and 1:30 PM in Edmonton in winter (8:30 / 2:30 in summer).
// Runs on the published production deploy only. Scheduled functions get 30 seconds, so this one
// only checks and hands off.
import { handleCron } from '../../src/netlify.js';

export default (_req, context) => handleCron(context);

export const config = {
  schedule: '30 14,20 * * *',
};
