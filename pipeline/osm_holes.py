"""Pull golf=hole lines (and golf=pin nodes met on the way) out of the public OSM planet file on S3
without storing it: stream byte ranges, skip blobs whose string table lacks golf/hole, then look up node places.

Nothing is written until node places are known and every line near a withheld test course is dropped.
Usage: osm_holes.py OUT.parquet [workers]
"""
import ctypes, json, os, struct, subprocess, sys, tempfile, time, zlib
import multiprocessing as mp
from concurrent.futures import ThreadPoolExecutor
import numpy as np
import requests

URL = 'https://osm-pds.s3.amazonaws.com/planet-latest.osm.pbf'
D = os.environ.get('GOLFMAP_DATA', '/workspace/golfmap/data')
CHUNK = 32 << 20
MARK = b'\x0a\x07OSMData'
THREADS = 6
_s = None
ETAG = None


def _lib():
    """Compile the small C scanner once into a temp folder."""
    src = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'osm_scan.c')
    so = os.path.join(tempfile.mkdtemp(), 'osm_scan.so')
    subprocess.check_call(['gcc', '-O2', '-shared', '-fPIC', '-o', so, src])
    L = ctypes.CDLL(so)
    L.scan_ways.argtypes = [ctypes.c_char_p, ctypes.c_long, ctypes.c_uint64, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_long]
    L.scan_ways.restype = ctypes.c_long
    return L


LIB = _lib()


def get(a, b):
    """Bytes [a, b)."""
    global _s
    if _s is None:
        _s = requests.Session()
        _s.mount('https://', requests.adapters.HTTPAdapter(pool_maxsize=32))
    for k in range(8):
        try:
            h = {'Range': f'bytes={a}-{b - 1}'}
            if ETAG:
                h['If-Match'] = ETAG          # the file must not change under us
            r = _s.get(URL, headers=h, timeout=60)
            if r.status_code == 412:
                raise SystemExit('planet file was replaced during the run')
            if r.status_code == 206 and len(r.content) == b - a:
                return r.content
        except requests.RequestException:
            pass
        time.sleep(1 + 2 * k)
    raise IOError(f'range {a}-{b} failed')


def varint(b, i):
    r = s = 0
    while True:
        c = b[i]; i += 1
        r |= (c & 127) << s
        if c < 128:
            return r, i
        s += 7


def fields(b, i=0, e=None):
    """Yield (field number, value) where value is an int or a memory slice."""
    e = len(b) if e is None else e
    while i < e:
        k, i = varint(b, i)
        w = k & 7
        if w == 0:
            v, i = varint(b, i)
        elif w == 2:
            n, i = varint(b, i)
            v = b[i:i + n]; i += n
        elif w == 1:
            v = b[i:i + 8]; i += 8
        else:
            v = b[i:i + 4]; i += 4
        yield k >> 3, v


def varints(b):
    """Packed varints -> uint64 array."""
    a = np.frombuffer(b, np.uint8)
    if not a.size:
        return np.zeros(0, np.uint64)
    end = np.flatnonzero(a < 128)
    start = np.r_[0, end[:-1] + 1]
    pos = np.arange(a.size) - np.repeat(start, end - start + 1)
    return np.add.reduceat((a & 127).astype(np.uint64) << (7 * pos).astype(np.uint64), start)


def zigzag(u):
    return (u >> np.uint64(1)).astype(np.int64) ^ -(u & np.uint64(1)).astype(np.int64)


def blobs(buf, base, stop, size):
    """Yield compressed blob bodies whose header starts in [base, stop); buf starts at base and may be extended."""
    i = 0
    while True:                                     # first real header
        i = buf.find(MARK, i)
        if i < 0:
            return
        if i >= 4 and struct.unpack('>I', buf[i - 4:i])[0] < 64:
            i -= 4
            break
        i += 1
    while base + i < stop:
        if i + 80 > len(buf) and base + len(buf) < size:
            buf += get(base + len(buf), min(size, base + len(buf) + (1 << 20)))
        if i + 4 > len(buf):
            return
        n = struct.unpack('>I', buf[i:i + 4])[0]
        h = dict(fields(buf[i + 4:i + 4 + n]))
        if h.get(1) != b'OSMData':
            raise ValueError('lost blob framing')
        j = i + 4 + n
        e = j + h[3]
        if e > len(buf):
            buf += get(base + len(buf), base + e)
        yield buf[j:e]
        i = e


