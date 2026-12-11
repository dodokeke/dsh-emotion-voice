"""Render the 180x180 market tile from icon.svg's design (Pillow)."""
import sys
from PIL import Image, ImageDraw

SIZE = 180
SS = 4  # supersample for smooth edges
W = SIZE * SS
k = W / 64.0  # icon.svg is a 64x64 viewBox


def s(v):
    return v * k


img = Image.new("RGBA", (W, W), (0, 0, 0, 0))
d = ImageDraw.Draw(img)

# rounded square background #1f6feb
d.rounded_rectangle([0, 0, W - 1, W - 1], radius=s(14), fill=(31, 111, 235, 255))

# speaker body
d.polygon(
    [
        (s(16), s(27)),
        (s(23), s(27)),
        (s(32), s(19)),
        (s(32), s(45)),
        (s(23), s(37)),
        (s(16), s(37)),
    ],
    fill=(255, 255, 255, 255),
)

# two sound-wave arcs
d.arc([s(28), s(22), s(48), s(42)], start=-55, end=55, fill=(255, 255, 255, 255), width=int(s(3.4)))
d.arc([s(25.5), s(13), s(63.5), s(51)], start=-48, end=48, fill=(255, 255, 255, 191), width=int(s(3.4)))

# accent dot
r = s(2.6)
cx, cy = s(50), s(32)
d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(154, 208, 255, 255))

out = sys.argv[1] if len(sys.argv) > 1 else "icon-180.png"
img.resize((SIZE, SIZE), Image.LANCZOS).save(out, "PNG", optimize=True)
print(f"wrote {out}")
