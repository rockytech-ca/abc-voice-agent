# ABC Auto AI phone receptionist

The receptionist answers ABC Auto's phone and takes a booking request. It saves the request, and a bot enters it into ARI through ABC's own ARI booking page.

```
Caller ──► Twilio number ──► ElevenLabs agent (talks, collects details)
                                   │  create_booking / take_message (webhook tools)
                                   ▼
                        this service (Render) ──► Neon: voice_bookings, voice_messages
                                   │
     right after each call (+ a check twice a day on Netlify, every 5 min locally)
                                   ▼
              ARI bot (headless Chrome) opens ABC's ARI booking page,
              picks service → date → time, fills name/phone/vehicle, submits
                                   │
                                   ▼
                  ARI calendar gets a booking request (shop confirms it, like any online booking)
     If the bot can't do it → status "needs review" + text/webhook alert to the shop with all the details
```

Callers who don't want an appointment get a call-back instead: **live support** (they ask for a person, a manager or the owner), quotes, complaints, tows, questions the agent can't answer, or just a message about their vehicle. The agent can't transfer calls; a person calls back. Each call-back:
- is texted to the owner during the call;
- is listed on `/admin` with the bookings (marked **Live support**, **Quote**, and so on) until staff press **Done**;
- goes in **ARI too**, as a booking request in the first open slot (today, or the next open day). Its *Reason for Appointment* starts with **"CALL-BACK REQUEST, NOT AN APPOINTMENT. Please call Jane Smith at 780-555-0123."** and then the message, so staff see it with their other requests. Decline or delete it in ARI once you've called back. ARI needs a phone number and a vehicle, so the agent asks which vehicle it's about; a call-back with no vehicle stays on `/admin` and in the text only. `ARI_CALLBACKS=false` turns this off.

---

## What it costs (USD, checked Dec 2026)

| Piece | Price |
|---|---|
| ElevenLabs Agents | **$0.08/min** on every paid plan, plus the LLM at cost (a cent or less per minute with Gemini Flash, my estimate). Free plan has 15 min. Starter is $6/mo ($1 first month) with 75 min. Creator is $22/mo with 275 min, then $0.08/min. |
| Twilio Canadian number | $1.15/mo + $0.0085/min incoming |
| Render (Docker, Starter) | $7/mo. Don't use the free plan: it sleeps and the agent times out waiting. |

**Example:** 300 calls a month × 2.5 min = 750 min → ElevenLabs Creator about $60, Twilio about $8, Render $7, LLM about $5. That's **about $80/month**.

**Cheaper options I looked at:** Ultravox (now part of Inworld) is about $0.05/min + phone line, so about $0.06 all-in. Vapi ($0.05 hosting + each provider billed separately, about $0.08–0.13 all-in) and Retell (about $0.09–0.11 realistic) aren't cheaper. At ABC's volume, Ultravox would save maybe $20–25 a month. ElevenLabs is worth that: it has the best voices and imports the Twilio number in one API call, and the setup script below already uses it. Revisit if minutes grow a lot.

**For the demo:** ElevenLabs free or Starter ($1) + Twilio (see the trial note below) + run this locally with a tunnel = close to $0.

---

## Demo setup (about 30 minutes)

### 1. Accounts and keys
1. **ElevenLabs:** sign up, go to *Developers → API keys*, and create a key with ElevenAgents access. That's `ELEVENLABS_API_KEY`.
2. **Twilio:** sign up, go to *Phone Numbers → Buy a number*, choose Canada, Voice, and an Alberta area code (780 / 587 / 825). Copy the Account SID and Auth Token from the console home page.
   - ⚠️ **Twilio trial accounts:** callers hear "press any key" first, only *verified* numbers (up to 5) can call in, and calls cut off at 10 minutes. For the demo, either verify your phone and the owner's phone under *Verified Caller IDs*, or upgrade the account (one top-up removes all of that). Upgrading looks much cleaner in front of a client.
3. **Neon:** use ABC's existing database. The service only adds two tables, `voice_bookings` and `voice_messages`. Or make a Neon branch for the demo.

