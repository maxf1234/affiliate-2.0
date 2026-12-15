"""
Download a store's product image and save a clean copy we host ourselves.

Used by Add Deal for Awin deals:
    python3 bot/process_image.py <image-url> <output.jpg>

Why: store CDNs (Shopify behind Cloudflare) send browsers AVIF, which many
phone in-app browsers can't show, so the site fell back to its "?" box. And
product shots are often a small product on a big white canvas (Simpletics'
salt spray is ~90% white), which reads as a blank tile on a white card.

What it does:
  1. Downloads asking for PNG/JPEG only, never AVIF/WebP.
  2. If the background is white, trims the empty margins so the product
     fills the frame, then pads it back to a square with a small margin.
  3. Saves an 800x800 JPEG. Prints the output path on success; exits 1 on
     any failure so the caller can fall back to the original URL.
"""
import io, sys, urllib.request
from PIL import Image

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
SIZE = 800          # output is SIZE x SIZE
MARGIN = 0.06       # space left around the trimmed product, per side
WHITE = 236         # a pixel this bright on every channel counts as background


def load(src):
    if src.startswith("http"):
        req = urllib.request.Request(src, headers={"User-Agent": UA, "Accept": "image/png,image/jpeg;q=0.9,*/*;q=0.1"})
        data = urllib.request.urlopen(req, timeout=30).read()
    else:
        data = open(src, "rb").read()
    im = Image.open(io.BytesIO(data))
    im.load()
    # flatten transparency onto white
    if im.mode in ("RGBA", "LA", "P"):
        im = im.convert("RGBA")
        bg = Image.new("RGBA", im.size, (255, 255, 255, 255))
        bg.alpha_composite(im)
        im = bg
    return im.convert("RGB")


def white_background(im):
    w, h = im.size
    pts = [(2, 2), (w - 3, 2), (2, h - 3), (w - 3, h - 3), (w // 2, 2), (w // 2, h - 3), (2, h // 2), (w - 3, h // 2)]
    return sum(1 for p in pts if min(im.getpixel(p)) >= WHITE) >= 6


def content_box(im):
    """Bounding box of the main product, ignoring small stray marks such as
    a "Bestseller" badge in a corner: columns with little content are
    dropped first, then rows are measured only within the remaining columns."""
    w, h = im.size
    gray = im.convert("L").load()
    fg = [[gray[x, y] < WHITE for x in range(w)] for y in range(h)]
    cols = [sum(fg[y][x] for y in range(h)) for x in range(w)]
    if not max(cols):
        return None
    keep_x = [x for x in range(w) if cols[x] >= 0.12 * max(cols)]
    x0, x1 = min(keep_x), max(keep_x)
    rows = [sum(fg[y][x] for x in range(x0, x1 + 1)) for y in range(h)]
    keep_y = [y for y in range(h) if rows[y] >= 0.02 * max(rows)]
    y0, y1 = min(keep_y), max(keep_y)
    # widen to the product's own faint edges: extend outward only through
    # touching columns that still have content, never across an empty gap
    # (so a badge beside the product is not pulled back in)
    cols_in = [sum(fg[y][x] for y in range(y0, y1 + 1)) for x in range(w)]
    while x0 > 0 and cols_in[x0 - 1] > 0:
        x0 -= 1
    while x1 < w - 1 and cols_in[x1 + 1] > 0:
        x1 += 1
    return (x0, y0, x1 + 1, y1 + 1)


def main(src, out):
    im = load(src)
    if white_background(im):
        # measure on a small copy (fast), apply to the full image
        small = im.copy(); small.thumbnail((300, 300))
        box = content_box(small)
        if box:
            fx, fy = im.width / small.width, im.height / small.height
            im = im.crop((int(box[0] * fx), int(box[1] * fy), int(box[2] * fx + 0.999), int(box[3] * fy + 0.999)))
    else:
        # photo with its own background: centre-crop to a square, no padding
        side = min(im.size)
        im = im.crop(((im.width - side) // 2, (im.height - side) // 2, (im.width + side) // 2, (im.height + side) // 2))
        im = im.resize((SIZE, SIZE), Image.LANCZOS)
        im.save(sys.argv[2], "JPEG", quality=86, optimize=True, progressive=True)
        print(sys.argv[2]); return
    # fit into a square with a margin, on white
    inner = int(SIZE * (1 - 2 * MARGIN))
    im.thumbnail((inner, inner), Image.LANCZOS) if max(im.size) > inner else None
    scale = inner / max(im.size)
    if scale > 1:  # small/trimmed images get scaled up to fill the frame
        im = im.resize((max(1, round(im.width * scale)), max(1, round(im.height * scale))), Image.LANCZOS)
    canvas = Image.new("RGB", (SIZE, SIZE), (255, 255, 255))
    canvas.paste(im, ((SIZE - im.width) // 2, (SIZE - im.height) // 2))
    canvas.save(out, "JPEG", quality=86, optimize=True, progressive=True)
    print(out)


if __name__ == "__main__":
    try:
        main(sys.argv[1], sys.argv[2])
    except Exception as e:  # caller falls back to the original image URL
        print(f"process_image failed: {e}", file=sys.stderr)
        sys.exit(1)
