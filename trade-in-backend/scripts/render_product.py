#!/usr/bin/env python3
"""Render a product image for a device no licensed photograph exists for.

The catalogue's tiles are clean product renders: device only, transparent background,
300x420, screen lit with a colourful wallpaper, laptops open at a three-quarter angle.
The old fallbacks (a phone outline for everything, laptops included) read as a missing
image. This draws the actual product the same way the photographs show it:

  * laptop  — open clamshell in perspective: lid with thin bezels and webcam, lit screen,
              keyboard (with a number pad on 17" models), trackpad, base edge, shadow.
  * tablet  — all-screen front (uniform bezels, camera on the top edge) or the older
              home-button front.
  * phone   — all-screen front with a punch-hole or island.

Proportions come from the model's real screen size and aspect ratio (SPECS). Not a
photograph and not claiming to be: when Commons or the shop has a real photo
(fetch_commons_images.py, import_shop_photos.py) it should replace this file.

    python3 scripts/render_product.py dell-latitude-7450 hp-17-by2008ca ipad-mini-a20-pro
    python3 scripts/render_product.py --list
"""
from __future__ import annotations

import argparse
import math
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

OUT = Path(__file__).resolve().parent.parent.parent / "trade-in-platform" / "public" / "devices"
CANVAS = (300, 420)
SS = 4  # supersampling

# kind, body colour, key colour, screen aspect (w/h), numpad, wallpaper palette
SPECS: dict[str, dict] = {
    "dell-latitude-7450": {"kind": "laptop", "body": (78, 81, 88), "keys": (24, 25, 28),
                           "aspect": 16 / 10, "numpad": False, "palette": "dusk",
                           "note": "14in 16:10, Titan Gray aluminium"},
    "hp-17-by2008ca": {"kind": "laptop", "body": (196, 199, 204), "keys": (40, 42, 46),
                       "aspect": 16 / 9, "numpad": True, "palette": "ocean",
                       "note": "17.3in 16:9 with number pad, natural silver"},
    "ipad-mini-a20-pro": {"kind": "tablet", "body": (92, 95, 102), "mm": (134.8, 195.4),
                          "front": "flat", "palette": "aurora",
                          "note": "8.3in all-screen, iPad mini (A17 Pro) footprint"},
}

PALETTES = {
    "dusk": [(28, 10, 60), (120, 40, 160), (240, 90, 150), (255, 170, 110)],
    "ocean": [(4, 20, 60), (10, 90, 170), (40, 190, 220), (190, 240, 255)],
    "aurora": [(20, 30, 70), (60, 200, 170), (90, 150, 250), (150, 90, 230)],
}


# ── helpers ────────────────────────────────────────────────────────────────────
def lerp(a, b, t):
    return a + (b - a) * t


def qpt(q, u, v):
    """Bilinear point inside quad q = [TL, TR, BR, BL] at (u across, v down)."""
    top = (lerp(q[0][0], q[1][0], u), lerp(q[0][1], q[1][1], u))
    bot = (lerp(q[3][0], q[2][0], u), lerp(q[3][1], q[2][1], u))
    return (lerp(top[0], bot[0], v), lerp(top[1], bot[1], v))


def subquad(q, u0, v0, u1, v1):
    return [qpt(q, u0, v0), qpt(q, u1, v0), qpt(q, u1, v1), qpt(q, u0, v1)]


def S(p):
    return (p[0] * SS, p[1] * SS)


def persp_coeffs(dst, src):
    """Coefficients for Image.transform(PERSPECTIVE): output quad dst -> input quad src."""
    A, B = [], []
    for (x, y), (X, Y) in zip(dst, src):
        A.append([x, y, 1, 0, 0, 0, -X * x, -X * y]); B.append(X)
        A.append([0, 0, 0, x, y, 1, -Y * x, -Y * y]); B.append(Y)
    return np.linalg.solve(np.array(A, float), np.array(B, float)).tolist()


def wallpaper(w: int, h: int, palette: str) -> Image.Image:
    """Flowing ribbons of light, the look of a current OS wallpaper."""
    cols = PALETTES[palette]
    yy, xx = np.mgrid[0:h, 0:w].astype(float)
    t = (xx / w * 0.55 + yy / h * 0.45)
    base = np.zeros((h, w, 3))
    for i in range(3):
        c0, c1 = np.array(cols[0], float), np.array(cols[1], float)
        base[..., i] = c0[i] + (c1[i] - c0[i]) * t
    img = Image.fromarray(base.clip(0, 255).astype(np.uint8)).convert("RGBA")
    glow = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(glow)
    for amp, ph, width, col in [(0.22, 0.0, 0.16, cols[2]), (0.18, 1.7, 0.10, cols[3]), (0.12, 3.1, 0.07, cols[2])]:
        # a ribbon is a filled band around a smooth centre curve (thick PIL lines break up
        # into teeth at the joins on large canvases)
        n, top, bot = 160, [], []
        for i in range(n + 1):
            t = i / n
            x = w * (-0.1 + 1.2 * t)
            y = h * (0.55 - 0.25 * t + amp * math.sin(t * math.pi * 1.6 + ph))
            dy = h * (-0.25 + amp * math.pi * 1.6 * math.cos(t * math.pi * 1.6 + ph)) / (w * 1.2)
            nx, ny = -dy / math.hypot(1, dy), 1 / math.hypot(1, dy)
            half = h * width / 2 * (0.6 + 0.4 * math.sin(t * math.pi))
            top.append((x + nx * half, y - ny * half))
            bot.append((x - nx * half, y + ny * half))
        d.polygon(top + bot[::-1], fill=(*col, 210))
    sharp = glow.filter(ImageFilter.GaussianBlur(h * 0.008))
    soft = glow.filter(ImageFilter.GaussianBlur(h * 0.04))
    return Image.alpha_composite(Image.alpha_composite(img, soft), sharp)


