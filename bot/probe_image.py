# TEMPORARY diagnostic: why an Awin/Shopify deal image doesn't show. Deleted after use.
import io, json, sys, urllib.request
from PIL import Image

IMG = "https://simpletics.com/cdn/shop/files/1-HERO-WHITE.png?v=1793361271"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"

def get(url, referer=None):
    h = {"User-Agent": UA, "Accept": "image/avif,image/webp,image/png,image/*,*/*"}
    if referer: h["Referer"] = referer
    try:
        r = urllib.request.urlopen(urllib.request.Request(url, headers=h), timeout=20)
        return r.status, r.headers.get("content-type"), r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.headers.get("content-type"), b""

for ref in (None, "https://www.dealspulse.co/", "https://dealspulse.co/14090"):
    s, ct, body = get(IMG, ref)
    print(f"HOTLINK referer={ref!r}: status {s} {ct} {len(body)} bytes")

s, ct, body = get(IMG)
im = Image.open(io.BytesIO(body)); print("IMAGE:", im.format, im.mode, im.size)
rgba = im.convert("RGBA"); px = list(rgba.getdata()); n = len(px)
transparent = sum(1 for p in px if p[3] < 20)
opaque = [p for p in px if p[3] >= 20]
print(f"  transparent pixels: {100*transparent/n:.1f}%")
if opaque:
    avg = tuple(sum(p[i] for p in opaque)//len(opaque) for i in range(3))
    nearwhite = sum(1 for p in opaque if min(p[:3]) > 235)
    print(f"  visible pixels: avg colour {avg}, near-white {100*nearwhite/len(opaque):.1f}%")
# how it looks on a white card
bg = Image.new("RGBA", rgba.size, (255,255,255,255)); bg.alpha_composite(rgba)
flat = list(bg.convert("RGB").getdata()); nw = sum(1 for p in flat if min(p) > 235)
print(f"  ON A WHITE CARD: {100*nw/len(flat):.1f}% of the picture is near-white")

# Per-scent images from the store's product data (Shopify exposes /products/<handle>.js)
for link_variant in ("salt-spray",):
    s, ct, body = get(f"https://simpletics.com/products/{link_variant}.js")
    print(f"PRODUCT JSON {link_variant}: status {s}")
    if s == 200:
        p = json.loads(body)
        print("  product featured_image:", p.get("featured_image"))
        print("  images:", len(p.get("images", [])))
        for v in p.get("variants", []):
            fi = (v.get("featured_image") or {}).get("src")
            print(f"  variant {v['id']} {v.get('title')!r}: price {v.get('price')} compare {v.get('compare_at_price')} image {fi}")
