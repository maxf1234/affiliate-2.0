/**
 * DealsPulse WhatsApp Bot — Baileys
 * =================================
 * Reads deals from your LIVE site's deals.json (the single source of truth,
 * maintained by GitHub Actions), tracks which deals it has already announced,
 * and posts any NEW deals to your WhatsApp group(s) from YOUR number.
 *
 * Uses Baileys (@whiskeysockets/baileys): a protocol-level WhatsApp client —
 * NO browser/puppeteer — so it doesn't break every time WhatsApp updates the
 * web app (which is what killed the old whatsapp-web.js version).
 *
 * RUN:
 *   node bot.js
 *   First run: set WHATSAPP_PHONE to link by pairing code, or scan the QR.
 */

require("dotenv").config();
const fs = require("fs");
const path = require("path");
const https = require("https");
const http = require("http");
const cron = require("node-cron");
const { guessGender } = require("./gender.js");
const qrcode = require("qrcode-terminal");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
} = require("@whiskeysockets/baileys");

// ── CONFIG ────────────────────────────────────────────────────────────────────
const IS_MAC            = process.platform === "darwin";
// Data feed: www directly, skipping the apex -> www redirect (not user-visible).
const DEALS_URL         = process.env.DEALS_URL || "https://www.dealspulse.co/deals.json";
// Links in WhatsApp posts: the bare domain is the shortest text. Vercel
// forwards it to www, keeping the path.
const SITE_BASE         = process.env.SITE_BASE || "https://dealspulse.co";
const SCAN_INTERVAL_MIN = parseInt(process.env.SCAN_INTERVAL_MIN || "60"); // hourly-tier cadence + min gap between posts
const TIMEZONE          = process.env.BOT_TIMEZONE || "America/New_York";
const GROUP_LINK        = process.env.GROUP_LINK || "https://chat.whatsapp.com/LwxD0Pm4guRHt1n1YH8Wgx"; // WhatsApp group invite link

const parseGroups = (v) => (v || "").split(",").map(g => g.trim()).filter(Boolean);
// Three tiers of groups, each with its own schedule and its own history:
//   WHATSAPP_GROUPS      — one deal every hour (oldest un-posted first)
//   THRICE_DAILY_GROUPS  — 3 men's/unisex deals/day: 9 AM 2nd best, 12 PM 3rd best, 9 PM best
//   WOMENS_DAILY_GROUPS  — 1 women's deal/day (best discount)
//   WHATSAPP_CHANNELS    — WhatsApp Channels: one deal per CHANNEL_CRON
//                          (default hourly), oldest un-posted first
const WHATSAPP_GROUPS     = parseGroups(process.env.WHATSAPP_GROUPS);
const THRICE_DAILY_GROUPS = parseGroups(process.env.THRICE_DAILY_GROUPS);
const WOMENS_DAILY_GROUPS = parseGroups(process.env.WOMENS_DAILY_GROUPS);
// Channel invite links (https://whatsapp.com/channel/...) or @newsletter ids.
const WHATSAPP_CHANNELS   = parseGroups(process.env.WHATSAPP_CHANNELS);
const CHANNEL_CRON        = process.env.CHANNEL_CRON || "0 * * * *";
// Which deal categories the thrice-daily tier may post (comma-separated).
const THRICE_DAILY_CATEGORIES = parseGroups(process.env.THRICE_DAILY_CATEGORIES || "Fashion");
// Which genders it may post: Men, Women, Unisex (see gender.js). Unisex is
// included because few titles say "men's" — men-only ran dry within a day.
const THRICE_DAILY_GENDERS = parseGroups(process.env.THRICE_DAILY_GENDERS || "Men,Unisex");
// Women's tier: any category by default — a title that says "women's" is a
// women's deal whatever aisle it's in. Set a list to narrow it.
const WOMENS_DAILY_CATEGORIES = parseGroups(process.env.WOMENS_DAILY_CATEGORIES);
const WOMENS_DAILY_GENDERS = parseGroups(process.env.WOMENS_DAILY_GENDERS || "Women");
// When the women's deal goes out (cron, in BOT_TIMEZONE). Default 7:00 PM.
const WOMENS_DAILY_CRON = process.env.WOMENS_DAILY_CRON || "0 19 * * *";

