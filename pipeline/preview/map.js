{
const $ = i => document.getElementById(i), YD = 0.9144, FT = 0.3048
const BINS = [[1.5, '#f4f1c9', 'under 1.5%'], [2.5, '#f2cf73', '1.5 to 2.5%'], [3.5, '#ea9140', '2.5 to 3.5%'], [5, '#cf4a3c', '3.5 to 5%'], [1e9, '#7c1f4f', 'over 5%']]
const shade = s => BINS.find(b => s < b[0])[1]
let C, sel = 0, me = null, onTee = false, order = [], putt = [], view, gview, rules = false, index = [], packs = {}

$('key').innerHTML = BINS.map(b => `<span><i style="background:${b[1]}"></i>${b[2]}</span>`).join('')

/* Compact files: see pipeline/preview/compact.py. Rings are zigzag base-32 deltas in decimetres. */
const A64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_', V64 = Object.fromEntries([...A64].map((c, i) => [c, i]))
const T27 = "!#$%&'()*+,./:;<=>?@[]^`{|}"
function unline(s) {
  const o = []; let v = 0, sh = 0, x = 0, y = 0, k = 0
  for (const c of s) { const n = V64[c]; v |= (n & 31) << sh; if (n & 32) { sh += 5; continue } const d = v & 1 ? -(v + 1) / 2 : v / 2; v = sh = 0; if (k++ & 1) { y += d; o.push(x, y) } else x += d }
  return o
}
/* Heights in cm near the green: each cell is west + north - northwest plus a small step. */
function heights(g) {
  if (g.H) return g.H
  const Z = new Float32Array(g.w * g.h).fill(NaN), S = []; let q = 0, held = []
  let add = 0
  for (const c of g.r) if (c == '-') add += 62; else { S.push(add + V64[c]); add = 0 }
  const next = () => {
    if (held.length) return held.pop()
    const c = g.e[q++]; if (c == '~') { const v = V64[g.e[q]] * 64 + V64[g.e[q + 1]] - 2048; q += 2; return v }
    const t = T27.indexOf(c); if (t >= 0) { held = [t % 3 - 1, (t / 3 | 0) % 3 - 1]; return (t / 9 | 0) - 1 }
    const v = V64[c]; held = [(v & 7) - 4]; return (v >> 3) - 4
  }
  for (let r = 0; r < g.h; r++) for (let c = S[2 * r], n = c + S[2 * r + 1]; c < n; c++) {
    const k = r * g.w + c, w = c ? Z[k - 1] : NaN, u = r ? Z[k - g.w] : NaN, d = r && c ? Z[k - g.w - 1] : NaN
    Z[k] = (w == w && u == u && d == d ? w + u - d : w == w ? w : u == u ? u : g.b) + next()
  }
  return g.H = Z.map(v => v / 100)
}
function unpack(m) {
  if (m.ready) return m
  for (const g of m.greens) g.p = unline(g.p)
  for (const k of 'fbtw') m[k] = (m[k] || []).map(s => ({ k: unline(s) }))
  for (const h of m.holes || []) { h.l = unline(h.l); h.t = h.t.map(([x, y]) => ({ x, y })) }
  m.ready = true; return m
}
/* Slope = gradient of the least-squares plane over 5 x 5 m, the same rule the map builder uses. */
function slopes(g) {
  if (g.S) return g.S
  const H = heights(g), { w, h } = g, S = new Float32Array(w * h).fill(NaN), X = S.slice(), Y = S.slice()
  for (let r = 2; r < h - 2; r++) for (let c = 2; c < w - 2; c++) {
    let gx = 0, gy = 0
    for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) { const z = H[(r + j) * w + c + i]; gx += i * z; gy -= j * z }
    const k = r * w + c; X[k] = gx / 50; Y[k] = gy / 50; S[k] = Math.hypot(gx, gy) * 2
  }
  return g.S = { S, X, Y }
}
/* Bilinear sample; x,y in local metres (cell centres at +0.5). */
function at(g, A, x, y) {
  const c = x - g.x / 10 - .5, r = g.y / 10 - y - .5, c0 = Math.floor(c), r0 = Math.floor(r), u = c - c0, v = r - r0
  if (c0 < 0 || r0 < 0 || c0 > g.w - 2 || r0 > g.h - 2) return NaN
  const k = r0 * g.w + c0
  return (A[k] * (1 - u) + A[k + 1] * u) * (1 - v) + (A[k + g.w] * (1 - u) + A[k + g.w + 1] * u) * v
}
const pts = p => { const o = []; for (let i = 0; i < p.length; i += 2) o.push([p[i] / 10, p[i + 1] / 10]); return o }
const inside = (P, x, y) => { let c = false; for (let i = 0, j = P.length - 1; i < P.length; j = i++) if ((P[i][1] > y) != (P[j][1] > y) && x < (P[j][0] - P[i][0]) * (y - P[i][1]) / (P[j][1] - P[i][1]) + P[i][0]) c = !c; return c }
function fmb(from, g) {
  const P = pts(g.p), [cx, cy] = g.c.map(v => v / 10), dx = cx - from[0], dy = cy - from[1], L = Math.hypot(dx, dy), ux = dx / L, uy = dy / L, t = []
  for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
    const a = (P[j][0] - from[0]) * -uy + (P[j][1] - from[1]) * ux, b = (P[i][0] - from[0]) * -uy + (P[i][1] - from[1]) * ux
    if ((a > 0) != (b > 0)) { const k = a / (a - b), x = P[j][0] + k * (P[i][0] - P[j][0]), y = P[j][1] + k * (P[i][1] - P[j][1]); t.push((x - from[0]) * ux + (y - from[1]) * uy) }
  }
  return [Math.max(0, Math.min(...t)), L, Math.max(...t)].map(v => Math.round(v / YD))
}
function setup(cv) { const d = devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight; cv.width = w * d; cv.height = h * d; const x = cv.getContext('2d'); x.scale(d, d); return [x, w, h] }
function path(x, P, T) { x.beginPath(); P.forEach((p, i) => { const q = T(p); i ? x.lineTo(...q) : x.moveTo(...q) }); x.closePath() }