def unzip(blob):
    d = dict(fields(blob))
    if 3 in d:
        return zlib.decompress(d[3])
    if 1 in d:
        return d[1]
    raise ValueError(f'unsupported compression {list(d)}')


def first(raw):
    """(kind, first id) of a PrimitiveBlock."""
    i = 0
    while i < len(raw):
        k, i = varint(raw, i)
        if k & 7 == 0:
            _, i = varint(raw, i); continue
        n, i = varint(raw, i)
        if k >> 3 != 2:
            i += n; continue
        g, i = varint(raw, i)
        _, i = varint(raw, i)
        g >>= 3
        if g == 2:
            k, i = varint(raw, i)
            _, i = varint(raw, i)
            v, i = varint(raw, i)
            return 'n', (v >> 1) ^ -(v & 1)
        k, i = varint(raw, i)
        v, i = varint(raw, i)
        return {1: 'n', 3: 'w', 4: 'r'}.get(g, '?'), v
    raise IndexError('block start is truncated')


def probe(off, size):
    for n in (4 << 20, 36 << 20):                  # blobs run to a few MB, 32 MB at most
        b = get(off, min(size, off + n))
        for bl in blobs(b, off, size, size):
            return first(unzip(bl))
    return None, None


def boundary(size, test):
    """Smallest offset (to 4 MB) where the next blob satisfies test(kind, id)."""
    lo, hi = 0, size
    while hi - lo > 4 << 20:
        m = (lo + hi) // 2
        k, i = probe(m, size)
        lo, hi = (lo, m) if k is None or test(k, i) else (m, hi)
    return lo


def ways_in(raw):
    """golf=hole ways in a block: (id, tags, node refs)."""
    st, groups = [], []
    for f, v in fields(raw):
        if f == 1:
            st = [s for _, s in fields(v)]
        elif f == 2:
            groups.append(v)
    try:
        g, h = st.index(b'golf'), st.index(b'hole')
    except ValueError:
        return []
    out = []
    for gr in groups:
        if gr[:1] != b'\x1a':                          # field 3 = ways
            continue
        pos = np.zeros(2 * 65536, np.int64)
        n = LIB.scan_ways(gr, len(gr), g, h, pos.ctypes.data, 65536)
        if not 0 <= n <= 65536:
            raise ValueError('bad way group')
        for a, m in pos[:2 * n].reshape(-1, 2).tolist():
            d = dict(fields(gr[a:a + m]))
            tags = {st[x].decode(): st[y].decode() for x, y in zip(varints(d[2]).tolist(), varints(d[3]).tolist())}
            out.append((d[1], tags, np.cumsum(zigzag(varints(d.get(8, b'')))).tolist()))
    return out


def dense(raw, want):
    """({id: (lon, lat)} for wanted ids, golf=pin nodes) in a node block."""
    st, groups, gran, la0, lo0 = None, [], 100, 0, 0
    for f, v in fields(raw):
        if f == 1: st = v
        elif f == 2: groups.append(v)
        elif f == 17: gran = v
        elif f == 19: la0 = v
        elif f == 20: lo0 = v
    res, pins = {}, []
    haspin = b'\x0a\x03pin' in st and b'\x0a\x04golf' in st
    for g in groups:
        for f, v in fields(g):
            if f != 2:
                continue
            d = dict(fields(v))
            ids = np.cumsum(zigzag(varints(d[1])))
            a, b = np.searchsorted(want, [ids[0], ids[-1] + 1])
            hit = np.flatnonzero(np.isin(ids, want[a:b])) if b > a else []
            pi = []
            if haspin:
                S = [s for _, s in fields(st)]
                kv = varints(d.get(10, b'')).astype(np.int64)
                G, P = S.index(b'golf'), S.index(b'pin')
                z = np.flatnonzero(kv == 0)             # each node's run is key,val,...,0
                for c in np.flatnonzero((kv[:-1] == G) & (kv[1:] == P)).tolist():
                    n = int(np.searchsorted(z, c))
                    s0 = int(z[n - 1]) + 1 if n else 0
                    if (c - s0) % 2 == 0:
                        r = kv[s0:int(z[n])].tolist()
                        pi.append((n, {S[x].decode(): S[y].decode() for x, y in zip(r[::2], r[1::2])}))
            if len(hit) or pi:
                la = (np.cumsum(zigzag(varints(d[8]))) * gran + la0) * 1e-9
                lo = (np.cumsum(zigzag(varints(d[9]))) * gran + lo0) * 1e-9
                for h in hit:
                    res[int(ids[h])] = (float(lo[h]), float(la[h]))
                for n, t in pi:
                    pins.append((int(ids[n]), float(lo[n]), float(la[n]), t))
    return res, pins


