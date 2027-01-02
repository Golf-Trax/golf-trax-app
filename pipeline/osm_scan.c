/* Find ways carrying tag (g=h) in an OSM PrimitiveGroup. Build: gcc -O2 -shared -fPIC -o osm_scan.so osm_scan.c
 * Writes (start, length) of each matching Way message; returns the count, or -1 on malformed input. */
#include <stdint.h>
typedef const uint8_t *P;
static int vi(P *p, P e, uint64_t *v) {
    uint64_t r = 0; int s = 0;
    while (*p < e && s < 64) { uint8_t c = *(*p)++; r |= (uint64_t)(c & 127) << s; if (c < 128) { *v = r; return 1; } s += 7; }
    return 0;
}
static int field(P *p, P e, int *f, P *b, uint64_t *n) {
    uint64_t k; if (!vi(p, e, &k)) return 0;
    *f = (int)(k >> 3); *b = 0;
    switch (k & 7) {
        case 0: return vi(p, e, n);
        case 1: if (e - *p < 8) return 0; *p += 8; return 1;
        case 5: if (e - *p < 4) return 0; *p += 4; return 1;
        case 2: if (!vi(p, e, n) || *n > (uint64_t)(e - *p)) return 0; *b = *p; *p += *n; return 1;
    }
    return 0;
}
long scan_ways(P buf, long len, uint64_t g, uint64_t h, int64_t *out, long cap) {
    P p = buf, e = buf + len; long found = 0;
    while (p < e) {
        int f; P w; uint64_t n;
        if (!field(&p, e, &f, &w, &n)) return -1;
        if (f != 3 || !w) continue;
        P q = w, we = w + n, k = 0, v = 0; uint64_t kn = 0, vn = 0, m;
        while (q < we) {
            int wf; P b;
            if (!field(&q, we, &wf, &b, &m)) return -1;
            if (wf == 2) { k = b; kn = m; } else if (wf == 3) { v = b; vn = m; break; }
        }
        if (!k || !v) continue;
        P ke = k + kn, ve = v + vn; uint64_t a, c;
        while (k < ke && v < ve) {
            if (!vi(&k, ke, &a) || !vi(&v, ve, &c)) return -1;
            if (a == g && c == h) {
                if (found < cap) { out[2 * found] = w - buf; out[2 * found + 1] = (int64_t)n; }
                found++; break;
            }
        }
    }
    return found;
}
