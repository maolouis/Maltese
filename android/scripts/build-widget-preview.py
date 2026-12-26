#!/usr/bin/env python3
"""
渲染 Android 小组件选择器预览图 `widget_preview.png`（复用 ic_widget_dog.png 与小组件配色/结构）。

仅用于生成 `res/drawable-nodpi/widget_preview.png` 静态资源；生成环境需要 Pillow：
  python android/scripts/build-widget-preview.py
"""
import os
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent
RES_DIR = REPO_ROOT / "android" / "app" / "src" / "main" / "res"
DOG_PATH = RES_DIR / "drawable-nodpi" / "ic_widget_dog.png"
OUT_PATH = RES_DIR / "drawable-nodpi" / "widget_preview.png"


def load_font(size: int, bold: bool = False):
    windir = os.environ.get("WINDIR", r"C:\Windows")
    candidates = [
        Path(windir) / "Fonts" / ("msyhbd.ttc" if bold else "msyh.ttc"),
        Path(windir) / "Fonts" / "simhei.ttf",
    ]
    for p in candidates:
        if p.exists():
            return ImageFont.truetype(str(p), size)
    return ImageFont.load_default()


def main():
    # 2 px / dp，画布 640x320（对应 320dp x 160dp）
    w, h = 640, 320
    s = 2
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    # widget_background.xml: solid #F7FBF8, radius 20dp, stroke 1dp #B9DCC8
    draw.rounded_rectangle(
        [1, 1, w - 2, h - 2], radius=20 * s, fill="#F7FBF8", outline="#B9DCC8", width=2
    )

    pad = 10 * s
    header_y = pad
    header_h = 28 * s

    # ic_widget_dog: 26dp x 26dp = 52x52 px
    dog = Image.open(DOG_PATH).convert("RGBA")
    dog_box = 26 * s
    dog_resized = dog.resize((dog_box, dog_box), Image.Resampling.LANCZOS)
    dog_x = pad
    dog_y = header_y + (header_h - dog_box) // 2
    img.alpha_composite(dog_resized, (dog_x, dog_y))

    title_font = load_font(13 * s, bold=True)
    count_font = load_font(10 * s, bold=True)
    item_font = load_font(12 * s, bold=False)
    status_font = load_font(10 * s, bold=False)
    more_font = load_font(10 * s, bold=True)
    add_font = load_font(14 * s, bold=True)

    def draw_centered_text(x, center_y, text, font, fill):
        bbox = draw.textbbox((0, 0), text, font=font)
        th = bbox[3] - bbox[1]
        ty = int(center_y - th / 2 - bbox[1])
        draw.text((x, ty), text, font=font, fill=fill)
        return bbox[2] - bbox[0]

    header_cy = header_y + header_h // 2

    # 右侧「＋」按钮（24dp x 24dp）
    add_w = 24 * s
    add_x1 = w - pad
    add_x0 = add_x1 - add_w
    draw.rounded_rectangle(
        [add_x0, header_cy - add_w // 2, add_x1, header_cy + add_w // 2],
        radius=10 * s,
        fill="#E2F1E8",
    )
    plus_bbox = draw.textbbox((0, 0), "＋", font=add_font)
    draw.text(
        (add_x0 + (add_w - (plus_bbox[2] - plus_bbox[0])) / 2 - plus_bbox[0],
         header_cy - (plus_bbox[3] - plus_bbox[1]) / 2 - plus_bbox[1]),
        "＋",
        font=add_font,
        fill="#3E7B5B",
    )

    # 浅绿计数胶囊 widget_count_badge
    count_text = "待完成 7 条"
    cb = draw.textbbox((0, 0), count_text, font=count_font)
    cw = cb[2] - cb[0]
    cap_pad_h = 7 * s
    cap_w = cw + 2 * cap_pad_h
    cap_h = 19 * s
    cap_x1 = add_x0 - 6 * s
    cap_x0 = cap_x1 - cap_w
    draw.rounded_rectangle(
        [cap_x0, header_cy - cap_h // 2, cap_x1, header_cy + cap_h // 2],
        radius=cap_h // 2,
        fill="#DDF3E4",
    )
    draw_centered_text(cap_x0 + cap_pad_h, header_cy, count_text, count_font, "#2E6B45")

    draw_centered_text(dog_x + dog_box + 6 * s, header_cy, "Maltese 待办", title_font, "#1E2A22")

    # 中部 5 行静态插槽均分（footer 16dp + marginTop 4dp）
    footer_h = 16 * s
    rows_top = header_y + header_h
    rows_bottom = h - pad - footer_h - 4 * s
    row_h = (rows_bottom - rows_top) / 5.0

    sample = [
        "给小白梳毛",
        "回复朋友消息",
        "买牛奶和鸡蛋",
        "陪小狗散步 20 分钟",
        "整理本周计划",
    ]
    box_size = 12 * s
    for i, text in enumerate(sample):
        cy = rows_top + (i + 0.5) * row_h
        bx0 = pad
        by0 = int(cy - box_size / 2)
        draw.rounded_rectangle(
            [bx0, by0, bx0 + box_size, by0 + box_size],
            radius=4,
            fill="#FFFFFF",
            outline="#7B8F82",
            width=2,
        )
        draw_centered_text(bx0 + box_size + 6 * s, cy, text, item_font, "#1E2A22")

    # 底部状态行：左侧状态 + 右侧「还有 2 条」
    footer_cy = rows_bottom + 4 * s + footer_h // 2
    draw_centered_text(pad, footer_cy, "已同步 14:30", status_font, "#4A5B50")
    more_text = "还有 2 条"
    mb = draw.textbbox((0, 0), more_text, font=more_font)
    mw = mb[2] - mb[0]
    draw_centered_text(w - pad - mw, footer_cy, more_text, more_font, "#2E6B45")

    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    img.save(OUT_PATH, format="PNG")
    print(f"wrote {OUT_PATH} ({OUT_PATH.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