// `skip` = how many top-ranked deals to hold back, so the best of the day
// always goes out at 9 PM.
const POST_SLOTS = [
  { cron: "0 9 * * *",  skip: 1, label: "9:00 AM (2nd best)" },
  { cron: "0 12 * * *", skip: 1, label: "12:00 PM (3rd best)" },
  { cron: "0 21 * * *", skip: 0, label: "9:00 PM (best of the day)" },
];

const dataFile = (name) => IS_MAC ? path.join(__dirname, name) : "/data/" + name;

const AUDIENCES = {
  hourly: {
    label: "hourly",
    groups: WHATSAPP_GROUPS,
    memory: new Set(),                             // in-process backup of announced ids
    seenFile: dataFile("announced.json"),          // existing file — history carries over
    lastPostFile: dataFile("last_post.json"),
    // steady drip: oldest un-announced deal first
    pick(unannounced) {
      unannounced.sort((a, b) => new Date(a.posted_at) - new Date(b.posted_at));
      return unannounced[0];
    },
  },
  thrice: {
    label: "thrice-daily",
    groups: THRICE_DAILY_GROUPS,
    categories: THRICE_DAILY_CATEGORIES, // only deals from these categories
    genders: THRICE_DAILY_GENDERS,       // ...and these genders
    memory: new Set(),                   // in-process backup of announced ids
    seenFile: dataFile("announced_thrice.json"),
    lastPostFile: dataFile("last_post_thrice.json"),
    // best-first by discount; skip holds the top deal(s) back for 9 PM
    pick(unannounced, skip = 0) {
      unannounced.sort((a, b) => (b.discount || 0) - (a.discount || 0));
      return unannounced[Math.min(skip, unannounced.length - 1)];
    },
  },
  womens: {
    label: "womens-daily",
    groups: WOMENS_DAILY_GROUPS,
    categories: WOMENS_DAILY_CATEGORIES,
    genders: WOMENS_DAILY_GENDERS,
    memory: new Set(),
    seenFile: dataFile("announced_womens.json"),
    lastPostFile: dataFile("last_post_womens.json"),
    // one a day, so make it the best one available
    pick(unannounced) {
      unannounced.sort((a, b) => (b.discount || 0) - (a.discount || 0));
      return unannounced[0];
    },
  },
  channel: {
    label: "channel",
    groups: WHATSAPP_CHANNELS,
    memory: new Set(),
    seenFile: dataFile("announced_channel.json"),
    lastPostFile: dataFile("last_post_channel.json"),
    // same steady drip as the hourly groups: oldest un-announced first
    pick(unannounced) {
      unannounced.sort((a, b) => new Date(a.posted_at) - new Date(b.posted_at));
      return unannounced[0];
    },
  },
};

// ── WHATSAPP (Baileys) ─────────────────────────────────────────────────────────
// Auth (creds + signal keys) live on the persistent volume so relinking is
// only needed when WhatsApp itself logs the session out.
const AUTH_DIR = process.env.AUTH_DIR || (IS_MAC ? path.join(__dirname, "baileys_auth") : "/data/baileys_auth");

// Set WHATSAPP_PHONE (digits only, with country code, e.g. 15551234567) to
// link by typing an 8-character code on your phone instead of scanning a QR:
// WhatsApp -> Linked Devices -> Link a Device -> "Link with phone number instead"
const WHATSAPP_PHONE = (process.env.WHATSAPP_PHONE || "").replace(/[^\d]/g, "");

// Baileys wants a pino-like logger; a silent no-op keeps logs clean.
const logger = {
  level: "silent",
  child: () => logger,
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
};

let sock = null;
let whatsappReady = false;
let onReadyDone = false;
let pairingRequested = false;

