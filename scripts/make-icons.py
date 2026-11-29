# アプリのアイコン（PNG）を作る: python3 scripts/make-icons.py
from PIL import Image, ImageDraw

def icon(size, path):
    s = size * 4
    img = Image.new("RGB", (s, s), "#0f766e")
    d = ImageDraw.Draw(img)
    # 財布
    m = s * 0.2
    d.rounded_rectangle([m, s * 0.3, s - m, s * 0.74], radius=s * 0.07, fill="#ffffff")
    d.rounded_rectangle([m, s * 0.3, s - m, s * 0.4], radius=s * 0.05, fill="#d8efec")
    d.rounded_rectangle([s * 0.56, s * 0.47, s - m + s * 0.02, s * 0.6], radius=s * 0.04, fill="#0f766e")
    d.ellipse([s * 0.62, s * 0.505, s * 0.68, s * 0.565], fill="#f5b04c")
    img.resize((size, size), Image.LANCZOS).save(path)

icon(192, "src/web/icon-192.png")
icon(512, "src/web/icon-512.png")
icon(180, "src/web/apple-touch-icon.png")
