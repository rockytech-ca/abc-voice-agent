#!/usr/bin/env node
/**
 * Pretends to be the ElevenLabs agent calling create_booking, so you can test the
 * backend + ARI bot without making a phone call.
 *
 *   npm run fake-call                                   # local server, books 3 weekdays out at 10:00
 *   npm run fake-call -- --url https://your-app.onrender.com --date 2026-12-09 --time 14:30
 */
import { config } from '../src/config.js';

const arg = (name, d) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : d;
};

function nextWeekday(daysOut = 3) {
  const d = new Date();
  d.setDate(d.getDate() + daysOut);
  while (!config.shop.openDays.includes(d.getDay())) d.setDate(d.getDate() + 1);
  return d.toISOString().slice(0, 10);
}

const base = arg('url', `http://localhost:${config.port}`).replace(/\/+$/, '');
const body = {
  customer_name: arg('name', 'Test Customer'),
  callback_phone: arg('phone', '7805550123'),
  email: arg('email', ''),
  vehicle_year: Number(arg('year', 2018)),
  vehicle_make: arg('make', 'Ford'),
  vehicle_model: arg('model', 'F-150'),
  service: arg('service', config.shop.services[0]),
  preferred_date: arg('date', nextWeekday()),
  preferred_time: arg('time', '10:00'),
  issue_description: arg('issue', 'Oil change and a squeak from the front brakes. TEST BOOKING, please ignore.'),
  caller_id: '+17805550123',
  conversation_id: arg('conversation', `fake-${Date.now()}`),
};

const res = await fetch(`${base}/voice/tools/create-booking`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Agent-Secret': config.agentToolSecret },
  body: JSON.stringify(body),
});
console.log(res.status, await res.text());
