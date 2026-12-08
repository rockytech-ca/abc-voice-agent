/**
 * The ARI booking bot.
 *
 * ARI has no public booking API, so this opens ABC's ARI booking page in a headless
 * browser and walks through it like a customer would. The steps live in ari-flow.json
 * so they can be tuned to ARI's real page without touching this code.
 */
import fs from 'node:fs';
import { chromium } from 'playwright';
import { config } from './config.js';
import { ariDateFields, buildAriContext, callbackDates, MONTH_NAMES, toMinutes } from './booking.js';

export class BotError extends Error {
  constructor(message, { retryable = true } = {}) {
    super(message);
    this.retryable = retryable;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export async function launchBrowser() {
  if (config.browser.wsEndpoint) return chromium.connectOverCDP(config.browser.wsEndpoint, { timeout: 30_000 });
  try {
    return await chromium.launch({
      headless: !config.browser.headful,
      executablePath: config.browser.chromiumPath || undefined,
      args: ['--disable-dev-shm-usage'],
    });
  } catch (err) {
    if (/executable doesn't exist/i.test(err.message)) {
      throw new BotError(
        'No browser installed here. On Netlify set BROWSER_WS_ENDPOINT to a hosted browser (Browserless); ' +
          'on your PC run `npx playwright install chromium` or set CHROMIUM_PATH.',
      );
    }
    throw err;
  }
}

export function loadFlow(file = config.ari.flowFile) {
  const flow = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(flow.steps) || !flow.steps.length) throw new Error(`${file} has no "steps"`);
  return flow;
}

// {{booking.x}} / {{env.X}} templating. In patterns (targets) the inserted values are regex-escaped.
function render(template, ctx, forRegex = false) {
  return String(template ?? '').replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, key) => {
    const [ns, ...rest] = key.split('.');
    const name = rest.join('.');
    let v = ns === 'env' ? process.env[name] : ns === 'booking' ? ctx[name] : undefined;
    v = v == null ? '' : String(v);
    return forRegex ? escapeRegex(v) : v;
  });
}
const pattern = (p, ctx) => new RegExp(render(p, ctx, true), 'i');

function locatorFor(scope, t, ctx) {
  if (t.css) return scope.locator(render(t.css, ctx));
  if (t.role) return scope.getByRole(t.role, t.name ? { name: pattern(t.name, ctx) } : {});
  if (t.label) return scope.getByLabel(pattern(t.label, ctx));
  if (t.placeholder) return scope.getByPlaceholder(pattern(t.placeholder, ctx));
  if (t.text) return scope.getByText(pattern(t.text, ctx));
  throw new BotError(`Bad target in flow file: ${JSON.stringify(t)}`, { retryable: false });
}

async function isDisabledish(el) {
  return el
    .evaluate((n) => {
      const cls = String(n.className?.baseVal ?? n.className ?? '');
      return Boolean(
        n.disabled ||
          n.getAttribute('aria-disabled') === 'true' ||
          n.closest('[aria-disabled="true"], [disabled]') ||
          /\b(disabled|unavailable|inactive|booked|full)\b/i.test(cls),
      );
    })
    .catch(() => false);
}

/** First visible element matching any of the targets (tried in order), polling until timeout. */
async function findVisible(scope, targets, ctx, timeoutMs, { enabledOnly = false } = {}) {
  const list = Array.isArray(targets) ? targets : [targets];
  const deadline = Date.now() + timeoutMs;
  do {
    for (const t of list) {
      try {
        const loc = locatorFor(scope, t, ctx);
        const n = Math.min(await loc.count(), 25);
        for (let i = 0; i < n; i++) {
          const el = loc.nth(i);
          if (!(await el.isVisible().catch(() => false))) continue;
          if (enabledOnly && (await isDisabledish(el))) continue;
          return el;
        }
      } catch (err) {
        if (err instanceof BotError) throw err;
        // frame not attached yet, element detached, etc. -> keep polling
      }
    }
    await sleep(250);
  } while (Date.now() < deadline);
  return null;
}

async function fillSmart(el, value) {
  const tag = await el.evaluate((n) => n.tagName.toLowerCase());
  if (tag === 'select') {
    await el.selectOption({ label: value }).catch(() => el.selectOption(value));
    return;
  }
  await el.fill(value);
  const now = await el.inputValue().catch(() => value);
  // Masked inputs sometimes reject .fill(); type it like a person instead.
  if (value && now.replace(/\W/g, '') === '' ) {
    await el.click();
    await el.pressSequentially(value, { delay: 40 });
  }
}

