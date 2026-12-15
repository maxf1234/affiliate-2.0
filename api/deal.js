/**
 * Vercel serverless function — generates Open Graph meta tags per deal
 * URLs: /share/deal/:id          (rewritten to /api/deal?id=:id)
 *       /<code>, e.g. /14090   (short links the bot posts; /api/deal?code=)
 *       /<dealId>              (older short links; /api/deal?id=)
 * WhatsApp/social crawlers hit this to get the preview image and title.
 */

const https = require("https");

function fetchDeals() {
  return new Promise((resolve) => {
    const url = "https://raw.githubusercontent.com/maxf1234/affiliate-2.0/main/public/deals.json";
    https.get(url, res => {
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { resolve([]); }
      });
    }).on("error", () => resolve([]));
  });
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

module.exports = async (req, res) => {
  const { id, code } = req.query;
  const deals = await fetchDeals();
  const deal = code
    ? deals.find(d => String(d.code) === String(code))
    : deals.find(d => d.id === id);
  const siteUrl = "https://" + req.headers.host;

  if (!deal) {
    // Deal rotated off the site (old WhatsApp/social link). A short link goes
    // to the deal route, which shows the "expired" page with a way back;
    // anything else goes to the homepage instead of a dead 404.
    const key = code || (req.query.short ? id : null);
    res.writeHead(302, { Location: siteUrl + (key ? "/#/deal/" + encodeURIComponent(key) : "/") });
    res.end();
    return;
  }

  // Channel attribution: /share/deal/:id?src=wa (bot links) tags the visit
  // so the deal page's Buy button reports the right source to /api/go.
  const src = ["wa", "share", "site", "deal"].includes(req.query.src) ? req.query.src : "share";
  const shareUrl = code
    ? siteUrl + "/" + encodeURIComponent(code)
    : siteUrl + "/share/deal/" + encodeURIComponent(deal.id);
  const hashUrl = siteUrl + "/#/deal/" + encodeURIComponent(deal.id) + "?src=" + src;

  // Compute savings for display
  const hasSavings = deal.originalPrice > 0 && deal.originalPrice > deal.dealPrice && deal.dealPrice > 0;
  const savings = hasSavings ? (deal.originalPrice - deal.dealPrice).toFixed(2) : null;
  const pctOff = hasSavings ? Math.round((1 - deal.dealPrice / deal.originalPrice) * 100) : null;

  const priceStr = deal.dealPrice > 0 ? "$" + deal.dealPrice.toFixed(2) : "Great Deal";
  const title = escapeHtml(
    "\uD83D\uDD25 " + deal.title + " \u2013 " + priceStr
  );
  const description = escapeHtml(
    (hasSavings ? "Save $" + savings + " (" + pctOff + "% OFF). " : "") +
    "Tap to view the deal."
  );

  // Use the real product image, routed through our own image proxy so
  // crawlers that won't hotlink from Amazon still get it from our domain.
  // No image -> no image tags (never a stock photo in place of the product).
  // Amazon images go through our proxy (crawlers won't hotlink Amazon);
  // other stores' images (e.g. Shopify) are linked directly, since the
  // proxy only allows Amazon hosts.
  const isAmazonImage = /^https:\/\/[^/]*(media-amazon\.com|images-amazon\.com|ssl-images-amazon\.com)\//.test(deal.image || "");
  const image = !deal.image ? null : escapeHtml(isAmazonImage
    ? siteUrl + "/api/img?u=" + encodeURIComponent(deal.image)
    : deal.image.replace(/^http:\/\//, "https://"));

  res.setHeader("Content-Type", "text/html");
  // Let crawlers cache, but allow refresh
  res.setHeader("Cache-Control", "public, max-age=300");
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <meta name="description" content="${description}" />

  <!-- Open Graph (WhatsApp, Facebook) -->
  <meta property="og:type" content="product" />
  <meta property="og:title" content="${title}" />
  <meta property="og:description" content="${description}" />
${image ? `  <meta property="og:image" content="${image}" />
  <meta property="og:image:secure_url" content="${image}" />` : ""}
  <meta property="og:url" content="${shareUrl}" />
  <meta property="og:site_name" content="DealsPulse" />

  <!-- Twitter -->
  <meta name="twitter:card" content="${image ? "summary_large_image" : "summary"}" />
  <meta name="twitter:title" content="${title}" />
  <meta name="twitter:description" content="${description}" />
${image ? `  <meta name="twitter:image" content="${image}" />` : ""}

  <!-- Send real visitors to the deal page after crawlers read the meta tags -->
  <meta http-equiv="refresh" content="0;url=${hashUrl}" />
  <script>window.location.href = "${hashUrl}";</script>
</head>
<body>
  <p>Redirecting to deal... <a href="${hashUrl}">Click here</a></p>
</body>
</html>`);
};