function drawCourse() {
  const [x, w, h] = setup($('course')), all = C.greens.flatMap(g => pts(g.p)).concat((C.t || []).flatMap(k => pts(k.k)))
  const X = all.map(p => p[0]), Y = all.map(p => p[1]), x0 = Math.min(...X), x1 = Math.max(...X), y0 = Math.min(...Y), y1 = Math.max(...Y)
  const wide = (x1 - x0) / (y1 - y0), turn = (wide > 1) != (w > h) && Math.abs(Math.log(wide)) > .25
  const W = turn ? y1 - y0 : x1 - x0, Hh = turn ? x1 - x0 : y1 - y0, s = Math.min((w - 40) / W, (h - 40) / Hh), mx = (x0 + x1) / 2, my = (y0 + y1) / 2
  const T = ([a, b]) => turn ? [w / 2 + (b - my) * s, h / 2 + (a - mx) * s] : [w / 2 + (a - mx) * s, h / 2 - (b - my) * s]
  const I = (px, py) => turn ? [(py - h / 2) / s + mx, (px - w / 2) / s + my] : [(px - w / 2) / s + mx, my - (py - h / 2) / s]
  view = { T, I, s }
  x.fillStyle = '#17342a'; x.fillRect(0, 0, w, h)
  for (const [k, c] of [['f', '#4f8a4a'], ['w', '#4b8fb5'], ['b', '#eadcae'], ['t', '#a9cf86']]) { x.fillStyle = c; for (const q of C[k] || []) { path(x, pts(q.k), T); x.fill() } }
  C.greens.forEach((g, i) => {
    path(x, pts(g.p), T); x.fillStyle = shade(g.s[0]); x.fill(); x.strokeStyle = i == sel ? '#fff' : '#0c1f17'; x.lineWidth = i == sel ? 3 : 1; x.stroke()
  })
  x.font = '700 13px Archivo,sans-serif'; x.textAlign = 'center'
  C.greens.forEach((g, i) => { const q = hole(i); if (!q?.n) return; const [a, b] = T(g.c.map(v => v / 10)); x.strokeStyle = '#17342a'; x.lineWidth = 4; x.strokeText(q.n, a + 15, b - 9); x.fillStyle = '#fff'; x.fillText(q.n, a + 15, b - 9) })
  const g = C.greens[sel], c = T(g.c.map(v => v / 10))
  x.beginPath(); x.arc(...c, 16, 0, 7); x.strokeStyle = '#fff'; x.lineWidth = 2; x.stroke()
  if (me) { const m = T(me), q = hole(sel); x.setLineDash([6, 5]); x.beginPath(); x.moveTo(...m); if (onTee && q.l?.length > 2) pts(q.l).slice(1, -1).forEach(p => x.lineTo(...T(p))); x.lineTo(...c); x.stroke(); x.setLineDash([]); x.beginPath(); x.arc(...m, 7, 0, 7); x.fillStyle = '#ffd84a'; x.fill(); x.strokeStyle = '#14231a'; x.stroke() }
  const n = T([mx, my + 1]), o = T([mx, my]), a = Math.atan2(n[1] - o[1], n[0] - o[0])
  x.save(); x.translate(w - 26, 28); x.rotate(a); x.fillStyle = '#fff'; x.beginPath(); x.moveTo(13, 0); x.lineTo(-7, 6); x.lineTo(-7, -6); x.fill(); x.restore(); x.fillStyle = '#fff'; x.font = '600 13px Archivo,sans-serif'; x.textAlign = 'center'; x.fillText('N', w - 26, 58)
  /* scale bar */
  const L = 200 * YD * s; x.fillRect(16, h - 18, L, 3); x.textAlign = 'left'; x.fillText('200 yards', 16, h - 24)
}
function drawGreen() {
  const [x, w, h] = setup($('green')), G = C.greens[sel], g = G.g, P = pts(G.p), { S, X, Y } = slopes(g), H = heights(g)
  const xs = P.map(p => p[0]), ys = P.map(p => p[1]), x0 = Math.min(...xs) - 2, x1 = Math.max(...xs) + 2, y0 = Math.min(...ys) - 2, y1 = Math.max(...ys) + 2
  /* Rules of Golf: at most 3/8 inch for 5 yards (1:480). 96 CSS px to the inch overstates some phones, so draw a little under. */
  const s = rules ? .375 * 96 * .85 / (5 * YD) : Math.min((w - 24) / (x1 - x0), (h - 24) / (y1 - y0)), mx = (x0 + x1) / 2, my = (y0 + y1) / 2
  const T = ([a, b]) => [w / 2 + (a - mx) * s, h / 2 - (b - my) * s]
  gview = { I: (px, py) => [(px - w / 2) / s + mx, my - (py - h / 2) / s], P, g }
  x.fillStyle = '#17342a'; x.fillRect(0, 0, w, h); x.save(); path(x, P, T); x.clip()
  const st = rules ? .25 : .25, e = s * st + .6
  for (let yy = y0; yy < y1; yy += st) for (let xx = x0; xx < x1; xx += st) { const v = at(g, S, xx, yy); if (v == v) { const q = T([xx, yy + st]); x.fillStyle = shade(v); x.fillRect(q[0], q[1], e, e) } }
  /* 10 cm contours by marching the sides of 1 m cells */
  x.strokeStyle = '#14231a88'; x.lineWidth = rules ? .5 : 1; x.beginPath()
  for (let r = 0; r < g.h - 1; r++) for (let c = 0; c < g.w - 1; c++) {
    const k = r * g.w + c, z = [H[k], H[k + 1], H[k + g.w + 1], H[k + g.w]]; if (z.some(Number.isNaN)) continue
    const bx = g.x / 10 + c + .5, by = g.y / 10 - r - .5, V = [[bx, by], [bx + 1, by], [bx + 1, by - 1], [bx, by - 1]]
    for (let l = Math.ceil(Math.min(...z) * 10) / 10; l <= Math.max(...z); l += .1) {
      const t = []; for (let i = 0; i < 4; i++) { const j = (i + 1) % 4; if ((z[i] < l) != (z[j] < l)) { const u = (l - z[i]) / (z[j] - z[i]); t.push(T([V[i][0] + u * (V[j][0] - V[i][0]), V[i][1] + u * (V[j][1] - V[i][1])])) } }
      for (let i = 0; i + 1 < t.length; i += 2) { x.moveTo(...t[i]); x.lineTo(...t[i + 1]) }
    }
  }
  x.stroke()
  if (!rules) { /* downhill arrows every 4 m */
    x.strokeStyle = x.fillStyle = '#14231a'; x.lineWidth = 1.6
    for (let yy = Math.ceil(y0); yy < y1; yy += 4) for (let xx = Math.ceil(x0); xx < x1; xx += 4) {
      const v = at(g, S, xx, yy); if (!(v > .7)) continue
      const a = -at(g, X, xx, yy), b = -at(g, Y, xx, yy), n = Math.hypot(a, b), L = s * Math.min(2.6, .9 + v * .35), q = T([xx, yy]), dx = a / n, dy = -b / n
      x.beginPath(); x.moveTo(q[0] - dx * L / 2, q[1] - dy * L / 2); x.lineTo(q[0] + dx * L / 2, q[1] + dy * L / 2); x.stroke()
      const ex = q[0] + dx * L / 2, ey = q[1] + dy * L / 2; x.beginPath(); x.moveTo(ex + dx * 3, ey + dy * 3); x.lineTo(ex - dx * 4 - dy * 4, ey - dy * 4 + dx * 4); x.lineTo(ex - dx * 4 + dy * 4, ey - dy * 4 - dx * 4); x.fill()
    }
  }
  x.restore(); path(x, P, T); x.strokeStyle = '#fff'; x.lineWidth = 2; x.stroke()
  if (putt.length) { const q = putt.map(T); if (q[1]) { x.beginPath(); x.moveTo(...q[0]); x.lineTo(...q[1]); x.strokeStyle = '#14231a'; x.lineWidth = 3; x.stroke() } q.forEach((p, i) => { x.beginPath(); x.arc(...p, i ? 6 : 7, 0, 7); x.fillStyle = i ? '#14231a' : '#fff'; x.fill(); x.strokeStyle = i ? '#fff' : '#14231a'; x.lineWidth = 2; x.stroke() }) }
  if (!rules) { x.fillStyle = '#fff'; x.fillRect(14, h - 14, 10 * FT * s, 3); x.font = '600 13px Archivo,sans-serif'; x.fillText('10 feet', 14, h - 20) }
}
const hole = i => (C.holes || []).find(q => q.g == i)
const label = i => { const q = hole(i), p = C.greens[i].practice; return q && q.n ? `Hole ${q.n}${q.par ? ', par ' + q.par : ''}${q.loop ? ' (' + q.loop + ')' : ''}` : p ? 'Practice green' : `Green ${i + 1} of ${C.greens.length}` }
/* From the tee, yards follow the drawn line of play. From anywhere else, a straight line. */
function yards() {
  const q = hole(sel), G = C.greens[sel]
  if (!onTee || !q || !(q.l?.length > 2)) return fmb(me, G)
  const P = [me, ...pts(q.l).slice(1, -1)]; let run = 0
  while (P.length > 1 && inside(pts(G.p), ...P.at(-1))) P.pop()
  for (let i = 1; i < P.length; i++) run += Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1])
  return fmb(P.at(-1), G).map(v => Math.round(v + run / YD))
}
function words() {
  const G = C.greens[sel], f = me && yards()
  ;['yf', 'ym', 'yb'].forEach((i, k) => $(i).textContent = f ? f[k] : '–')
  $('stand').textContent = me ? onTee ? `${label(sel)}: yards from the back tee, along the hole. Tap anywhere to measure from there.` : `Yards to the chosen green, in a straight line from the yellow dot.` : 'Tap a green to open it. Tap anywhere else to stand there and see the yards.'
  const H = heights(G.g)
  if (putt.length == 2) {
    const [a, b] = putt, d = Math.hypot(a[0] - b[0], a[1] - b[1]) / FT, dz = (at(G.g, H, ...b) - at(G.g, H, ...a)) / .0254
    $('putt').textContent = `${Math.round(d)} foot putt, ${Math.abs(dz) < .5 ? 'level' : Math.abs(dz).toFixed(0) + (Math.abs(dz) < 1.5 ? ' inch ' : ' inches ') + (dz > 0 ? 'uphill' : 'downhill')}. Tap again for a new one.`
  } else $('putt').textContent = putt.length ? 'Now tap the hole.' : `${label(sel)}. Typical slope ${G.s[0].toFixed(1)}%. ${G.d ? 'This one looks wrong and would be held back. ' : ''}Tap the ball, then the hole, to read a putt.`
}
const draw = () => { if (C) { drawCourse(); drawGreen(); words() } }
function pick(i) {
  sel = i; putt = []
  const t = hole(i)?.t?.[0]; if (onTee && !t) me = null; onTee = !!t; if (t) me = [t.x / 10, t.y / 10]
  draw()
}
const step = d => pick(order[(order.indexOf(sel) + d + order.length) % order.length])
async function open(id) {
  const row = index.find(r => r[0] == id)
  $('name').textContent = row ? row[1] : ''; $('sub').textContent = 'Loading the map…'
  try { C = (packs[row[3]] ??= await (await fetch(`p/${row[3]}.json`)).json())[id]; unpack(C) } catch { $('sub').textContent = 'That map didn’t load. Check your connection and pick the course again.'; return }
  me = null; onTee = false
  const rank = i => { const q = hole(i); return q?.n ? [q.loop || '', q.n] : ['~', C.greens[i].practice ? 1e3 + i : i] }
  order = C.greens.map((_, i) => i).sort((a, b) => { const x = rank(a), y = rank(b); return x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[1] - y[1] })
  $('sub').textContent = `${C.state}. ${C.greens.length} greens measured from a ${C.laser[1]} laser survey${C.held ? '. Held back: ' + C.held : ''}${(C.holes || []).some(q => q.n) ? '' : '. Hole numbers not known yet'}${C.photo ? `. We outlined ${C.photo == C.greens.length ? 'these' : C.photo + ' of them'} from aerial photos, so a green may be missing or wrong` : ''}`
  pick(order[0])
}
$('course').addEventListener('click', e => { if (!C) return; const [x, y] = view.I(e.offsetX, e.offsetY); let b = -1, d = 14 / view.s; C.greens.forEach((g, i) => { const k = inside(pts(g.p), x, y) ? 0 : Math.hypot(g.c[0] / 10 - x, g.c[1] / 10 - y) - 8; if (k < d) { d = k; b = i } }); if (b >= 0) pick(b); else { me = [x, y]; onTee = false; draw() } })
$('green').addEventListener('click', e => { if (!C) return; const p = gview.I(e.offsetX, e.offsetY); if (!inside(gview.P, ...p)) return; putt = putt.length == 2 ? [p] : [...putt, p]; draw() })
$('prev').onclick = () => C && step(-1); $('next').onclick = () => C && step(1)
$('rules').onclick = () => { rules = !rules; $('rules').setAttribute('aria-pressed', rules); draw() }
function hits() {
  const q = $('q').value.trim().toLowerCase(), u = $('hits'); u.textContent = ''
  const m = index.filter(r => q.split(/\s+/).every(w => (r[1] + ' ' + r[2]).toLowerCase().includes(w))).slice(0, 40)
  for (const r of m) { const l = document.createElement('li'), b = document.createElement('button'); b.textContent = `${r[1]}, ${r[2]}`; b.onclick = () => { u.hidden = true; $('q').value = ''; open(r[0]) }; l.append(b); u.append(l) }
  if (!m.length) { const l = document.createElement('li'); l.textContent = 'No mapped course matches yet.'; l.style.padding = '10px 12px'; u.append(l) }
  u.hidden = false
}
$('q').addEventListener('input', hits); $('q').addEventListener('focus', hits)
document.addEventListener('pointerdown', e => { if (!$('find').contains(e.target)) $('hits').hidden = true })
document.addEventListener('keydown', e => { if (e.key == 'Escape') $('hits').hidden = true })
const sizes = new ResizeObserver(draw); sizes.observe($('course'))
document.fonts?.ready.then(draw)
const el = (t, s, c) => { const n = document.createElement(t); n.textContent = s; if (c) n.className = c; return n }
fetch('status.json').then(r => r.json()).then(s => {
  for (const n of s.need) { const l = el('li', ''); l.append(el('b', n.when, 'w'), el('h3', n.title), el('p', n.text)); $('need').append(l) }
  for (const r of s.score) { const t = el('tr', ''); r.forEach(c => t.append(el('td', c))); $('score').append(t) }
  for (const w of s.work) $('work').append(el('p', w))
  $('when').textContent = s.when
})
fetch('index.json').then(r => r.json()).then(i => { index = i; open('46bb9424-4dc4-3154-91db-c5ec153e61f6') }).catch(() => $('sub').textContent = 'The course list didn’t load. Reload the page.')
}
