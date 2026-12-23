import express from 'express';
import cors from 'cors';
import qrcode from 'qrcode';
import pino from 'pino';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import makeWASocket, {
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion
} from '@whiskeysockets/baileys';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const logger = pino({ level: 'silent' });
const sentMessagesStore = new Map(); // id -> message object for Baileys getMessage retries

const app = express();
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY || 'leadflow_secret_key_2026';
const AUTH_DIR = process.env.AUTH_DIR || path.join(__dirname, 'auth_info');

app.use(cors());
app.use(express.json());

let sock = null;
let currentQR = null;
let connectionState = 'disconnected'; // 'disconnected' | 'connecting' | 'connected'
let connectedUser = null;
let lastDisconnectError = null;
let failedConnectAttempts = 0;
let skipSessionRestore = false;
let isStarting = false;
let reconnectTimer = null;
const pendingLeads = new Map(); // last10Digits or 'lid:<id>' -> leadObj
const lidToPhone = new Map(); // lidId -> digits10
const inboxMessages = []; // recent incoming messages (capped at 200)
const PENDING_FILE = path.join(AUTH_DIR, 'pending_leads.json');

const PENDING_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function isAutoGreeting(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (s.length > 120 && /(thank you for contacting|welcome to|instructions|connect with you|away|business hours)/i.test(s)) {
    return true;
  }
  return /(reply|press)\s*[1-9]/i.test(s);
}

function isPhoneRedirect(text) {
  const cleaned = String(text || '').replace(/[\s\-().]/g, '');
  if (/^(?:\+?91|0)?[1-9]\d{6,11}$/.test(cleaned)) {
    return cleaned;
  }
  return null;
}

function isGatekeeperReply(text) {
  return /(reception|front desk|staff|call on|call this|manager|not available|owner is|wrong number)/i.test(String(text || ''));
}

function savePendingLeadsToDisk() {
  try {
    if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });
    const cutoff = Date.now() - PENDING_TTL_MS;
    const rows = [];
    for (const [k, v] of pendingLeads.entries()) {
      if (k.startsWith('lid:') || !v?.phone) continue;
      const ts = Date.parse(v.lastIncomingAt || v.followupSentAt || v.bumpSentAt || v.createdAt || '') || Date.now();
      if (ts >= cutoff) rows.push(v);
    }
    fs.writeFileSync(PENDING_FILE, JSON.stringify(rows.slice(-500)), 'utf8');
  } catch (e) {}
}

