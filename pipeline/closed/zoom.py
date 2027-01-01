"""zoom.py out.jpg id[:src] ... : bigger look at a few courses: whole view, 8 greens new and the same 8 older (contrast stretched)."""
import sys, json, os, numpy as np
from PIL import Image, ImageDraw
import shots
from sheet import D, R, rgb
def st(a):
    a = a[:3].astype('float32'); lo, hi = np.percentile(a[:, a.any(0)], [1, 99]) if a.any() else (0, 1)
    return np.moveaxis(np.clip((a - lo) / max(hi - lo, 1) * 255, 0, 255).astype('uint8'), 0, -1)
def card_of(z, tag, S=560, c=186):
    """Whole view, then up to 8 greens: newest on top, the same greens in the older photo below."""
    h = 2 * c; o = Image.new('RGB', (S + 8 * c, h + 16), (40, 0, 60))
    im = Image.fromarray(st(z['wide'])); s = min(S / im.width, h / im.height); o.paste(im.resize((int(im.width * s), int(im.height * s)), Image.LANCZOS), (0, 16))
    for k in range(min(8, len(z['chips']))):
        for y, key in ((16, 'chips'), (16 + c, 'chips_old')):
            if key in z: o.paste(Image.fromarray(st(z[key][k])).resize((c, c), Image.BICUBIC), (S + k * c, y))
    ImageDraw.Draw(o).text((5, 2), f"{tag} new {z['year']} old {z['year_old'] if 'year_old' in z else '-'}", fill='white')
    return o
def big(i, tag): return card_of(np.load(D + i + '.npz'), f'{tag} {i[:8]}')
if __name__ == '__main__':
    import pandas as pd
    rows = []
    d = pd.read_csv(sys.argv[2])
    for k in sys.argv[3].split(','): rows.append((d.id[int(k)], '#' + k))
    cs = [big(*r) for r in rows]; o = Image.new('RGB', (cs[0].width, sum(c.height for c in cs))); y = 0
    for c in cs: o.paste(c, (0, y)); y += c.height
    o.save(sys.argv[1], quality=88)
