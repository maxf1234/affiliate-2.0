/**
 * Manually add a single deal to public/deals.json — Amazon or Awin.
 *
 * Driven by the "Add Deal" GitHub Actions workflow (a form you fill in),
 * or runnable locally:
 *   DEAL_URL=... DEAL_TITLE=... DEAL_PRICE=... node bot/add_deal.js
 *
 * Reuses the scraper's category guessing + ASIN extraction, applies your
 * affiliate tag, and prepends the deal (newest-first) with a man_ id so it
 * shows up on the site and in the WhatsApp queue immediately. If a deal with
 * the same ASIN already exists, it's replaced by this manual one.
 */

const fs = require("fs");
const crypto = require("crypto");
const path = require("path");
const https = require("https");
const http = require("http");
const { guessCategory, extractAsin } = require("./bot_actions.js");
const { guessGender } = require("./gender.js");
const { assignCodes } = require("./codes.js");
const { hostImage } = require("./host_image.js");

const AFFILIATE_TAG   = process.env.AMAZON_AFFILIATE_TAG || "dealspulse06-20";
const DEALS_JSON_PATH = path.join(__dirname, "..", "public", "deals.json");
const MAX_STORED      = 200;

const VALID_CATEGORIES = new Set([
  "Electronics", "Baby & Kids", "Toys & Games", "Grocery", "Beauty",
  "Home & Kitchen", "Fashion", "Sports", "Furniture", "Books", "General",
]);

function fail(msg) {
  console.error(`ERROR: ${msg}`);
  process.exit(1);
}

const FALLBACK_IMG = ""; // no stock photo: the site shows a plain "?" box

// Fetch a URL (following redirects) as text. Resolves null on any failure so
// image lookup is always best-effort and never blocks adding the deal.
function fetchText(url, redirects = 0) {
  return new Promise((resolve) => {
    if (redirects > 5) return resolve(null);
    let lib;
    try { lib = url.startsWith("https") ? https : http; } catch (e) { return resolve(null); }
    const req = lib.get(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
    }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        const next = res.headers.location.startsWith("http")
          ? res.headers.location
          : new URL(res.headers.location, url).toString();
        res.resume();
        return fetchText(next, redirects + 1).then(resolve);
      }
      let data = "";
      res.on("data", c => { data += c; if (data.length > 2_000_000) req.destroy(); });
      res.on("end", () => resolve(data));
    });
    req.on("error", () => resolve(null));
    req.setTimeout(15000, () => { req.destroy(); resolve(null); });
  });
}

// Follow redirects and return the FINAL url (for short links like a.co /
// amzn.to, which hide the ASIN and carry someone else's tag). Best-effort:
// resolves to the original url on any failure.
function resolveFinalUrl(url, redirects = 0) {
  return new Promise((resolve) => {
    if (redirects > 6) return resolve(url);
    let lib;
    try { lib = url.startsWith("https") ? https : http; } catch (e) { return resolve(url); }
    const req = lib.get(url, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36" },
    }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        const next = res.headers.location.startsWith("http")
          ? res.headers.location
          : new URL(res.headers.location, url).toString();
        res.resume();
        return resolveFinalUrl(next, redirects + 1).then(resolve);
      }
      res.resume();
      resolve(url); // this url did not redirect — it's the final one
    });
    req.on("error", () => resolve(url));
    req.setTimeout(15000, () => { req.destroy(); resolve(url); });
  });
}

// Best-effort scrape of an Amazon product image from the page.
async function findAmazonImage(url) {
  const html = await fetchText(url);
  if (!html) return null;
  const patterns = [
    /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i,
    /"hiRes":"(https:[^"]+?\.jpg)"/i,
    /"large":"(https:\/\/m\.media-amazon\.com[^"]+?\.jpg)"/i,
    /id="landingImage"[^>]+src=["']([^"']+)["']/i,
    /data-old-hires=["'](https:[^"']+?\.jpg)["']/i,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (!m) continue;
    let img = m[1].replace(/\\u002[fF]/g, "/").replace(/&amp;/g, "&");
    if (img.startsWith("//")) img = "https:" + img;          // Shopify: //cdn.shopify.com/...
    img = img.replace(/^http:\/\//i, "https://");
    if (/^https:\/\//.test(img) && !/sprite|grey-pixel|transparent/i.test(img)) return img;
  }
  return null;
}

