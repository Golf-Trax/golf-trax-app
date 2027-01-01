"""measure.py <found_maps|nat> [k/n] [limit] : photo signals for every finished open map of that kind -> out/closed/feat/<id>.json,
and a small review picture -> out/closed/cards/<id>.jpg. Resumable: a course with a file is skipped. Fixed random order, so stopping early leaves a random sample."""
import sys, os, json, random, time, numpy as np
from concurrent.futures import ThreadPoolExecutor
import shots, feats
from sample import allowed
from zoom import card_of
R = os.environ.get('GOLFMAP', '/workspace/golfmap') + '/'; O = R + 'out/closed/feat/'; C = R + 'out/closed/cards/'

def measure(m, z=None):
    z = z or shots.grab(m)
    if z is None: return {'nophoto': True}, None
    _, _, cen, gs = shots.frame(m); rows = []
    for j, (g, c) in enumerate(zip(gs, cen)):
        M = feats.ring_mask(shots.outline(m, g), *c); f = feats.one_green(z['chips'][j], M)
        if f is None: continue
        o = feats.one_green(z['chips_old'][j], M) if 'chips_old' in z else None
        f.update({'o_' + a: b for a, b in (o or {}).items()}); rows.append({a: round(float(b), 4) for a, b in f.items()})
    n = feats.features(z, m)
    return {'year': int(z['year']), 'year_old': int(z['year_old']) if 'year_old' in z else None, 'state': m.get('state'), 'greens': rows,
            'course': {k: round(float(n[k]), 4) for k in ('n_good', 'fw_ha_per', 'fw_rough', 'fw_ndvi', 'fw_rough_ratio', 'bk_bright', 'bk_ndvi', 'tees_per', 'n_bunk_per') if k in n}}, z

def one(a):
    src, i = a
    if os.path.exists(O + i + '.json'): return
    for t in range(3):
        try:
            m = json.load(open(f'{R}out/{src}/{i}.json')); f, z = measure(m); f.update(id=i, src=src)
            if z is not None: card_of(z, i[:8]).save(C + i + '.jpg', quality=75)
            json.dump(f, open(O + i + '.tmp', 'w')); os.rename(O + i + '.tmp', O + i + '.json'); return
        except Exception as e:
            err = str(e).split('?')[0][:150]; time.sleep(3 * t + 1)
    print(i, 'ERR', err, flush=True)

def todo(src, k=0, n=1):
    ok = allowed(); ids = sorted(f[:-5] for f in os.listdir(R + 'out/' + src) if f.endswith('.json') and f[:-5] in ok)
    # order by a hash so that courses added later do not reshuffle the list
    ids.sort(key=lambda i: random.Random('closed1' + i).random())
    return [(src, i) for j, i in enumerate(ids) if random.Random('s' + i).randrange(n) == k]

if __name__ == '__main__':
    os.makedirs(O, exist_ok=True); os.makedirs(C, exist_ok=True)
    k, n = map(int, (sys.argv[2] if len(sys.argv) > 2 else '0/1').split('/'))
    L = [a for a in todo(sys.argv[1], k, n) if json.load(open(f'{R}out/{a[0]}/{a[1]}.json')).get('greens')]
    if len(sys.argv) > 3: L = L[:int(sys.argv[3])]
    print(len(L), 'courses', flush=True); t = time.time()
    with ThreadPoolExecutor(6) as p:
        for j, _ in enumerate(p.map(one, L)):
            if j % 100 == 99: print(j + 1, round(time.time() - t), 's', flush=True)
