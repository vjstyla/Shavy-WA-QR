import "dotenv/config";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import express from "express";
import pino from "pino";
import QRCode from "qrcode";
import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";

const PORT = Number(process.env.PORT || 4000);
const API_KEY = (process.env.WA_QR_ENGINE_API_KEY || "").trim();
const SESSIONS_DIR = path.resolve(process.env.SESSIONS_DIR || "./sessions");
const DEFAULT_WEBHOOK_URL = (
  process.env.DEFAULT_WEBHOOK_URL ||
  process.env.SHAVYCRM_WEBHOOK_URL ||
  ""
).trim();

fs.mkdirSync(SESSIONS_DIR, { recursive: true });

process.on("unhandledRejection", (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  console.warn("[shavy-wa-qr] Caught unhandledRejection (non-fatal):", msg);
});
process.on("uncaughtException", (err) => {
  const msg = err instanceof Error ? err.message : String(err);
  if (/bad-request|not-authorized|timed out|connection closed/i.test(msg) || err?.isBoom) {
    console.warn("[shavy-wa-qr] Caught non-fatal Baileys exception:", msg);
    return;
  }
  console.error("[shavy-wa-qr] Fatal uncaughtException:", err);
  process.exit(1);
});

const app = express();
app.use(express.json({ limit: "10mb" }));

/** @type {Map<string, any>} */
const sessions = new Map();

function sanitizeKey(instanceKey) {
  return String(instanceKey || "").replace(/[^a-zA-Z0-9_-]/g, "");
}

function safeEqual(a, b) {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function requireApiKey(req, res, next) {
  if (!API_KEY) {
    return res.status(503).json({ error: "WA_QR_ENGINE_API_KEY is not configured" });
  }
  const auth = req.headers.authorization || "";
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  const received = String(
    req.headers["x-api-key"] || req.headers["apikey"] || bearer || ""
  ).trim();
  if (!received || !safeEqual(API_KEY, received)) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

function sessionPaths(instanceKey) {
  const safe = sanitizeKey(instanceKey);
  const dir = path.join(SESSIONS_DIR, safe);
  return {
    safe,
    dir,
    metaFile: path.join(dir, "session-meta.json"),
    cacheFile: path.join(dir, "cache.json"),
  };
}

function readSessionCache(instanceKey) {
  const { cacheFile } = sessionPaths(instanceKey);
  try {
    if (fs.existsSync(cacheFile)) {
      const parsed = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      return {
        lidToPhone: new Map(Array.isArray(parsed?.lidToPhone) ? parsed.lidToPhone : []),
        contactNames: new Map(Array.isArray(parsed?.contactNames) ? parsed.contactNames : []),
        recentMessages: Array.isArray(parsed?.recentMessages) ? parsed.recentMessages.slice(-200) : [],
      };
    }
  } catch {
    // ignore corrupt cache
  }
  return { lidToPhone: new Map(), contactNames: new Map(), recentMessages: [] };
}

function scheduleSaveSessionCache(session) {
  if (!session || session.destroyed) return;
  if (session.cacheSaveTimer) return;
  session.cacheSaveTimer = setTimeout(() => {
    session.cacheSaveTimer = null;
    try {
      const { dir, cacheFile } = sessionPaths(session.instanceKey);
      fs.mkdirSync(dir, { recursive: true });
      const payload = {
        lidToPhone: Array.from(session.lidToPhone.entries()),
        contactNames: Array.from(session.contactNames.entries()),
        recentMessages: session.recentMessages.slice(-200),
      };
      fs.writeFileSync(cacheFile, JSON.stringify(payload), "utf8");
    } catch (err) {
      console.warn(`[${session.instanceKey}] Failed to persist cache:`, err?.message || err);
    }
  }, 500);
}

function readSessionMeta(instanceKey) {
  const { metaFile } = sessionPaths(instanceKey);
  try {
    if (fs.existsSync(metaFile)) {
      return JSON.parse(fs.readFileSync(metaFile, "utf8"));
    }
  } catch {
    // ignore corrupt meta
  }
  return {};
}

function writeSessionMeta(instanceKey, patch) {
  const { dir, metaFile } = sessionPaths(instanceKey);
  fs.mkdirSync(dir, { recursive: true });
  const prev = readSessionMeta(instanceKey);
  const next = { ...prev, ...patch, updatedAt: new Date().toISOString() };
  fs.writeFileSync(metaFile, JSON.stringify(next, null, 2), "utf8");
  return next;
}

function clearAuthFilesOnly(instanceKey) {
  const { dir } = sessionPaths(instanceKey);
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir)) {
    if (entry === "session-meta.json" || entry === "cache.json") continue;
    fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
  }
}