async function selectDate(scope, step, ctx) {
  const [y, m, d] = ctx.date.split('-').map(Number);
  const month = MONTH_NAMES[m - 1];

  // 1) A plain date input
  const dateInput = scope.locator('input[type="date"]');
  if ((await dateInput.count().catch(() => 0)) && (await dateInput.first().isVisible().catch(() => false))) {
    await dateInput.first().fill(ctx.date);
    return;
  }

  const attrSelectors = [
    `[data-date="${ctx.date}"]`, `[data-day="${ctx.date}"]`, `[datetime="${ctx.date}"]`, `[aria-label="${ctx.date}"]`,
    `[aria-label*="${month} ${d}, ${y}"]`, `[aria-label*="${month} ${d} ${y}"]`,
    `[aria-label*="${d} ${month} ${y}"]`, `[title*="${month} ${d}, ${y}"]`,
    ...(step.dateSelectors ?? []).map((s) => render(s, ctx)),
  ];
  // Deliberately NOT a bare "Next" button: that is usually the wizard's own Next.
  const nextMonth = step.nextMonth ?? [
    { css: '[aria-label*="next month" i]' },
    { role: 'button', name: '^\\s*(›|>|»|→|next month)\\s*$' },
    { css: '[aria-label*="next" i]' },
  ];

  for (let pageTurn = 0; pageTurn <= 12; pageTurn++) {
    // 2) A calendar cell that carries the full date in an attribute
    for (const sel of attrSelectors) {
      const el = await findVisible(scope, { css: sel }, ctx, 0, { enabledOnly: true });
      if (el) {
        await el.click();
        return;
      }
    }
    for (const sel of attrSelectors) {
      if (await findVisible(scope, { css: sel }, ctx, 0)) {
        throw new BotError(`${ctx.date_long} isn't open for booking on ARI's calendar`, { retryable: false });
      }
    }
    // 3) "December 2026" header is showing -> click the day number
    const header = await findVisible(scope, { text: `${month}\\s+${y}` }, ctx, 0);
    if (header) {
      const cells = scope
        .locator(step.dayCellSelector ?? 'button, [role="gridcell"], [role="button"], td')
        .filter({ hasText: new RegExp(`^\\s*${d}\\s*$`) });
      const n = await cells.count();
      for (let i = 0; i < n; i++) {
        const el = cells.nth(i);
        if ((await el.isVisible().catch(() => false)) && !(await isDisabledish(el))) {
          await el.click();
          return;
        }
      }
      throw new BotError(`${ctx.date_long} isn't open for booking on ARI's calendar`, { retryable: false });
    }
    // Not on the right month yet -> next month
    const next = await findVisible(scope, nextMonth, ctx, pageTurn === 0 ? 3000 : 1500, { enabledOnly: true });
    if (!next) break;
    await next.click();
    await sleep(500);
  }
  throw new BotError(`Couldn't find ${ctx.date_long} on ARI's calendar (tune "selectDate" in the flow file)`);
}

const squash = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Picks the suggestion that matches value from an autocomplete list that just opened
 * (exact, then starts-with, then contains; ignoring case, spaces and dashes). null = no match.
 */
async function pickOption(scope, value, timeoutMs) {
  const want = squash(value);
  const options = scope.locator('[role="option"]:not(.p-autocomplete-empty-message)');
  const deadline = Date.now() + timeoutMs;
  let texts = [];
  do {
    await sleep(300);
    texts = (await options.allInnerTexts().catch(() => [])).map((t) => t.trim());
    const empty = await scope.locator('.p-autocomplete-empty-message, [role="option"]:text-matches("no results", "i")').count().catch(() => 0);
    if (texts.length || empty) break;
  } while (Date.now() < deadline);
  const keys = texts.map(squash);
  let i = keys.findIndex((k) => k === want);
  if (i < 0) i = keys.findIndex((k) => k.startsWith(want));
  if (i < 0) i = keys.findIndex((k) => k.includes(want));
  if (i < 0) return null;
  await options.nth(i).click();
  return texts[i];
}

function parseSlot(text) {
  const t = text.replace(/\s+/g, ' ').trim();
  if (!t || t.length > 40) return null;
  const all = t.match(/\b\d{1,2}(:\d{2})?\s*[ap]\.?\s*m\.?|\b\d{1,2}:\d{2}\b/gi);
  if (!all || all.length !== 1) return null; // skip containers that list many times
  const m = /(\d{1,2})(?::(\d{2}))?\s*([ap])?/i.exec(all[0]);
  let h = +m[1];
  const min = m[2] ? +m[2] : 0;
  if (m[3]) {
    const p = m[3].toLowerCase();
    if (p === 'p' && h !== 12) h += 12;
    if (p === 'a' && h === 12) h = 0;
  }
  return h < 24 && min < 60 ? h * 60 + min : null;
}