### 2. Run the service
```bash
npm install
npx playwright install chromium        # the browser the ARI bot uses (local only; Docker image already has it)
cp .env.example .env                    # fill it in, comments explain each line
npm run dev
```
ElevenLabs needs a public **https** URL to reach the tools:
- **Quick demo from your PC:** `npx cloudflared tunnel --url http://localhost:3000` (or ngrok) and put the https URL it prints in `PUBLIC_BASE_URL`.
- **Real deploy:** Netlify, see [Deploy on Netlify](#deploy-on-netlify) below. (Render still works too: *New → Blueprint* uses `render.yaml` + `Dockerfile`.)

### 3. Create the agent and connect the number (all through the API)
```bash
npm run setup:agent
```
This creates the `create_booking` and `take_message` tools, then the receptionist agent (prompt in `prompts/receptionist.md`). Then it imports the Twilio number and assigns the agent to it. Paste the IDs it prints into `.env`. After that, running it again **updates** everything instead of making duplicates, so re-run it whenever you change the prompt, services or hours.

**Call the number.** You'll talk to the agent.

### 4. Show it off
Open `https://<your-url>/admin` (any username, password = `ADMIN_TOKEN`). Bookings appear the moment the caller confirms. A few seconds later they flip to **submitted**, or to **dry run** while `ARI_DRY_RUN=true`. Each one has a screenshot of the ARI page the bot filled in. Call-back requests (live support etc.) show up in the same list. The page refreshes itself every 15 s only while the bot is working; otherwise press Refresh.

No phone handy? `npm run fake-call` sends the same request the agent would.

---

## Deploy on Netlify

Netlify has no always-on server, so the app runs as three functions (`netlify/functions/`, glue in `src/netlify.js`):

| Function | Does |
|---|---|
| `api` | `/voice/tools/*`, `/admin`, `/health`: the same Express app as `npm run dev` |
| `ari-worker-background` | The ARI bot. A background function: up to 15 min. Started right after each booking and by "Run bot now". If a booking fails, it tries again `WORKER_RETRY_DELAY_SECONDS` (60) later in the same run, up to `MAX_ATTEMPTS` |
| `ari-worker-cron` | Safety net, twice a day (7:30 AM and 1:30 PM Edmonton winter time): if anything was left over, starts the bot. Runs on the published production deploy only |

**Netlify can't run Chromium itself**, so the bot drives a hosted browser: sign up at [Browserless](https://www.browserless.io) (free plan: 1,000 units a month, 2-minute sessions; the bot opens one session per booking) and set `BROWSER_WS_ENDPOINT=wss://production-sfo.browserless.io?token=YOUR_TOKEN`.

1. Install the CLI and log in: `npm i -g netlify-cli` then `netlify login`.
2. In this folder: `netlify init` (or `netlify sites:create`) to make the site. It has no build step; `netlify.toml` serves only `public/`.
3. Set the env vars on the site (*Site configuration → Environment variables*, or `netlify env:import .env`): `DATABASE_URL` (Neon **pooled** string), `AGENT_TOOL_SECRET`, `ADMIN_TOKEN`, `PUBLIC_BASE_URL` (the site's https URL), `BROWSER_WS_ENDPOINT`, `ARI_BOOKING_URL`, `ARI_SERVICES`, `ARI_DRY_RUN`, the `SHOP_*` values, and for owner texts `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER` + `ALERT_SMS_TO`. The ElevenLabs key is only used by `npm run setup:agent` on your PC, so it doesn't need to be there.
4. `netlify deploy --prod`. Check `https://<site>/health` says `{"ok":true}`.
5. On your PC, with `PUBLIC_BASE_URL` set to the site URL in `.env`: `npm run setup:agent`, so the agent's tools point at Netlify.

**Keeping Netlify credits down.** The database is what costs the most. Netlify Database bills 10 credits for every hour it's awake, and it only goes to sleep after 5 minutes with no queries. So anything that touches it every few minutes keeps it awake all month, about 7,200 credits. That's why:
- the cron runs twice a day, not every 5 minutes (each run costs about 1 credit);
- the bot retries a failed booking itself, a minute later, instead of waiting for the cron;
- `/admin` only refreshes itself while the bot is working, and only while the tab is showing. Don't leave a page open that reloads it on a timer;
- `/health`, bots and anyone without the password never touch the database;
- in the Netlify Database settings, keep *Sleep on inactivity* at **After 5 minutes** (not Always on);
- each production deploy costs 15 credits. Test with `netlify deploy` (a draft URL, free) and run `netlify deploy --prod` only when you're done.
Check *Usage* in the Netlify team settings a day after deploying: database compute should be close to zero on days without calls.

Notes: the tables are created on the first request. To change the bot's steps, edit `ari-flow.json` and redeploy (it's bundled into the function). Function logs are under *Logs → Functions* in Netlify. `npm run test:netlify` runs the three functions locally against the stand-in ARI widget (needs `TEST_DATABASE_URL` and a Chromium, like `npm test`).

---

## The ARI bot (read this before going live)

ARI has no public booking API, so the bot uses ABC's **ARI booking page** the way a customer would. I couldn't see ARI's real page from here, so `ari-flow.json` is a best guess at ARI's Step-by-Step wizard. It's tested end to end against a stand-in widget, and **you need to check it once against the real page**:

1. Set `ARI_BOOKING_URL`. The simplest is ARI's direct link: *ARI app → Appointments → Settings → Booking Page URL*. Or use the ABC site page with the embed, plus `ARI_IFRAME_SELECTOR` (e.g. `iframe[src*="ari"]`).
2. Set `ARI_SERVICES` to the service names **exactly** as ARI shows them. The agent can only pick from this list, and the bot clicks by name.
3. On your PC: `HEADFUL=1 npm run ari:try`. A browser opens and walks through the booking as a **dry run** (it never presses the final button). If it stops, the error says which step failed, and `ari-try.jpg` shows where. Fix that step in `ari-flow.json`. `npm run ari:record -- <booking URL>` opens Playwright's recorder, which shows the exact selector of anything you click.
4. When it gets to the end: `npm run ari:try -- --submit` makes one real test booking. Check it in ARI, then delete it.
5. Set `ARI_DRY_RUN=false` and the bot submits real requests.

How it behaves:
- **Time already taken:** it books the closest open slot that day (within `ARI_MAX_SHIFT_MINUTES`, default 2 h) and puts the requested time in the notes. Set `ARI_SLOT_FALLBACK=fail` to flag it for staff instead.
- **Anything goes wrong** (ARI changed its page, a CAPTCHA, the day is full): it retries (on Netlify a minute later in the same run; locally on the next 5-minute run). After `MAX_ATTEMPTS` the booking becomes **needs review**, and the shop gets a text (`ALERT_SMS_TO`) or webhook (`ALERT_WEBHOOK_URL`) with every detail so they can enter it by hand. A booking is never silently lost.
- ARI bookings are **requests** by default, and the shop confirms them as usual. The agent says exactly that to callers.

---

## Good to know
- **ARI has its own free AI assistant.** Since April 2026, ARI's booking page includes an AI chat and a browser voice assistant that book straight into ARI. It does **not** answer the shop's phone line. That's the gap this fills, along with taking messages and texting the owner. Worth knowing before the pitch.
- **Phone line setup for real use:** keep ABC's existing number. Have their carrier forward unanswered or busy calls to the Twilio number (conditional call forwarding), so staff answer first and the AI catches the rest.
- **The agent can't see ARI's live availability.** It takes a preferred time inside shop hours, and the bot finds the closest real slot. If ARI ever offers an API or webhook, swap the bot for it. Ask ARI support, and check their terms on automated use of the booking page.
- **Privacy:** the agent says it's a virtual assistant in its first line. ElevenLabs keeps call transcripts and audio, and the retention can be set in the agent settings. Bookings and messages live in ABC's Neon database.
- **Secrets:** ElevenLabs sends `AGENT_TOOL_SECRET` as a header on every tool call. Without it, the endpoints refuse.

## Files
| | |
|---|---|
| `src/server.js` | Tool endpoints for ElevenLabs + `/admin` page |
| `netlify/functions/`, `src/netlify.js`, `netlify.toml` | Netlify deploy (see above) |
| `src/booking.js` | Checks what the agent sends (hours, notice, phone, services) and gives the agent a clear message to fix with the caller |
| `src/worker.js` | The queue: every `WORKER_INTERVAL_MINUTES` (default 5) and right after each call |
| `src/ari-bot.js` | Headless-browser bot that follows `ari-flow.json` |
| `src/alerts.js` | SMS (Twilio) / webhook alerts |
| `prompts/receptionist.md` | The agent's prompt. `[[...]]` gets filled from `.env` by the setup script |
| `scripts/setup-elevenlabs.js` | Creates/updates tools + agent, imports the Twilio number |
| `test/` | End-to-end test against a stand-in booking widget: `TEST_DATABASE_URL=postgres://... npm test` |