function buildWebhookTarget(rawUrl, apiKey) {
  if (!rawUrl) return null;
  const key = (apiKey || API_KEY || "").trim();
  if (!key) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.searchParams.get("apikey")) {
      parsed.searchParams.set("apikey", key);
    }
    return parsed.toString();
  } catch {
    const sep = rawUrl.includes("?") ? "&" : "?";
    return `${rawUrl}${sep}apikey=${encodeURIComponent(key)}`;
  }
}

function sanitizeUrlForLog(rawUrl) {
  if (!rawUrl) return "";
  try {
    const parsed = new URL(rawUrl);
    if (parsed.searchParams.has("apikey")) {
      parsed.searchParams.set("apikey", "***");
    }
    return parsed.toString();
  } catch {
    return String(rawUrl).replace(/([?&]apikey=)[^&]+/gi, "$1***");
  }
}

async function dispatchWebhook(session, payload) {
  const rawBaseUrl = session.webhookUrl || DEFAULT_WEBHOOK_URL;
  const targetUrl = buildWebhookTarget(
    rawBaseUrl,
    session.webhookApiKey || API_KEY
  );
  if (!targetUrl) {
    console.warn(`[${session.instanceKey}] Webhook skipped: missing DEFAULT_WEBHOOK_URL / session.webhookUrl`);
    return { sent: false, reason: "missing_webhook_url" };
  }

  const safeLogUrl = sanitizeUrlForLog(targetUrl);
  const effectiveKey = session.webhookApiKey || API_KEY;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const res = await fetch(targetUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(effectiveKey ? { apikey: effectiveKey, "x-api-key": effectiveKey } : {}),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10000),
      });
      if (res.ok || res.status < 500 || attempt === 2) {
        if (!res.ok) {
          const errBody = await res.text().catch(() => "");
          console.warn(
            `[${session.instanceKey}] Webhook HTTP ${res.status} -> ${safeLogUrl}: ${errBody.slice(0, 200)}`
          );
          return { sent: false, status: res.status, detail: errBody.slice(0, 200) };
        }
        return { sent: true, status: res.status };
      }
      console.warn(
        `[${session.instanceKey}] Webhook HTTP ${res.status} -> ${safeLogUrl} (attempt ${attempt}/2, retrying...)`
      );
    } catch (err) {
      if (attempt === 2) {
        console.error(
          `[${session.instanceKey}] Webhook dispatch failed -> ${safeLogUrl}:`,
          err?.message || String(err)
        );
        return { sent: false, reason: err?.message || "network_error" };
      }
    }
    await new Promise((r) => setTimeout(r, 750));
  }
  return { sent: false, reason: "unknown" };
}

function unwrapMessageContent(rawWrapper) {
  let current = rawWrapper;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth += 1) {
    const next =
      current.ephemeralMessage?.message ||
      current.viewOnceMessage?.message ||
      current.viewOnceMessageV2?.message ||
      current.viewOnceMessageV2Extension?.message ||
      current.documentWithCaptionMessage?.message ||
      null;
    if (!next) break;
    current = next;
  }
  return current;
}

const DISPLAYABLE_MSG_KEYS = [
  "conversation",
  "extendedTextMessage",
  "imageMessage",
  "stickerMessage",
  "videoMessage",
  "audioMessage",
  "documentMessage",
  "locationMessage",
  "contactMessage",
  "contactsArrayMessage",
  "buttonsResponseMessage",
  "listResponseMessage",
  "templateButtonReplyMessage",
  "interactiveResponseMessage",
  "reactionMessage",
];

function isDisplayableMessage(msg) {
  const raw = unwrapMessageContent(msg?.message);
  if (!raw || typeof raw !== "object") return false;
  return DISPLAYABLE_MSG_KEYS.some((k) => Boolean(raw[k]));
}

function stripEncryptedMediaUrl(mediaNode) {
  if (!mediaNode || typeof mediaNode.url !== "string") return;
  if (/mmg\.whatsapp\.net|\.enc(\?|$)/i.test(mediaNode.url)) {
    delete mediaNode.url;
  }
}

