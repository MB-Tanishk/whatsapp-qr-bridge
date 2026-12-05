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
