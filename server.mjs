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
import { conversationMessage } from "./conversation.mjs";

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
const AI_ENABLED = process.env.WHATSAPP_AI_ENABLED === "true";

if (!BRIDGE_SECRET) {
  console.error("[Bridge] WHATSAPP_QR_BRIDGE_SECRET env var is required.");
  process.exit(1);
}

fs.mkdirSync(SESSIONS_DIR, { recursive: true });

const logger = pino({ level: process.env.LOG_LEVEL || "warn" });
const instances = new Map();
const adminViews = new Map();
const ADMIN_VIEW_LIFETIME_MS = 10 * 60 * 1000;
const DASHBOARD_COOKIE = "wa_bridge_admin";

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

const issuesFile = path.join(SESSIONS_DIR, "issues.json");

function readIssues() {
  try {
    const entries = JSON.parse(fs.readFileSync(issuesFile, "utf8"));
    return Array.isArray(entries) ? entries : [];
  } catch (error) {
    if (error.code !== "ENOENT") logger.warn("Could not read bridge issue history");
    return [];
  }
}

function recordIssue(instanceKey, message) {
  try {
    const entries = readIssues();
    const recent = entries.find((entry) => entry.instanceKey === instanceKey && entry.message === message);
    const at = new Date().toISOString();
    const repeated = recent && Date.parse(at) - Date.parse(recent.at) < 5 * 60 * 1000;
    const next = [{ instanceKey, message, at, count: repeated ? recent.count + 1 : 1 },
      ...entries.filter((entry) => !repeated || entry !== recent)].slice(0, 200);
    fs.writeFileSync(`${issuesFile}.tmp`, JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(`${issuesFile}.tmp`, issuesFile);
  } catch {
    logger.warn("Could not save bridge issue history");
  }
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

const recentCallPhones = new Map();

function rememberCallPhone(instanceKey, callId, phone) {
  if (!callId || !phone) return;
  const cacheKey = `${instanceKey}:${callId}`;
  recentCallPhones.set(cacheKey, phone);
  if (recentCallPhones.size > 500) {
    const oldest = recentCallPhones.keys().next().value;
    if (oldest) recentCallPhones.delete(oldest);
  }
}

async function resolveCallPhone(sock, call, instanceKey) {
  const ownPhone = extractPhoneFromJid(sock?.user?.id || "");
  const candidates = [call?.callerPn, call?.chatId, call?.from].filter(Boolean).map(String);

  for (const raw of candidates) {
    if (raw.endsWith("@lid")) continue;
    const jid = raw.includes("@") ? raw : `${raw.replace(/\D/g, "")}@s.whatsapp.net`;
    const phone = extractPhoneFromJid(jid);
    if (phone && phone !== ownPhone) {
      rememberCallPhone(instanceKey, call?.id, phone);
      return phone;
    }
  }

  if (call?.id) {
    const cached = recentCallPhones.get(`${instanceKey}:${call.id}`);
    if (cached && cached !== ownPhone) return cached;
  }

  const lidCandidate = candidates.find((c) => c.endsWith("@lid"));
  if (lidCandidate && sock?.signalRepository?.lidMapping?.getPNForLID) {
    try {
      const phoneJid = await sock.signalRepository.lidMapping.getPNForLID(lidCandidate);
      const phone = extractPhoneFromJid(String(phoneJid || ""));
      if (phone && phone !== ownPhone) {
        rememberCallPhone(instanceKey, call?.id, phone);
        return phone;
      }
    } catch (error) {
      console.warn(`[Bridge:${instanceKey}] WhatsApp call PN lookup failed:`, error?.name || error);
    }
  }

  return "";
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
  if (!webhookUrl) {
    recordIssue(instanceKey, "CRM webhook is missing");
    return false;
  }

  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-whatsapp-bridge-secret": BRIDGE_SECRET,
      },
      body: JSON.stringify({ instance_key: instanceKey, ...payload }),
      signal: AbortSignal.timeout(payload.event === "conversation.analyze" ? 45000 : 15000),
    });
    if (!res.ok) {
      recordIssue(instanceKey, `CRM webhook returned HTTP ${res.status} (${payload.event})`);
      console.warn(`[Bridge:${instanceKey}] Webhook ${payload.event} -> ${res.status}`);
      return false;
    }
    if (payload.event === "message.received") {
      const acknowledgement = await res.json().catch(() => null);
      if (acknowledgement?.event !== "message.received" || !acknowledgement.result) {
        recordIssue(instanceKey, "CRM returned an unexpected lead response. Delivery will be retried.");
        return false;
      }
      if (acknowledgement.result.created) {
        const now = new Date().toISOString();
        for (const view of adminViews.values()) {
          const account = view.sessions.find((item) => item.instance_key === instanceKey);
          if (!account || view.expires <= Date.now()) continue;
          account.last_lead_at = now;
          account.total_leads = Number(account.total_leads) + 1;
          if (istDay.format(new Date(payload.message_sent_at || now)) === istDay.format(new Date(now))) {
            account.today_leads = Number(account.today_leads) + 1;
          }
          view.leads.unshift({ whatsapp_session_id: account.id, client_name: payload.sender_name,
            client_mobile: payload.sender_phone, created_at: now, received_on: account.phone_number });
          view.leads.length = Math.min(100, view.leads.length);
        }
      }
      if (acknowledgement.result.reason === "invalid_phone") {
        recordIssue(instanceKey, "CRM skipped a message because the sender number was invalid.");
      }
    }
    if (payload.event === "call.event") {
      const acknowledgement = await res.json().catch(() => null);
      if (
        acknowledgement?.event !== "call.event" ||
        (!acknowledgement.result && !acknowledgement.skipped)
      ) {
        recordIssue(instanceKey, "CRM returned an unexpected call log response. Delivery will be retried.");
        return false;
      }
      if (acknowledgement.result?.reason === "invalid_phone") {
        recordIssue(instanceKey, "CRM skipped a call event because the caller number was invalid.");
      }
    }
    if (payload.event === "conversation.message") {
      const acknowledgement = await res.json().catch(() => null);
      if (acknowledgement?.event !== payload.event || !acknowledgement.result) return false;
    }
    return true;
  } catch (err) {
    recordIssue(instanceKey, `CRM webhook unreachable (${payload.event})`);
    console.warn(`[Bridge:${instanceKey}] Webhook error:`, err?.message || err);
    return false;
  }
}

