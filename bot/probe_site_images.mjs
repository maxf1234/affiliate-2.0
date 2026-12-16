// TEMPORARY diagnostic (deleted after use): which deal images fail on the live site.
import { chromium, devices } from 'playwright';
const b = await chromium.launch();
for (const [label, ctxOpts] of [['desktop Chrome', {}], ['iPhone (WebKit-like UA)', { ...devices['iPhone 13'] }]]) {
  const ctx = await b.newContext(ctxOpts); const p = await ctx.newPage();
  const fails = {};
  p.on('response', r => { if (r.request().resourceType() === 'image' && r.status() >= 400) fails[r.url()] = r.status(); });
  p.on('requestfailed', r => { if (r.resourceType() === 'image') fails[r.url()] = r.failure()?.errorText; });
  await p.goto('https://www.dealspulse.co/', { waitUntil: 'networkidle' }); await p.waitForTimeout(2000);
  for (let i = 0; i < 60; i++) { await p.mouse.wheel(0, 1500); await p.waitForTimeout(250); }
  await p.waitForTimeout(3000);
  const r = await p.evaluate(() => {
    const cards = [...document.querySelectorAll('.dp-card')];
    const q = cards.filter(c => c.querySelector('.dp-noimg'));
    const imgs = cards.map(c => c.querySelector('.dp-card-imgwrap img')).filter(Boolean);
    return { cards: cards.length, questionMarks: q.length, loaded: imgs.filter(i => i.complete && i.naturalWidth > 0).length, pending: imgs.filter(i => !i.complete).length,
      qTitles: q.slice(0, 40).map(c => c.querySelector('.dp-card-title')?.innerText.slice(0, 50)) };
  });
  const hosts = {}; for (const u of Object.keys(fails)) { const h = new URL(u).host; hosts[h] = (hosts[h] || 0) + 1; }
  console.log(`== ${label}: ${r.cards} cards | "?" ${r.questionMarks} | loaded ${r.loaded} | still loading ${r.pending}`);
  console.log('   failed image requests by host:', JSON.stringify(hosts));
  Object.entries(fails).slice(0, 8).forEach(([u, e]) => console.log('   FAIL', e, u.slice(0, 120)));
  r.qTitles.forEach(t => console.log('   ?', t));
  await ctx.close();
}
await b.close();
