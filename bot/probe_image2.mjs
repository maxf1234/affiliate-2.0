// TEMPORARY diagnostic (deleted after use): live site rendering + bot-style fetch.
import { chromium } from 'playwright';
const IMG = 'https://simpletics.com/cdn/shop/files/1-HERO-WHITE.png?v=1793361271';
for (const [label, accept] of [['bot (axios default)', 'application/json, text/plain, */*'], ['no Accept', null], ['browser', 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8']]) {
  const r = await fetch(IMG, { headers: accept ? { Accept: accept } : {} });
  const b = Buffer.from(await r.arrayBuffer());
  console.log(`FETCH ${label}: ${r.status} ${r.headers.get('content-type')} ${b.length} bytes, magic ${b.subarray(4, 12).toString('latin1').replace(/[^ -~]/g, '.')}`);
}
const b = await chromium.launch();
const p = await b.newPage({ viewport: { width: 1280, height: 900 } });
const failed = []; p.on('requestfailed', r => failed.push(r.url().slice(0, 90) + ' ' + r.failure()?.errorText));
p.on('response', r => { if (/simpletics/.test(r.url())) console.log('SIMPLETICS RESPONSE', r.status(), r.headers()['content-type'], r.url().slice(0, 90)); });
for (const path of ['/14090', '/14089']) {
  await p.goto('https://www.dealspulse.co' + path, { waitUntil: 'networkidle' }); await p.waitForTimeout(2500);
  const info = await p.evaluate(() => {
    const box = document.querySelector('.dp-deal-image');
    const img = box?.querySelector('img');
    return { title: document.querySelector('.dp-deal-info h1')?.innerText, hasImg: !!img, src: img?.getAttribute('src'), naturalWidth: img?.naturalWidth, complete: img?.complete, questionMark: !!box?.querySelector('.dp-noimg') };
  });
  console.log('PAGE', path, JSON.stringify(info));
}
await p.goto('https://www.dealspulse.co/', { waitUntil: 'networkidle' }); await p.waitForTimeout(2000);
await p.fill('.dp-search', 'Sea Salt Spray'); await p.waitForTimeout(1500);
console.log('HOME CARDS', JSON.stringify(await p.evaluate(() => [...document.querySelectorAll('.dp-card')].map(c => ({ t: c.querySelector('.dp-card-title')?.innerText, img: c.querySelector('.dp-card-imgwrap img')?.naturalWidth ?? null, q: !!c.querySelector('.dp-noimg') })))));
console.log('FAILED REQUESTS', JSON.stringify(failed.filter(f => /simpletics|shopify/.test(f))));
await b.close();