// Keep messages on disk until Supabase acknowledges them so a restart or webhook
// outage cannot discard messages already received by the bridge.
const drainingOutboxes = new Map();
const analyzingInstances = new Set();

// Send only the recipient number to check scope before transmitting an outgoing body.
async function isCrmLead(instanceKey, phone) {
  try {
    const response = await fetch(readMeta(instanceKey).webhook_url || DEFAULT_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-whatsapp-bridge-secret": BRIDGE_SECRET },
      body: JSON.stringify({ event: "conversation.check", instance_key: instanceKey, phone }),
      signal: AbortSignal.timeout(7000),
    });
    if (!response.ok) throw new Error("Contact check failed");
    const result = await response.json();
    if (typeof result.allowed !== "boolean") throw new Error("Invalid contact check");
    return result.allowed;
  } catch {
    recordIssue(instanceKey, "Could not verify CRM lead scope; outgoing message was not captured for AI");
    return false;
  }
}

async function analyzePendingConversation(instanceKey) {
  if (!AI_ENABLED || analyzingInstances.has(instanceKey)) return;
  analyzingInstances.add(instanceKey);
  try {
    await notifyWebhook(instanceKey, { event: "conversation.analyze" });
  } finally {
    analyzingInstances.delete(instanceKey);
  }
}

