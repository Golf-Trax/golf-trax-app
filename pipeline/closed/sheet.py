"""sheet.py list.csv start n out.jpg : contact sheet. Each course: whole view (newest), whole view (older, small), 6 greens newest, 6 greens older."""
import sys, os, json, numpy as np, pandas as pd
from PIL import Image, ImageDraw
import shots
R = os.environ.get('GOLFMAP', '/workspace/golfmap') + '/'; D = R + 'out/closed/shots/'
def rgb(a): return np.moveaxis(a[:3], 0, -1)
def fit(a, w, h):
    im = Image.fromarray(rgb(a)); s = min(w / im.width, h / im.height); im = im.resize((max(1, int(im.width * s)), max(1, int(im.height * s))), Image.LANCZOS)
    o = Image.new('RGB', (w, h)); o.paste(im, (0, 0)); return o
def card(i, src, tag, S=330, c=110):
    f = D + i + '.npz'; W = 2 * S + 3 * c
    o = Image.new('RGB', (W, S + 16), (40, 0, 60)); d = ImageDraw.Draw(o)
    if not os.path.exists(f): d.text((5, 2), f'{tag} {i[:8]} NO PHOTO', fill='white'); return o
    z = np.load(f); m = json.load(open(f'{R}out/{src}/{i}.json'))
    # the score and anything machine-made stay off the sheet so labels are blind
    d.text((5, 2), f"{tag}  {i[:8]}  {m.get('state')}  new {z['year']}   |   greens new; last row older {z['year_old'] if 'year_old' in z else '-'}", fill='white')
    o.paste(fit(z['wide'], S, S), (0, 16))
    if 'wide_old' in z: o.paste(fit(z['wide_old'], S, S), (S, 16))
    n = len(z['chips'])
    for k, j in enumerate(np.unique(np.linspace(0, n - 1, min(6, n)).round().astype(int))):
        o.paste(Image.fromarray(rgb(z['chips'][j])).resize((c, c)), (2 * S + (k % 3) * c, 16 + (k // 3) * c))
        if k < 3 and 'chips_old' in z: o.paste(Image.fromarray(rgb(z['chips_old'][j])).resize((c, c)), (2 * S + k * c, 16 + 2 * c))
    return o
def sheet(rows, out, cols=1):
    cs = [card(*r) for r in rows]; w, h = cs[0].size
    o = Image.new('RGB', (w * cols, h * -(-len(cs) // cols)))
    for k, c in enumerate(cs): o.paste(c, ((k % cols) * w, (k // cols) * h))
    o.save(out, quality=88)
if __name__ == '__main__':
    d = pd.read_csv(sys.argv[1]); a, n = int(sys.argv[2]), int(sys.argv[3])
    sheet([(r.id, r.src, f'#{k}') for k, r in zip(range(a, a + n), d.iloc[a:a + n].itertuples())], sys.argv[4], cols=2)