async function enrichMediaBase64(sock, msg) {
  try {
    const rawWrapper = msg?.message;
    const raw = unwrapMessageContent(rawWrapper);
    if (!raw) return msg;
    const img = raw.imageMessage;
    const sticker = raw.stickerMessage;
    const mediaNode = img || sticker;
    if (!mediaNode) return msg;

    const mime = mediaNode.mimetype || (sticker ? "image/webp" : "image/jpeg");
    if (typeof mediaNode.base64 === "string" && mediaNode.base64.trim()) {
      const b64 = mediaNode.base64.trim();
      if (!b64.startsWith("data:") && !b64.startsWith("http://") && !b64.startsWith("https://")) {
        mediaNode.base64 = `data:${mime};base64,${b64}`;
      }
      return msg;
    }

    const fileLen = Number(mediaNode.fileLength || 0);
    if (fileLen > 2 * 1024 * 1024) {
      console.warn(
        `[Media] Skipping base64 download (${fileLen} bytes > 2MB); stripping encrypted .enc URL`
      );
      stripEncryptedMediaUrl(mediaNode);
      return msg;
    }

    const downloadTarget = raw === rawWrapper ? msg : { ...msg, message: raw };
    const buffer = await downloadMediaMessage(
      downloadTarget,
      "buffer",
      {},
      { reuploadRequest: sock.updateMediaMessage }
    );
    if (Buffer.isBuffer(buffer) && buffer.length > 0 && buffer.length <= 2 * 1024 * 1024) {
      mediaNode.base64 = `data:${mime};base64,${buffer.toString("base64")}`;
    } else {
      stripEncryptedMediaUrl(mediaNode);
    }
  } catch (err) {
    console.warn(
      "[Media] Non-fatal downloadMediaMessage error; stripping encrypted .enc URL:",
      err?.message || String(err)
    );
    const raw = unwrapMessageContent(msg?.message);
    stripEncryptedMediaUrl(raw?.imageMessage || raw?.stickerMessage);
  }
  return msg;
}
function recordLidMapping(session, lidCandidate, phoneCandidate, nameCandidate) {
  if (!session) return;
  const lid = typeof lidCandidate === "string" ? lidCandidate.trim() : "";
  const rawPhone = typeof phoneCandidate === "string" ? phoneCandidate.trim() : "";
  if (lid && lid.endsWith("@lid")) {
    if (nameCandidate && typeof nameCandidate === "string" && nameCandidate.trim()) {
      session.contactNames.set(lid, nameCandidate.trim());
    }
    if (rawPhone) {
      const phoneJid = rawPhone.includes("@")
        ? rawPhone
        : `${rawPhone.replace(/\D/g, "")}@s.whatsapp.net`;
      if (phoneJid.endsWith("@s.whatsapp.net")) {
        session.lidToPhone.set(lid, phoneJid);
        if (nameCandidate && typeof nameCandidate === "string" && nameCandidate.trim()) {
          session.contactNames.set(phoneJid, nameCandidate.trim());
        }
      }
    }
  }
  if (
    rawPhone &&
    rawPhone.endsWith("@s.whatsapp.net") &&
    nameCandidate &&
    typeof nameCandidate === "string" &&
    nameCandidate.trim()
  ) {
    session.contactNames.set(rawPhone, nameCandidate.trim());
  }
  scheduleSaveSessionCache(session);
}

function enrichMessageIdentity(session, msg) {
  if (!msg?.key) return msg;
  const jid = String(msg.key.remoteJid || "");
  const alt = [
    msg.key.remoteJidAlt,
    msg.key.senderPn,
    msg.senderPn,
    msg.key.participantAlt,
    msg.key.participant,
  ]
    .filter((v) => typeof v === "string" && v.trim())
    .map((v) => v.trim())
    .find((v) => v.endsWith("@s.whatsapp.net") || /^\+?\d{7,15}$/.test(v));

  const cleanPushName =
    !msg.key.fromMe && typeof msg.pushName === "string" ? msg.pushName.trim() : "";

  if (jid.endsWith("@lid")) {
    if (alt) {
      recordLidMapping(session, jid, alt, cleanPushName);
    } else if (cleanPushName) {
      session.contactNames.set(jid, cleanPushName);
    }
    const mapped = session.lidToPhone.get(jid);
    if (mapped) {
      if (!msg.key.remoteJidAlt) msg.key.remoteJidAlt = mapped;
      if (!msg.key.senderPn) msg.key.senderPn = mapped;
      if (cleanPushName) {
        session.contactNames.set(mapped, cleanPushName);
      } else if (!msg.pushName && session.contactNames.has(mapped)) {
        msg.pushName = session.contactNames.get(mapped);
      }
    }
    if (!msg.pushName && session.contactNames.has(jid)) {
      msg.pushName = session.contactNames.get(jid);
    }
  } else if (jid.endsWith("@s.whatsapp.net")) {
    if (cleanPushName) {
      session.contactNames.set(jid, cleanPushName);
      scheduleSaveSessionCache(session);
    } else if (!msg.pushName && session.contactNames.has(jid)) {
      msg.pushName = session.contactNames.get(jid);
    }
  }
  return msg;
}