function loadPendingLeadsFromDisk() {
  try {
    if (!fs.existsSync(PENDING_FILE)) return;
    const rows = JSON.parse(fs.readFileSync(PENDING_FILE, 'utf8'));
    if (!Array.isArray(rows)) return;
    const cutoff = Date.now() - PENDING_TTL_MS;
    let restored = 0;
    for (const lead of rows) {
      if (!lead?.phone) continue;
      const ts = Date.parse(lead.lastIncomingAt || lead.followupSentAt || lead.bumpSentAt || lead.createdAt || '') || Date.now();
      if (ts < cutoff) continue;
      pendingLeads.set(lead.phone, lead);
      if (lead.lid) {
        pendingLeads.set(`lid:${lead.lid}`, lead);
        lidToPhone.set(lead.lid, lead.phone);
      }
      restored++;
    }
    if (restored > 0) {
      console.log(`[WhatsApp Gateway] Restored ${restored} lead(s) from disk.`);
    }
  } catch (e) {}
}

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Timeout (${ms}ms): ${label}`)), ms);
    promise.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); }
    );
  });
}

function scheduleReconnect(delayMs = 3000) {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startWhatsApp();
  }, delayMs);
}

function isAuthorized(req) {
  const authHeader = req.headers['x-api-key'] || req.headers['authorization'];
  const providedKey = authHeader ? authHeader.replace(/^Bearer\s+/i, '').trim() : req.query.api_key;
  return providedKey === API_KEY;
}

/**
 * Registers a lead in pendingLeads under both its 10-digit phone and its WhatsApp @lid ID
 * (resolved via Baileys 6.7's USync onWhatsApp LID protocol).
 */
async function registerPendingLead(rawDigits, meta = {}) {
  const digits = String(rawDigits || '').replace(/\D/g, '');
  const digits10 = digits.slice(-10);
  if (!digits10 || !meta.followupText) return null;

  const fullDigits = digits.length >= 11 ? digits : `91${digits10}`;
  const leadObj = {
    phone: digits10,
    businessName: meta.businessName || '',
    followupText: meta.followupText,
    receptionFollowUp: meta.receptionFollowUp || '',
    pitchType: meta.pitchType || 'website',
    sheetName: meta.sheetName || '',
    rowId: meta.rowId || null,
    state: 'awaiting_reply',
    lid: null,
    createdAt: new Date().toISOString(),
    followupSentAt: null,
    lastIncomingAt: null,
    lastIncomingText: null,
    postPitchReplyCount: 0,
    bumpSentAt: null,
    redirectTo: null,
    replyTag: null
  };
  pendingLeads.set(digits10, leadObj);

  if (sock && connectionState === 'connected') {
    try {
      let lidRaw = null;
      if (sock?.signalRepository?.lidMapping?.getLIDForPN) {
        lidRaw = await sock.signalRepository.lidMapping.getLIDForPN(`${fullDigits}@s.whatsapp.net`).catch(() => null);
      }
      if (!lidRaw) {
        const check = await sock.onWhatsApp(fullDigits);
        lidRaw = check?.[0]?.lid;
      }
      if (lidRaw) {
        const lidId = String(lidRaw).split('@')[0].split(':')[0];
        if (lidId) {
          leadObj.lid = lidId;
          pendingLeads.set(`lid:${lidId}`, leadObj);
          lidToPhone.set(lidId, digits10);
        }
      }
    } catch (e) {
      console.warn(`[WhatsApp Gateway] LID lookup warning for ${digits10}: ${e.message}`);
    }
  }

  if (pendingLeads.size > 1000) {
    const oldest = pendingLeads.keys().next().value;
    pendingLeads.delete(oldest);
  }
  if (lidToPhone.size > 2000) {
    const oldestLid = lidToPhone.keys().next().value;
    lidToPhone.delete(oldestLid);
  }
  savePendingLeadsToDisk();

  console.log(`[WhatsApp Gateway] Registered 2-step followup for ${digits10}${leadObj.lid ? ` (lid:${leadObj.lid})` : ''} ("${leadObj.businessName}")`);
  return leadObj;
}

process.on('uncaughtException', (err) => {
  console.error('[WhatsApp Gateway] Uncaught exception (recovered):', err.message);
});
process.on('unhandledRejection', (reason) => {
  console.error('[WhatsApp Gateway] Unhandled rejection (recovered):', reason?.message || reason);
});

async function startWhatsApp() {
  if (isStarting) return;
  isStarting = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  try {
    if (!fs.existsSync(AUTH_DIR)) {
      fs.mkdirSync(AUTH_DIR, { recursive: true });
    }
    loadPendingLeadsFromDisk();

    // Restore credentials from Render Secret File (preferred, avoids env arg limit) or SESSION_DATA env var
    const credsPath = path.join(AUTH_DIR, 'creds.json');
    let rawSessionData = '';
    let sessionSource = '';
    for (const secretPath of ['/etc/secrets/session_data.txt', '/etc/secrets/SESSION_DATA']) {
      if (fs.existsSync(secretPath)) {
        const content = fs.readFileSync(secretPath, 'utf8').trim();
        if (content) {
          rawSessionData = content;
          sessionSource = secretPath;
          break;
        }
      }
    }
    if (!rawSessionData && process.env.SESSION_DATA) {
      rawSessionData = process.env.SESSION_DATA.trim();
      sessionSource = 'SESSION_DATA env var';
    }
    if (!skipSessionRestore && !fs.existsSync(credsPath) && rawSessionData) {
      try {
        console.log(`[WhatsApp Gateway] Restoring credentials from ${sessionSource}...`);
        const decoded = Buffer.from(rawSessionData, 'base64').toString('utf8');
        const parsed = JSON.parse(decoded);
        if (parsed && parsed.files && typeof parsed.files === 'object') {
          for (const [fname, b64] of Object.entries(parsed.files)) {
            if (fname.includes('/') || fname.includes('..')) continue;
            fs.writeFileSync(path.join(AUTH_DIR, fname), Buffer.from(b64, 'base64'));
          }
          console.log(`[WhatsApp Gateway] Restored ${Object.keys(parsed.files).length} auth files from ${sessionSource}!`);
        } else {
          fs.writeFileSync(credsPath, decoded, 'utf8');
          console.log(`[WhatsApp Gateway] Credentials successfully restored from ${sessionSource}!`);
        }
      } catch (e) {
        console.error(`[WhatsApp Gateway] Failed to restore session from ${sessionSource}:`, e.message);
      }
    }

    if (sock) {
      try {
        sock.ev.removeAllListeners();
        sock.end?.(undefined);
      } catch (e) {}
      sock = null;
    }

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    let version;
    try {
      const waWeb = await withTimeout(fetchLatestWaWebVersion(), 10000, 'fetchLatestWaWebVersion');
      if (waWeb?.version && waWeb.isLatest) {
        version = waWeb.version;
      }
    } catch (e) {}
    if (!version) {
      try {
        const latest = await withTimeout(fetchLatestBaileysVersion(), 10000, 'fetchLatestBaileysVersion');
        if (latest?.version) version = latest.version;
      } catch (e) {}
    }

    console.log(`[WhatsApp Gateway] Starting Baileys WA Web version ${version ? version.join('.') : 'default'}...`);
    connectionState = 'connecting';

    sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger)
      },
      printQRInTerminal: false,
      logger,
      browser: Browsers.ubuntu('Chrome'),
      defaultQueryTimeoutMs: 60000,
      getMessage: async (key) => sentMessagesStore.get(key?.id) || undefined
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('chats.phoneNumberShare', ({ lid, jid }) => {
      const lidId = String(lid || '').split('@')[0].split(':')[0];
      const digits10 = String(jid || '').split('@')[0].replace(/\D/g, '').slice(-10);
      if (lidId && digits10) {
        lidToPhone.set(lidId, digits10);
        const existing = pendingLeads.get(digits10);
        if (existing) {
          existing.lid = lidId;
          pendingLeads.set(`lid:${lidId}`, existing);
          savePendingLeadsToDisk();
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify' || !Array.isArray(messages)) return;
      for (const msg of messages) {
        try {
          if (!msg.message || msg.key.fromMe) continue;
          const rawJid = msg.key.remoteJid || '';
          if (!rawJid || rawJid.endsWith('@g.us') || rawJid === 'status@broadcast') continue;

          let phoneJid = rawJid.endsWith('@s.whatsapp.net')
            ? rawJid
            : (msg.key.remoteJidAlt && msg.key.remoteJidAlt.endsWith('@s.whatsapp.net') ? msg.key.remoteJidAlt : '');

          const text = (
            msg.message?.conversation ||
            msg.message?.extendedTextMessage?.text ||
            msg.message?.imageMessage?.caption ||
            msg.message?.buttonsResponseMessage?.selectedDisplayText ||
            ''
          ).trim();
          if (!text) continue;

          const rawLidId = rawJid.endsWith('@lid') ? rawJid.split('@')[0].split(':')[0] : '';
          if (!phoneJid && rawLidId && sock?.signalRepository?.lidMapping?.getPNForLID) {
            try {
              const pn = await sock.signalRepository.lidMapping.getPNForLID(rawJid);
              if (pn) phoneJid = pn;
            } catch (e) {}
          }
          if (!phoneJid && rawLidId && lidToPhone.has(rawLidId)) {
            phoneJid = `91${lidToPhone.get(rawLidId)}@s.whatsapp.net`;
          }

          const senderStr = (phoneJid || rawJid).split('@')[0].split(':')[0];
          const digits10 = phoneJid ? senderStr.replace(/\D/g, '').slice(-10) : '';
          let lead = (digits10 ? pendingLeads.get(digits10) : null) || (rawLidId ? pendingLeads.get(`lid:${rawLidId}`) : null);

          // Last-resort fallback: match pushName against known leads if LID wasn't cached
          if (!lead && msg.pushName) {
            const pNorm = msg.pushName.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
            for (const candidate of pendingLeads.values()) {
              if (!candidate?.businessName) continue;
              const bClean = candidate.businessName.split(/[-|,]/)[0].toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
              if (bClean.length >= 4 && (pNorm.includes(bClean) || bClean.includes(pNorm))) {
                lead = candidate;
                if (rawLidId) pendingLeads.set(`lid:${rawLidId}`, candidate);
                break;
              }
            }
          }

          const nowIso = new Date().toISOString();
          const entry = {
            from: senderStr,
            rawJid,
            businessName: lead?.businessName || null,
            text,
            timestamp: nowIso,
            pushName: msg.pushName || ''
          };
          inboxMessages.unshift(entry);
          if (inboxMessages.length > 200) inboxMessages.pop();
          console.log(`[WhatsApp Gateway] 📩 Reply from +${entry.from} (${rawJid}, matched=${lead?.businessName || 'none'}): "${text.slice(0, 80)}"`);

          if (lead) {
            lead.lastIncomingAt = nowIso;
            lead.lastIncomingText = text.slice(0, 300);

            if (lead.state === 'followup_sent' || lead.state === 'bump_sent' || lead.state === 'replied') {
              lead.postPitchReplyCount = (lead.postPitchReplyCount || 0) + 1;
              lead.state = 'replied';
              savePendingLeadsToDisk();
            } else if (lead.state === 'awaiting_reply' || lead.state === 'bot_greeting_seen') {
              const redirectNum = isPhoneRedirect(text);
              if (redirectNum) {
                lead.state = 'redirect_number';
                lead.redirectTo = redirectNum;
                savePendingLeadsToDisk();
                console.log(`[WhatsApp Gateway] 🚫 Holding followup for "${lead.businessName}" (landline/number redirect: ${redirectNum})`);
              } else if (isAutoGreeting(text)) {
                lead.state = 'bot_greeting_seen';
                savePendingLeadsToDisk();
                console.log(`[WhatsApp Gateway] 🤖 Holding followup for "${lead.businessName}" (auto-greeting detected)`);
              } else if (lead.followupText) {
                const isGatekeeper = isGatekeeperReply(text);
                const textToSend = (isGatekeeper && lead.receptionFollowUp) ? lead.receptionFollowUp : lead.followupText;
                if (isGatekeeper) lead.replyTag = 'gatekeeper';
                const prevState = lead.state;
                lead.state = 'followup_queued';
                savePendingLeadsToDisk();
                const replyTarget = phoneJid || rawJid;
                const delayMs = (Math.floor(Math.random() * 10) + 12) * 1000;
                console.log(`[WhatsApp Gateway] ⏳ Queueing 2-step followup${isGatekeeper ? ' [gatekeeper]' : ''} to "${lead.businessName}" in ${delayMs / 1000}s...`);
                setTimeout(async () => {
                  try {
                    if (connectionState === 'connected' && sock) {
                      await withTimeout(sock.sendMessage(replyTarget, { text: textToSend }), 25000, 'followup sendMessage');
                      lead.state = 'followup_sent';
                      lead.followupSentAt = new Date().toISOString();
                      savePendingLeadsToDisk();
                      console.log(`[WhatsApp Gateway] ✅ Sent 2-step followup to "${lead.businessName}" (${replyTarget})`);
                    } else {
                      lead.state = prevState;
                      savePendingLeadsToDisk();
                    }
                  } catch (sendErr) {
                    lead.state = prevState;
                    savePendingLeadsToDisk();
                    console.error('[WhatsApp Gateway] Followup send error:', sendErr.message);
                  }
                }, delayMs);
              }
            } else {
              savePendingLeadsToDisk();
            }
          }
        } catch (err) {
          console.error('[WhatsApp Gateway] Incoming message handler error:', err.message);
        }
      }
    });

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          currentQR = await qrcode.toDataURL(qr, { margin: 2, scale: 7 });
          failedConnectAttempts = 0; // Socket is healthy and awaiting QR scan
          console.log('[WhatsApp Gateway] New QR code generated. Visit / to scan.');
        } catch (e) {
          console.error('[WhatsApp Gateway] QR generation error:', e.message);
        }
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const errMessage = lastDisconnect?.error?.message || 'unknown error';
        connectionState = 'disconnected';
        lastDisconnectError = `${statusCode || 'unknown'}: ${errMessage}`;

        const isRestartRequired = statusCode === DisconnectReason.restartRequired || statusCode === 515;
        const isConflict = statusCode === DisconnectReason.connectionReplaced || statusCode === 440;
        const isPermanentAuthError =
          statusCode === DisconnectReason.loggedOut ||
          statusCode === DisconnectReason.badSession ||
          statusCode === 405;

        if (!isRestartRequired && !isConflict) {
          failedConnectAttempts++;
        }

        if (isPermanentAuthError || failedConnectAttempts >= 5) {
          console.log(`[WhatsApp Gateway] Clearing stale auth_info (${lastDisconnectError}, attempts=${failedConnectAttempts}) for fresh QR...`);
          fs.rmSync(AUTH_DIR, { recursive: true, force: true });
          skipSessionRestore = true;
          failedConnectAttempts = 0;
        }

        const retryDelay = isRestartRequired ? 1000 : (isConflict ? 15000 : Math.min(3000 * Math.max(1, failedConnectAttempts), 15000));
        console.log(`[WhatsApp Gateway] Connection closed (${lastDisconnectError}). Reconnecting in ${retryDelay / 1000}s...`);
        scheduleReconnect(retryDelay);
      } else if (connection === 'open') {
        connectionState = 'connected';
        currentQR = null;
        lastDisconnectError = null;
        failedConnectAttempts = 0;
        connectedUser = sock.user?.id ? sock.user.id.split(':')[0] : 'Linked Device';
        console.log(`[WhatsApp Gateway] 🟢 Successfully connected as: +${connectedUser}`);
      }
    });

  } catch (err) {
    console.error('[WhatsApp Gateway] Initialization error:', err.message);
    connectionState = 'disconnected';
    scheduleReconnect(5000);
  } finally {
    isStarting = false;
  }
}

// ─────────────── HTTP ROUTES ───────────────

// 1. Health check for Render / Koyeb
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    connection: connectionState,
    connectedUser: connectedUser ? `+${connectedUser}` : null
  });
});

// 2. Status API
app.get('/status', (req, res) => {
  res.json({
    connected: connectionState === 'connected',
    state: connectionState,
    phone: connectedUser ? `+${connectedUser}` : null,
    baileys: '7.0.0-rc14',
    lastError: lastDisconnectError
  });
});

// 2.5 Export Full Auth Session Data for permanent Render Environment Variables (protected by API_KEY)
app.get('/session', (req, res) => {
  if (!isAuthorized(req)) {
    return res.status(401).json({ success: false, error: 'Unauthorized: Invalid API key' });
  }
  const credsPath = path.join(AUTH_DIR, 'creds.json');
  if (fs.existsSync(credsPath)) {
    const files = {};
    for (const f of fs.readdirSync(AUTH_DIR)) {
      if (f.endsWith('.json') && f !== 'pending_leads.json') {
        files[f] = fs.readFileSync(path.join(AUTH_DIR, f)).toString('base64');
      }
    }
    const b64 = Buffer.from(JSON.stringify({ files }), 'utf8').toString('base64');
    res.json({
      success: true,
      fileCount: Object.keys(files).length,
      instructions: 'Save this base64 string as a Render Secret File named session_data.txt (NOT an Environment Variable, to avoid buildctl argument list too long).',
      session_data: b64
    });
  } else {
    res.status(404).json({ success: false, error: 'No active credentials found. Connect via QR code first.' });
  }
});

// 2.6 Force-clear stale auth and regenerate QR (protected by API_KEY)
app.post('/reset', (req, res) => {
  if (!isAuthorized(req)) return res.status(401).json({ success: false, error: 'Unauthorized' });
  try {
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  } catch (e) {}
  skipSessionRestore = true;
  failedConnectAttempts = 0;
  currentQR = null;
  connectionState = 'disconnected';
  lastDisconnectError = null;
  scheduleReconnect(500);
  res.json({ success: true, message: 'Auth cleared and reconnecting for fresh QR' });
});

// 2.6 Register a lead for automatic 2-step followup when they reply
app.post('/register-lead', async (req, res) => {
  if (!isAuthorized(req)) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const { phone, businessName, followupText, sheetName, rowId } = req.body || {};
  const lead = await registerPendingLead(phone, { businessName, followupText, sheetName, rowId });
  if (!lead) {
    return res.status(400).json({ success: false, error: 'Missing phone or followupText' });
  }
  res.json({ success: true, registered: lead.phone, lid: lead.lid });
});

// 2.6b Mark a lead as Day-2 bumped (protected by API_KEY)
app.post('/mark-bumped', (req, res) => {
  if (!isAuthorized(req)) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const { phone, bumpSentAt } = req.body || {};
  const digits10 = String(phone || '').replace(/\D/g, '').slice(-10);
  if (!digits10) return res.status(400).json({ success: false, error: 'Missing phone' });
  const lead = pendingLeads.get(digits10);
  if (!lead) return res.status(404).json({ success: false, error: 'Lead not found' });
  lead.state = 'bump_sent';
  lead.bumpSentAt = bumpSentAt || new Date().toISOString();
  savePendingLeadsToDisk();
  res.json({ success: true, phone: digits10, bumpSentAt: lead.bumpSentAt });
});

// 2.7 Read incoming replies and registered followups
app.get('/messages', (req, res) => {
  if (!isAuthorized(req)) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const registeredLeads = [];
  for (const [key, val] of pendingLeads.entries()) {
    if (!key.startsWith('lid:')) {
      registeredLeads.push({
        phone: key,
        lid: val.lid,
        businessName: val.businessName,
        state: val.state,
        sheetName: val.sheetName || '',
        rowId: val.rowId || null,
        pitchType: val.pitchType || 'website',
        createdAt: val.createdAt || null,
        followupSentAt: val.followupSentAt || null,
        lastIncomingAt: val.lastIncomingAt || null,
        lastIncomingText: val.lastIncomingText || null,
        postPitchReplyCount: val.postPitchReplyCount || 0,
        bumpSentAt: val.bumpSentAt || null,
        redirectTo: val.redirectTo || null,
        replyTag: val.replyTag || null
      });
    }
  }
  res.json({
    success: true,
    pendingLeads: registeredLeads.length,
    registeredLeads,
    messages: inboxMessages
  });
});

// 3. Web UI for one-click QR scanning
app.get('/', (req, res) => {
  if (connectionState === 'connected') {
    res.send(`
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>LeadFirst WhatsApp Gateway - Connected</title>
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0b0c10; color: #fff; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
          .card { background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.1); border-radius: 16px; padding: 40px; text-align: center; max-width: 420px; box-shadow: 0 20px 40px rgba(0,0,0,0.5); }
          .badge { display: inline-flex; align-items: center; gap: 8px; background: rgba(34, 197, 94, 0.15); border: 1px solid #22c55e; color: #4ade80; padding: 6px 14px; border-radius: 9999px; font-weight: 600; font-size: 14px; margin-bottom: 20px; }
          h1 { margin: 0 0 10px; font-size: 24px; }
          p { color: #94a3b8; font-size: 15px; line-height: 1.6; }
          .phone { font-size: 20px; font-weight: bold; color: #f59e0b; margin: 15px 0; }
        </style>
      </head>
      <body>
        <div class="card">
          <div class="badge">● Online & Ready</div>
          <h1>LeadFirst Gateway Connected</h1>
          <p>Your WhatsApp Business account is actively linked to the cloud gateway.</p>
          <div class="phone">+${connectedUser}</div>
          <p style="font-size: 13px; color: #64748b;">Autonomous outreach requests from your LeadFlow Worker will dispatch directly from this number.</p>
        </div>
      </body>
      </html>
    `);
    return;
  }

  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>LeadFirst WhatsApp Gateway - Scan QR</title>
      <meta http-equiv="refresh" content="5">
      <style>
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0b0c10; color: #fff; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
        .card { background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.1); border-radius: 16px; padding: 36px; text-align: center; max-width: 420px; box-shadow: 0 20px 40px rgba(0,0,0,0.5); }
        .qr-box { background: #fff; padding: 16px; border-radius: 12px; display: inline-block; margin: 20px 0; }
        .qr-box img { display: block; max-width: 260px; height: auto; }
        h1 { margin: 0 0 10px; font-size: 22px; }
        p { color: #94a3b8; font-size: 14px; line-height: 1.5; margin: 0; }
        .steps { text-align: left; background: rgba(255,255,255,0.03); border-radius: 8px; padding: 14px; margin-top: 20px; font-size: 13px; color: #cbd5e1; }
        .steps ol { margin: 0; padding-left: 20px; }
        .steps li { margin: 4px 0; }
        .spinner { display: inline-block; width: 40px; height: 40px; border: 3px solid rgba(255,255,255,0.1); border-radius: 50%; border-top-color: #f59e0b; animation: spin 1s linear infinite; margin: 30px 0; }
        @keyframes spin { to { transform: rotate(360deg); } }
      </style>
    </head>
    <body>
      <div class="card">
        <h1>Connect WhatsApp Business</h1>
        <p>Scan this QR code with your phone to link your business number for automated outreach.</p>
        
        ${currentQR 
          ? `<div class="qr-box"><img src="${currentQR}" alt="WhatsApp QR Code" /></div>` 
          : `<div class="spinner"></div><p style="color:#f59e0b;">Generating fresh QR code...</p>`
        }
        
        <div class="steps">
          <ol>
            <li>Open <strong>WhatsApp Business</strong> on your phone</li>
            <li>Tap <strong>Settings</strong> (or ⋮ on Android) → <strong>Linked Devices</strong></li>
            <li>Tap <strong>Link a Device</strong> and point your camera at this QR code</li>
          </ol>
        </div>
        <p style="font-size: 12px; color: #64748b; margin-top: 14px;">This page refreshes automatically every 5 seconds.</p>
      </div>
    </body>
    </html>
  `);
});