def do_ways(a):
    off, stop, size = a
    out, n = [], 0
    for bl in blobs(get(off, min(size, stop + 64)), off, stop, size):
        raw = unzip(bl); n += 1
        if b'\x0a\x04golf' in raw and b'\x0a\x04hole' in raw:
            out += ways_in(raw)
    return out, n, stop - off


WANT = None
def do_nodes(a):
    off, stop, size = a
    res, pins = {}, []
    bs = list(blobs(get(off, min(size, stop + 64)), off, stop, size))
    for bl in bs:
        raw = unzip(bl)
        k, i = first(raw)
        if k != 'n':
            continue
        r, p = dense(raw, WANT)
        res.update(r); pins += p
    return (res, pins), len(bs), stop - off


def _thread_main(fn, q_in, q_out):
    with ThreadPoolExecutor(THREADS) as ex:
        def loop():
            while True:
                j = q_in.get()
                if j is None:
                    return
                try:
                    q_out.put(('ok', fn(j)))
                except BaseException as e:
                    q_out.put(('err', (j, repr(e))))
        for f in [ex.submit(loop) for _ in range(THREADS)]:
            f.result()


def run(fn, jobs, workers, label):
    """Run range jobs on workers x THREADS; failed ranges get retried twice."""
    ctx = mp.get_context('fork')
    global _s
    _s = None
    qi, qo = ctx.Queue(), ctx.Queue()
    for j in jobs:
        qi.put(j)
    ps = [ctx.Process(target=_thread_main, args=(fn, qi, qo), daemon=True) for _ in range(workers)]
    [p.start() for p in ps]
    t, done, by, last, tries = time.time(), 0, 0, 0, {}
    total = sum(j[1] - j[0] for j in jobs)
    while done < len(jobs):
        s, r = qo.get()
        if s == 'err':
            j, e = r
            tries[j] = tries.get(j, 0) + 1
            print(label, 'retry', j, e, flush=True)
            if tries[j] > 2:
                raise RuntimeError(f'{label} range {j} failed: {e}')
            qi.put(j)
            continue
        done += 1; by += r[2]
        yield r[0]
        el = time.time() - t
        if el - last > 20 or done == len(jobs):
            last = el
            print(f'{label} {by / 1e9:.1f}/{total / 1e9:.1f} GB {by / 1e6 / el:.0f} MB/s left {(total - by) / (by / el) / 60:.1f} min', flush=True)
    for _ in range(workers * THREADS):
        qi.put(None)
    [p.join() for p in ps]


def ranges(a, b, size, step=CHUNK):
    return [(o, min(o + step, b), size) for o in range(a, b, step)]


def sealed_zone():
    """Tester: True when a lon/lat line is within 300 m of a withheld course."""
    import pyarrow.parquet as pq, shapely
    t = pq.read_table(f'{D}/courses.parquet', columns=['polygon', 'set'], filters=[('set', '=', 'sealed_outline')])
    P = shapely.from_wkb(t['polygon'].to_pylist())
    assert len(P) == 100 and not any(p is None for p in P)
    zones = []
    for p in P:
        k = np.cos(np.radians(p.centroid.y))
        f = lambda c, k=k: np.column_stack([c[:, 0] * k * 111320, c[:, 1] * 111320])
        # 310 m: margin for the flat-earth approximation
        z = shapely.transform(p, f).buffer(310)
        shapely.prepare(z)
        zones.append((k, z, p.buffer(0.01).bounds))

    def near(c):
        lo0, la0 = c.min(0); lo1, la1 = c.max(0)
        g = None
        for k, z, b in zones:
            if lo1 < b[0] or lo0 > b[2] or la1 < b[1] or la0 > b[3]:
                continue
            q = np.column_stack([c[:, 0] * k * 111320, c[:, 1] * 111320])
            g = shapely.LineString(q) if len(q) > 1 else shapely.Point(q[0])
            if z.intersects(g):
                return True
        return False
    return near