function pushRecentMessage(session, msg) {
  if (!msg?.key?.id) return;
  if (session.recentMessages.some((m) => m.key?.id === msg.key.id)) return;
  session.recentMessages.push(msg);
  if (session.recentMessages.length > 200) {
    session.recentMessages.splice(0, session.recentMessages.length - 200);
  }
  scheduleSaveSessionCache(session);
}

async function startSession(instanceKey, opts = {}) {
  const { safe, dir } = sessionPaths(instanceKey);
  if (!safe) throw new Error("Invalid instanceKey");

  const meta = writeSessionMeta(safe, {
    ...(opts.webhookUrl ? { webhookUrl: opts.webhookUrl } : {}),
    ...(opts.webhookApiKey ? { webhookApiKey: opts.webhookApiKey } : {}),
    ...(typeof opts.syncHistory === "boolean" ? { syncHistory: opts.syncHistory } : {}),
    ...(typeof opts.ignoreGroups === "boolean" ? { ignoreGroups: opts.ignoreGroups } : {}),
  });

  let session = sessions.get(safe);
  if (!session) {
    const cached = readSessionCache(safe);
    session = {
      instanceKey: safe,
      sock: null,
      state: "connecting", // "open" | "connecting" | "close"
      qrCodeBase64: null,
      phoneNumber: null,
      ownerJid: null,
      webhookUrl: meta.webhookUrl || DEFAULT_WEBHOOK_URL || null,
      webhookApiKey: meta.webhookApiKey || API_KEY,
      syncHistory: meta.syncHistory !== false,
      ignoreGroups: meta.ignoreGroups !== false,
      recentMessages: cached.recentMessages,
      lidToPhone: cached.lidToPhone,
      contactNames: cached.contactNames,
      cacheSaveTimer: null,
      reconnectTimer: null,
      starting: false,
      destroyed: false,
    };
    sessions.set(safe, session);
  } else {
    if (opts.webhookUrl) session.webhookUrl = opts.webhookUrl;
    if (opts.webhookApiKey) session.webhookApiKey = opts.webhookApiKey;
    if (typeof opts.syncHistory === "boolean") session.syncHistory = opts.syncHistory;
    if (typeof opts.ignoreGroups === "boolean") session.ignoreGroups = opts.ignoreGroups;
    session.destroyed = false;
  }

  if (session.starting || (session.sock && session.state === "open")) {
    return session;
  }

  session.starting = true;
  if (session.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
  }

  try {
    const { state, saveCreds } = await useMultiFileAuthState(dir);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: "silent" }),
      markOnlineOnConnect: false,
      syncFullHistory: Boolean(session.syncHistory),
      browser: ["ShavyCRM", "Chrome", "120.0.0"],
    });

    session.sock = sock;
    session.state = "connecting";

    sock.ev.on("creds.update", saveCreds);

    const ingestContacts = (contacts) => {
      if (!Array.isArray(contacts)) return;
      for (const c of contacts) {
        const id = typeof c?.id === "string" ? c.id : "";
        const jid = typeof c?.jid === "string" ? c.jid : "";
        const lid =
          (typeof c?.lid === "string" && c.lid) ||
          (typeof c?.lidJid === "string" && c.lidJid) ||
          (id.endsWith("@lid") ? id : jid.endsWith("@lid") ? jid : "");
        const phone =
          (typeof c?.phoneNumber === "string" && c.phoneNumber) ||
          (typeof c?.pn === "string" && c.pn) ||
          (typeof c?.pnJid === "string" && c.pnJid) ||
          (id.endsWith("@s.whatsapp.net") ? id : "") ||
          (jid.endsWith("@s.whatsapp.net") ? jid : "");
        const name = c?.notify || c?.name || c?.verifiedName || "";
        recordLidMapping(session, lid, phone, name);
      }
    };

    const ingestChats = (chats) => {
      const list = Array.isArray(chats) ? chats : chats ? [chats] : [];
      for (const ch of list) {
        const id = typeof ch?.id === "string" ? ch.id : "";
        const lid =
          (typeof ch?.lidJid === "string" && ch.lidJid) ||
          (id.endsWith("@lid") ? id : "");
        const phone =
          (typeof ch?.pnJid === "string" && ch.pnJid) ||
          (typeof ch?.phoneNumber === "string" && ch.phoneNumber) ||
          (id.endsWith("@s.whatsapp.net") ? id : "");
        const name = ch?.name || ch?.notify || ch?.displayName || "";
        if (lid || phone || name) {
          recordLidMapping(session, lid, phone, name);
        }
      }
    };

    sock.ev.on("contacts.upsert", ingestContacts);
    sock.ev.on("contacts.update", ingestContacts);
    sock.ev.on("chats.upsert", ingestChats);
    sock.ev.on("chats.update", ingestChats);
    sock.ev.on("lid-mapping.update", (mappings) => {
      const items = Array.isArray(mappings) ? mappings : mappings ? [mappings] : [];
      for (const item of items) {
        const lid = typeof item?.lid === "string" ? item.lid : "";
        const pn = typeof item?.pn === "string" ? item.pn : "";
        if (lid && pn) {
          recordLidMapping(session, lid, pn);
        }
      }
    });

    sock.ev.on("connection.update", async (update) => {
      if (session.destroyed) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        session.rawQr = qr;
        try {
          session.qrCodeBase64 = await QRCode.toDataURL(qr);
          session.state = "connecting";
        } catch (err) {
          console.error(`[${safe}] Failed to render QR DataURL:`, err.message);
        }
      }

      if (connection === "open") {
        session.state = "open";
        session.qrCodeBase64 = null;
        session.rawQr = null;
        session.ownerJid = sock.user?.id || null;
        session.phoneNumber = session.ownerJid
          ? session.ownerJid.split("@")[0].split(":")[0]
          : session.phoneNumber;

        console.log(`[${safe}] WhatsApp connected (${session.ownerJid || "unknown"})`);
        await dispatchWebhook(session, {
          event: "CONNECTION_UPDATE",
          instance: safe,
          data: {
            state: "open",
            ownerJid: session.ownerJid,
          },
        });
      } else if (connection === "close") {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        const shouldRestart =
          !session.destroyed &&
          (statusCode === DisconnectReason.restartRequired || !isLoggedOut);

        session.sock = null;
        session.state = "close";

        if (isLoggedOut) {
          console.warn(`[${safe}] Logged out (401); clearing auth state for fresh QR`);
          clearAuthFilesOnly(safe);
          session.qrCodeBase64 = null;
          await dispatchWebhook(session, {
            event: "CONNECTION_UPDATE",
            instance: safe,
            data: { state: "close" },
          });
        } else if (shouldRestart) {
          console.warn(`[${safe}] Connection closed (code=${statusCode}); reconnecting in 2s...`);
          session.reconnectTimer = setTimeout(() => {
            if (!session.destroyed) {
              void startSession(safe).catch((err) =>
                console.error(`[${safe}] Reconnect failed:`, err.message)
              );
            }
          }, 2000);
        }
      }
    });

    sock.ev.on("messaging-history.set", async ({ messages, contacts, chats }) => {
      ingestContacts(contacts);
      ingestChats(chats);
      if (!Array.isArray(messages) || messages.length === 0) return;
      for (const m of messages) {
        if (!m?.key?.remoteJid) continue;
        if (session.ignoreGroups && String(m.key.remoteJid).endsWith("@g.us")) continue;
        enrichMessageIdentity(session, m);
        if (!isDisplayableMessage(m)) continue;
        pushRecentMessage(session, m);
      }
      if (session.syncHistory) {
        const recentSlice = session.recentMessages.slice(-50);
        for (const m of recentSlice) {
          await enrichMediaBase64(sock, m);
        }
        await dispatchWebhook(session, {
          event: "MESSAGES_SET",
          instance: safe,
          data: { messages: recentSlice },
        });
      }
    });

    sock.ev.on("messages.upsert", async (m) => {
      if (!Array.isArray(m?.messages) || m.messages.length === 0) return;
      const relevant = m.messages.filter((msg) => {
        const jid = String(msg?.key?.remoteJid || "");
        if (!jid || jid === "status@broadcast") return false;
        if (session.ignoreGroups && jid.endsWith("@g.us")) return false;
        enrichMessageIdentity(session, msg);
        return isDisplayableMessage(msg);
      });
      if (relevant.length === 0) return;

      for (const msg of relevant) {
        await enrichMediaBase64(sock, msg);
        pushRecentMessage(session, msg);
      }

      if (m.type === "notify" || session.syncHistory) {
        await dispatchWebhook(session, {
          event: "MESSAGES_UPSERT",
          instance: safe,
          data: relevant,
        });
      }
    });
  } finally {
    session.starting = false;
  }

  return session;
}

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "shavy-wa-qr",
    activeSessions: sessions.size,
  });
});