def shade(c, k):
    return tuple(max(0, min(255, int(v * k))) for v in c)


def paste_persp(canvas: Image.Image, tex: Image.Image, quad) -> Image.Image:
    dst = [S(p) for p in quad]
    src = [(0, 0), (tex.width, 0), (tex.width, tex.height), (0, tex.height)]
    warped = tex.transform(canvas.size, Image.PERSPECTIVE, persp_coeffs(dst, src), Image.BICUBIC)
    mask = Image.new("L", canvas.size, 0)
    ImageDraw.Draw(mask).polygon(dst, fill=255)
    warped.putalpha(Image.composite(warped.getchannel("A"), Image.new("L", canvas.size, 0), mask))
    return Image.alpha_composite(canvas, warped)


# ── laptop ────────────────────────────────────────────────────────────────────
def render_laptop(spec: dict) -> Image.Image:
    W, H = CANVAS[0] * SS, CANVAS[1] * SS
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    body, keys = spec["body"], spec["keys"]
    # hinge, lid and base corners (final-canvas px). Lid height follows the real aspect.
    H1, H2 = (40, 250), (204, 214)
    lid_h = 128 * (1.6 / spec["aspect"]) ** 0.85
    tilt = (-6, -lid_h)
    T1, T2 = (H1[0] + tilt[0], H1[1] + tilt[1]), (H2[0] + tilt[0] * 0.6, H2[1] + tilt[1] * 0.92)
    F1, F2 = (96, 304), (266, 254)
    base = [H1, H2, F2, F1]
    lid = [T1, T2, H2, H1]

    # floor shadow
    sh = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    ImageDraw.Draw(sh).polygon([S((F1[0] - 6, F1[1] + 10)), S((F2[0] + 8, F2[1] + 6)),
                                S((H2[0] + 14, H2[1] + 4)), S((H1[0] - 10, H1[1] + 8))], fill=(0, 0, 0, 90))
    img = Image.alpha_composite(img, sh.filter(ImageFilter.GaussianBlur(SS * 7)))
    d = ImageDraw.Draw(img)

    # base: front edge thickness, then the deck
    th = 6
    d.polygon([S(F1), S(F2), S((F2[0], F2[1] + th)), S((F1[0], F1[1] + th))], fill=(*shade(body, 0.62), 255))
    d.polygon([S(H1), S(F1), S((F1[0], F1[1] + th)), S((H1[0], H1[1] + th))], fill=(*shade(body, 0.55), 255))
    d.polygon([S(p) for p in base], fill=(*body, 255))
    # subtle deck gradient (lighter toward the hinge)
    grad = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    gd = ImageDraw.Draw(grad)
    for i in range(12):
        q = subquad(base, 0, i / 12, 1, (i + 1) / 12)
        gd.polygon([S(p) for p in q], fill=(255, 255, 255, int(26 * (1 - i / 12))))
    img = Image.alpha_composite(img, grad)
    d = ImageDraw.Draw(img)

    # keyboard well + keys
    kq = subquad(base, 0.10, 0.07, 0.94 if spec["numpad"] else 0.90, 0.50)
    d.polygon([S(p) for p in kq], fill=(*shade(body, 0.82), 255))
    rows, cols = 6, (19 if spec["numpad"] else 14)
    for r in range(rows):
        for c in range(cols):
            if spec["numpad"] and c == 15:
                continue  # gap before the number pad
            u0, u1 = (c + 0.17) / cols, (c + 0.83) / cols
            v0, v1 = (r + 0.22) / rows, (r + 0.78) / rows
            if r == rows - 1 and 4 <= c <= 9:      # space bar
                if c != 4:
                    continue
                u1 = (9 + 0.83) / cols
            d.polygon([S(p) for p in subquad(kq, u0, v0, u1, v1)], fill=(*keys, 255))
    # trackpad (offset left on numpad models, as on the real machine)
    tc = 0.43 if spec["numpad"] else 0.50
    tq = subquad(base, tc - 0.15, 0.58, tc + 0.15, 0.90)
    d.polygon([S(p) for p in tq], fill=(*shade(body, 1.06), 255), outline=(*shade(body, 0.7), 255))

    # lid back edge (thickness, visible on the left) then the lid face
    d.polygon([S(T1), S(H1), S((H1[0] - 3, H1[1] + 1)), S((T1[0] - 3, T1[1] + 1))], fill=(*shade(body, 0.5), 255))
    d.polygon([S(p) for p in lid], fill=(14, 15, 18, 255))
    scr = subquad(lid, 0.035, 0.05, 0.965, 0.93)
    tex = wallpaper(1600, int(1600 / spec["aspect"]), spec["palette"])
    img = paste_persp(img, tex, scr)
    d = ImageDraw.Draw(img)
    cam = qpt(lid, 0.5, 0.025)
    d.ellipse([S((cam[0] - 1.1, cam[1] - 1.1)), S((cam[0] + 1.1, cam[1] + 1.1))], fill=(40, 44, 52, 255))
    # chin with hinge shadow
    chin = subquad(lid, 0, 0.93, 1, 1)
    d.polygon([S(p) for p in chin], fill=(20, 21, 24, 255))
    # glass reflection across the screen
    gl = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    ImageDraw.Draw(gl).polygon([S(p) for p in (qpt(scr, 0.0, 0.25), qpt(scr, 0.55, 0.0),
                                               qpt(scr, 0.75, 0.0), qpt(scr, 0.0, 0.62))], fill=(255, 255, 255, 18))
    img = Image.alpha_composite(img, gl)
    return img.resize(CANVAS, Image.LANCZOS)


