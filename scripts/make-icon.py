# -*- coding: utf-8 -*-
"""生成漫剧工坊的应用图标。

图形和启动页 / 左上角品牌标是同一个 mark：圆角方块 + 45° 粉→咖渐变 + 三条白线。
这里用超采样画（4 倍尺寸再缩），保证小尺寸下边缘也干净。
"""
import os
import numpy as np
from PIL import Image, ImageDraw

SIZE = 1024
SS = 4                      # 超采样倍数
W = SIZE * SS

PINK = (0xD4, 0x71, 0x8C)   # #D4718C
CARAMEL = (0xC9, 0x90, 0x55)  # #C99055
INK = (0xFF, 0xFD, 0xFA)    # #FFFDFA

# 圆角半径：和 SVG 里 64 视窗 rx=15（占 48 宽块的 23.4%）保持同一比例
RADIUS = int(round(0.234 * W))


def diagonal_gradient(w):
    """45° 线性渐变（左上 -> 右下），逐像素算 t。"""
    y, x = np.mgrid[0:w, 0:w].astype(np.float32)
    t = (x + y) / (2.0 * (w - 1))
    out = np.zeros((w, w, 3), dtype=np.float32)
    for i in range(3):
        out[..., i] = PINK[i] + (CARAMEL[i] - PINK[i]) * t
    return out


def rounded_mask(w, radius):
    """圆角方块的 alpha 掩码（超采样下用 4x 的 draw 再缩）。"""
    m = Image.new('L', (w, w), 0)
    d = ImageDraw.Draw(m)
    d.rounded_rectangle((0, 0, w - 1, w - 1), radius=radius, fill=255)
    return m


def main():
    # 1) 渐变底
    rgb = diagonal_gradient(W)
    base = Image.fromarray(rgb.astype(np.uint8)).convert('RGBA')

    # 2) 圆角裁剪
    mask = rounded_mask(W, RADIUS)
    base.putalpha(mask)

    # 3) 三条白线（比例取自 SVG 的 48×48 内框）
    d = ImageDraw.Draw(base)
    sr = 48.0
    ox = 8.0
    def X(v):  # 内框坐标 -> 全图坐标
        return (v - ox) / sr * W
    def Y(v):
        return (v - ox) / sr * W

    stroke = int(round(3.2 / sr * W))
    cap = stroke / 2.0

    segs = [
        (X(23), Y(20), X(41), Y(20)),
        (X(23), Y(32), X(41), Y(32)),
        (X(23), Y(44), X(34), Y(44)),
    ]
    for x1, y1, x2, y2 in segs:
        d.line((x1, y1, x2, y2), fill=INK, width=stroke)
        # stroke-linecap="round"
        for cx, cy in ((x1, y1), (x2, y2)):
            d.ellipse((cx - cap, cy - cap, cx + cap, cy + cap), fill=INK)

    # 4) 缩到目标尺寸
    icon = base.resize((SIZE, SIZE), Image.LANCZOS)

    # 输出到项目根的 build/（electron-builder 默认的 buildResources 目录）
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    out_dir = os.path.join(root, 'build')
    os.makedirs(out_dir, exist_ok=True)

    png = os.path.join(out_dir, 'icon.png')
    icon.save(png)

    # 5) 多尺寸 ICO（Windows 会在任务栏/资源管理器/标题栏各取不同尺寸）
    sizes = [16, 24, 32, 48, 64, 128, 256]
    icon.save(
        os.path.join(out_dir, 'icon.ico'),
        format='ICO',
        sizes=[(s, s) for s in sizes],
    )

    # 6) 预览图：把各尺寸摆一排，方便肉眼检查小图糊不糊
    pad = 24
    row = []
    for s in (16, 24, 32, 48, 64, 128, 256):
        row.append(icon.resize((s, s), Image.LANCZOS))
    total_w = sum(i.width for i in row) + pad * (len(row) + 1)
    total_h = max(i.height for i in row) + pad * 2
    sheet = Image.new('RGBA', (total_w, total_h), (251, 246, 239, 255))
    x = pad
    for im in row:
        sheet.alpha_composite(im, (x, pad + (max(i.height for i in row) - im.height) // 2))
        x += im.width + pad
    sheet.save(os.path.join(out_dir, 'icon-preview.png'))

    print('icon.png', os.path.getsize(png), 'bytes')
    print('icon.ico', os.path.getsize(os.path.join(out_dir, 'icon.ico')), 'bytes')
    print('sizes', sizes)


if __name__ == '__main__':
    main()