async function selectTime(scope, step, ctx) {
  const want = toMinutes(ctx.time);
  const loc = scope.locator(step.slotSelector ?? 'button, [role="button"], [role="option"], [role="radio"], label, li, a');
  const deadline = Date.now() + (step.timeoutMs ?? config.ari.stepTimeoutMs);
  let slots = [];
  while (Date.now() < deadline) {
    const texts = await loc.allInnerTexts().catch(() => []);
    slots = texts.map((text, i) => ({ i, text: text.trim(), mins: parseSlot(text) })).filter((s) => s.mins != null);
    if (slots.length) break;
    await sleep(400);
  }
  if (!slots.length) throw new BotError(`No time slots showed up for ${ctx.date_long}`);

  const open = [];
  for (const s of slots) {
    const el = loc.nth(s.i);
    if ((await el.isVisible().catch(() => false)) && !(await isDisabledish(el))) open.push({ ...s, el });
  }
  if (!open.length) throw new BotError(`ARI shows no open times on ${ctx.date_long}`, { retryable: false });

  // A call-back request isn't a real appointment: it takes the day's first open time
  let pick = ctx.is_callback ? [...open].sort((a, b) => a.mins - b.mins)[0] : open.find((s) => s.mins === want);
  if (!pick) {
    if (config.ari.slotFallback !== 'nearest') {
      throw new BotError(`${ctx.time_12h} is taken on ${ctx.date_long}`, { retryable: false });
    }
    pick = [...open].sort((a, b) => Math.abs(a.mins - want) - Math.abs(b.mins - want) || a.mins - b.mins)[0];
    if (Math.abs(pick.mins - want) > config.ari.maxShiftMinutes) {
      throw new BotError(
        `${ctx.time_12h} is taken on ${ctx.date_long}; closest open time is ${pick.text}`,
        { retryable: false },
      );
    }
  }
  await pick.el.click();
  return pick.text;
}

/**
 * Call-back requests: the first open slot on ARI's calendar, today or one of the next open days.
 * A day that's closed or full moves on to the next one. Returns e.g. "Monday, December 7, 2026, 8:00 AM".
 */