async function connectWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch (e) {
    console.warn(`Could not fetch latest WA version (${e.message}); using bundled default.`);
  }

  sock = makeWASocket({
    auth: state,
    version,
    logger,
    browser: Browsers.ubuntu("Chrome"),
    printQRInTerminal: false,
    syncFullHistory: false,
    markOnlineOnConnect: false,
  });

  sock.ev.on("creds.update", saveCreds);

  // Pairing-code login (no QR) when this device isn't linked yet.
  if (WHATSAPP_PHONE && !sock.authState.creds.registered && !pairingRequested) {
    pairingRequested = true;
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(WHATSAPP_PHONE);
        console.log("\n==============================================");
        console.log(`  PAIRING CODE: ${code}`);
        console.log("  On your phone: WhatsApp -> Linked Devices ->");
        console.log("  Link a Device -> 'Link with phone number instead'");
        console.log("==============================================\n");
      } catch (e) {
        console.error(`Pairing code request failed (${e.message}) — a QR will be printed instead.`);
      }
    }, 3000);
  }

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr && !WHATSAPP_PHONE) {
      console.log("\nScan this QR code with your WhatsApp:\n");
      qrcode.generate(qr, { small: true });
      console.log("\nWhatsApp -> Linked Devices -> Link a Device\n");
    }

    if (connection === "open") {
      whatsappReady = true;
      console.log("WhatsApp connected - messages will send from your number!");
      if (!onReadyDone) {
        onReadyDone = true;
        await onReady();
      }
    } else if (connection === "close") {
      whatsappReady = false;
      const code = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
        ? lastDisconnect.error.output.statusCode : undefined;
      if (code === DisconnectReason.loggedOut) {
        console.error("Logged out by WhatsApp. Delete the auth volume (/data/baileys_auth) and relink.");
        process.exit(1);
      }
      console.warn(`Connection closed (code ${code}). Reconnecting in 5s...`);
      setTimeout(() => { connectWhatsApp().catch(e => console.error("Reconnect failed:", e.message)); }, 5000);
    }
  });
}

// ── HELPERS ───────────────────────────────────────────────────────────────────
function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith("https") ? https : http;
    const req = lib.get(url, {
      headers: { "User-Agent": "DealsPulseBot/1.0", "Accept": "application/json" }
    }, res => {
      if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
        return fetchJson(res.headers.location).then(resolve).catch(reject);
      }
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(new Error("Bad JSON from " + url)); }
      });
    });
    req.on("error", reject);
    req.setTimeout(15000, () => { req.destroy(); reject(new Error("Timeout")); });
  });
}

// Timestamps of the last successful post (per tier), persisted so
// restarts/redeploys don't trigger an immediate extra message.
function loadLastPost(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")).at || 0;
  } catch (e) {
    return 0;
  }
}

function saveLastPost(file) {
  try {
    fs.writeFileSync(file, JSON.stringify({ at: Date.now() }));
  } catch (e) {
    console.error("Could not save last-post time:", e.message);
  }
}

