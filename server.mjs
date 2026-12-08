import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  isRealMessage,
  normalizeMessageContent,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";
import pino from "pino";
import QRCode from "qrcode";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load .env from bridge directory even when launched via `node server.mjs` or `pm2`
try {
  const envPath = path.join(__dirname, ".env");
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, "$2");
      if (!(key in process.env)) process.env[key] = val;
    }
  }
} catch {
  // ignore missing/unreadable .env
}

const PORT = Number(process.env.PORT || 4020);
const BRIDGE_SECRET = (process.env.WHATSAPP_QR_BRIDGE_SECRET || "").trim();
const DEFAULT_WEBHOOK_URL = (process.env.SUPABASE_WEBHOOK_URL || "").trim();
const SESSIONS_DIR = path.resolve(process.env.SESSIONS_DIR || "./sessions");

if (!BRIDGE_SECRET) {
  console.error("[Bridge] WHATSAPP_QR_BRIDGE_SECRET env var is required.");
  process.exit(1);
}

fs.mkdirSync(SESSIONS_DIR, { recursive: true });

const logger = pino({ level: process.env.LOG_LEVEL || "warn" });
const instances = new Map();

function constantTimeEqual(left, right) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function sanitizeKey(raw) {
  return String(raw || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80);
}

function sessionFolder(key) {
  return path.join(SESSIONS_DIR, key);
}

function readMeta(key) {
  try {
    const file = path.join(sessionFolder(key), "meta.json");
    if (!fs.existsSync(file)) return {};
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

function writeMeta(key, patch) {
  const dir = sessionFolder(key);
  fs.mkdirSync(dir, { recursive: true });
  const next = { ...readMeta(key), ...patch };
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(next, null, 2));
  return next;
}

function extractPhoneFromJid(jid) {
  if (!jid || typeof jid !== "string") return "";
  if (jid.endsWith("@g.us") || jid.endsWith("@newsletter") || jid === "status@broadcast") {
    return "";
  }
  const userPart = jid.split("@")[0].split(":")[0];
  const digits = userPart.replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) return "";
  return `+${digits}`;
}

function extractSenderPhone(msg) {
  const candidates = [
    msg?.key?.remoteJidAlt,
    msg?.key?.senderPn,
    msg?.key?.participantAlt,
    msg?.key?.remoteJid,
  ];
  for (const jid of candidates) {
    if (!jid) continue;
    if (String(jid).endsWith("@lid")) continue;
    const phone = extractPhoneFromJid(String(jid));
    if (phone) return phone;
  }
  return "";
}

function extractMessageText(message) {
  if (!message) return "";
  if (typeof message.conversation === "string") return message.conversation;
  if (message.extendedTextMessage?.text) return message.extendedTextMessage.text;
  if (message.imageMessage?.caption) return message.imageMessage.caption;
  if (message.videoMessage?.caption) return message.videoMessage.caption;
  if (message.documentMessage?.caption) return message.documentMessage.caption;
  if (message.imageMessage) return "[Image received on WhatsApp]";
  if (message.videoMessage) return "[Video received on WhatsApp]";
  if (message.audioMessage) return "[Voice note received on WhatsApp]";
  if (message.documentMessage) return "[Document received on WhatsApp]";
  return "";
}

async function notifyWebhook(instanceKey, payload) {
  const meta = readMeta(instanceKey);
  const webhookUrl = meta.webhook_url || DEFAULT_WEBHOOK_URL;
  if (!webhookUrl) return false;

  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-whatsapp-bridge-secret": BRIDGE_SECRET,
      },
      body: JSON.stringify({ instance_key: instanceKey, ...payload }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      console.warn(`[Bridge:${instanceKey}] Webhook ${payload.event} -> ${res.status}`);
      return false;
    }
    return true;
  } catch (err) {
    console.warn(`[Bridge:${instanceKey}] Webhook error:`, err?.message || err);
    return false;
  }
}

// Keep messages on disk until Supabase acknowledges them so a restart or webhook
// outage cannot discard messages already received by the bridge.
const drainingOutboxes = new Set();

function queueMessage(instanceKey, messageId, payload) {
  const dir = path.join(sessionFolder(instanceKey), "outbox");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = crypto.createHash("sha256").update(messageId).digest("hex");
  const file = path.join(dir, `${name}.json`);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(payload), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

async function drainOutbox(instanceKey) {
  if (drainingOutboxes.has(instanceKey)) return;
  drainingOutboxes.add(instanceKey);
  const dir = path.join(sessionFolder(instanceKey), "outbox");

  try {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(dir, name);
      const payload = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!(await notifyWebhook(instanceKey, payload))) break;
      fs.rmSync(file, { force: true });
    }
  } catch (error) {
    console.warn(`[Bridge:${instanceKey}] Could not drain lead outbox:`, error.code || error.name);
  } finally {
    drainingOutboxes.delete(instanceKey);
  }
}

