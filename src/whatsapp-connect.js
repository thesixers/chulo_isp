import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
} from "@whiskeysockets/baileys";

import pino from "pino";
import qrcode from "qrcode-terminal";


export async function connectToWhatsApp(onMessage, onReconnect, retryDelay = 5000) {
  const { state, saveCreds } = await useMultiFileAuthState("auth");
  let version;
  try {
    const latest = await fetchLatestBaileysVersion();
    if (latest.isLatest) {
      version = latest.version;
      console.log(`WhatsApp version (Baileys): ${version.join(".")}`);
    }
  } catch (err) {
    console.warn("⚠️ Baileys version lookup failed:", err.message);
  }
  if (!version) {
    const latest = await fetchLatestWaWebVersion();
    version = latest.version;
    console.log(`WhatsApp Web version: ${version.join(".")} | Latest: ${latest.isLatest}`);
  }

  const sock = makeWASocket({
    version,
    logger: pino({ level: "silent" }),
    auth: state,
    printQRInTerminal: true,
    syncFullHistory: false, // Memory Optimization: Do not download old chats
    shouldSyncHistoryMessage: () => false,
    markOnlineOnConnect: false, // Memory Optimization: Do not aggressively broadcast presence
    generateHighQualityLinkPreview: false,
    keepAliveIntervalMs: 30_000,
    connectTimeoutMs: 60_000,
    defaultQueryTimeoutMs: 60_000,

    getMessage: async () => {
      // Memory Optimization: Prevents Baileys from locally caching messages for replies
      return { conversation: "hello" };
    },
    browser: ["Chrome", "Windows", "10.0"]
  });

  // ─────────────────────────────────────────────────────────
  // ANTI-BAN HUMANIZER: Intercept and delay all outgoing messages
  // ─────────────────────────────────────────────────────────
  const originalSendMessage = sock.sendMessage.bind(sock);

  sock.sendMessage = async (jid, content, options) => {
    // If it's a direct text message, simulate human typing
    if (content && content.text) {
      try {
        // NOTE: presenceSubscribe removed — it generates excessive traffic to WhatsApp servers
        await sock.sendPresenceUpdate("composing", jid);

        // Calculate realistic delay: 500ms base + 30ms per character (capped at 3 seconds)
        const delay = Math.min(3000, 500 + content.text.length * 30);
        await new Promise((resolve) => setTimeout(resolve, delay));

        await sock.sendPresenceUpdate("paused", jid);
      } catch (err) {
        // Ignore presence update errors (e.g. if socket reconnects mid-typing)
        console.warn(
          `⚠️ Typing simulation failed for ${jid}, sending anyway...`
        );
      }
    }
    try {
      if (!sock.user) {
        console.warn(`⚠️ Cannot send message to ${jid}: Socket user is not authenticated yet.`);
        return undefined;
      }
      return await originalSendMessage(jid, content, options);
    } catch (err) {
      console.error(`⚠️ Failed to send message to ${jid}:`, err.message);
      return undefined;
    }
  };

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      qrcode.generate(qr, { small: true });
    }

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const reason = lastDisconnect?.error?.message || "Unknown Error";
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

      // Clean up all listeners on this dead socket to prevent event listener leaks
      sock.ev.removeAllListeners();

      if (shouldReconnect) {
        // Exponential backoff: grows 5s → 10s → 20s → 40s, capped at 5 minutes
        const nextDelay = Math.min(retryDelay * 2, 5 * 60 * 1000);
        console.log(`⚠️ Connection closed (Code: ${statusCode}, Reason: ${reason}). Reconnecting in ${retryDelay / 1000}s...`);
        setTimeout(() => {
          connectToWhatsApp(onMessage, onReconnect, nextDelay);
        }, retryDelay);
      } else {
        console.log("❌ WhatsApp logged out. Please delete 'auth' folder and restart to scan QR.");
      }
    }

    if (connection === "open") {
      console.log("WhatsApp Connected ✔");
      // Notify caller that this socket is live (covers initial connect too)
      if (onReconnect) onReconnect(sock);
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    console.log(`[WhatsApp] messages.upsert type=${type}; count=${messages?.length || 0}`);

    for (const msg of messages || []) {
      try {
        // Ignore messages sent by the bot itself
        if (!msg?.key || msg.key.fromMe) continue;

        const jid = msg.key.remoteJid;
        if (!jid) continue;

        // Reject groups, broadcasts, newsletters, status
        if (
          jid.endsWith("@g.us") ||
          jid.endsWith("@broadcast") ||
          jid.endsWith("@newsletter") ||
          jid === "status@broadcast"
        ) continue;

        // Only accept direct DMs — PN (@s.whatsapp.net) or LID (@lid)
        if (!jid.endsWith("@s.whatsapp.net") && !jid.endsWith("@lid")) continue;

        const content =
          msg.message?.ephemeralMessage?.message ||
          msg.message?.viewOnceMessage?.message ||
          msg.message?.viewOnceMessageV2?.message ||
          msg.message;
        const text =
          content?.conversation ||
          content?.extendedTextMessage?.text ||
          content?.imageMessage?.caption ||
          content?.videoMessage?.caption;

        if (!text) {
          console.log(`[WhatsApp] ignored non-text message from ${jid}`);
          continue;
        }

        const pnJid = jid.endsWith("@s.whatsapp.net")
          ? jid
          : msg.key.remoteJidAlt || jid;

        console.log(`[WhatsApp] inbound text received from ${pnJid}`);
        await onMessage(sock, jid, pnJid, text, msg.pushName || null);
      } catch (err) {
        console.error("⚠️ Failed to process incoming WhatsApp message:", err.message);
      }
    }
  });

  return sock;
}
