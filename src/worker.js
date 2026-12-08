import { config } from './config.js';
import { pool, STALE_LOCK_SQL } from './db.js';
import { launchBrowser, loadFlow, submitBookingToAri } from './ari-bot.js';
import { sendAlert } from './alerts.js';
import { formatDateLong, formatTime12 } from './booking.js';

let running = false;
let rerun = false;

const dateOf = (row) =>
  row.preferred_date instanceof Date ? row.preferred_date.toISOString().slice(0, 10) : String(row.preferred_date).slice(0, 10);

function staffSummary(row) {
  const vehicle = [row.vehicle_year, row.vehicle_make, row.vehicle_model].filter(Boolean).join(' ');
  return `${row.customer_name} ${row.phone} | ${row.service} | ${vehicle} | asked for ${formatDateLong(dateOf(row))} ${formatTime12(row.preferred_time)}${row.notes ? ` | ${row.notes}` : ''}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Process every pending booking once. Safe to call often; overlapping calls are merged.
 * deadline (ms timestamp): stop picking up new bookings after it (serverless time limits).
 * flow: ARI steps to use instead of reading ARI_FLOW_FILE.
 * retryDelayMs: when set, bookings that failed are tried again after this pause, in this same run,
 *   until they succeed, run out of MAX_ATTEMPTS or the deadline is near (serverless: nothing sweeps
 *   the queue every few minutes). 0 = leave them for the next run.
 */
export async function runOnce({ deadline = Infinity, batchSize = config.worker.batchSize, flow, retryDelayMs = 0 } = {}) {
  if (running) {
    rerun = true;
    return { skipped: true };
  }
  running = true;
  const summary = { processed: 0, submitted: 0, dryRun: 0, retrying: 0, needsReview: 0 };
  let browser;
  try {
    do {
      rerun = false;
      // Un-stick anything left "processing" by a crash or restart
      await pool.query(
        `UPDATE voice_bookings SET status = 'pending', locked_at = NULL, updated_at = now() WHERE ${STALE_LOCK_SQL}`,
      );
      let seen = []; // a booking that fails is retried on the next pass, not straight away
      let retryingBefore = summary.retrying;
      let browserDown = false;
      while (Date.now() < deadline) {
        const { rows } = browserDown ? { rows: [] } : await pool.query(
          `UPDATE voice_bookings
              SET status = 'processing', locked_at = now(), attempts = attempts + 1, updated_at = now()
            WHERE id IN (SELECT id FROM voice_bookings
                          WHERE status = 'pending' AND id <> ALL($2::bigint[])
                          ORDER BY created_at LIMIT $1 FOR UPDATE SKIP LOCKED)
          RETURNING *`,
          [batchSize, seen],
        );
        if (!rows.length) {
          // End of a pass. What failed in it and has attempts left gets another go after a pause.
          if (!retryDelayMs || summary.retrying === retryingBefore || Date.now() + retryDelayMs >= deadline) break;
          console.log(`[worker] trying the failed booking(s) again in ${Math.round(retryDelayMs / 1000)} s`);
          await sleep(retryDelayMs);
          seen = [];
          retryingBefore = summary.retrying;
          browserDown = false;
          continue;
        }
        seen.push(...rows.map((r) => r.id));
        for (const [i, row] of rows.entries()) {
          try {
            browser ??= await launchBrowser();
          } catch (err) {
            // Put the bookings just claimed back in the queue (staff alert after MAX_ATTEMPTS)
            // instead of leaving them stuck in "processing".
            err.message = `Couldn't start the ARI bot's browser: ${err.message}`;
            for (const r of rows.slice(i)) {
              summary.processed++;
              await recordFailure(r, err, summary);
            }
            if (!retryDelayMs) throw err;
            browserDown = true; // end this pass; the pause gives the browser time to come back
            break;
          }
          summary.processed++;
          await processOne(browser, row, summary, flow);
          // Hosted browsers (Browserless etc.) cap and bill session length: one session per booking.
          if (config.browser.wsEndpoint) {
            await browser.close().catch(() => {});
            browser = undefined;
          }
        }
      }
    } while (rerun && Date.now() < deadline);
  } catch (err) {
    console.error('[worker] run failed:', err);
  } finally {
    await browser?.close().catch(() => {});
    running = false;
  }
  if (summary.processed) console.log('[worker]', JSON.stringify(summary));
  return summary;
}

/** flow: the ARI steps, already loaded (Netlify bundles them); otherwise read from ARI_FLOW_FILE each time. */
async function processOne(browser, row, summary, flow) {
  try {
    const result = await submitBookingToAri(browser, row, { flow: flow ?? loadFlow() });
    await pool.query(
      `UPDATE voice_bookings
          SET status = $2, booked_slot = $3, screenshot = $4, last_error = NULL,
              submitted_at = CASE WHEN $2 = 'submitted' THEN now() ELSE submitted_at END,
              locked_at = NULL, updated_at = now()
        WHERE id = $1`,
      [row.id, result.dryRun ? 'dry_run' : 'submitted', result.bookedSlot, result.screenshot],
    );
    if (result.dryRun) summary.dryRun++;
    else summary.submitted++;
    console.log(`[worker] ${row.reference}${row.kind === 'callback' ? ' (call-back)' : ''} ${result.dryRun ? 'filled (dry run, not submitted)' : 'submitted to ARI'} at ${result.bookedSlot}`);
  } catch (err) {
    await recordFailure(row, err, summary);
  }
}

/** Back to the queue for the next run, or "needs review" + staff alert once out of attempts. */
async function recordFailure(row, err, summary) {
  const giveUp = err.retryable === false || row.attempts >= config.worker.maxAttempts;
  await pool.query(
    `UPDATE voice_bookings
        SET status = $2, last_error = $3, screenshot = COALESCE($4, screenshot), locked_at = NULL, updated_at = now()
      WHERE id = $1`,
    [row.id, giveUp ? 'needs_review' : 'pending', String(err.message).slice(0, 1000), err.screenshot ?? null],
  );
  console.error(`[worker] ${row.reference} attempt ${row.attempts} failed: ${err.message}`);
  if (giveUp) {
    summary.needsReview++;
    await sendAlert(
      row.kind === 'callback'
        ? `${config.shop.name} call-back request ${row.reference} from ${row.customer_name} ${row.phone} couldn't be added to ARI (${err.message}). ` +
            `It was texted when the call came in and is on /admin. ${row.notes ?? ''}`
        : `${config.shop.name} phone booking ${row.reference} needs to be entered in ARI by hand (${err.message}). ${staffSummary(row)}`,
      { type: 'booking_needs_review', reference: row.reference, kind: row.kind, error: err.message },
    );
  } else {
    summary.retrying++;
  }
}

/** Run soon, without waiting (used right after a call books). */
export function kick() {
  setTimeout(() => runOnce().catch((e) => console.error('[worker]', e)), 250);
}

export function startWorker() {
  const ms = config.worker.intervalMinutes * 60_000;
  setInterval(kick, ms).unref();
  kick();
  console.log(`[worker] checking for new phone bookings every ${config.worker.intervalMinutes} min (ARI dry run: ${config.ari.dryRun})`);
}
