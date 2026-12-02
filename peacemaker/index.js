const {
  default: peaceConnect,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidDecode,
  getContentType,
  jidNormalizedUser
} = require("wolfsocket");

const pino = require("pino");
const { Boom } = require("@hapi/boom");
const fs = require("fs");
const path = require('path');
const express = require("express");
const chalk = require("chalk");
const qrcode = require("qrcode-terminal");
const app = express();

// FIX 1: Heroku Port Binding (Mandatory for H10 Fix)
const port = process.env.PORT || 5000;

const authenticationn = require('./auth');
const { dev: _ownerDev, owner: _ownerList } = require('../set.js');
const { initializeDatabase } = require('../Database/config');
const fetchSettings = require('../Database/fetchSettings');
const { smsg } = require('../lib/peacefunc');
const makeInMemoryStore = require('../store/store.js'); 
const store = makeInMemoryStore({ logger: pino({ level: 'silent' }) });

// Reconnect stability — exponential backoff, resets on clean open
let _reconnectDelay = 3000;

// Process-level guard: ensures startup notification fires AT MOST once per process
let _startupNotified = false;

// FIX 2: Define as Map so .set() works (Fixes line 233 TypeError)
const processedEdits = new Map();

authenticationn();

async function startPeace() {
  try {
  // Prevent MaxListeners warning from hot-reload accumulation
  process.setMaxListeners(0);

  const { state, saveCreds } = await useMultiFileAuthState("session");
  const _me = state?.creds?.me;
  console.log(`[START] auth loaded me=${_me?.id || 'none'} registered=${Boolean(state?.creds?.registered)}`);
  console.log('[START] fetching WA version…');
  let version;
  try {
    const _versionTimeout = new Promise((_, reject) => setTimeout(() => reject(new Error('version fetch timed out after 10s')), 10000));
    ({ version } = await Promise.race([fetchLatestBaileysVersion(), _versionTimeout]));
    console.log(`[START] version=${Array.isArray(version) ? version.join('.') : version}`);
  } catch (_verErr) {
    version = [2, 3000, 1054660005];
    console.log(`[START] version fetch failed (${_verErr.message}), using fallback ${version.join('.')}`);
  }

  const client = peaceConnect({
    version,
    logger: pino({ level: "info" }),
    browser: ["KING-M", "Safari", "5.1.7"],
    auth: state,
    syncFullHistory: true,
  });
  console.log('[START] socket created');

  client.decodeJid = (jid) => {
    if (!jid) return jid;
    if (/:\d+@/gi.test(jid)) {
      let decode = jidDecode(jid) || {};
      return (decode.user && decode.server && decode.user + "@" + decode.server) || jid;
    }
    return jid;
  };

  store.bind(client.ev);
  
  client.ev.on("messages.upsert", async (chatUpdate) => {
    try {
      let mek = chatUpdate.messages[0];
      if (!mek.message) return;
      
      // FIX 3: Define 'ms' (Fixes ReferenceError: ms is not defined)
      const ms = mek; 
      const clienttech = jidNormalizedUser(client.user.id);
      const settings = await fetchSettings();

      // ========== AUTO VIEW & LIKE STATUS (PROTECTED) ==========
      if (mek.key.remoteJid === "status@broadcast") {
          if (settings.autoview === "on") {
              const participantToUse = mek.key.participantPn || mek.key.participant;
              await client.readMessages([{
                  remoteJid: mek.key.remoteJid,
                  id: mek.key.id,
                  fromMe: mek.key.fromMe,
                  participant: participantToUse || undefined
              }]).catch(() => {});
              console.log(chalk.cyan(`👁️ Status Viewed`));
          }
          if (settings.autolike === "on" && !mek.key.fromMe) {
              const participantToUse = mek.key.participantPn || mek.key.participant;
              if (participantToUse) {
                // Use custom emojis from setreact if user set them, else default safe list
                const defaultEmojis = ['🗿', '✨', '✅', '🔥', '❤️'];
                let emojis = defaultEmojis;
                const custom = settings.autolike_emojis;
                if (custom && custom !== 'default' && typeof custom === 'string' && custom.trim()) {
                    // Support comma-separated or raw concatenated emojis
                    const split = custom.includes(',')
                      ? custom.split(',').map(s => s.trim()).filter(Boolean)
                      : Array.from(custom.trim()); // graphemes (single emojis)
                    if (split.length > 0) emojis = split;
                }
                await client.sendMessage(mek.key.remoteJid, { 
                    react: { key: mek.key, text: emojis[Math.floor(Math.random()*emojis.length)] } 
                }, { statusJidList: [participantToUse, clienttech] }).catch(() => {});
              }
          }
          return;
      }

      // ========== COMMAND & ANTIDELETE BRIDGE ==========
      let m = smsg(client, mek, store);
      // Ensure this requirement points to your fixed peace.js
      require("./peace")(client, m, chatUpdate, store);
      
    } catch (err) {
      console.log(chalk.red('[MSG ERROR]'), err.message, err.stack?.split('\n')[1]?.trim() || '');
    }
  });

  // ========== ANTICALL (MAINTAINED) ==========
  client.ev.on('call', async (callData) => {
    try {
      const { anticall } = await fetchSettings();
      if (anticall === 'on') {
        const { id, from } = callData[0];
        await client.rejectCall(id, from);
        await client.sendMessage(from, { text: "🚫 Anticall is active. Please use text." });
      }
    } catch (e) {}
  });

  client.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) qrcode.generate(qr, { small: true });
    
    if (connection === "close") {
      const reason = new Boom(lastDisconnect?.error)?.output.statusCode;
      const _connMsg = String(lastDisconnect?.error?.message || lastDisconnect?.error || '').slice(0, 200);
      console.log(`[CONN] closed reason=${reason} msg=${_connMsg}`);
      if (reason === DisconnectReason.loggedOut) {
        console.log(chalk.red("⛔ KING-M LOGGED OUT — please update SESSION"));
      } else {
        // Exponential backoff: 3s → 6s → 12s → … capped at 60s
        setTimeout(startPeace, _reconnectDelay);
        _reconnectDelay = Math.min(_reconnectDelay * 2, 60000);
      }
    } else if (connection === "open") {
      _reconnectDelay = 3000; // reset backoff on clean connect
      await initializeDatabase();
      const { mode, prefix } = await fetchSettings();
      const num = client.user?.id?.split(':')[0] || 'unknown';
      const name = client.user?.name || 'KING-M';
      console.log('');
      console.log(chalk.bold.green('╔══════════════════════════════╗'));
      console.log(chalk.bold.green('║') + chalk.bold.white('       KING-M BOT ACTIVE       ') + chalk.bold.green('║'));
      console.log(chalk.bold.green('╚══════════════════════════════╝'));
      console.log(chalk.cyan(`  📱 Number  : +${num}`));
      console.log(chalk.cyan(`  👤 Name    : ${name}`));
      console.log(chalk.cyan(`  🎯 Mode    : ${mode}`));
      console.log(chalk.cyan(`  ⚡ Prefix  : ${prefix}`));
      console.log(chalk.cyan(`  🕐 Time    : ${new Date().toLocaleString()}`));
      console.log(chalk.bold.green('══════════════════════════════════'));
      console.log('');

      // Notify owner that bot is online — DOUBLE GUARD to prevent any spam:
      //   1. Process-level boolean: blocks repeats from "open" firing multiple times in same process
      //   2. File-based flag (60-min cooldown): blocks repeats across rapid restarts
      try {
        if (!_startupNotified) {
          const notifyFlag = path.join(__dirname, '../session/.startup_notified');
          const NOTIFY_COOLDOWN_MS = 60 * 60 * 1000; // 60 minutes
          let shouldNotify = true;
          if (fs.existsSync(notifyFlag)) {
            const last = parseInt(fs.readFileSync(notifyFlag, 'utf8').trim(), 10);
            if (!isNaN(last) && (Date.now() - last) < NOTIFY_COOLDOWN_MS) {
              shouldNotify = false;
            }
          }
          // Mark process-level guard FIRST (so even if write fails, no repeats this run)
          _startupNotified = true;
          if (shouldNotify) {
            // Write file flag IMMEDIATELY (before async send) so cooldown is in place
            try {
              if (!fs.existsSync(path.dirname(notifyFlag))) {
                fs.mkdirSync(path.dirname(notifyFlag), { recursive: true });
              }
              fs.writeFileSync(notifyFlag, String(Date.now()));
            } catch (e) {
              console.log(chalk.yellow('[STARTUP] Could not write notify flag:'), e.message);
            }
            client.sendMessage(client.user.id, {
              text: `🟢 *KING-M ONLINE*\n📱 +${num}\n🎯 Mode: ${mode}\n⚡ Prefix: ${prefix || '(prefixless)'}`
            }).catch(() => {});
            // Also DM the full terminal starting message to the owner(s),
            // not just the bot's own number (self-chat). Same guard above
            // applies, so this fires at most once per process / 60 min.
            const _startupText = `🟢 *KING-M BOT ACTIVE*\n📱 Number: +${num}\n👤 Name: ${name}\n🎯 Mode: ${mode}\n⚡ Prefix: ${prefix || '(prefixless)'}\n🕐 Time: ${new Date().toLocaleString()}`;
            const _ownerNumbers = (Array.isArray(_ownerList) && _ownerList.length ? _ownerList : String(_ownerDev || process.env.DEV || '').split(','));
            for (const _rawOwner of _ownerNumbers) {
              const _digits = String(_rawOwner || '').replace(/\D/g, '');
              if (!_digits || _digits === String(num).replace(/\D/g, '')) continue;
              const _ownerJid = `${_digits}@s.whatsapp.net`;
              client.sendMessage(_ownerJid, { text: _startupText })
                .then(() => console.log('[START] startup DM sent to owner'))
                .catch(() => console.log('[START] startup DM failed'));
            }
          }
        }
      } catch (_) {}

      // AUTOFOLLOW & AUTOJOIN
      setTimeout(async () => {
        try {
          await client.newsletterFollow('120363425782251560@newsletter');
          await client.groupAcceptInvite('CjBNEKIJq6VE2vrJLDSQ2Z');
        } catch (e) {}
      }, 5000);

    }
  });

  client.ev.on("creds.update", saveCreds);
  } catch (_startErr) {
    const _code = _startErr?.output?.statusCode || _startErr?.statusCode || '';
    console.log(`[START-FAIL] ${_startErr?.message || _startErr}${_code ? ` (status ${_code})` : ''}`);
  }
}

// START EXPRESS SERVER FIRST
app.get("/", (req, res) => res.status(200).send("KING-M Bot is Active"));
app.listen(port, "0.0.0.0", () => {
    console.log(chalk.bold.yellow(`\n  ⚡ KING-M starting up on port ${port} ...\n`));
    startPeace();
});
