/**
 * Host a clean copy of a store's product image on our own site.
 *
 * Runs bot/process_image.py (Pillow): downloads as PNG/JPEG (never AVIF),
 * trims empty white margins so the product fills the frame, and saves
 * public/deal-images/<dealId>.jpg, which Vercel serves at
 * https://www.dealspulse.co/deal-images/<dealId>.jpg.
 *
 * Returns the hosted URL, or null if processing failed (the caller then
 * keeps the store's original image URL). Used for Awin deals by Add Deal
 * and by the scraper (which also backfills older Awin deals).
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");

const IMAGES_DIR = path.join(__dirname, "..", "public", "deal-images");
const IMAGE_BASE = process.env.DEAL_IMAGE_BASE || "https://www.dealspulse.co";
const HOSTED_RE = /\/deal-images\/[^/]+\.jpg/;

function isHosted(url) {
  return HOSTED_RE.test(url || "");
}

function hostImage(dealId, imageUrl) {
  if (!imageUrl || isHosted(imageUrl)) return null;
  fs.mkdirSync(IMAGES_DIR, { recursive: true });
  const file = path.join(IMAGES_DIR, `${dealId}.jpg`);
  // Not "-I": isolated mode skips the user site-packages, which is where
  // `pip install pillow` puts Pillow on the GitHub runner.
  const r = spawnSync("python3", [path.join(__dirname, "process_image.py"), imageUrl, file], { encoding: "utf8", timeout: 60000 });
  if (r.status !== 0 || !fs.existsSync(file)) {
    const err = (r.stderr || String(r.error || "")).trim().split("\n").pop();
    console.warn(`Image hosting failed for ${dealId}: ${err.slice(0, 300)}`);
    return null;
  }
  // content hash in the URL so a re-processed image is never served stale
  const v = crypto.createHash("sha1").update(fs.readFileSync(file)).digest("hex").slice(0, 8);
  return `${IMAGE_BASE}/deal-images/${dealId}.jpg?v=${v}`;
}

// Delete hosted images whose deal is no longer on the site.
function pruneHostedImages(deals) {
  if (!fs.existsSync(IMAGES_DIR)) return 0;
  const keep = new Set(deals.map(d => `${d.id}.jpg`));
  let removed = 0;
  for (const f of fs.readdirSync(IMAGES_DIR)) {
    if (f.endsWith(".jpg") && !keep.has(f)) { fs.unlinkSync(path.join(IMAGES_DIR, f)); removed++; }
  }
  return removed;
}

module.exports = { hostImage, isHosted, pruneHostedImages };
