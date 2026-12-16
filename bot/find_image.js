/**
 * Find a product's picture from its page (og:image, or Amazon's own image
 * markup). Shared by Add Deal and the scraper.
 */

const https = require("https");
const http = require("http");

// Fetch a URL (following redirects) as text. Resolves null on any failure.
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

// Best-effort product image from a page: og:image first, then Amazon's
// hi-res / landing-image markup. Returns an https URL or null.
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

module.exports = { fetchText, findAmazonImage };
