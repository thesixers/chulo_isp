import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";
import pino from "pino";
import qrcode from "qrcode-terminal";

const INITIAL_RETRY_DELAY = 5_000;
const MAX_RETRY_DELAY = 5 * 60_000;
const VERSION_FETCH_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 60_000;
const KEEPALIVE_INTERVAL_MS = 30_000;
const WATCHDOG_INTERVAL_MS = 30_000;
const INBOUND_STALE_MS = 10 * 60_000;

let activeSock = null;
let reconnectTimer = null;
let watchdogTimer = null;
let isConnecting = false;
let isConnected = false;
let isLoggedOut = false;
let currentRetryDelay = INITIAL_RETRY_DELAY;
let cachedVersion = null;
let lastInboundAt = 0;

function extractMessageText(message) {
  const content = message.message?.ephemeralMessage?.message || message.message?.viewOnceMessage?.message || message.message?.viewOnceMessageV2?.message || message.message;
  return content?.conversation || content?.extendedTextMessage?.text || content?.imageMessage?.caption || content?.videoMessage?.caption || null;
}

function cleanupSocket(sock) {
  if (!sock) return;
  try { sock.ev.removeAllListeners(); } catch {}
  try { sock.end?.(undefined); } catch {}
  try { sock.ws?.close?.(); } catch {}
}

async function resolveWaVersion() {
  const getVersion = async (source, fetcher) => {
    try {
      const result = await Promise.race([
        fetcher(),
        new Promise((_, reject) => setTimeout(() => reject(new Error(`${source} version lookup timed out`)), VERSION_FETCH_TIMEOUT_MS)),
      ]);
      if (result?.isLatest && Array.isArray(result.version) && result.version.length === 3) {
        cachedVersion = result.version;
        console.log(`WhatsApp version (${source}): ${result.version.join(".")}`);
        return result.version;
      }
      console.warn(`⚠️ ${source} version lookup did not return a current version.`);
    } catch (error) {
      console.warn(`⚠️ ${source} version lookup failed:`, error.message);
    }
    return null;
  };

  const maintainedVersion = await getVersion("Baileys", fetchLatestBaileysVersion);
  if (maintainedVersion) return maintainedVersion;
  const webVersion = await getVersion("WhatsApp Web", fetchLatestWaWebVersion);
  if (webVersion) return webVersion;
  if (cachedVersion) return cachedVersion;

  const fallback = await fetchLatestBaileysVersion();
  cachedVersion = fallback.version;
  console.warn(`⚠️ Falling back to bundled WhatsApp version: ${fallback.version.join(".")}`);
  return fallback.version;
}

function scheduleReconnect(onMessage, onReconnect, delayOverride = null) {
  if (isLoggedOut || reconnectTimer) return;
  const delay = delayOverride ?? currentRetryDelay;
  if (delayOverride === null) currentRetryDelay = Math.min(currentRetryDelay * 2, MAX_RETRY_DELAY);

  console.log(`⚠️ WhatsApp reconnecting in ${(delay / 1_000).toFixed(1)}s...`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectToWhatsApp(onMessage, onReconnect, currentRetryDelay).catch((error) => {
      console.error("❌ WhatsApp reconnect failed:", error.message);
      scheduleReconnect(onMessage, onReconnect);
    });
  }, delay);
}

function ensureWatchdog(onMessage, onReconnect) {
  if (watchdogTimer) return;
  watchdogTimer = setInterval(() => {
    if (isLoggedOut || !activeSock || !isConnected) return;

    const ws = activeSock.ws;
    if (ws && (ws.isClosed || ws.isClosing || ws.isOpen === false)) {
      console.warn("⚠️ WhatsApp WebSocket closed silently; reconnecting.");
    } else if (!lastInboundAt || Date.now() - lastInboundAt <= INBOUND_STALE_MS) {
      return;
    } else {
      console.warn("⚠️ WhatsApp inbound events have gone stale; reconnecting session.");
    }

    isConnected = false;
    const staleSock = activeSock;
    activeSock = null;
    cleanupSocket(staleSock);
    scheduleReconnect(onMessage, onReconnect, INITIAL_RETRY_DELAY);
  }, WATCHDOG_INTERVAL_MS);
}

