// Glass gauge, plain SVG without dependencies. glassGauge(host, options).set(value);
// set(null) shows a dash, never a zero. zones: [share of the scale, colour].
const CX = 100, CY = 86, SWEEP = 240
const NS = 'http://www.w3.org/2000/svg'
const at = f => (f - 0.5) * SWEEP
const point = (r, deg) => { const a = deg * Math.PI / 180; return `${(CX + r * Math.sin(a)).toFixed(2)} ${(CY - r * Math.cos(a)).toFixed(2)}` }
const arc = (r, from, to) => `M${point(r, at(from))} A${r} ${r} 0 ${(to - from) * SWEEP > 180 ? 1 : 0} 1 ${point(r, at(to))}`
const ease = t => 1 - (1 - t) ** 3
const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches
let count = 0

export function glassGauge(host, { label, max = 100, unit = '%', decimals = 1, zones = [[0.7, '#10b981'], [0.85, '#f59e0b'], [1, '#ef4444']] }) {
  const id = `g${++count}`
  const el = (name, attrs, ...kids) => { const n = document.createElementNS(NS, name); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); n.append(...kids); return n }
  const stop = (offset, color) => { const s = el('stop', { offset }); s.style.stopColor = color; return s }
  const groove = arc(60, 0, 1)
  const fill = el('g', { fill: 'none', 'stroke-linecap': 'round', 'stroke-dasharray': '0 200', visibility: 'hidden' },
    // The glow is a wide pale stroke, not a blur filter: a filter costs its own repaint.
    el('path', { d: groove, pathLength: 100, stroke: 'var(--zone)', 'stroke-opacity': 0.2, 'stroke-width': 19 }),
    el('path', { d: groove, pathLength: 100, stroke: 'var(--zone)', 'stroke-width': 10 }),
    el('path', { d: arc(62.4, 0, 1), pathLength: 100, stroke: '#fff', 'stroke-opacity': 0.38, 'stroke-width': 1.8 }))
  const needle = el('g', { class: 'needle', transform: `rotate(${at(0)} ${CX} ${CY})` },
    el('path', { d: `M${CX - 3.2} ${CY + 9} L${CX - 0.9} ${CY - 55} Q${CX} ${CY - 57.5} ${CX + 0.9} ${CY - 55} L${CX + 3.2} ${CY + 9} Z` }))
  const text = el('text', { x: CX, y: CY + 54, 'text-anchor': 'middle' }, '—')
  let from = 0
  const ring = zones.map(([to, color], i) => { const a = from + (i ? 0.004 : 0), b = to - (to < 1 ? 0.008 : 0); from = to; return el('path', { d: arc(73, a, b), stroke: color }) })
  const svg = el('svg', { viewBox: '0 0 200 172', class: 'g-gauge', role: 'img', 'data-empty': 'true' },
    el('defs', {},
      el('radialGradient', { id: `${id}f`, cx: '38%', cy: '26%', r: '85%' }, stop(0, 'var(--lit)'), stop(0.55, 'var(--body)'), stop(1, 'var(--edge)')),
      el('linearGradient', { id: `${id}r`, x1: 0.2, y1: 0, x2: 0.75, y2: 1 }, stop(0, 'var(--rim-lit)'), stop(0.5, 'var(--rim)'), stop(1, 'var(--edge)')),
      el('linearGradient', { id: `${id}s`, x1: 0, y1: 0, x2: 0, y2: 1 }, stop(0, 'var(--shine)'), stop(1, 'rgb(255 255 255 / 0)')),
      el('radialGradient', { id: `${id}h`, cx: '36%', cy: '28%', r: '80%' }, stop(0, '#fff'), stop(1, 'var(--hub)'))),
    el('circle', { cx: CX, cy: CY, r: 82, fill: `url(#${id}f)`, stroke: `url(#${id}r)`, 'stroke-width': 1.4 }),
    el('g', { fill: 'none', 'stroke-width': 2.4 }, ...ring),
    el('path', { d: groove, fill: 'none', stroke: 'var(--groove)', 'stroke-width': 12, 'stroke-linecap': 'round' }), fill,
    el('g', { class: 'ticks', 'stroke-linecap': 'round' }, ...Array.from({ length: 13 }, (_, i) => el('path', { d: `M${point(i % 3 ? 47.5 : 45, at(i / 12))} L${point(50, at(i / 12))}`, 'stroke-width': i % 3 ? 1.2 : 2 }))),
    needle, el('circle', { cx: CX, cy: CY, r: 9.5, fill: `url(#${id}h)`, stroke: `url(#${id}r)`, 'stroke-width': 1 }), text,
    el('path', { d: `M${CX - 70} ${CY - 22} A73.5 73.5 0 0 1 ${CX + 70} ${CY - 22} Q${CX} ${CY - 46} ${CX - 70} ${CY - 22} Z`, fill: `url(#${id}s)` }))
  host.append(svg)

  const format = v => v === null ? '—' : `${v.toFixed(decimals)}${unit}`
  let shown = 0, raf = 0
  function paint(v) {
    const f = v === null ? 0 : Math.min(1, Math.max(0, v / max))
    svg.setAttribute('data-empty', String(v === null))
    if (v === null) svg.style.removeProperty('--zone')
    else svg.style.setProperty('--zone', (zones.find(([to]) => f < to) ?? zones.at(-1))[1])
    needle.setAttribute('transform', `rotate(${at(f).toFixed(2)} ${CX} ${CY})`)
    fill.setAttribute('stroke-dasharray', `${(f * 100).toFixed(2)} 200`)
    fill.setAttribute('visibility', f > 0.002 ? 'visible' : 'hidden')
    text.firstChild.nodeValue = format(v)
  }
  function set(given) {
    const v = Number.isFinite(given) ? given : null
    cancelAnimationFrame(raf)
    svg.setAttribute('aria-label', `${label}: ${format(v)}`)
    if (v === null || still()) { shown = v ?? 0; paint(v); return }
    const start = shown, t0 = performance.now()
    raf = requestAnimationFrame(function step(now) {
      const p = Math.min(1, Math.max(0, (now - t0) / 600))
      shown = p >= 1 ? v : start + (v - start) * ease(p)
      paint(shown)
      if (p < 1) raf = requestAnimationFrame(step)
    })
  }
  set(null)
  return { set }
}