function resolveInstanceKeyFromReq(req) {
  return sanitizeKey(
    req.params?.instanceKey ||
      req.query?.instanceKey ||
      req.query?.instanceName ||
      req.body?.instanceKey ||
      req.body?.instanceName ||
      ""
  );
}

async function waitForQrOrOpen(session, timeoutMs = 4500) {
  const deadline = Date.now() + timeoutMs;
  while (
    Date.now() < deadline &&
    session.state !== "open" &&
    !session.qrCodeBase64
  ) {
    await new Promise((r) => setTimeout(r, 250));
  }
}

function buildSessionConnectPayload(session) {
  const connected = session.state === "open";
  const qrData = connected ? null : session.qrCodeBase64 || null;
  const rawQr = connected ? null : session.rawQr || null;
  return {
    instanceKey: session.instanceKey,
    state: session.state,
    status: connected
      ? "CONNECTED"
      : session.state === "connecting" || qrData
        ? "QR_PENDING"
        : "DISCONNECTED",
    connected,
    qrCodeBase64: qrData,
    qrCode: qrData,
    qr: qrData,
    base64: qrData,
    code: rawQr,
    phoneNumber: session.phoneNumber,
  };
}

app.post(["/sessions/connect", "/instance/connect"], requireApiKey, async (req, res) => {
  try {
    const {
      instanceKey: rawInstanceKey,
      instanceName,
      webhookUrl: rawWebhookUrl,
      webhook,
      webhookApiKey,
      syncHistory = true,
      syncFullHistory,
      ignoreGroups = true,
      groupsIgnore,
    } = req.body || {};

    const instanceKey = rawInstanceKey || instanceName;
    const webhookUrl = rawWebhookUrl || webhook?.url;
    const effectiveSyncHistory =
      typeof syncFullHistory === "boolean" ? syncFullHistory : Boolean(syncHistory);
    const effectiveIgnoreGroups =
      typeof groupsIgnore === "boolean" ? groupsIgnore : Boolean(ignoreGroups);

    if (!instanceKey) {
      return res.status(400).json({ error: "instanceKey is required" });
    }

    const session = await startSession(instanceKey, {
      webhookUrl,
      webhookApiKey,
      syncHistory: effectiveSyncHistory,
      ignoreGroups: effectiveIgnoreGroups,
    });

    await waitForQrOrOpen(session, 4500);
    res.json(buildSessionConnectPayload(session));
  } catch (err) {
    res.status(500).json({ error: err.message || "Failed to start session" });
  }
});