export async function connectToWhatsApp(onMessage, onReconnect, retryDelay = INITIAL_RETRY_DELAY) {
  if (isConnecting) return activeSock;
  isConnecting = true;

  try {
    isLoggedOut = false;
    isConnected = false;
    currentRetryDelay = retryDelay;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (activeSock) {
      const oldSock = activeSock;
      activeSock = null;
      cleanupSocket(oldSock);
    }

    ensureWatchdog(onMessage, onReconnect);
    const { state, saveCreds } = await useMultiFileAuthState("auth");
    const version = await resolveWaVersion();
    const logger = pino({ level: "silent" });
    logger.child = () => logger;
    const sock = makeWASocket({
      auth: state,
      version,
      logger,
      printQRInTerminal: true,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      keepAliveIntervalMs: KEEPALIVE_INTERVAL_MS,
      connectTimeoutMs: CONNECT_TIMEOUT_MS,
      defaultQueryTimeoutMs: 60_000,
      getMessage: async () => ({ conversation: "" }),
      browser: ["Ubuntu", "Chrome", "20.0.04"],
    });
    activeSock = sock;

    sock.ev.on("creds.update", saveCreds);
    sock.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
      if (sock !== activeSock) return;
      if (qr) qrcode.generate(qr, { small: true });
      if (connection) console.log(`[WhatsApp] connection: ${connection}`);

      if (connection === "close") {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reason = lastDisconnect?.error?.message || "Unknown error";
        isConnected = false;
        activeSock = null;
        cleanupSocket(sock);
        console.warn(`⚠️ WhatsApp closed (code ${statusCode ?? "unknown"}): ${reason}`);
        if (statusCode === DisconnectReason.loggedOut) {
          isLoggedOut = true;
          console.error("❌ WhatsApp logged out. Re-pair by deleting the auth folder and restarting.");
        } else {
          scheduleReconnect(onMessage, onReconnect, statusCode === DisconnectReason.restartRequired ? 1_000 : null);
        }
        return;
      }

      if (connection === "open") {
        isConnected = true;
        currentRetryDelay = INITIAL_RETRY_DELAY;
        lastInboundAt = 0;
        console.log("WhatsApp Connected ✔");
        onReconnect?.(sock);
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      console.log(`[WhatsApp] messages.upsert type=${type}; count=${messages?.length || 0}`);
      for (const message of messages || []) {
        try {
          if (!message?.key || message.key.fromMe) continue;
          const jid = message.key.remoteJid;
          if (!jid || jid.endsWith("@g.us") || jid.endsWith("@broadcast") || jid.endsWith("@newsletter") || jid === "status@broadcast") continue;
          if (!jid.endsWith("@s.whatsapp.net") && !jid.endsWith("@lid")) continue;
          const text = extractMessageText(message);
          if (!text) {
            console.log(`[WhatsApp] ignored non-text message from ${jid}`);
            continue;
          }

          lastInboundAt = Date.now();
          const pnJid = jid.endsWith("@s.whatsapp.net") ? jid : message.key.remoteJidAlt || jid;
          console.log(`[WhatsApp] inbound text received from ${pnJid}`);
          await onMessage(sock, jid, pnJid, text, message.pushName || null);
        } catch (error) {
          console.error("⚠️ Failed to process incoming WhatsApp message:", error.message);
        }
      }
    });

    return sock;
  } catch (error) {
    isConnected = false;
    const failedSock = activeSock;
    activeSock = null;
    cleanupSocket(failedSock);
    console.error("❌ Failed to initialize WhatsApp socket:", error.message);
    scheduleReconnect(onMessage, onReconnect);
    return null;
  } finally {
    isConnecting = false;
  }
}