function loadAnnounced(file) {
  try {
    return new Set(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch (e) {
    return new Set();
  }
}

function saveAnnounced(file, set) {
  try {
    fs.writeFileSync(file, JSON.stringify([...set]));
  } catch (e) {
    console.error("Could not save announced list:", e.message);
  }
}

// ── WHATSAPP SENDER ───────────────────────────────────────────────────────────
// A configured group can be given as a name substring OR a raw group id
// (…@g.us). Ids need no lookup at all.
const isGroupId = (s) => /@g\.us$/.test(s.trim());
// WhatsApp Channels: an "@newsletter" id, or the channel's invite link
// (https://whatsapp.com/channel/<code>), which is resolved to the id once.
const isChannelId = (s) => /@newsletter$/.test(s.trim());
const channelInviteCode = (s) => {
  const m = s.trim().match(/whatsapp\.com\/channel\/([A-Za-z0-9_-]+)/i);
  return m ? m[1] : null;
};

// List all groups this account participates in — a protocol call, not a
// browser scrape, so it's reliable across WhatsApp web-app changes.
async function fetchGroups() {
  const meta = await sock.groupFetchAllParticipating();
  return Object.values(meta).map(g => ({ id: g.id, name: g.subject || "" }));
}

// Resolve configured names/ids to concrete @g.us ids, cached across runs.
const resolvedGroupCache = new Map();

async function resolveGroupIds(groupNames) {
  const out = new Set();
  const needLookup = [];
  for (const raw of groupNames) {
    const g = raw.trim();
    if (isGroupId(g) || isChannelId(g)) out.add(g);
    else if (resolvedGroupCache.has(g.toLowerCase())) out.add(resolvedGroupCache.get(g.toLowerCase()));
    else if (channelInviteCode(g)) {
      // Posting to a channel requires this WhatsApp account to be its owner
      // or an admin; followers can't post.
      try {
        const meta = await sock.newsletterMetadata("invite", channelInviteCode(g));
        if (meta && meta.id) {
          resolvedGroupCache.set(g.toLowerCase(), meta.id);
          out.add(meta.id);
          console.log(`CHANNEL: ${g} => ${meta.id} (paste this id into the variable to skip the lookup)`);
        } else {
          console.warn(`Channel link ${g} did not resolve — check the link.`);
        }
      } catch (e) {
        console.warn(`Channel lookup failed for ${g}: ${e.message}`);
      }
    }
    else needLookup.push(g);
  }

  if (needLookup.length) {
    let groups = [];
    try {
      groups = await fetchGroups();
    } catch (e) {
      console.warn(`Group lookup failed (${e.message}).`);
    }
    for (const name of needLookup) {
      const match = groups.find(g => g.name.toLowerCase().includes(name.toLowerCase()));
      if (match) {
        resolvedGroupCache.set(name.toLowerCase(), match.id);
        out.add(match.id);
      } else {
        console.warn(`No group matched "${name}". Available: ${groups.map(g => g.name).join(", ")}`);
      }
    }
  }
  return [...out];
}

// ── DEAL IMAGE ────────────────────────────────────────────────────────────────
// Every WhatsApp post must carry its picture. Rather than handing WhatsApp a
// URL (where any hiccup used to drop the post to text-only), download the
// image ourselves, asking for JPEG/PNG, and re-encode it as a plain JPEG of a
// size WhatsApp accepts. WebP/AVIF/oversized originals all come out as JPEG.
let sharp = null;
try { sharp = require("sharp"); } catch (e) { console.warn("sharp not installed — images sent as downloaded (JPEG/PNG only)."); }

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

async function fetchDealImage(url) {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept": "image/jpeg,image/png;q=0.9,image/*;q=0.5",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) { console.warn(`Image download ${res.status}: ${url.slice(0, 90)}`); return null; }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1000 || buf.length > MAX_IMAGE_BYTES) { console.warn(`Image size ${buf.length} bytes rejected: ${url.slice(0, 90)}`); return null; }
    if (sharp) {
      const meta = await sharp(buf).metadata();
      if (!meta.width || meta.width < 100 || meta.height < 100) { console.warn(`Image too small/placeholder (${meta.width}x${meta.height}): ${url.slice(0, 90)}`); return null; }
      return await sharp(buf)
        .rotate()
        .flatten({ background: "#ffffff" })
        .resize({ width: 1280, height: 1280, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 85, mozjpeg: true })
        .toBuffer();
    }
    const isJpeg = buf[0] === 0xff && buf[1] === 0xd8;
    const isPng = buf.slice(1, 4).toString() === "PNG";
    return isJpeg || isPng ? buf : null;
  } catch (e) {
    console.warn(`Image download failed (${e.message}): ${url.slice(0, 90)}`);
    return null;
  }
}

// Returns how many groups/channels the deal reached; 0 = the deal's image is
// unusable (skip this deal); null = couldn't send at all (WhatsApp not ready,
// no groups, or every send failed) — not the deal's fault, so don't skip it.
async function sendToWhatsApp(deals, groupNames) {
  if (!whatsappReady || !sock) {
    console.warn("WhatsApp not ready - skipping.");
    return null;
  }

  const groupIds = await resolveGroupIds(groupNames);
  if (!groupIds.length) {
    console.warn(`No WhatsApp groups resolved from [${groupNames.join(", ")}]. Set group names, @g.us ids, channel links or @newsletter ids in the group variables.`);
    return null;
  }

  let reached = 0, imageOk = false;

  for (const deal of deals) {
    // Plain short link straight to the deal page: dealspulse.co/<code>, the
    // deal's permanent 5-digit code (bot/codes.js). Falls back to the full id
    // for any deal not yet coded. No tracking hop — Vercel Analytics instead.
    const shareLink = `${SITE_BASE}/${deal.code || encodeURIComponent(deal.id)}`;

    // Compute savings
    const hasSavings = deal.originalPrice > 0 && deal.originalPrice > deal.dealPrice && deal.dealPrice > 0;
    const savings = hasSavings ? (deal.originalPrice - deal.dealPrice).toFixed(2) : null;
    const pctOff = hasSavings ? Math.round((1 - deal.dealPrice / deal.originalPrice) * 100) : null;

    // Headline by discount: 50%+ gets bold HOT DEAL with fire, else none
    const pct = pctOff ?? deal.discount ?? 0;
    let caption = "";
    if (pct >= 50) caption += `🔥 *HOT DEAL*\n\n`;
    caption += `📦 *${deal.title}*\n\n`;
    if (deal.dealPrice > 0) {
      caption += `💲 *Now:* $${deal.dealPrice.toFixed(2)}\n`;
      if (hasSavings) {
        caption += `🏷️ Was: ~$${deal.originalPrice.toFixed(2)}~\n`;
        caption += `💸 Save $${savings} (${pctOff}% OFF)\n`;
      }
      caption += `\n`;
    }
    caption += `🛒 *Grab it here:*\n${shareLink}`;
    // The divider + "join the group" footer is for groups only. Channel
    // posts end at the link: WhatsApp attaches the channel's own link when
    // a channel post is forwarded.
    let footer = `\n\n━━━━━━━━━━━━━━\n\n`;
    if (GROUP_LINK) {
      footer += `📲 *Join DealsPulse for more daily deals:*\n${GROUP_LINK}`;
    }
    const groupCaption = caption + footer;
    const channelCaption = caption;

    // No usable picture -> don't post at all (never a text-only post).
    const image = await fetchDealImage(deal.image);
    if (!image) {
      console.warn(`No usable image for "${deal.title.slice(0, 45)}" — not posting it.`);
      continue;
    }
    imageOk = true;

    for (const groupId of groupIds) {
      const caption = isChannelId(groupId) ? channelCaption : groupCaption;
      let ok = false;
      for (let attempt = 1; attempt <= 2 && !ok; attempt++) {
        try {
          await sock.sendMessage(groupId, { image, mimetype: "image/jpeg", caption });
          ok = true;
        } catch (err) {
          console.warn(`Image send to ${groupId} failed (attempt ${attempt}): ${err.message}`);
          if (attempt === 1) await sleep(2000);
        }
      }
      if (ok) {
        reached++;
        console.log(`Sent: ${deal.title.slice(0, 45)} -> ${groupId}`);
      }
      await sleep(3000);
    }
  }
  if (imageOk && reached === 0) return null; // image fine, WhatsApp refused every send
  return reached;
}

// ── MAIN RUN ──────────────────────────────────────────────────────────────────
async function runBot(audience, skip = 0) {
  console.log("=".repeat(55));
  console.log(`[${audience.label}] Checking for new deals at ${new Date().toLocaleTimeString()}`);

  let deals;
  try {
    deals = await fetchJson(DEALS_URL);
  } catch (e) {
    console.error(`Could not fetch deals: ${e.message}`);
    return;
  }

  if (!Array.isArray(deals) || !deals.length) {
    console.log("No deals on site yet.");
    return;
  }

  // Union of the on-disk history and the in-process memory: if the volume
  // is missing/read-only, the memory still prevents re-posting the same
  // deal every run for as long as the process lives.
  const announced = loadAnnounced(audience.seenFile);
  audience.memory.forEach(id => announced.add(id));
  let unannounced = deals.filter(d => !announced.has(d.id));
  if (audience.categories && audience.categories.length) {
    const wanted = audience.categories.map(c => c.toLowerCase());
    unannounced = unannounced.filter(d => wanted.includes((d.category || "").toLowerCase()));
  }
  if (audience.genders && audience.genders.length) {
    // `gender` is stored by the scraper; computing it here as a fallback
    // covers deals saved before that field existed.
    const wanted = audience.genders.map(g => g.toLowerCase());
    unannounced = unannounced.filter(d => wanted.includes((d.gender || guessGender(d.title)).toLowerCase()));
  }
  // Priority override: any un-posted deal flagged `priority` jumps the queue
  // (newest-flagged first), so you can choose what goes out next. Falls back
  // to the tier's normal pick (oldest / best-discount) when none are flagged.
  const prioritized = unannounced
    .filter(d => d.priority)
    .sort((a, b) => new Date(b.posted_at) - new Date(a.posted_at));
  // Deals with no picture are never posted, so leave them out up front.
  const noImage = unannounced.filter(d => !d.image);
  if (noImage.length) console.log(`[${audience.label}] ${noImage.length} deal(s) have no image and won't be posted.`);
  unannounced = unannounced.filter(d => d.image);
  const picked = prioritized.find(d => d.image)
    || (unannounced.length ? audience.pick([...unannounced], skip) : null);
  const newDeals = picked ? [picked] : [];
  if (picked && picked.priority) console.log(`[${audience.label}] Priority deal selected.`);

  if (!newDeals.length) {
    console.log(`[${audience.label}] No new deals to announce.`);
    return;
  }

  // Rate limit: at most one post per SCAN_INTERVAL_MIN (with 5 min slack so
  // a post scheduled on the hour isn't skipped over a few seconds of drift).
  // Safety net against restarts/double-fires; each tier has its own clock.
  const sinceLast = Date.now() - loadLastPost(audience.lastPostFile);
  const minGap = Math.max(0, SCAN_INTERVAL_MIN - 5) * 60 * 1000;
  if (sinceLast < minGap) {
    console.log(`[${audience.label}] Last post was ${Math.round(sinceLast / 60000)} min ago — waiting for the next scheduled run.`);
    return;
  }

  console.log(`[${audience.label}] Announcing: ${newDeals[0].title.slice(0, 50)} (-${newDeals[0].discount}%)`);

  // Watchdog: if sending hangs, exit so Railway restarts us with a fresh
  // connection instead of stalling silently forever.
  const watchdog = setTimeout(() => {
    console.error("Send timed out after 4 minutes - exiting for restart.");
    process.exit(1);
  }, 4 * 60 * 1000);

  // If the picked deal's image can't be fetched, mark it skipped for this
  // tier and try the next one, so the slot still gets a post with a picture.
  let sent = false;
  const tried = new Set();
  try {
    let current = newDeals[0];
    for (let attempt = 1; attempt <= 4 && current; attempt++) {
      const reached = await sendToWhatsApp([current], audience.groups);
      if (reached > 0) { newDeals[0] = current; sent = true; break; }
      if (reached === null) break; // WhatsApp-side problem: retry next run, skip nothing
      tried.add(current.id);
      announced.add(current.id); audience.memory.add(current.id); // don't retry it every run
      saveAnnounced(audience.seenFile, announced);
      const rest = unannounced.filter(d => !tried.has(d.id));
      current = prioritized.find(d => d.image && !tried.has(d.id)) || (rest.length ? audience.pick([...rest], skip) : null);
      if (current) console.log(`[${audience.label}] Trying the next deal instead: ${current.title.slice(0, 50)}`);
    }
  } catch (e) {
    // Without this catch a send failure becomes an unhandled rejection:
    // the process dies (or the error vanishes) with nothing in the logs.
    const detail = String((e && (e.stack || e.message)) || e).split("\n").slice(0, 3).join(" | ").slice(0, 400);
    console.error(`[${audience.label}] Send failed: ${detail}`);
  } finally {
    clearTimeout(watchdog);
  }

  if (sent) {
    // Mark these as announced so we never repost them (per tier) — both
    // in the persistent file and in process memory as a fallback.
    newDeals.forEach(d => { announced.add(d.id); audience.memory.add(d.id); });
    saveAnnounced(audience.seenFile, announced);
    saveLastPost(audience.lastPostFile);
    console.log(`[${audience.label}] Done: announced ${newDeals.length} deal(s).`);
  }
}

// ── FIRST-RUN SEEDING ─────────────────────────────────────────────────────────
// On a tier's very first run we DON'T mark everything as announced — we want
// it to work through the existing backlog on its schedule. We just create an
// empty seen file so the seeding only happens once per tier.
async function seedIfFirstRun() {
  for (const audience of Object.values(AUDIENCES)) {
    if (!audience.groups.length || fs.existsSync(audience.seenFile)) continue;
    saveAnnounced(audience.seenFile, new Set());
    console.log(`[${audience.label}] First run: starting fresh with the existing backlog.`);
  }
}

// ── ON READY (runs once, first time the socket connects) ───────────────────────
async function onReady() {
  await seedIfFirstRun();

  // One-time diagnostic: list every group with its @g.us id, so you can
  // paste ids into WHATSAPP_GROUPS / THRICE_DAILY_GROUPS / WOMENS_DAILY_GROUPS.
  console.log("=== AVAILABLE GROUPS ===");
  try {
    const groups = await fetchGroups();
    groups.forEach(g => console.log(`GROUP: "${g.name}" => ${g.id}`));
  } catch (e) {
    console.warn(`Could not list groups at startup: ${e.message}`);
  }
  console.log("=== END GROUPS ===");

  // No startup post — messages go out only at the scheduled times, so
  // redeploys/restarts never trigger an extra message.
  if (AUDIENCES.hourly.groups.length) {
    cron.schedule(`*/${SCAN_INTERVAL_MIN} * * * *`, () => runBot(AUDIENCES.hourly));
    console.log(`[hourly] Every ${SCAN_INTERVAL_MIN} min -> ${AUDIENCES.hourly.groups.join(", ")}`);
  }
  if (AUDIENCES.thrice.groups.length) {
    POST_SLOTS.forEach(slot =>
      cron.schedule(slot.cron, () => runBot(AUDIENCES.thrice, slot.skip), { timezone: TIMEZONE })
    );
    console.log(`[thrice-daily] ${POST_SLOTS.map(s => s.label).join(" | ")} (${TIMEZONE}) [${THRICE_DAILY_GENDERS.join("/")}] -> ${AUDIENCES.thrice.groups.join(", ")}`);
  }
  if (AUDIENCES.channel.groups.length) {
    cron.schedule(CHANNEL_CRON, () => runBot(AUDIENCES.channel), { timezone: TIMEZONE });
    console.log(`[channel] "${CHANNEL_CRON}" (${TIMEZONE}) -> ${AUDIENCES.channel.groups.join(", ")}`);
  }
  if (AUDIENCES.womens.groups.length) {
    cron.schedule(WOMENS_DAILY_CRON, () => runBot(AUDIENCES.womens), { timezone: TIMEZONE });
    console.log(`[womens-daily] "${WOMENS_DAILY_CRON}" (${TIMEZONE}) [${WOMENS_DAILY_GENDERS.join("/")}] -> ${AUDIENCES.womens.groups.join(", ")}`);
  }
  if (!Object.values(AUDIENCES).some(a => a.groups.length)) {
    console.warn("No groups configured — set WHATSAPP_GROUPS, THRICE_DAILY_GROUPS, WOMENS_DAILY_GROUPS and/or WHATSAPP_CHANNELS.");
  }
}

// ── START ─────────────────────────────────────────────────────────────────────
// The announced-history and login session live on the persistent volume.
// If it's missing or read-only, say so LOUDLY at startup instead of
// silently re-posting the same deal every run.
function checkVolumeWritable() {
  const probe = dataFile(".volume_probe");
  try {
    fs.writeFileSync(probe, String(Date.now()));
    fs.unlinkSync(probe);
    console.log(`Persistent storage OK (${path.dirname(probe)}).`);
  } catch (e) {
    console.error("!".repeat(60));
    console.error(`PERSISTENT VOLUME NOT WRITABLE: ${e.message}`);
    console.error("Announced-deal history / login will NOT survive restarts.");
    console.error("Fix: Railway -> service -> Settings -> attach a Volume mounted at /data");
    console.error("!".repeat(60));
  }
}

console.log("DealsPulse WhatsApp Bot starting...");
checkVolumeWritable();
connectWhatsApp().catch(e => {
  console.error("Fatal: could not start WhatsApp connection:", e.message);
  process.exit(1);
});