function buildAffiliateUrl(rawUrl, asin) {
  // Canonical, clean affiliate URL when we know the ASIN.
  if (asin) return `https://www.amazon.com/dp/${asin}?tag=${AFFILIATE_TAG}`;
  // Otherwise keep the given URL and force our tag onto it.
  try {
    const u = new URL(rawUrl);
    u.searchParams.set("tag", AFFILIATE_TAG);
    return u.toString();
  } catch (e) {
    return rawUrl;
  }
}

// Awin affiliate links: tidd.ly short links and awin1.com tracking links.
const AWIN_RE = /^https?:\/\/(?:www\.)?(?:tidd\.ly|awin1\.com)\//i;
const AMAZON_RE = /amazon\.com|amzn\.to|a\.co/i;

// An awin1.com link carries the store's own product URL in its `ued`
// parameter. A tidd.ly short link hides it, and we deliberately never open an
// Awin link here: doing so would register a click on our own affiliate link.
function awinDestination(link) {
  try {
    const u = new URL(link);
    if (!/awin1\.com$/i.test(u.hostname)) return null;
    const dest = u.searchParams.get("ued") || u.searchParams.get("p");
    return dest && /^https?:\/\//i.test(dest) ? new URL(dest).toString() : null;
  } catch (e) {
    return null;
  }
}

// One request, redirects NOT followed: returns the Location header or null.
function peekRedirect(link) {
  return new Promise((resolve) => {
    let lib;
    try { lib = link.startsWith("https") ? https : http; } catch (e) { return resolve(null); }
    const req = lib.get(link, { headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36" } }, res => {
      res.resume();
      const loc = res.headers.location;
      resolve(loc ? new URL(loc, link).toString() : null);
    });
    req.on("error", () => resolve(null));
    req.setTimeout(15000, () => { req.destroy(); resolve(null); });
  });
}

// Work out which store page an Awin link lands on.
//  1. awin1.com link: the store URL is in its ued/p parameter.
//  2. tidd.ly link: read its redirect (one hop, not followed). It points at
//     an awin1.com tracking link that normally carries the store URL, so the
//     store page is found without ever opening the Awin tracking link.
//  3. Otherwise follow the whole link to the store. This does reach Awin's
//     tracker, so it shows up as one click in Awin's reports.
async function resolveAwinDestination(link) {
  const direct = awinDestination(link);
  if (direct) return { url: direct, how: "read from the Awin link" };
  if (/tidd\.ly/i.test(link)) {
    const next = await peekRedirect(link);
    if (next) {
      const inner = awinDestination(next);
      if (inner) return { url: inner, how: "read from the tidd.ly redirect (no click registered)" };
      if (!/awin1\.com|tidd\.ly/i.test(new URL(next).hostname)) return { url: next, how: "tidd.ly redirect" };
    }
  }
  const final = await resolveFinalUrl(link);
  if (final && final !== link && !/awin1\.com|tidd\.ly/i.test(new URL(final).hostname)) {
    return { url: final, how: "followed the full link (counts as 1 click in Awin)" };
  }
  return null;
}

function storeFromHost(host) {
  const base = host.replace(/^www\./, "").split(".")[0];
  return base.charAt(0).toUpperCase() + base.slice(1);
}