# ── tablet / phone fronts ─────────────────────────────────────────────────────
def render_front(spec: dict) -> Image.Image:
    W, H = CANVAS[0] * SS, CANVAS[1] * SS
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    wmm, hmm = spec["mm"]
    ratio = hmm / wmm
    bh = int(H * 0.84)
    bw = int(bh / ratio)
    if bw > W * 0.88:
        bw = int(W * 0.88); bh = int(bw * ratio)
    x0, y0 = (W - bw) // 2, (H - bh) // 2
    x1, y1 = x0 + bw, y0 + bh
    flat = spec.get("front", "flat") == "flat"
    rad = int(bw * (0.085 if flat else 0.06))

    sh = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    ImageDraw.Draw(sh).rounded_rectangle([x0 + bw * 0.05, y1 - bh * 0.015, x1 - bw * 0.05, y1 + bh * 0.03],
                                         radius=rad, fill=(0, 0, 0, 80))
    img = Image.alpha_composite(img, sh.filter(ImageFilter.GaussianBlur(SS * 6)))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([x0, y0, x1, y1], radius=rad, fill=(*shade(spec["body"], 1.0), 255))      # metal rim
    e = max(2, int(bw * 0.012))
    d.rounded_rectangle([x0 + e, y0 + e, x1 - e, y1 - e], radius=rad - e, fill=(10, 10, 12, 255))  # glass
    bz = bw * (0.062 if flat else 0.055)
    top, bot = (bz, bz) if flat else (bh * 0.075, bh * 0.105)
    s = (int(x0 + bz), int(y0 + top), int(x1 - bz), int(y1 - bot))
    # ribbons are designed for a landscape panel; a portrait screen gets one rotated
    tex = wallpaper(s[3] - s[1], s[2] - s[0], spec["palette"]).rotate(90, expand=True)
    m = Image.new("L", tex.size, 0)
    ImageDraw.Draw(m).rounded_rectangle([0, 0, tex.width - 1, tex.height - 1], radius=int(rad * 0.55), fill=255)
    img.paste(tex, (s[0], s[1]), m)
    d = ImageDraw.Draw(img)
    cx = (x0 + x1) / 2
    r = bw * 0.012
    d.ellipse([cx - r, y0 + top / 2 - r, cx + r, y0 + top / 2 + r], fill=(34, 38, 46, 255))
    if not flat:
        r2 = bw * 0.06
        cy = y1 - bot / 2
        d.ellipse([cx - r2, cy - r2, cx + r2, cy + r2], outline=(120, 124, 130, 255), width=max(2, int(bw * 0.007)))
    gl = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    ImageDraw.Draw(gl).polygon([(s[0], s[1] + (s[3] - s[1]) * 0.3), (s[2], s[1]), (s[2], s[1] + (s[3] - s[1]) * 0.12),
                                (s[0], s[1] + (s[3] - s[1]) * 0.55)], fill=(255, 255, 255, 14))
    img = Image.alpha_composite(img, gl)
    return img.resize(CANVAS, Image.LANCZOS)


def render(slug: str) -> Image.Image:
    spec = SPECS[slug]
    return render_laptop(spec) if spec["kind"] == "laptop" else render_front(spec)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("slugs", nargs="*")
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--out-dir", default=str(OUT))
    a = ap.parse_args()
    if a.list or not a.slugs:
        for k, v in SPECS.items():
            print(f"{k:24s} {v['kind']:7s} {v['note']}")
        return 0
    out = Path(a.out_dir)
    out.mkdir(parents=True, exist_ok=True)
    for slug in a.slugs:
        if slug not in SPECS:
            print(f"no spec for {slug} — add it to SPECS", file=sys.stderr)
            return 1
        render(slug).save(out / f"{slug}.png", optimize=True)
        print(f"{slug}: {out / (slug + '.png')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