setInterval(() => {
  for (const instanceKey of instances.keys()) void drainOutbox(instanceKey);
}, 30000).unref();

async function startSession(instanceKey, { webhookUrl, label } = {}) {
  const existing = instances.get(instanceKey);
  if (existing?.starting) {
    return existing;
  }

  if (webhookUrl || label) {
    writeMeta(instanceKey, {
      ...(webhookUrl ? { webhook_url: webhookUrl } : {}),
      ...(label ? { label } : {}),
    });
  }

  const stateObj = existing || {
    instanceKey,
    status: "disconnected",
    qr_code: null,
    phone_number: null,
    sock: null,
    starting: false,
    reconnectTimer: null,
  };

  if (stateObj.reconnectTimer) {
    clearTimeout(stateObj.reconnectTimer);
    stateObj.reconnectTimer = null;
  }

  if (stateObj.sock && stateObj.status === "connected") {
    return stateObj;
  }

  stateObj.starting = true;
  instances.set(instanceKey, stateObj);

  try {
    const authDir = path.join(sessionFolder(instanceKey), "auth");
    fs.mkdirSync(authDir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      auth: state,
      logger,
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });

    stateObj.sock = sock;

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          const qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
          stateObj.status = "qr_ready";
          stateObj.qr_code = qrDataUrl;
          await notifyWebhook(instanceKey, { event: "session.qr", qr_code: qrDataUrl });
        } catch (qrErr) {
          console.error(`[Bridge:${instanceKey}] QR render failed:`, qrErr);
        }
      }

      if (connection === "open") {
        const connectedPhone = extractPhoneFromJid(sock.user?.id || "");
        stateObj.status = "connected";
        stateObj.qr_code = null;
        stateObj.phone_number = connectedPhone || stateObj.phone_number;
        stateObj.starting = false;
        writeMeta(instanceKey, { phone_number: stateObj.phone_number });
        console.log(`[Bridge:${instanceKey}] Connected as ${stateObj.phone_number || "WhatsApp"}`);
        void drainOutbox(instanceKey);
        await notifyWebhook(instanceKey, {
          event: "session.connected",
          phone_number: stateObj.phone_number,
        });
      }

      if (connection === "close") {
        stateObj.starting = false;
        stateObj.sock = null;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;

        if (loggedOut) {
          stateObj.status = "disconnected";
          stateObj.qr_code = null;
          stateObj.phone_number = null;
          fs.rmSync(path.join(sessionFolder(instanceKey), "auth"), { recursive: true, force: true });
          await notifyWebhook(instanceKey, {
            event: "session.disconnected",
            reason: "Logged out from phone",
          });
        } else {
          stateObj.status = "disconnected";
          stateObj.qr_code = null;
          await notifyWebhook(instanceKey, { event: "session.disconnected" });
          if (instances.get(instanceKey) === stateObj && !stateObj.sock && !stateObj.starting) {
            stateObj.reconnectTimer = setTimeout(() => {
              void startSession(instanceKey);
            }, 4000);
          }
        }
      }
    });

    // Strict read-only incoming lead listener (never sends replies or broadcasts)
    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      // Baileys emits messages delivered after a reconnect as append.
      if (!["notify", "append"].includes(type) || !Array.isArray(messages)) return;

      for (const msg of messages) {
        if (!msg?.key || msg.key.fromMe || !isRealMessage(msg)) continue;
        const remoteJid = String(msg.key.remoteJid || "");
        if (!/@(?:s\.whatsapp\.net|lid|c\.us)$/.test(remoteJid)) continue;

        let senderPhone = extractSenderPhone(msg);
        if (!senderPhone && remoteJid.endsWith("@lid")) {
          try {
            const phoneJid = await sock.signalRepository.lidMapping.getPNForLID(remoteJid);
            senderPhone = extractSenderPhone({ key: { remoteJid: phoneJid } });
          } catch (error) {
            console.warn(`[Bridge:${instanceKey}] WhatsApp sender lookup failed:`, error.name);
          }
        }
        if (!senderPhone) continue;

        const content = normalizeMessageContent(msg.message);
        const messageText = extractMessageText(content);
        const adReply = content?.extendedTextMessage?.contextInfo?.externalAdReply;
        const isAdReferral = Boolean(adReply?.sourceUrl || adReply?.sourceId || adReply?.title);
        const notes = isAdReferral
          ? `[WhatsApp Ad Referral] ${adReply?.title || adReply?.sourceId || "Meta Ad"}`
          : null;

        const sentAt = Number(msg.messageTimestamp);
        try {
          queueMessage(instanceKey, `${remoteJid}:${msg.key.id || crypto.randomUUID()}`, {
            event: "message.received",
            sender_phone: senderPhone,
            sender_name: msg.pushName || null,
            ...(Number.isSafeInteger(sentAt) && sentAt > 0 && sentAt <= 253402300799
              ? { message_sent_at: new Date(sentAt * 1000).toISOString() }
              : {}),
            message_text: messageText,
            is_ad_referral: isAdReferral,
            notes,
          });
        } catch (error) {
          console.error(`[Bridge:${instanceKey}] Could not queue WhatsApp lead:`, error.code || error.name);
        }
      }
      void drainOutbox(instanceKey);
    });
  } catch (err) {
    stateObj.starting = false;
    stateObj.status = "error";
    console.error(`[Bridge:${instanceKey}] Failed to start:`, err);
  }

  return stateObj;
}

