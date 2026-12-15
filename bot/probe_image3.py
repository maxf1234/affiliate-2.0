# TEMPORARY diagnostic (deleted after use): dump small thumbnails of the product's images.
import io, json, base64, urllib.request
from PIL import Image
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36"
def get(u):
    return urllib.request.urlopen(urllib.request.Request(u, headers={"User-Agent": UA, "Accept": "*/*"}), timeout=20).read()
p = json.loads(get("https://simpletics.com/products/salt-spray.js"))
imgs = ["https:" + i if i.startswith("//") else i for i in p["images"]][:8]
for n, u in enumerate(imgs):
    im = Image.open(io.BytesIO(get(u))).convert("RGB")
    px = list(im.resize((64, 64)).getdata()); nw = sum(1 for q in px if min(q) > 235) / len(px)
    t = im.copy(); t.thumbnail((140, 140)); b = io.BytesIO(); t.save(b, "JPEG", quality=70)
    print(f"IMG{n} white={nw:.0%} size={im.size} url={u[:110]}")
    print(f"B64{n} " + base64.b64encode(b.getvalue()).decode())