def main(out, workers):
    global WANT, ETAG
    t0 = time.time()
    near = sealed_zone()
    with tempfile.TemporaryDirectory() as d:        # prove the last step works before an hour of streaming
        import pyarrow.parquet as pq, shapely
        c = [shapely.from_wkb(w).centroid for w in pq.read_table(f'{D}/courses.parquet', columns=['polygon'], filters=[('set', '=', 'sealed_outline')])['polygon'].to_pylist()]
        xy = {1: (-100.0, 72.5), 2: (-100.0, 71.9)}
        xy.update({10 + 2 * i + j: (p.x + j * 1e-3, p.y) for i, p in enumerate(c) for j in (0, 1)})
        fake = [(1, {'golf': 'hole'}, [1, 2])] + [(10 + i, {}, [10 + 2 * i, 11 + 2 * i]) for i in range(len(c))]
        finish(f'{d}/t.parquet', fake, xy, [(5, -100.0, 71.9, {}), (6, c[0].x, c[0].y, {})], near, t0)
        assert pq.read_table(f'{d}/t.parquet').num_rows == 1 and pq.read_table(f'{d}/t_pins.parquet').num_rows == 1
    r = requests.head(URL); size, ETAG = int(r.headers['Content-Length']), r.headers['ETag']
    w0 = boundary(size, lambda k, i: k != 'n')
    r0 = boundary(size, lambda k, i: k == 'r')
    print(f'ways {w0 / 1e9:.1f}-{r0 / 1e9:.1f} GB of {size / 1e9:.1f}, found in {time.time() - t0:.0f} s', flush=True)
    ways = [w for p in run(do_ways, ranges(max(0, w0 - (4 << 20)), r0 + (8 << 20), size), workers, 'ways') for w in p]
    print(f'{len(ways)} golf=hole ways worldwide at {time.time() - t0:.0f} s', flush=True)
    WANT = np.unique(np.array([n for w in ways for n in w[2]], np.int64))
    xy, pins = {}, []
    for a, p in run(do_nodes, ranges(0, w0 + (8 << 20), size), workers, 'nodes'):
        xy.update(a); pins += p
    print(f'{len(xy)}/{len(WANT)} nodes, {len(pins)} pins at {time.time() - t0:.0f} s', flush=True)
    finish(out, ways, xy, pins, near, t0)


def finish(out, ways, xy, pins, near, t0):
    """Drop what is near a withheld course or outside the US box, then write."""
    import pyarrow as pa, pyarrow.parquet as pq, shapely
    us = lambda c: bool((((c[:, 1] > 18) & (c[:, 1] < 72) & (c[:, 0] > -180) & (c[:, 0] < -64))).any())
    rows, drop, short = [], 0, 0
    seen = set()
    for i, tags, refs in ways:
        if i in seen:
            continue
        seen.add(i)
        c = np.array([xy[n] for n in refs if n in xy])
        if len(c) < 2:
            short += 1; continue
        if not us(c):
            continue
        if near(c):
            drop += 1; continue
        rows.append({'osm_id': i, 'tags': json.dumps(tags, sort_keys=True), 'geometry': shapely.LineString(c).wkb})
    pr = [{'osm_id': i, 'lon': x, 'lat': y, 'tags': json.dumps(t, sort_keys=True)} for i, x, y, t in pins
          if us(np.array([[x, y]])) and not near(np.array([[x, y]]))]
    pq.write_table(pa.Table.from_pylist(rows), out)
    if pr:
        pq.write_table(pa.Table.from_pylist(pr), out.replace('.parquet', '_pins.parquet'))
    print(f'kept {len(rows)} lines and {len(pr)} pins in the US box; dropped {drop} lines near withheld courses, {short} without places; {time.time() - t0:.0f} s', flush=True)


if __name__ == '__main__':
    main(sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 2)
