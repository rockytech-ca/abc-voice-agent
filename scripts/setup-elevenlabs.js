#!/usr/bin/env node
/**
 * Creates (or updates) everything on ElevenLabs through their API:
 *   1. two webhook tools: create_booking and take_message  -> point at this backend
 *   2. the receptionist agent (prompt from prompts/receptionist.md)
 *   3. imports the Twilio number and assigns the agent to it, so calls to it ring the agent
 *
 * Run again any time you change the prompt, services or hours: it updates in place
 * when the IDs are in .env.
 *
 *   npm run setup:agent              # do it
 *   npm run setup:agent -- --print   # just print what would be sent
 */
import fs from 'node:fs';
import path from 'node:path';
import { config, requireEnv, ROOT } from '../src/config.js';
import { hoursText, MESSAGE_REASONS } from '../src/booking.js';

const PRINT_ONLY = process.argv.includes('--print');
const el = config.elevenlabs;

async function api(method, route, body) {
  if (PRINT_ONLY) {
    console.log(`\n${method} ${route}\n${JSON.stringify(body, null, 2)}`);
    return { id: 'PRINT', agent_id: 'PRINT', phone_number_id: 'PRINT' };
  }
  const res = await fetch(`${el.apiBase}${route}`, {
    method,
    headers: { 'xi-api-key': el.apiKey, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status}\n${text}`);
  return text ? JSON.parse(text) : {};
}

const secretHeader = () => ({ 'X-Agent-Secret': config.agentToolSecret });

function bookingTool() {
  const { shop } = config;
  return {
    tool_config: {
      type: 'webhook',
      name: 'create_booking',
      description:
        `Saves the caller's appointment request for ${shop.name}. Call it only after reading every detail back and the caller says yes. ` +
        'Returns ok=false with a message when something must be fixed (for example the shop is closed then); read it to the caller and try again.',
      response_timeout_secs: 30,
      api_schema: {
        url: `${config.publicBaseUrl}/voice/tools/create-booking`,
        method: 'POST',
        request_headers: secretHeader(),
        request_body_schema: {
          type: 'object',
          description: 'The booking details collected on the call',
          required: ['customer_name', 'callback_phone', 'vehicle_make', 'service', 'preferred_date', 'preferred_time', 'issue_description'],
          properties: {
            customer_name: { type: 'string', description: "Caller's full name" },
            callback_phone: { type: 'string', description: 'Best number to reach the caller, 10 digits, e.g. 7805550123. Use the caller ID if they said it is fine.' },
            email: { type: 'string', description: 'Email if the caller gave one, otherwise an empty string' },
            vehicle_year: { type: 'integer', description: 'Vehicle year, e.g. 2018. Use 0 if unknown.' },
            vehicle_make: { type: 'string', description: 'Vehicle make, e.g. Ford' },
            vehicle_model: { type: 'string', description: 'Vehicle model, e.g. F-150. Empty string if unknown.' },
            service: { type: 'string', enum: shop.services, description: `Which service. If nothing fits use "${shop.fallbackService}".` },
            preferred_date: { type: 'string', description: 'Requested day, YYYY-MM-DD, in shop local time' },
            preferred_time: { type: 'string', description: 'Requested time, 24-hour HH:MM, e.g. 14:30' },
            issue_description: { type: 'string', description: "Short description of the problem or work wanted, in the caller's words" },
            caller_id: { type: 'string', dynamic_variable: 'system__caller_id' },
            conversation_id: { type: 'string', dynamic_variable: 'system__conversation_id' },
          },
        },
      },
    },
  };
}

function messageTool() {
  return {
    tool_config: {
      type: 'webhook',
      name: 'take_message',
      description:
        'Asks a person at the shop to call the caller back. Use it, never create_booking, when the caller wants live support or a real person ' +
        '(a manager, the owner, someone at the shop), and for anything else that is not a booking: prices or quotes, complaints, tows, questions you cannot answer.',
      response_timeout_secs: 20,
      api_schema: {
        url: `${config.publicBaseUrl}/voice/tools/take-message`,
        method: 'POST',
        request_headers: secretHeader(),
        request_body_schema: {
          type: 'object',
          description: 'The call-back request for the shop',
          required: ['caller_name', 'callback_phone', 'reason', 'message', 'urgent'],
          properties: {
            caller_name: { type: 'string', description: "Caller's name" },
            callback_phone: { type: 'string', description: 'Number to call back, 10 digits' },
            reason: {
              type: 'string',
              enum: Object.keys(MESSAGE_REASONS),
              description:
                'live_support = wants to talk to a real person (manager, owner, live support, someone at the shop); quote = prices or estimates; ' +
                'complaint; tow = breakdown or tow; question = something you could not answer; other = anything else',
            },
            message: { type: 'string', description: 'Clear summary of what the caller needs, including vehicle if mentioned. For live_support, what it is about if they said.' },
            vehicle_year: { type: 'integer', description: 'Year of the vehicle it is about, e.g. 2018. 0 if unknown or not about a vehicle.' },
            vehicle_make: { type: 'string', description: 'Make of the vehicle it is about, e.g. Ford. Empty string if not about a vehicle. The shop files the call-back in ARI under it.' },
            vehicle_model: { type: 'string', description: 'Model, e.g. F-150. Empty string if unknown.' },
            urgent: { type: 'boolean', description: 'True for breakdowns, tows or safety problems' },
            caller_id: { type: 'string', dynamic_variable: 'system__caller_id' },
            conversation_id: { type: 'string', dynamic_variable: 'system__conversation_id' },
          },
        },
      },
    },
  };
}