app.get(
  ["/instance/connect/:instanceKey", "/sessions/connect/:instanceKey"],
  requireApiKey,
  async (req, res) => {
    try {
      const safe = resolveInstanceKeyFromReq(req);
      if (!safe) {
        return res.status(400).json({ error: "instanceKey is required" });
      }
      const queryWebhookUrl =
        typeof req.query.webhookUrl === "string" ? req.query.webhookUrl.trim() : "";

      let session = sessions.get(safe);
      if (!session || (!session.sock && session.state !== "open")) {
        session = await startSession(safe, queryWebhookUrl ? { webhookUrl: queryWebhookUrl } : {});
      } else if (queryWebhookUrl && queryWebhookUrl !== session.webhookUrl) {
        session.webhookUrl = queryWebhookUrl;
        writeSessionMeta(safe, { webhookUrl: queryWebhookUrl });
      }

      if (session.state !== "open" && !session.qrCodeBase64) {
        await waitForQrOrOpen(session, 4500);
      }

      res.json(buildSessionConnectPayload(session));
    } catch (err) {
      res.status(500).json({ error: err.message || "Failed to connect/fetch QR" });
    }
  }
);

app.get(
  ["/sessions/:instanceKey/status", "/instance/:instanceKey/status", "/instance/status"],
  requireApiKey,
  async (req, res) => {
    try {
      const safe = resolveInstanceKeyFromReq(req);
      if (!safe) {
        return res.status(400).json({ error: "instanceKey is required" });
      }
      const webhookUrl = typeof req.query.webhookUrl === "string" ? req.query.webhookUrl.trim() : "";
    let session = sessions.get(safe);

    if (!session) {
      const { dir } = sessionPaths(safe);
      if (fs.existsSync(dir)) {
        session = await startSession(safe, webhookUrl ? { webhookUrl } : {});
      } else {
        return res.status(404).json({ error: "Session not found" });
      }
    } else if (webhookUrl && webhookUrl !== session.webhookUrl) {
      session.webhookUrl = webhookUrl;
      writeSessionMeta(safe, { webhookUrl });
    }

    const connected = session.state === "open";
    const status = connected
      ? "CONNECTED"
      : session.state === "connecting" || session.qrCodeBase64
        ? "QR_PENDING"
        : "DISCONNECTED";

    res.json({
      instanceKey: session.instanceKey,
      state: session.state,
      status,
      connected,
      qrCodeBase64: connected ? null : session.qrCodeBase64,
      phoneNumber: session.phoneNumber,
    });
  } catch (err) {
    res.status(500).json({ error: err.message || "Failed to fetch status" });
  }
});

