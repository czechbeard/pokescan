// Minimalistický SVG spojnicový graf bez knihoven.
export function lineChart(points, { height = 160, fmt = (v) => v.toFixed(2), empty = 'Zatím málo dat' } = {}) {
  if (!points || points.length < 2) {
    return `<div class="chart-empty">${empty}</div>`;
  }
  const W = 600, H = height, padL = 8, padR = 8, padT = 16, padB = 22;
  const vals = points.map(p => p.v);
  let min = Math.min(...vals), max = Math.max(...vals);
  if (min === max) { min = min * 0.95; max = max * 1.05 || 1; }
  const span = max - min;
  min -= span * 0.08; max += span * 0.08;
  const x = (i) => padL + (i * (W - padL - padR)) / (points.length - 1);
  const y = (v) => padT + (1 - (v - min) / (max - min)) * (H - padT - padB);
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ');
  const area = `${d} L${x(points.length - 1).toFixed(1)},${H - padB} L${x(0).toFixed(1)},${H - padB} Z`;
  const up = vals[vals.length - 1] >= vals[0];
  const cls = up ? 'up' : 'down';
  const last = points[points.length - 1];
  const first = points[0];
  const hi = Math.max(...vals), lo = Math.min(...vals);
  return `
  <figure class="chart ${cls}">
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Vývoj ceny">
      <path class="area" d="${area}"/>
      <path class="line" d="${d}" vector-effect="non-scaling-stroke"/>
      <circle class="dot" cx="${x(points.length - 1)}" cy="${y(last.v)}" r="5" vector-effect="non-scaling-stroke"/>
    </svg>
    <figcaption>
      <span>${fmtDate(first.d)}</span>
      <span class="muted">max ${fmt(hi)} · min ${fmt(lo)}</span>
      <span>${fmtDate(last.d)}</span>
    </figcaption>
  </figure>`;
}

export function sparkline(points) {
  if (!points || points.length < 2) return '';
  const W = 64, H = 22;
  const vals = points.map(p => p.v);
  const min = Math.min(...vals), max = Math.max(...vals);
  const r = max - min || 1;
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${((i * W) / (points.length - 1)).toFixed(1)},${(H - 2 - ((p.v - min) / r) * (H - 4)).toFixed(1)}`).join(' ');
  const cls = vals[vals.length - 1] >= vals[0] ? 'up' : 'down';
  return `<svg class="spark ${cls}" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}"><path d="${d}"/></svg>`;
}

function fmtDate(d) {
  if (!d) return '';
  const [y, m, day] = d.split('-');
  return `${parseInt(day, 10)}. ${parseInt(m, 10)}. ${y.slice(2)}`;
}