(async function main() {
  const url   = (process.env.DEAL_URL || "").trim();
  let store   = (process.env.DEAL_STORE || "").trim();
  const productPage = (process.env.DEAL_PRODUCT_PAGE || "").trim();
  const title = (process.env.DEAL_TITLE || "").trim();
  const priceStr = (process.env.DEAL_PRICE || "").trim();
  const origStr  = (process.env.DEAL_ORIGINAL || "").trim();
  let category   = (process.env.DEAL_CATEGORY || "").trim();
  let image      = (process.env.DEAL_IMAGE || "").trim();
  const expiresDays = parseInt(process.env.DEAL_EXPIRES_DAYS || "7", 10);
  const priority = /^(1|true|yes)$/i.test((process.env.DEAL_PRIORITY || "").trim());

  // ── Validate ──
  if (!url) fail("DEAL_URL is required (an Amazon or Awin product link).");
  const isAwin = AWIN_RE.test(url);
  if (!isAwin && !AMAZON_RE.test(url)) {
    fail("DEAL_URL must be an Amazon link (amazon.com, amzn.to, a.co) or an Awin link (tidd.ly, awin1.com).");
  }
  if (productPage && !/^https?:\/\//i.test(productPage)) fail("The product page, if given, must start with http:// or https://.");
  if (!title || title.length < 3) fail("DEAL_TITLE is required (at least 3 characters).");

  const dealPrice = parseFloat(priceStr);
  if (!(dealPrice > 0)) fail("DEAL_PRICE must be a number greater than 0, e.g. 24.99.");

  const originalPrice = origStr ? parseFloat(origStr) : 0;
  if (origStr && !(originalPrice > 0)) fail("DEAL_ORIGINAL, if given, must be a number greater than 0.");
  if (originalPrice && originalPrice < dealPrice) {
    fail(`DEAL_ORIGINAL ($${originalPrice}) should be higher than DEAL_PRICE ($${dealPrice}).`);
  }

  if (!category || category.toLowerCase() === "auto") {
    category = guessCategory(title);
  } else if (!VALID_CATEGORIES.has(category)) {
    console.warn(`Unknown category "${category}" — using it as-is.`);
  }

  if (isAwin) return addAwinDeal({ url, store, productPage, title, dealPrice, originalPrice, category, image, expiresDays, priority });

  // Short links (a.co, amzn.to) hide the ASIN and carry someone else's tag —
  // follow the redirect to the real amazon.com URL so we can read the ASIN and
  // build a clean link with OUR tag.
  let resolvedUrl = url;
  if (/a\.co|amzn\.to/i.test(url)) {
    process.stdout.write("Resolving short link... ");
    resolvedUrl = await resolveFinalUrl(url);
    console.log(resolvedUrl === url ? "could not resolve (using as-is)." : "done.");
  }

  const asin = extractAsin(resolvedUrl) || extractAsin(url);

  // Auto-find the product image if none was given (best-effort; Amazon is
  // reachable from GitHub Actions runners). Falls back to a generic image.
  if (!image) {
    process.stdout.write("No image given — trying to fetch from Amazon... ");
    const found = await findAmazonImage(resolvedUrl);
    if (found) { image = found; console.log("found."); }
    else { console.log("none found — the site will show a plain \"?\" box."); }
  }

  const discount = originalPrice > 0 && originalPrice > dealPrice
    ? Math.round((1 - dealPrice / originalPrice) * 100)
    : 0;

  const nowIso = new Date().toISOString();
  const expires = new Date(Date.now() + Math.max(1, expiresDays) * 86400000)
    .toISOString().split("T")[0];

  const deal = {
    id: asin ? `man_${asin}` : `man_${Date.now()}`,
    asin: asin || null,
    title: title.slice(0, 120),
    category,
    gender: guessGender(title),
    originalPrice: originalPrice || 0,
    dealPrice,
    discount,
    image: image || FALLBACK_IMG,
    affiliate_url: buildAffiliateUrl(asin ? resolvedUrl : url, asin),
    store: "Amazon",
    expires,
    hot: discount >= 40,
    posted_at: nowIso,
    manual: true,
    ...(priority ? { priority: true } : {}),
  };

  // ── Merge into deals.json ──
  let existing = [];
  try {
    existing = JSON.parse(fs.readFileSync(DEALS_JSON_PATH, "utf8"));
  } catch (e) { /* start empty if unreadable */ }

  // Drop any existing entry with the same id or ASIN so the manual one wins.
  const before = existing.length;
  existing = existing.filter(d => {
    if (d.id === deal.id) return false;
    if (deal.asin && (d.asin === deal.asin || extractAsin(d.affiliate_url || "") === deal.asin)) return false;
    return true;
  });
  const replaced = before - existing.length;

  const all = [deal, ...existing]
    .sort((a, b) => new Date(b.posted_at) - new Date(a.posted_at))
    .slice(0, MAX_STORED);
  assignCodes(all); // short-link code for the new deal (bot/codes.js)

  fs.mkdirSync(path.dirname(DEALS_JSON_PATH), { recursive: true });
  fs.writeFileSync(DEALS_JSON_PATH, JSON.stringify(all, null, 2));

  console.log("Added deal:");
  console.log(`  ${deal.title}`);
  console.log(`  $${deal.dealPrice}${originalPrice ? ` (was $${originalPrice}, -${discount}%)` : ""} | ${category}`);
  console.log(`  ${deal.affiliate_url}`);
  console.log(`  image: ${deal.image ? deal.image.slice(0, 80) : "none (shows \"?\")"}`);
  console.log(`  short link code: ${deal.code}`);
  console.log(`  id=${deal.id}${priority ? " [PRIORITY — posts next on WhatsApp]" : ""}${replaced ? ` (replaced ${replaced} same-product entry)` : ""}`);
  console.log(`Total deals: ${all.length}`);
})();

// ── Awin deals ────────────────────────────────────────────────────────────────
// The affiliate link is stored exactly as given (no tag rewriting: Awin
// tracks through the link itself). The store name comes from the form, or
// from the destination inside an awin1.com link.
async function addAwinDeal({ url, store, productPage, title, dealPrice, originalPrice, category, image, expiresDays, priority }) {
  let destination = productPage || null;
  if (!destination) {
    process.stdout.write("Finding the store page behind the Awin link... ");
    const found = await resolveAwinDestination(url);
    if (found) { destination = found.url; console.log(`${found.how}:\n  ${destination}`); }
    else console.log("not found.");
  }
  const merchantHost = destination ? new URL(destination).hostname.replace(/^www\./, "") : null;
  if (!store && merchantHost) store = storeFromHost(merchantHost);
  if (!store) fail("Couldn't tell which store this link goes to — fill in Store name (e.g. Simpletics), or paste the store's product page.");

  // Image: as given, else best-effort from the store's own product page
  // (never from the Awin link itself).
  if (!image && destination) {
    process.stdout.write(`No image given — trying ${merchantHost}... `);
    const found = await findAmazonImage(destination);
    if (found) { image = found; console.log("found."); }
    else { console.log("none found — the site will show a plain \"?\" box."); }
  } else if (!image) {
    console.log("No image given and no product page to look at — the site will show a plain \"?\" box.");
  }

  const discount = originalPrice > 0 && originalPrice > dealPrice
    ? Math.round((1 - dealPrice / originalPrice) * 100) : 0;
  const expires = new Date(Date.now() + Math.max(1, expiresDays) * 86400000).toISOString().split("T")[0];
  // Same link -> same id, so re-submitting a link updates its deal.
  const id = "aw_" + crypto.createHash("sha1").update(url).digest("hex").slice(0, 10);

  // Host a clean copy (no AVIF, white margins trimmed) on our own site.
  if (image && !process.env.DRY_RUN) {
    const hosted = hostImage(id, image);
    if (hosted) { console.log(`Image cleaned up and hosted: ${hosted}`); image = hosted; }
    else console.log("Couldn't process the image — using the store's original.");
  }

  const deal = {
    id,
    asin: null,
    title: title.slice(0, 120),
    category,
    gender: guessGender(title),
    originalPrice: originalPrice || 0,
    dealPrice,
    discount,
    image: image || FALLBACK_IMG,
    affiliate_url: url,
    store,
    ...(merchantHost ? { merchant_host: merchantHost } : {}),
    network: "awin",
    expires,
    hot: discount >= 40,
    posted_at: new Date().toISOString(),
    manual: true,
    ...(priority ? { priority: true } : {}),
  };

  if (process.env.DRY_RUN) {
    console.log("DRY RUN — nothing saved. Would add:");
    console.log(JSON.stringify({ ...deal, destination }, null, 2));
    return;
  }

  let existing = [];
  try { existing = JSON.parse(fs.readFileSync(DEALS_JSON_PATH, "utf8")); } catch (e) { /* start empty */ }
  const replaced = existing.some(d => d.id === deal.id);
  const all = [deal, ...existing.filter(d => d.id !== deal.id)]
    .sort((a, b) => new Date(b.posted_at) - new Date(a.posted_at))
    .slice(0, MAX_STORED);
  assignCodes(all);
  fs.mkdirSync(path.dirname(DEALS_JSON_PATH), { recursive: true });
  fs.writeFileSync(DEALS_JSON_PATH, JSON.stringify(all, null, 2));

  console.log("Added Awin deal:");
  console.log(`  ${deal.title}`);
  console.log(`  $${deal.dealPrice}${originalPrice ? ` (was $${originalPrice}, -${discount}%)` : ""} | ${category} | ${store}`);
  console.log(`  ${deal.affiliate_url}`);
  console.log(`  image: ${deal.image ? deal.image.slice(0, 80) : "none (shows \"?\")"}`);
  console.log(`  short link code: ${deal.code}`);
  console.log(`  id=${deal.id}${priority ? " [PRIORITY — posts next on WhatsApp]" : ""}${replaced ? " (updated the existing deal for this link)" : ""}`);
  console.log(`Total deals: ${all.length}`);
}