function buildPrompt() {
  const { shop } = config;
  const fill = {
    SHOP_NAME: shop.name,
    SHOP_DESCRIPTION: shop.description,
    SHOP_TIMEZONE: shop.timezone,
    SHOP_HOURS: hoursText(shop),
    SHOP_ADDRESS: shop.address || 'not listed here (if asked, take a message)',
    SHOP_EXTRA_INFO: shop.extraInfo,
    SERVICE_LIST: shop.services.map((s) => `"${s}"`).join(', '),
    FALLBACK_SERVICE: shop.fallbackService,
    MIN_NOTICE: String(shop.minNoticeHours),
  };
  return fs
    .readFileSync(path.join(ROOT, 'prompts', 'receptionist.md'), 'utf8')
    .replace(/\[\[(\w+)\]\]/g, (_, k) => fill[k] ?? '')
    .replace(/^- \s*$/gm, '') // drop empty bullet lines
    .replace(/\n{3,}/g, '\n\n');
}

function agentBody(toolIds) {
  const { shop } = config;
  return {
    name: `${shop.name} receptionist`,
    conversation_config: {
      agent: {
        first_message: `Thanks for calling ${shop.name}! I'm the virtual assistant. I can book you in or take a message. How can I help?`,
        language: 'en',
        prompt: {
          prompt: buildPrompt(),
          llm: el.llm,
          temperature: 0.3,
          timezone: shop.timezone,
          tool_ids: toolIds,
          built_in_tools: {
            end_call: {
              name: 'end_call',
              description: 'End the call after saying goodbye.',
              type: 'system',
              params: { system_tool_type: 'end_call' },
            },
          },
        },
      },
      ...(el.voiceId ? { tts: { voice_id: el.voiceId } } : {}),
      // Credits: calls are billed per minute, so cap them and don't pay for dead air
      conversation: { max_duration_seconds: el.maxCallSeconds },
      turn: { silence_end_call_timeout: el.silenceHangupSeconds },
    },
  };
}

async function upsertTool(existingId, body, label) {
  if (existingId) {
    await api('PATCH', `/v1/convai/tools/${existingId}`, body);
    console.log(`✓ updated tool ${label} (${existingId})`);
    return existingId;
  }
  const { id } = await api('POST', '/v1/convai/tools', body);
  console.log(`✓ created tool ${label} (${id})`);
  return id;
}

async function main() {
  requireEnv(['ELEVENLABS_API_KEY', 'PUBLIC_BASE_URL', 'AGENT_TOOL_SECRET', 'ARI_SERVICES']);
  if (!/^https:\/\//.test(config.publicBaseUrl) && !PRINT_ONLY) {
    throw new Error('PUBLIC_BASE_URL must be an https:// address ElevenLabs can reach (your Render URL, or an ngrok/cloudflared tunnel while testing).');
  }

  const bookingToolId = await upsertTool(el.bookingToolId, bookingTool(), 'create_booking');
  const messageToolId = await upsertTool(el.messageToolId, messageTool(), 'take_message');

  let agentId = el.agentId;
  const body = agentBody([bookingToolId, messageToolId]);
  if (agentId) {
    await api('PATCH', `/v1/convai/agents/${agentId}`, body);
    console.log(`✓ updated agent (${agentId})`);
  } else {
    ({ agent_id: agentId } = await api('POST', '/v1/convai/agents/create', body));
    console.log(`✓ created agent (${agentId})`);
  }

  let phoneNumberId = el.phoneNumberId;
  const { accountSid, authToken, phoneNumber } = config.twilio;
  if (accountSid && authToken && phoneNumber) {
    if (!phoneNumberId && !PRINT_ONLY) {
      const existing = await api('GET', '/v1/convai/phone-numbers');
      const list = Array.isArray(existing) ? existing : existing.phone_numbers ?? [];
      phoneNumberId = list.find((p) => p.phone_number === phoneNumber)?.phone_number_id;
    }
    if (phoneNumberId) {
      await api('PATCH', `/v1/convai/phone-numbers/${phoneNumberId}`, { agent_id: agentId });
      console.log(`✓ ${phoneNumber} now rings the agent (${phoneNumberId})`);
    } else {
      ({ phone_number_id: phoneNumberId } = await api('POST', '/v1/convai/phone-numbers', {
        provider: 'twilio',
        label: `${config.shop.name} main line`,
        phone_number: phoneNumber,
        sid: accountSid,
        token: authToken,
        agent_id: agentId,
      }));
      console.log(`✓ imported ${phoneNumber} from Twilio and assigned the agent (${phoneNumberId})`);
    }
  } else {
    console.log('• Twilio not filled in yet: skipped the phone number. You can still test the agent in the ElevenLabs dashboard.');
  }

  console.log(`
Paste these into .env (so re-running updates instead of creating duplicates):

ELEVENLABS_AGENT_ID=${agentId}
ELEVENLABS_BOOKING_TOOL_ID=${bookingToolId}
ELEVENLABS_MESSAGE_TOOL_ID=${messageToolId}
ELEVENLABS_PHONE_NUMBER_ID=${phoneNumberId ?? ''}
`);
  if (phoneNumber && !PRINT_ONLY) console.log(`Call ${phoneNumber} to talk to it.`);
}

main().catch((err) => {
  console.error(`\n✗ ${err.message}`);
  process.exit(1);
});