app.post(
  ["/sessions/:instanceKey/sync", "/instance/:instanceKey/sync", "/instance/sync"],
  requireApiKey,
  async (req, res) => {
    try {
      const safe = resolveInstanceKeyFromReq(req);
      if (!safe) {
        return res.status(400).json({ error: "instanceKey is required" });
      }
      const { webhookUrl, limit = 50, syncRange = "30d" } = req.body || {};
    let session = sessions.get(safe);
    if (!session) {
      const { dir } = sessionPaths(safe);
      if (fs.existsSync(dir)) {
        session = await startSession(safe, webhookUrl ? { webhookUrl } : {});
      } else {
        return res.status(404).json({ error: "Session not found" });
      }
    } else if (webhookUrl && webhookUrl !== session.webhookUrl) {
      session.webhookUrl = webhookUrl;
      writeSessionMeta(safe, { webhookUrl });
    }

    const max = Math.min(200, Math.max(1, Number(limit) || 50));
    const cutoffSec = Math.floor(Date.now() / 1000) - 30 * 24 * 60 * 60;
    const filtered =
      syncRange === "all"
        ? session.recentMessages
        : session.recentMessages.filter((m) => {
            const ts = Number(m?.messageTimestamp || 0);
            return !ts || ts >= cutoffSec;
          });
    const messages = filtered.slice(-max);

    let webhookResult = null;
    if (messages.length > 0 && (session.webhookUrl || DEFAULT_WEBHOOK_URL)) {
      webhookResult = await dispatchWebhook(session, {
        event: "MESSAGES_SET",
        instance: safe,
        data: { messages },
      });
    }

    res.json({
      ok: true,
      instanceKey: safe,
      syncRange,
      totalCached: session.recentMessages.length,
      count: messages.length,
      messages,
      webhookResult,
    });
  } catch (err) {
    res.status(500).json({ error: err.message || "Failed to sync messages" });
  }
});

