# WhatsApp QR Bridge (Multi-Number Lead Capture)

Lightweight Node.js bridge for connecting 5+ sales WhatsApp numbers via QR scan (WhatsApp Linked Devices) and saving new incoming messages directly to the CRM Leads page.

- **Strict read-only listener:** does not send replies, broadcasts, or bulk messages.
- **Multi-number isolated auth:** each salesperson gets an isolated session under `./sessions/<instance_key>/`.

## Quick Start

```bash
cd whatsapp-qr-bridge
npm install
cp .env.example .env
# Edit .env and set WHATSAPP_QR_BRIDGE_SECRET (same secret you enter in CRM Settings)
npm start
```

Or with Docker:

```bash
docker build -t whatsapp-qr-bridge .
docker run -d --name whatsapp-qr-bridge -p 4020:4020 \
  -e WHATSAPP_QR_BRIDGE_SECRET="your-secret" \
  -e SUPABASE_WEBHOOK_URL="https://htwerccrpmbkzkhfjbum.supabase.co/functions/v1/whatsapp-qr-webhook" \
  -v $(pwd)/sessions:/app/sessions \
  whatsapp-qr-bridge
```

Expose port `4020` via HTTPS (VPS reverse proxy / Cloudflare Tunnel) and save the HTTPS URL + Secret inside CRM → Leads → Connect WhatsApp.

## AI interest suggestions

With `WHATSAPP_AI_ENABLED=true`, new customer messages and salesperson replies can
produce an advisory **Interested**, **Not interested**, or **Maybe** suggestion for
CRM leads. Greetings, silence, and insufficient evidence show **Not enough context**.
The CRM shows a short Hinglish reason, exact customer quotes and analysis time in
the Leads inbox and the pipeline opportunity's Activity tab. Sales status and
temperature remain under the salesperson's control.

### Deployment order

1. Apply `supabase/migrations/20261219120000_whatsapp_interest_suggestions.sql`.
2. Set `OPENAI_API_KEY` in Supabase Edge Function secrets. Optional:
   `WHATSAPP_INTEREST_MODEL` (default `gpt-6.1-terra`; must support Responses,
   structured outputs and `reasoning.effort=low`). No AI key belongs in the frontend
   or bridge environment.
3. Deploy `whatsapp-qr-webhook` including its `interest.ts` and shared module.
4. Deploy the CRM frontend.
5. Set `WHATSAPP_AI_ENABLED=true` in the bridge environment and restart/rebuild it.
   Keep the sessions volume mounted. The default is false for a safe staged rollout.

### Capture and analysis behavior

- Existing incoming lead creation continues. AI skips messages sent before the lead existed, including the message that first creates it. Repeated messages now contribute to
  conversation context even when lead creation is skipped as a duplicate.
- Captured conversations must match a CRM lead linked to that account or owned by
  its salesperson. Other users' unrelated leads and client-only contacts are excluded.
- Outgoing messages are checked against CRM using only the recipient number before
  transmitting their body. Unmatched personal chats are excluded. If this check
  cannot reach CRM, that outgoing message is skipped and an issue is logged.
- Only messages timestamped after AI capture was first enabled for that session
  are included. The cutoff is persisted in session metadata across restarts.
  No history import is performed. New sessions get a new cutoff.
- Text and image/video/document captions are supported. Voice notes, files without
  captions, reactions and calls do not supply AI text. No transcription or media
  download is implemented. The bridge never sends WhatsApp messages.
- Raw messages are restricted to the backend. Authorized CRM users see suggestions and supporting quotes. Deleting
  a lead or its session deletes its conversation records. There is no automatic
  time-based retention cleanup in this version.
- The AI receives up to 60 recent messages / 24,000 characters per account and lead,
  in chronological order, with speaker direction. Phone/name columns are not sent;
  message text itself may contain personal information. Provider requests use
  `store: false`. This does not replace the provider's data retention policy.
- The bridge checks for analysis work every 30 seconds. Analysis waits for a
  30-second pause in received messages; one conversation per session is processed
  per tick. Larger backlogs take longer. The UI refreshes suggestions every 30 seconds.
- Events are deduplicated by account/lead/message ID/direction. Worker leases prevent
  duplicate concurrent analysis; results are discarded if newer messages arrive.
  Provider failures are shown as unavailable and retried after five minutes, never
  interpreted as "Maybe". New message arrival schedules another attempt.
- Each account has its own suggestion; conversations across accounts are not merged.
  Disconnecting/removing a bridge session still clears its local delivery queue.

Run focused tests with `node tests/frontend/test-whatsapp-interest.mjs` from the
repository root. Model output uses the OpenAI
[Structured Outputs API](https://developers.openai.com/api/docs/guides/structured-outputs).