function queueMessage(instanceKey, messageId, payload) {
  const dir = path.join(sessionFolder(instanceKey), "outbox");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = crypto.createHash("sha256").update(messageId).digest("hex");
  const file = path.join(dir, `${name}.json`);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(payload), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

function drainOutbox(instanceKey) {
  // Serialize deliveries. A reply arriving during a drain must wait for its lead to exist.
  const previous = drainingOutboxes.get(instanceKey) || Promise.resolve();
  const pending = previous.then(() => deliverQueuedEvents(instanceKey)).finally(() => {
    if (drainingOutboxes.get(instanceKey) === pending) drainingOutboxes.delete(instanceKey);
  });
  drainingOutboxes.set(instanceKey, pending);
  return pending;
}

async function deliverQueuedEvents(instanceKey) {
  const dir = path.join(sessionFolder(instanceKey), "outbox");

  try {
    if (!fs.existsSync(dir)) return;
    const files = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => {
        const file = path.join(dir, name);
        return { file, mtimeMs: fs.statSync(file).mtimeMs };
      })
      .sort((a, b) => a.mtimeMs - b.mtimeMs);

    for (const { file } of files) {
      const payload = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!(await notifyWebhook(instanceKey, payload))) break;
      fs.rmSync(file, { force: true });
    }
  } catch (error) {
    recordIssue(instanceKey, "Could not read or clear the lead queue");
    console.warn(`[Bridge:${instanceKey}] Could not drain lead outbox:`, error.code || error.name);
  }
}

setInterval(() => {
  for (const instanceKey of instances.keys()) {
    void drainOutbox(instanceKey);
    void analyzePendingConversation(instanceKey);
  }
}, 30000).unref();

async function startSession(instanceKey, { webhookUrl, label } = {}) {
  if (AI_ENABLED && !readMeta(instanceKey).conversation_started_at) {
    writeMeta(instanceKey, { conversation_started_at: new Date().toISOString() });
  }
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

    if (instances.get(instanceKey) !== stateObj) return stateObj;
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
      if (stateObj.sock !== sock || instances.get(instanceKey) !== stateObj) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          const qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
          if (stateObj.sock !== sock || stateObj.status === "connected") return;
          stateObj.status = "qr_ready";
          stateObj.qr_code = qrDataUrl;
          await notifyWebhook(instanceKey, { event: "session.qr", qr_code: qrDataUrl });
        } catch (qrErr) {
          recordIssue(instanceKey, "Could not generate the pairing QR code");
          console.error(`[Bridge:${instanceKey}] QR render failed:`, qrErr);
        }
      }

      if (connection === "open") {
        const connectedPhone = extractPhoneFromJid(sock.user?.id || "");
        stateObj.status = "connected";
        stateObj.qr_code = null;
        stateObj.phone_number = connectedPhone || stateObj.phone_number;
        stateObj.starting = false;
        const accountName = (sock.user?.verifiedName || sock.user?.name || "").trim();
        writeMeta(instanceKey, {
          phone_number: stateObj.phone_number,
          ...(accountName ? { account_name: accountName.slice(0, 120) } : {}),
        });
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

        recordIssue(instanceKey, loggedOut
          ? "Logged out from WhatsApp. Scan a new QR code to reconnect."
          : `WhatsApp connection closed${Number.isInteger(statusCode) ? ` (code ${statusCode})` : ""}. Retrying.`);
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
        if (!msg?.key || (!AI_ENABLED && msg.key.fromMe) || !isRealMessage(msg)) continue;
        const remoteJid = String(msg.key.remoteJid || "");
        if (!/@(?:s\.whatsapp\.net|lid|c\.us)$/.test(remoteJid)) continue;

        // For a sent message senderPn may identify the salesperson, not the recipient.
        let senderPhone = msg.key.fromMe
          ? extractSenderPhone({ key: { remoteJid, remoteJidAlt: msg.key.remoteJidAlt } })
          : extractSenderPhone(msg);
        if (!senderPhone && remoteJid.endsWith("@lid")) {
          try {
            const phoneJid = await sock.signalRepository.lidMapping.getPNForLID(remoteJid);
            senderPhone = extractSenderPhone({ key: { remoteJid: phoneJid } });
          } catch (error) {
            console.warn(`[Bridge:${instanceKey}] WhatsApp sender lookup failed:`, error.name);
          }
        }
        if (!senderPhone) {
          recordIssue(instanceKey, "Incoming message skipped because the sender number could not be resolved");
          continue;
        }

        const content = normalizeMessageContent(msg.message);
        const conversation = AI_ENABLED
          ? conversationMessage(msg, content, readMeta(instanceKey).conversation_started_at)
          : null;
        if (msg.key.fromMe) {
          if (!conversation) continue;
          // A preceding inbound event may be creating this lead in the same batch.
          await drainOutbox(instanceKey);
          if (!(await isCrmLead(instanceKey, senderPhone))) continue;
          try {
            queueMessage(instanceKey, `conversation:outbound:${remoteJid}:${msg.key.id}`, {
              event: "conversation.message", phone: senderPhone, conversation,
            });
          } catch {
            recordIssue(instanceKey, "Could not queue a salesperson reply for AI analysis");
          }
          continue;
        }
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
            ...(conversation ? { conversation } : {}),
          });
        } catch (error) {
          recordIssue(instanceKey, "Could not save an incoming lead to the delivery queue");
          console.error(`[Bridge:${instanceKey}] Could not queue WhatsApp lead:`, error.code || error.name);
        }
      }
      void drainOutbox(instanceKey);
    });

    // Strict read-only WhatsApp call signaling listener (logs offer/accept/reject/timeout/terminate)
    sock.ev.on("call", async (calls) => {
      if (!Array.isArray(calls)) return;

      for (const call of calls) {
        if (!call) continue;
        const fromJid = String(call.from || "");
        if (call.isGroup || fromJid.endsWith("@g.us")) continue;

        const callerPhone = await resolveCallPhone(sock, call, instanceKey);
        if (!callerPhone) {
          if (call.status === "offer") {
            recordIssue(instanceKey, "Incoming call skipped because the caller number could not be resolved");
          }
          continue;
        }

        const callId = String(call.id || crypto.randomUUID());
        const callStatus = String(call.status || "offer").toLowerCase();
        const occurredAt =
          call.date instanceof Date && Number.isFinite(call.date.getTime())
            ? call.date.toISOString()
            : Number.isFinite(Date.parse(String(call.date || "")))
              ? new Date(String(call.date)).toISOString()
              : new Date().toISOString();

        try {
          queueMessage(instanceKey, `call:${callId}:${callStatus}`, {
            event: "call.event",
            call_id: callId,
            caller_phone: callerPhone,
            call_status: callStatus,
            is_video: Boolean(call.isVideo),
            is_group: Boolean(call.isGroup),
            occurred_at: occurredAt,
          });
        } catch (error) {
          recordIssue(instanceKey, "Could not save a WhatsApp call event to the delivery queue");
          console.error(`[Bridge:${instanceKey}] Could not queue WhatsApp call:`, error?.code || error?.name);
        }
      }
      void drainOutbox(instanceKey);
    });
  } catch (err) {
    stateObj.starting = false;
    stateObj.status = "error";
    recordIssue(instanceKey, "Could not start the WhatsApp session");
    console.error(`[Bridge:${instanceKey}] Failed to start:`, err);
  }

  return stateObj;
}