app.post(
  ["/sessions/:instanceKey/send", "/instance/:instanceKey/send", "/instance/send"],
  requireApiKey,
  async (req, res) => {
    try {
      const safe = resolveInstanceKeyFromReq(req);
      if (!safe) {
        return res.status(400).json({
          error: "instanceKey is required",
          detail: "Provide instanceKey in the URL path or request body.",
        });
      }
      let session = sessions.get(safe);
      if (!session) {
        const { dir } = sessionPaths(safe);
        if (fs.existsSync(dir)) {
          session = await startSession(safe);
        }
      }
      if (session && session.state !== "open") {
        const waitDeadline = Date.now() + 3000;
        while (Date.now() < waitDeadline && session.state !== "open") {
          await new Promise((r) => setTimeout(r, 250));
        }
      }
      if (!session) {
        return res.status(404).json({
          error: "WhatsApp session not found",
          detail: `No active or saved session exists for "${safe}". Scan the QR code to connect.`,
          state: "missing",
        });
      }
      if (!session.sock || session.state !== "open") {
        return res.status(409).json({
          error: "WhatsApp session is not connected",
          detail: `Session "${safe}" is currently "${session.state}". Wait for reconnection or re-scan QR.`,
          state: session.state || "disconnected",
        });
      }

      const {
        number,
        to,
        phone,
        jid: bodyJid,
        remoteJid,
        text,
        message,
        content,
        mediaUrl,
        mediaType,
        caption,
        fileName,
      } = req.body || {};
      const rawTarget = String(to || number || phone || bodyJid || remoteJid || "").trim();
      const effectiveText = text ?? message ?? content ?? "";
      let resolvedLidPhone = rawTarget.toLowerCase().endsWith("@lid")
        ? session.lidToPhone?.get(rawTarget) || rawTarget
        : rawTarget;

      if (resolvedLidPhone.toLowerCase().endsWith("@lid")) {
        try {
          const pn = await session.sock.signalRepository?.lidMapping?.getPNForLID?.(resolvedLidPhone);
          if (pn && typeof pn === "string") {
            const normalizedPn = pn.includes("@")
              ? pn.replace(/:\d+@/, "@")
              : `${pn.replace(/\D/g, "")}@s.whatsapp.net`;
            recordLidMapping(session, resolvedLidPhone, normalizedPn);
            resolvedLidPhone = normalizedPn;
          }
        } catch {
          // Ignore lidMapping lookup failures
        }
      }

      const jid = resolvedLidPhone.includes("@")
        ? resolvedLidPhone
        : `${resolvedLidPhone.replace(/\D/g, "")}@s.whatsapp.net`;

      if (!jid || jid.startsWith("@")) {
        return res.status(400).json({ error: "Valid recipient phone number or JID is required" });
      }

      let messageContent;
      if (mediaUrl) {
        const kind = String(mediaType || "document").toLowerCase();
        if (kind === "image") {
          messageContent = { image: { url: mediaUrl }, caption: caption || effectiveText || undefined };
        } else if (kind === "video") {
          messageContent = { video: { url: mediaUrl }, caption: caption || effectiveText || undefined };
        } else if (kind === "audio") {
          messageContent = { audio: { url: mediaUrl }, mimetype: "audio/ogg; codecs=opus" };
        } else {
          messageContent = {
            document: { url: mediaUrl },
            fileName: fileName || "attachment",
            caption: caption || effectiveText || undefined,
          };
        }
      } else if (effectiveText) {
        messageContent = { text: String(effectiveText) };
      } else {
        return res.status(400).json({ error: "text or mediaUrl is required" });
      }

    const sent = await session.sock.sendMessage(jid, messageContent);
    res.json({
      ok: true,
      id: sent?.key?.id || null,
      key: sent?.key || null,
    });
  } catch (err) {
    const errMsg = err?.message || "Failed to send WhatsApp message";
    const isBadRequest = /bad-request/i.test(errMsg);
    const isUnmappedLidBadRequest =
      isBadRequest &&
      String(req.body?.to || req.body?.number || req.body?.phone || req.body?.jid || "").includes("@lid");
    const statusCode = isUnmappedLidBadRequest || isBadRequest
      ? 422
      : /connection closed|not open|disconnected|closing session/i.test(errMsg)
        ? 409
        : 500;
    console.error(`[${req.params?.instanceKey || "unknown"}] Send failed (${statusCode}):`, errMsg);
    res.status(statusCode).json({
      error: isUnmappedLidBadRequest
        ? "Cannot send to unmapped WhatsApp @lid JID"
        : isBadRequest
          ? "WhatsApp rejected the message session (bad-request)"
          : "Failed to send WhatsApp message",
      detail: isUnmappedLidBadRequest
        ? "WhatsApp rejected the @lid recipient (bad-request). Wait for the contact to message again or reply using their phone number."
        : isBadRequest
          ? "WhatsApp Signal session/device sync returned bad-request. Re-scan the WhatsApp QR code in Settings -> Channels if this persists."
          : errMsg,
      state: sessions.get(resolveInstanceKeyFromReq(req) || "")?.state || "unknown",
    });
  }
});

app.delete(
  ["/sessions/:instanceKey", "/instance/:instanceKey", "/instance"],
  requireApiKey,
  async (req, res) => {
    try {
      const safe = resolveInstanceKeyFromReq(req);
      if (!safe) {
        return res.status(400).json({ error: "instanceKey is required" });
      }
      const session = sessions.get(safe);
    if (session) {
      session.destroyed = true;
      if (session.reconnectTimer) {
        clearTimeout(session.reconnectTimer);
        session.reconnectTimer = null;
      }
      if (session.sock) {
        await session.sock.logout().catch(() => {});
        try {
          session.sock.end(undefined);
        } catch {
          // ignore
        }
      }
      sessions.delete(safe);
    }

    const { dir } = sessionPaths(safe);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    res.json({ ok: true, instanceKey: safe });
  } catch (err) {
    res.status(500).json({ error: err.message || "Failed to delete session" });
  }
});

async function restoreExistingSessions() {
  if (!fs.existsSync(SESSIONS_DIR)) return;
  for (const entry of fs.readdirSync(SESSIONS_DIR)) {
    const full = path.join(SESSIONS_DIR, entry);
    if (!fs.statSync(full).isDirectory()) continue;
    const credsPath = path.join(full, "creds.json");
    if (fs.existsSync(credsPath)) {
      console.log(`[shavy-wa-qr] Restoring paired session: ${entry}`);
      void startSession(entry).catch((err) =>
        console.error(`[${entry}] Restore failed:`, err.message)
      );
    }
  }
}

app.listen(PORT, () => {
  console.log(`[shavy-wa-qr] Listening on port ${PORT} (sessions: ${SESSIONS_DIR})`);
  void restoreExistingSessions();
});