async function disconnectSession(instanceKey) {
  const existing = instances.get(instanceKey);
  if (existing?.reconnectTimer) {
    clearTimeout(existing.reconnectTimer);
    existing.reconnectTimer = null;
  }
  if (existing?.sock) {
    try {
      await existing.sock.logout();
    } catch {
      try {
        existing.sock.end(undefined);
      } catch {
        // ignore
      }
    }
    existing.sock = null;
  }
  instances.delete(instanceKey);
  fs.rmSync(sessionFolder(instanceKey), { recursive: true, force: true });
  await notifyWebhook(instanceKey, { event: "session.disconnected" });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 64) reject(new Error("Payload too large"));
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  if (req.url === "/" && req.method === "GET") {
    return sendJson(res, 200, {
      service: "WhatsApp QR Bridge",
      message: "Manage WhatsApp connections in CRM → Sales → Leads → Connect WhatsApp.",
    });
  }

  if (req.url === "/health" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, active_sessions: instances.size });
  }

  const providedSecret = String(req.headers["x-whatsapp-bridge-secret"] || "").trim();
  if (!providedSecret || !constantTimeEqual(providedSecret, BRIDGE_SECRET)) {
    return sendJson(res, 401, { error: "Unauthorized" });
  }

  const match = String(req.url || "").match(/^\/sessions\/([^/]+)\/(connect|status|disconnect)$/);
  if (!match) {
    return sendJson(res, 404, { error: "Not found" });
  }

  const instanceKey = sanitizeKey(decodeURIComponent(match[1]));
  const action = match[2];
  if (!instanceKey) {
    return sendJson(res, 400, { error: "Invalid instance_key" });
  }

  try {
    if (action === "connect" && req.method === "POST") {
      const body = await readJsonBody(req);
      const session = await startSession(instanceKey, {
        webhookUrl: body.webhook_url,
        label: body.label,
      });

      // Wait briefly (up to 4s) for initial QR or immediate session restore
      for (let i = 0; i < 16; i += 1) {
        if (session.status === "qr_ready" || session.status === "connected") break;
        await new Promise((r) => setTimeout(r, 250));
      }

      return sendJson(res, 200, {
        instance_key: instanceKey,
        status: session.status,
        qr_code: session.qr_code,
        phone_number: session.phone_number,
      });
    }

    if (action === "status" && req.method === "GET") {
      const outbox = path.join(sessionFolder(instanceKey), "outbox");
      const pendingLeads = fs.existsSync(outbox)
        ? fs.readdirSync(outbox).filter((name) => name.endsWith(".json")).length
        : 0;
      const session = instances.get(instanceKey);
      const meta = readMeta(instanceKey);
      return sendJson(res, 200, {
        instance_key: instanceKey,
        status: session?.status || "disconnected",
        qr_code: session?.qr_code || null,
        phone_number: session?.phone_number || meta.phone_number || null,
        pending_leads: pendingLeads,
      });
    }

    if (action === "disconnect" && req.method === "POST") {
      await disconnectSession(instanceKey);
      return sendJson(res, 200, { instance_key: instanceKey, status: "disconnected" });
    }

    return sendJson(res, 405, { error: "Method not allowed" });
  } catch (err) {
    return sendJson(res, 500, { error: err?.message || "Internal error" });
  }
});

// Restore previously linked WhatsApp sessions on startup
for (const entry of fs.readdirSync(SESSIONS_DIR, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const key = sanitizeKey(entry.name);
  const authFile = path.join(sessionFolder(key), "auth", "creds.json");
  if (key && fs.existsSync(authFile)) {
    console.log(`[Bridge] Restoring saved WhatsApp session: ${key}`);
    void startSession(key);
  }
}

server.listen(PORT, () => {
  console.log(`[WhatsApp QR Bridge] Listening on port ${PORT}`);
});