async function disconnectSession(instanceKey) {
  const existing = instances.get(instanceKey);
  instances.delete(instanceKey);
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
  fs.rmSync(sessionFolder(instanceKey), { recursive: true, force: true });
  await notifyWebhook(instanceKey, { event: "session.disconnected" });
}

function readBody(req, parse = JSON.parse, maxSize = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      if (raw.length > maxSize) return;
      raw += chunk;
      if (raw.length > maxSize) reject(new Error("Payload too large"));
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(parse(raw));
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

const escapeHtml = (value) => String(value ?? "—").replace(/[&<>"']/g, (char) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const istDay = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata" });
const istTime = new Intl.DateTimeFormat("en-IN", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata",
});
const formatDate = (value) => value && Number.isFinite(Date.parse(value)) ? istTime.format(new Date(value)) : "—";
const statusNames = { connected: "Connected", qr_ready: "Scan QR", disconnected: "Disconnected", error: "Attention" };

function renderDashboard(res, { sessions = null, leads = [], page = "accounts", error = null, status = 200 } = {}) {
  const connected = [...instances.values()].filter((session) => session.status === "connected").length;
  const declaredKeys = new Set((sessions ?? []).map((session) => session.instance_key));
  const localAccounts = sessions ? [...instances.keys()]
    .filter((key) => !declaredKeys.has(key))
    .map((key) => ({ instance_key: key, label: readMeta(key).label, bridgeOnly: true })) : [];
  const accounts = [...(sessions ?? []), ...localAccounts].map((session) => {
    const meta = readMeta(session.instance_key);
    return {
      ...session,
      accountName: meta.account_name || session.label,
      phone: instances.get(session.instance_key)?.phone_number || session.phone_number || meta.phone_number,
    };
  });
  const accountsById = new Map(accounts.map((account) => [account.id, account]));
  const accountsByKey = new Map(accounts.map((account) => [account.instance_key, account]));
  const accountCell = (account) => `${escapeHtml(account.accountName || "WhatsApp account")}<small>${escapeHtml(account.phone || "Number pending")}</small>`;
  const rows = accounts.map((session) => {
    const live = instances.get(session.instance_key);
    const status = live?.status ?? "disconnected";
    return `<tr>
      <th scope="row">${accountCell(session)}${session.label && session.label !== session.accountName ? `<small>${escapeHtml(session.label)}</small>` : ""}</th>
      <td><span class="status ${status === "connected" ? "connected" : ""}">${escapeHtml(statusNames[status] || statusNames.disconnected)}</span></td>
      <td>${escapeHtml(session.owner || "Unrecorded")}<small>${session.bridgeOnly ? "This session has no matching CRM account."
        : `Added by ${escapeHtml(session.added_by || "unrecorded")}<br>Last requested by ${escapeHtml(session.last_requested_by || "unrecorded")}`}</small></td>
      <td>${formatDate(session.created_at)}</td>
      <td>${formatDate(session.last_connected_at)}</td>
      <td>${formatDate(session.last_lead_at)}</td>
      <td class="number">${session.bridgeOnly ? "—" : `${escapeHtml(session.today_leads)}<small>${escapeHtml(session.total_leads)} total</small>`}</td>
    </tr>`;
  }).join("");

  const leadRows = leads.flatMap((lead) => {
    const account = accountsById.get(lead.whatsapp_session_id);
    if (!account) return [];
    return [`<tr><th scope="row">${escapeHtml(lead.client_name || "Unnamed lead")}</th>
      <td class="number">${escapeHtml(lead.client_mobile)}</td>
      <td>${accountCell({ ...account, phone: lead.received_on || account.phone })}</td>
      <td>${formatDate(lead.created_at)}</td></tr>`];
  }).join("");
  const issueEntries = sessions ? readIssues().filter((entry) => accountsByKey.has(entry.instanceKey)) : [];
  for (const account of accounts) {
    if (account.issue) {
      issueEntries.push({ instanceKey: account.instance_key, message: account.issue, at: account.issue_at });
    }
  }
  issueEntries.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const issueRows = issueEntries.map((entry) => `<tr>
    <td>${formatDate(entry.at)}</td><td>${accountCell(accountsByKey.get(entry.instanceKey))}</td>
    <th scope="row">${escapeHtml(entry.message)}${entry.count > 1 ? `<small>${escapeHtml(entry.count)} occurrences</small>` : ""}</th></tr>`).join("");
  const logTable = (label, columns, body) => `<div class="table" tabindex="0" role="region" aria-label="${label}">
    <table><thead><tr>${columns.map((column) => `<th scope="col">${column}</th>`).join("")}</tr></thead>
    <tbody>${body}</tbody></table></div>`;

  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  ${sessions ? '<meta http-equiv="refresh" content="30">' : ""}
  <title>WhatsApp QR Bridge</title><style>
    :root{color-scheme:light;--ink:#142c24;--muted:#455e53;--line:#cddbd2;--surface:#fff;--accent:#116044}
    *{box-sizing:border-box}body{margin:0;background:#f1f5ef;color:var(--ink);font:16px/1.5 system-ui,sans-serif}
    main{max-width:1160px;margin:auto;padding:clamp(24px,5vw,64px) 20px}
    header{display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:12px 24px;border-bottom:1px solid var(--line);padding-bottom:20px}
    h1,h2,p,dl{margin:0}h1{font-size:clamp(27px,4vw,40px);letter-spacing:-.035em}h2{font-size:19px}
    p,small,dt{color:var(--muted)}small{display:block;margin-top:5px;font-size:13px}
    .status{display:inline-block;padding:3px 9px;border:1px solid var(--line);border-radius:999px;font-size:13px;font-weight:650;white-space:nowrap}
    .connected{background:#ddf2e4;color:#155439;border-color:#afd7bc}
    dl{display:flex;gap:32px;margin:22px 0}dd{margin:2px 0 0;font-size:24px;font-weight:650;font-variant-numeric:tabular-nums}
    section{margin-top:26px}.table{overflow:auto;border:1px solid var(--line);border-radius:12px;background:var(--surface);margin-top:12px}
    table{width:100%;border-collapse:collapse;text-align:left;font-size:14px}th,td{padding:12px;vertical-align:top;border-bottom:1px solid var(--line)}
    thead th{background:#e8efe9;color:var(--muted);font-size:13px}tbody th{min-width:145px}tbody tr:last-child>*{border-bottom:0}
    .number{font-variant-numeric:tabular-nums;white-space:nowrap}.error{color:#8c2820;margin:12px 0}
    nav{display:flex;flex-wrap:wrap;gap:10px 22px;margin-top:20px}
    nav a{font-weight:650}nav a[aria-current=page]{color:var(--ink);text-decoration-thickness:3px}
    .session-note{margin-top:12px;font-size:13px}
    section>p{max-width:72ch}
    a{color:var(--accent);text-underline-offset:3px}a:focus-visible,.table:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
  </style><main>
    <header><h1>WhatsApp QR Bridge</h1><span class="status connected">Server online</span></header>
    <dl><div><dt>Connected numbers</dt><dd>${connected}</dd></div><div><dt>Bridge sessions</dt><dd>${instances.size}</dd></div></dl>
    ${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
    ${sessions ? `<nav aria-label="Dashboard views">
      <a href="/" ${page === "accounts" ? 'aria-current="page"' : ""}>Linked accounts</a>
      <a href="/leads" ${page === "leads" ? 'aria-current="page"' : ""}>Lead log</a>
      <a href="/issues" ${page === "issues" ? 'aria-current="page"' : ""}>Issue log</a>
    </nav>` : ""}
    ${page === "accounts" ? `<section aria-labelledby="linked"><h2 id="linked">Linked accounts</h2>
      ${sessions ? (rows ? `<p>Dates and times are in IST.</p>
        ${logTable("Linked WhatsApp accounts", ["Account", "Live status", "Owner and activity", "Added", "Last connected", "Last lead", "Leads today"], rows)}`
      : "<p>No WhatsApp accounts have been linked in CRM.</p>")
      : "<p>Open <strong>Sales → Leads → Connect WhatsApp → Bridge dashboard</strong> in CRM as an admin. For localhost, choose <strong>Bridge Setup → Open local dashboard</strong>. Admin access lasts 10 minutes in this browser.</p>"}
    </section>` : ""}
    ${sessions && page === "leads" ? `<section aria-labelledby="leads"><h2 id="leads">Lead log</h2>
      ${leadRows ? `<p>Latest 100 leads saved through WhatsApp QR. Times are in IST.</p>
        ${logTable("WhatsApp leads", ["Lead", "Sender number", "Received on", "Added at"], leadRows)}`
      : "<p>No WhatsApp leads have been added yet.</p>"}
    </section>` : ""}
    ${sessions && page === "issues" ? `<section aria-labelledby="issues-title"><h2 id="issues-title">Issue log</h2>
      ${issueRows ? `<p>Recent bridge issues and CRM session errors. Times are in IST.</p>
        ${logTable("WhatsApp issues", ["Last seen", "Account", "Issue"], issueRows)}`
      : "<p>No issues have been recorded for these accounts since logging was enabled.</p>"}
    </section>` : ""}
    ${sessions ? '<p class="session-note">Live status and new message leads refresh every 30 seconds. Reopen from CRM for other record changes.</p>' : ""}
    </main></html>`);
}

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && ["/", "/dashboard", "/leads", "/issues"].includes(req.url)) {
    const token = /(?:^|;\s*)wa_bridge_admin=([a-f0-9]{64})(?=;|$)/.exec(req.headers.cookie || "")?.[1];
    const view = adminViews.get(token);
    if (!view || view.expires <= Date.now()) {
      adminViews.delete(token);
      return renderDashboard(res, req.url === "/leads" || req.url === "/issues"
        ? { status: 403, error: "Open Bridge dashboard from CRM to view this log." }
        : {});
    }
    const page = req.url === "/leads" ? "leads" : req.url === "/issues" ? "issues" : "accounts";
    return renderDashboard(res, { ...view, page });
  }

  if (req.url === "/dashboard" && req.method === "POST") {
    try {
      const form = await readBody(req, (raw) => new URLSearchParams(raw), 256 * 1024);
      const snapshot = form.get("snapshot");
      const signature = form.get("signature");
      if (!snapshot || !signature) throw new Error("Missing dashboard authorization");
      const expected = crypto.createHmac("sha256", BRIDGE_SECRET).update(snapshot).digest("base64url");
      if (!constantTimeEqual(signature, expected)) throw new Error("Invalid dashboard authorization");

      const data = JSON.parse(Buffer.from(snapshot, "base64url").toString("utf8"));
      if (data.purpose !== "crm-whatsapp-dashboard-v1" || !Number.isFinite(data.expires) ||
        data.expires < Date.now() || !Array.isArray(data.sessions)) {
        throw new Error("Invalid or expired dashboard authorization");
      }
      for (const [token, view] of adminViews) {
        if (view.expires <= Date.now()) adminViews.delete(token);
      }
      if (adminViews.size >= 100) adminViews.delete(adminViews.keys().next().value);
      const token = crypto.randomBytes(32).toString("hex");
      adminViews.set(token, {
        sessions: data.sessions,
        leads: Array.isArray(data.leads) ? data.leads : [],
        expires: Date.now() + ADMIN_VIEW_LIFETIME_MS,
      });
      res.writeHead(303, {
        Location: "/",
        "Cache-Control": "no-store",
        "Set-Cookie": `${DASHBOARD_COOKIE}=${token}; Path=/; Max-Age=600; HttpOnly; SameSite=Lax; Secure`,
      });
      return res.end();
    } catch {
      return renderDashboard(res, { status: 403, error: "This admin view could not be opened. Open Bridge dashboard again from CRM." });
    }
  }

  if (req.url === "/health" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, active_sessions: instances.size });
  }

  const providedSecret = String(req.headers["x-whatsapp-bridge-secret"] || "").trim();
  if (!providedSecret || !constantTimeEqual(providedSecret, BRIDGE_SECRET)) {
    return sendJson(res, 401, { error: "Unauthorized" });
  }

  if (req.url === "/diagnostics" && req.method === "POST") {
    try {
      const { webhook_url, challenge } = await readBody(req);
      const webhook = new URL(webhook_url);
      if (webhook.protocol !== "https:" || webhook.username || webhook.password ||
        webhook.pathname !== "/functions/v1/whatsapp-qr-webhook" ||
        typeof challenge !== "string" || challenge.length > 80) {
        return sendJson(res, 400, { error: "Invalid diagnostics request" });
      }

      const connectedSessions = [...instances.values()].filter((session) => session.status === "connected").length;
      const result = await fetch(webhook, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(7000),
        headers: { "Content-Type": "application/json", "x-whatsapp-bridge-secret": BRIDGE_SECRET },
        body: JSON.stringify({ event: "bridge.diagnostic", instance_key: "diagnostics", challenge }),
      }).catch(() => null);
      const data = await result?.json().catch(() => null);
      return sendJson(res, 200, {
        service: "whatsapp-qr-bridge",
        connected_sessions: connectedSessions,
        webhook_ok: result?.ok === true && data?.challenge === challenge,
        webhook_status: result?.status ?? null,
      });
    } catch {
      return sendJson(res, 400, { error: "Invalid diagnostics request" });
    }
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
      const body = await readBody(req);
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
