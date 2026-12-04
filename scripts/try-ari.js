#!/usr/bin/env node
/**
 * Runs the ARI bot once with a sample booking, straight against ARI_BOOKING_URL.
 * Always a DRY RUN unless you pass --submit. Saves ari-try.jpg so you can see where it got to.
 *
 *   HEADFUL=1 npm run ari:try                    # watch it in a real browser window (on your PC)
 *   npm run ari:try -- --date 2026-12-10 --time 09:30 --service "Oil Change"
 *   npm run ari:try -- --submit                  # really submits a test booking. Delete it in ARI after.
 */
import fs from 'node:fs';
import { config } from '../src/config.js';
import { launchBrowser, submitBookingToAri } from '../src/ari-bot.js';

const arg = (name, d) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : d;
};
const submit = process.argv.includes('--submit');

const d = new Date();
d.setDate(d.getDate() + 3);
while (!config.shop.openDays.includes(d.getDay())) d.setDate(d.getDate() + 1);

const row = {
  id: 0,
  reference: 'ABC-TEST',
  customer_name: arg('name', 'Test Booking'),
  phone: arg('phone', '+17805550123'),
  email: arg('email', 'test@example.com'),
  vehicle_year: 2018,
  vehicle_make: 'Ford',
  vehicle_model: 'F-150',
  service: arg('service', config.shop.services[0]),
  preferred_date: arg('date', d.toISOString().slice(0, 10)),
  preferred_time: arg('time', '10:00'),
  notes: 'TEST from the AI phone agent setup, please ignore.',
};

console.log(`Trying ARI booking page: ${config.ari.bookingUrl || '(ARI_BOOKING_URL not set!)'}`);
console.log(`${row.service} on ${row.preferred_date} at ${row.preferred_time} (${submit ? 'WILL SUBMIT' : 'dry run'})`);

const browser = await launchBrowser();
try {
  const result = await submitBookingToAri(browser, row, { dryRun: !submit });
  if (result.screenshot) fs.writeFileSync('ari-try.jpg', result.screenshot);
  console.log(`\n✓ Got all the way to the final button. Time slot picked: ${result.bookedSlot}.`);
  console.log(result.dryRun ? 'Dry run: nothing was submitted. Screenshot: ari-try.jpg' : 'Submitted. Check the ARI calendar.');
} catch (err) {
  if (err.screenshot) fs.writeFileSync('ari-try.jpg', err.screenshot);
  console.error(`\n✗ ${err.message}\nScreenshot of where it stopped: ari-try.jpg. Fix that step in ari-flow.json.`);
  process.exitCode = 1;
} finally {
  await browser.close();
}