// 4. Send Message Endpoint (Called by GitHub Actions / Leadflow Worker)
app.post('/send', async (req, res) => {
  if (!isAuthorized(req)) {
    return res.status(401).json({ success: false, error: 'Unauthorized: Invalid API key' });
  }

  if (connectionState !== 'connected' || !sock) {
    let waited = 0;
    while (connectionState !== 'connected' && waited < 10000) {
      await new Promise(r => setTimeout(r, 500));
      waited += 500;
    }
    if (connectionState !== 'connected' || !sock) {
      return res.status(503).json({ success: false, error: 'WhatsApp is not connected. Visit / to scan QR code.' });
    }
  }

  const { to, message, followUp, leadMeta } = req.body;
  if (!to || !message) {
    return res.status(400).json({ success: false, error: 'Missing required fields: "to" and "message"' });
  }

  const digits = to.toString().replace(/\D/g, '');
  if (digits.length < 10) {
    return res.status(400).json({ success: false, error: 'Invalid recipient phone number' });
  }

  const jid = `${digits}@s.whatsapp.net`;

  try {
    // Pre-verify number exists on WhatsApp and get exact JID/LID before sending
    let targetJid = jid;
    let resolvedLid = null;
    try {
      const waCheck = await withTimeout(sock.onWhatsApp(digits), 15000, 'onWhatsApp');
      if (Array.isArray(waCheck) && waCheck.length === 0) {
        return res.status(400).json({ success: false, skipped: true, error: 'Number is not registered on WhatsApp' });
      }
      if (waCheck?.[0]) {
        if (waCheck[0].exists === false) {
          return res.status(400).json({ success: false, skipped: true, error: 'Number is not registered on WhatsApp' });
        }
        if (waCheck[0].jid) targetJid = waCheck[0].jid;
        if (waCheck[0].lid) resolvedLid = waCheck[0].lid;
      }
    } catch (checkErr) {
      console.warn(`[WhatsApp Gateway] Pre-check warning for ${digits}: ${checkErr.message}`);
    }

    let result;
    try {
      result = await withTimeout(sock.sendMessage(targetJid, { text: message }), 25000, 'sendMessage');
    } catch (primaryErr) {
      if (String(primaryErr?.message || '').includes('bad-request') && resolvedLid) {
        console.log(`[WhatsApp Gateway] Primary send hit bad-request; retrying via LID ${resolvedLid}...`);
        result = await withTimeout(sock.sendMessage(resolvedLid, { text: message }), 25000, 'sendMessage LID');
      } else {
        throw primaryErr;
      }
    }

    if (result?.key?.id && result?.message) {
      sentMessagesStore.set(result.key.id, result.message);
      if (sentMessagesStore.size > 500) {
        const firstKey = sentMessagesStore.keys().next().value;
        sentMessagesStore.delete(firstKey);
      }
    }

    if (followUp) {
      await registerPendingLead(digits, {
        businessName: leadMeta?.businessName,
        followupText: followUp,
        receptionFollowUp: leadMeta?.receptionFollowUp,
        pitchType: leadMeta?.pitchType,
        sheetName: leadMeta?.sheetName,
        rowId: leadMeta?.rowId
      });
    }
    console.log(`[WhatsApp Gateway] Sent message to ${digits} (ID: ${result?.key?.id})${followUp ? ' [follow-up armed]' : ''}`);
    return res.json({
      success: true,
      messageId: result?.key?.id,
      to: digits
    });
  } catch (err) {
    console.error(`[WhatsApp Gateway] Send failed to ${digits}:`, err.message, err.data || '');
    return res.status(500).json({
      success: false,
      error: err.message,
      details: err.data || err.output?.payload || null
    });
  }
});

startWhatsApp();

app.listen(PORT, () => {
  console.log(`[WhatsApp Gateway] Server running on port ${PORT}`);
});