async function selectFirstOpenSlot(scope, dateStep, timeStep, ctx) {
  const dates = callbackDates();
  for (const date of dates) {
    Object.assign(ctx, ariDateFields(date));
    try {
      await selectDate(scope, dateStep, ctx);
      if (dateStep.afterMs !== 0) await sleep(dateStep.afterMs ?? 800);
      const slot = await selectTime(scope, timeStep, ctx);
      return `${ctx.date_long}, ${slot}`;
    } catch (err) {
      if (err instanceof BotError && /isn't open for booking|no open times|No time slots showed up/.test(err.message)) continue;
      throw err;
    }
  }
  throw new BotError(`ARI has no open time in the next ${dates.length} open days to put the call-back request in`, { retryable: false });
}

async function assertNoCaptcha(page) {
  const blocked = page.frames().some((f) => /recaptcha\/api2\/anchor|hcaptcha\.com|challenges\.cloudflare\.com/.test(f.url()));
  if (blocked) throw new BotError('ARI is showing a CAPTCHA, so the bot cannot submit', { retryable: false });
}

const describe = (s) => {
  const t = s.target ? ` ${JSON.stringify(Array.isArray(s.target) ? s.target[0] : s.target)}` : '';
  return `${s.action}${t}`;
};

/**
 * Enters one booking on ARI's booking page.
 * Resolves { dryRun, bookedSlot, screenshot } or throws BotError (with .screenshot when possible).
 */
export async function submitBookingToAri(browser, row, { flow = loadFlow(), dryRun = config.ari.dryRun } = {}) {
  const ctx = buildAriContext(row);
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    locale: 'en-CA',
    timezoneId: config.shop.timezone,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(config.ari.stepTimeoutMs);
  let scope = page;
  let bookedSlot = null;
  let stoppedForDryRun = false;
  let submitClicked = false;

  const shot = () => page.screenshot({ type: 'jpeg', quality: 55, fullPage: true }).catch(() => null);

  try {
    for (const [i, step] of flow.steps.entries()) {
      const timeout = step.timeoutMs ?? (step.action.endsWith('IfVisible') ? 2500 : config.ari.stepTimeoutMs);
      const optional = step.action.endsWith('IfVisible') || step.optional === true;
      try {
        switch (step.action) {
          case 'goto': {
            const url = render(step.url ?? '{{env.ARI_BOOKING_URL}}', ctx);
            if (!url) throw new BotError('ARI_BOOKING_URL is not set', { retryable: false });
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
            const frameSel = step.frame ?? config.ari.iframeSelector;
            if (frameSel) {
              await page.locator(frameSel).first().waitFor({ state: 'attached', timeout: 30_000 });
              scope = page.frameLocator(frameSel).first();
            }
            break;
          }
          case 'frame':
            await page.locator(step.selector).first().waitFor({ state: 'attached', timeout: 30_000 });
            scope = page.frameLocator(step.selector).first();
            break;
          case 'wait':
            await sleep(step.ms ?? 1000);
            break;
          case 'click':
          case 'clickIfVisible': {
            const el = await findVisible(scope, step.target, ctx, timeout, { enabledOnly: true });
            if (!el) {
              if (optional) break;
              throw new BotError(`Couldn't find ${describe(step)}`);
            }
            await el.click();
            if (step.afterMs) await sleep(step.afterMs);
            break;
          }
          case 'fill':
          case 'fillIfVisible': {
            const value = render(step.value, ctx);
            if (!value && optional) break;
            const el = await findVisible(scope, step.target, ctx, timeout, { enabledOnly: true });
            if (!el) {
              if (optional) break;
              throw new BotError(`Couldn't find the field ${describe(step)}`);
            }
            await fillSmart(el, value);
            break;
          }
          case 'check':
          case 'checkIfVisible': {
            const el = await findVisible(scope, step.target, ctx, timeout);
            if (!el) {
              if (optional) break;
              throw new BotError(`Couldn't find checkbox ${describe(step)}`);
            }
            await el.check();
            break;
          }
          case 'autocomplete':
          case 'autocompleteIfVisible': {
            const value = render(step.value, ctx).trim();
            if (!value && optional) break;
            const el = await findVisible(scope, step.target, ctx, timeout, { enabledOnly: true });
            if (!el) {
              if (optional) break;
              throw new BotError(`Couldn't find the field ${describe(step)}`);
            }
            await el.fill(value);
            const picked = await pickOption(scope, value, step.optionTimeoutMs ?? 6000);
            if (!picked) {
              if (optional) {
                // Not in ARI's list: leave it empty (it's in the notes too)
                await el.fill('').catch(() => {});
                await page.keyboard.press('Escape').catch(() => {});
                break;
              }
              throw new BotError(`ARI's list has no "${value}" for ${describe(step)}`, { retryable: false });
            }
            if (step.afterMs) await sleep(step.afterMs);
            break;
          }
          case 'selectDate':
            if (ctx.is_callback) {
              // Day and time together: a full day means going back to the calendar for the next one
              const timeStep = flow.steps.slice(i + 1).find((s) => s.action === 'selectTime') ?? {};
              bookedSlot = await selectFirstOpenSlot(scope, step, timeStep, ctx);
              break;
            }
            await selectDate(scope, step, ctx);
            if (step.afterMs !== 0) await sleep(step.afterMs ?? 800);
            break;
          case 'selectTime':
            if (ctx.is_callback && bookedSlot) break; // already picked with the day
            bookedSlot = await selectTime(scope, step, ctx);
            break;
          case 'submit': {
            const el = await findVisible(scope, step.target, ctx, timeout, { enabledOnly: true });
            if (!el) throw new BotError(`Couldn't find the final submit button ${describe(step)}`);
            await assertNoCaptcha(page);
            if (dryRun) {
              stoppedForDryRun = true;
              break;
            }
            submitClicked = true;
            await el.click();
            break;
          }
          case 'waitForText': {
            const el = await findVisible(scope, { text: step.text }, ctx, step.timeoutMs ?? 20_000);
            if (!el) throw new BotError(`Didn't see the confirmation message ("${step.text}") after submitting`);
            break;
          }
          default:
            throw new BotError(`Unknown action "${step.action}" in flow file`, { retryable: false });
        }
      } catch (err) {
        const e = err instanceof BotError ? err : new BotError(err.message);
        e.message = `Step ${i + 1} (${describe(step)}): ${e.message}`;
        if (submitClicked) {
          // It may already be in ARI: a retry could book it twice, so a person checks instead
          e.retryable = false;
          e.message = `Sent to ARI but no confirmation seen, check ARI before entering it again. ${e.message}`;
        }
        throw e;
      }
      if (stoppedForDryRun) break;
    }
    return { dryRun: stoppedForDryRun, bookedSlot: bookedSlot ?? ctx.time_12h, screenshot: await shot() };
  } catch (err) {
    err.screenshot = await shot();
    throw err;
  } finally {
    await context.close().catch(() => {});
  }
}
