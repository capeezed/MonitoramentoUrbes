'use strict';
/* Gráfico de latência em SVG puro (sem bibliotecas externas: o painel funciona sem internet). */
(() => {
  const NS = 'http://www.w3.org/2000/svg';
  const fmtHM = new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' });
  const fmtFull = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'medium' });

  function svgEl(tag, attrs = {}) {
    const e = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    return e;
  }

  function niceMax(v) {
    if (!(v > 0)) return 10;
    const exp = 10 ** Math.floor(Math.log10(v));
    for (const m of [1, 2, 2.5, 5, 10]) if (m * exp >= v * 1.1) return m * exp;
    return 10 * exp;
  }

  function fmtMs(v) {
    if (v === null || v === undefined) return '—';
    if (v < 1) return '<1 ms';
    if (v < 10) return `${v.toFixed(1).replace('.', ',')} ms`;
    return `${Math.round(v)} ms`;
  }

  /**
   * Desenha o gráfico de latência de um alvo.
   * points: [{ t, avg, max, tests, fails }] já agregados pelo servidor.
   */
  function renderLatencyChart(host, points, range, opts = {}) {
    const compact = !!opts.compact;
    const H = compact ? 44 : 190;
    const PAD = compact ? { top: 4, right: 2, bottom: 6, left: 2 } : { top: 10, right: 56, bottom: 22, left: 6 };
    const W = Math.max(compact ? 120 : 260, host.clientWidth || 360);
    const fromMs = Date.parse(range.from);
    const toMs = Date.parse(range.to);
    const span = Math.max(1, toMs - fromMs);
    const pw = W - PAD.left - PAD.right;
    const ph = H - PAD.top - PAD.bottom;
    const x = (t) => PAD.left + ((t - fromMs) / span) * pw;
    const yMax = niceMax(Math.max(0, ...points.map((p) => p.avg ?? 0)));
    const y = (v) => PAD.top + ph - (v / yMax) * ph;
    const bucketW = Math.max(2, (range.bucketMs / span) * pw);

    const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: 'lat-svg', 'aria-hidden': 'true' });

    // Grade horizontal recessiva + rótulos do eixo à direita
    for (const v of compact ? [] : [0, yMax / 2, yMax]) {
      const yy = Math.round(y(v)) + 0.5;
      svg.append(svgEl('line', { x1: PAD.left, x2: PAD.left + pw, y1: yy, y2: yy, class: 'lat-grid' }));
      const lbl = svgEl('text', { x: PAD.left + pw + 6, y: yy + 4, class: 'lat-axis' });
      lbl.textContent = v === 0 ? '0' : fmtMs(v);
      svg.append(lbl);
    }
    // Marcas de tempo
    const ticks = compact ? 0 : 4;
    for (let i = 0; compact ? false : i <= ticks; i++) {
      const t = fromMs + (span * i) / ticks;
      const xx = Math.round(x(t)) + 0.5;
      if (i > 0 && i < ticks) svg.append(svgEl('line', { x1: xx, x2: xx, y1: PAD.top, y2: PAD.top + ph, class: 'lat-grid' }));
      const lbl = svgEl('text', {
        x: xx, y: H - 6, class: 'lat-axis', 'text-anchor': i === 0 ? 'start' : i === ticks ? 'end' : 'middle',
      });
      lbl.textContent = fmtHM.format(new Date(t));
      svg.append(lbl);
    }

    // Faixa de falhas (cor de status crítico) na base do gráfico
    for (const p of points) {
      if (!p.fails) continue;
      const xx = x(Date.parse(p.t));
      svg.append(svgEl('rect', {
        x: xx, y: PAD.top + ph - (compact ? 3 : 4), width: Math.max(2, bucketW - 1), height: compact ? 3 : 4, rx: 1, class: 'lat-fail',
      }));
    }

    // Segmentos contínuos de latência (quebra onde não há resposta ou faltam dados)
    const segs = [];
    let cur = [];
    let prevT = null;
    for (const p of points) {
      const t = Date.parse(p.t);
      const gap = prevT !== null && t - prevT > range.bucketMs * 2.5;
      if (p.avg === null || gap) {
        if (cur.length) segs.push(cur);
        cur = [];
      }
      if (p.avg !== null) cur.push([x(t + range.bucketMs / 2), y(p.avg)]);
      prevT = t;
    }
    if (cur.length) segs.push(cur);
    const base = y(0);
    for (const s of segs) {
      const line = s.map(([a, b], i) => `${i ? 'L' : 'M'}${a.toFixed(1)},${b.toFixed(1)}`).join('');
      if (s.length === 1) {
        svg.append(svgEl('circle', { cx: s[0][0], cy: s[0][1], r: 2.5, class: 'lat-dot' }));
        continue;
      }
      svg.append(svgEl('path', {
        d: `${line}L${s[s.length - 1][0].toFixed(1)},${base}L${s[0][0].toFixed(1)},${base}Z`, class: 'lat-area',
      }));
      svg.append(svgEl('path', { d: line, class: 'lat-line' }));
    }

    if (compact) {
      // Minigráfico do bloco: só a forma; o detalhe tem eixos e leitura por hover.
      host.replaceChildren(svg);
      return;
    }

    // Camada de hover: crosshair + ponto
    const cross = svgEl('line', { y1: PAD.top, y2: PAD.top + ph, class: 'lat-cross', visibility: 'hidden' });
    const dot = svgEl('circle', { r: 4, class: 'lat-hover-dot', visibility: 'hidden' });
    svg.append(cross, dot);
    const hit = svgEl('rect', { x: PAD.left, y: 0, width: pw, height: H, fill: 'transparent' });
    svg.append(hit);

    host.replaceChildren(svg);
    const tip = document.createElement('div');
    tip.className = 'lat-tip';
    tip.hidden = true;
    host.append(tip);

    if (!points.length) {
      const empty = document.createElement('div');
      empty.className = 'lat-empty';
      empty.textContent = 'Sem testes no período';
      host.append(empty);
      return;
    }

    let idx = points.length - 1;
    function show(i) {
      idx = Math.max(0, Math.min(points.length - 1, i));
      const p = points[idx];
      const t = Date.parse(p.t);
      const cx = x(t + range.bucketMs / 2);
      cross.setAttribute('x1', cx);
      cross.setAttribute('x2', cx);
      cross.setAttribute('visibility', 'visible');
      if (p.avg !== null) {
        dot.setAttribute('cx', cx);
        dot.setAttribute('cy', y(p.avg));
        dot.setAttribute('visibility', 'visible');
      } else {
        dot.setAttribute('visibility', 'hidden');
      }
      const strong = document.createElement('strong');
      strong.textContent = p.avg === null ? 'Sem resposta' : fmtMs(p.avg);
      const when = document.createElement('span');
      when.textContent = fmtFull.format(new Date(t));
      const rows = [strong, when];
      if (p.tests > 1 && p.max !== null && p.avg !== null) {
        const mx = document.createElement('span');
        mx.textContent = `média de ${p.tests} testes · máx ${fmtMs(p.max)}`;
        rows.push(mx);
      }
      if (p.fails) {
        const f = document.createElement('span');
        f.className = 'lat-tip-fail';
        f.textContent = `✕ ${p.fails} ${p.fails === 1 ? 'falha' : 'falhas'} de ${p.tests} ${p.tests === 1 ? 'teste' : 'testes'}`;
        rows.push(f);
      }
      tip.replaceChildren(...rows);
      tip.hidden = false;
      const scale = host.clientWidth / W || 1;
      // Tooltip ao lado do crosshair (nunca em cima do ponto lido).
      tip.style.left = `${cx * scale}px`;
      tip.style.transform = cx > W / 2 ? 'translateX(calc(-100% - 12px))' : 'translateX(12px)';
    }
    function hide() {
      cross.setAttribute('visibility', 'hidden');
      dot.setAttribute('visibility', 'hidden');
      tip.hidden = true;
    }
    function nearest(clientX) {
      const r = svg.getBoundingClientRect();
      const px = ((clientX - r.left) / r.width) * W;
      let best = 0;
      let bestD = Infinity;
      points.forEach((p, i) => {
        const d = Math.abs(x(Date.parse(p.t) + range.bucketMs / 2) - px);
        if (d < bestD) { bestD = d; best = i; }
      });
      return best;
    }
    hit.addEventListener('pointermove', (e) => show(nearest(e.clientX)));
    hit.addEventListener('pointerleave', hide);
    host.onfocus = () => show(idx);
    host.onblur = hide;
    host.onkeydown = (e) => {
      if (e.key === 'ArrowLeft') { show(idx - 1); e.preventDefault(); }
      if (e.key === 'ArrowRight') { show(idx + 1); e.preventDefault(); }
    };
  }

  window.LatencyChart = { render: renderLatencyChart, fmtMs };
})();
