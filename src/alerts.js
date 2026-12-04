import { config } from './config.js';

/**
 * Tells a human about something the AI couldn't finish (booking that needs manual entry,
 * or a message a caller left). Uses whichever channels are configured; never throws.
 */
export async function sendAlert(text, details = {}) {
  const jobs = [];

  if (config.alerts.webhookUrl) {
    jobs.push(
      fetch(config.alerts.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // "text" works for Slack, "content" for Discord; details for your own endpoint
        body: JSON.stringify({ text, content: text, ...details }),
      }).then((r) => {
        if (!r.ok) throw new Error(`webhook ${r.status}`);
      }),
    );
  }

  const { accountSid, authToken, phoneNumber } = config.twilio;
  if (config.alerts.smsTo && accountSid && authToken && phoneNumber) {
    const auth = Buffer.from(`${accountSid}:${authToken}`).toString('base64');
    jobs.push(
      fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
        method: 'POST',
        headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ To: config.alerts.smsTo, From: phoneNumber, Body: text.slice(0, 1500) }),
      }).then(async (r) => {
        if (!r.ok) throw new Error(`Twilio SMS ${r.status}: ${(await r.text()).slice(0, 200)}`);
      }),
    );
  }

  if (!jobs.length) {
    console.log(`[alert] (no alert channel configured) ${text}`);
    return false;
  }
  const results = await Promise.allSettled(jobs);
  for (const r of results) if (r.status === 'rejected') console.error('[alert] failed:', r.reason?.message);
  return results.some((r) => r.status === 'fulfilled');
}
