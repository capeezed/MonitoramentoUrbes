'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const CHECK_TAG = { ping: 'PING', tcp: 'TCP', http: 'HTTP' };
  const fmtDate = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short' });
  const fmtDateTime = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
  let report = null;

  function el(tag, attrs = {}, ...children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') e.className = v;
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      e.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return e;
  }

  const pct = (v, digits = 2) => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(digits).replace('.', ',')}%`);
  function duration(ms) {
    if (!ms) return '—';
    const totalMin = Math.round(ms / 60_000);
    if (totalMin < 1) return '<1 min';
    const d = Math.floor(totalMin / 1440);
    const h = Math.floor((totalMin % 1440) / 60);
    const m = totalMin % 60;
    return [d && `${d} d`, h && `${h} h`, m && `${m} min`].filter(Boolean).join(' ');
  }
  const latency = (v) => (v === null || v === undefined ? '—' : v < 1 ? '<1 ms' : `${v < 10 ? v.toFixed(1).replace('.', ',') : Math.round(v)} ms`);
  function availClass(v) {
    if (v === null || v === undefined) return '';
    if (v >= 0.999) return 'av-good';
    if (v >= 0.99) return 'av-warn';
    return 'av-bad';
  }

  // ---------- Período ----------
  const pad = (n) => String(n).padStart(2, '0');
  const toInput = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const fromInput = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };

  /** Devolve [início, fim) em horário local. */
  function period() {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    switch ($('preset').value) {
      case 'last-month': return [new Date(now.getFullYear(), now.getMonth() - 1, 1), new Date(now.getFullYear(), now.getMonth(), 1)];
      case '7d': return [new Date(today.getTime() - 6 * 86400_000), new Date(today.getTime() + 86400_000)];
      case '30d': return [new Date(today.getTime() - 29 * 86400_000), new Date(today.getTime() + 86400_000)];
      case 'custom': {
        if (!$('fromDate').value || !$('toDate').value) throw new Error('Escolha as datas De e Até.');
        const a = fromInput($('fromDate').value);
        const b = fromInput($('toDate').value);
        if (b < a) throw new Error('A data final é anterior à inicial.');
        return [a, new Date(b.getFullYear(), b.getMonth(), b.getDate() + 1)];
      }
      default: return [new Date(now.getFullYear(), now.getMonth(), 1), new Date(now.getFullYear(), now.getMonth() + 1, 1)];
    }
  }

  function syncCustom() {
    const custom = $('preset').value === 'custom';
    for (const n of document.querySelectorAll('.custom-range')) n.hidden = !custom;
    if (custom && !$('fromDate').value) {
      const [a, b] = (() => { const v = $('preset').value; $('preset').value = 'this-month'; const p = period(); $('preset').value = v; return p; })();
      $('fromDate').value = toInput(a);
      $('toDate').value = toInput(new Date(b.getTime() - 86400_000));
    }
  }

  // ---------- Dados ----------
  async function load() {
    $('reportError').hidden = true;
    let from;
    let to;
    try {
      [from, to] = period();
    } catch (e) {
      $('reportError').hidden = false;
      $('reportError').textContent = e.message;
      return;
    }
    const res = await fetch(`/api/report?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`, { credentials: 'same-origin' });
    if (res.status === 401) { location.href = '/login.html'; return; }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      $('reportError').hidden = false;
      $('reportError').textContent = data.error || `Erro ${res.status}`;
      return;
    }
    report = { ...data, label: `${fmtDate.format(from)} a ${fmtDate.format(new Date(to.getTime() - 1))}` };
    render();
  }

  function totals(rows) {
    const monitored = rows.reduce((s, r) => s + r.monitoredMs, 0);
    const down = rows.reduce((s, r) => s + r.downMs, 0);
    return {
      availability: monitored ? 1 - down / monitored : null,
      outages: rows.reduce((s, r) => s + r.outages, 0),
      downMs: down,
      longestMs: rows.reduce((m, r) => Math.max(m, r.longestMs), 0),
      tests: rows.reduce((s, r) => s + r.tests, 0),
      okTests: rows.reduce((s, r) => s + r.okTests, 0),
    };
  }

  function render() {
    const { rows } = report;
    const until = new Date(report.to);
    $('periodLabel').textContent = `Período: ${report.label}${until < new Date(Date.now() - 60_000) ? '' : ` (até agora, ${fmtDateTime.format(until)})`}`;
    $('csvBtn').disabled = !rows.length;
    $('printBtn').disabled = !rows.length;
    $('reportEmpty').hidden = rows.length > 0;

    const all = totals(rows);
    const worst = rows.filter((r) => r.availability !== null).sort((a, b) => a.availability - b.availability)[0];
    const tile = (label, value, cls, extra) => el('div', { class: 'stat' }, el('span', { class: 'stat-label' }, label),
      el('strong', { class: `stat-value ${cls || ''}` }, value), extra ? el('span', { class: 'stat-extra' }, extra) : null);
    $('reportSummary').replaceChildren(
      tile('Disponibilidade geral', pct(all.availability), availClass(all.availability), `${rows.length} serviços`),
      tile('Quedas', String(all.outages), all.outages ? 'av-bad' : 'av-good'),
      tile('Tempo total fora', duration(all.downMs), '', 'somando todos os serviços'),
      tile('Menor disponibilidade', worst ? pct(worst.availability) : '—', worst ? availClass(worst.availability) : '', worst ? worst.name : null),
    );

    // Linhas agrupadas: cabeçalho de grupo com o total do grupo.
    const body = [];
    const byGroup = new Map();
    for (const r of rows) {
      const key = r.group || '';
      if (!byGroup.has(key)) byGroup.set(key, []);
      byGroup.get(key).push(r);
    }
    const showGroups = [...byGroup.keys()].some((k) => k);
    for (const [group, list] of byGroup) {
      if (showGroups) {
        const t = totals(list);
        body.push(el('tr', { class: 'group-row-report' },
          el('th', { scope: 'rowgroup' }, group || 'Sem grupo'),
          el('td', { class: `num ${availClass(t.availability)}` }, pct(t.availability)),
          el('td', { class: 'num' }, t.outages),
          el('td', { class: 'num' }, duration(t.downMs)),
          el('td', { class: 'num' }, duration(t.longestMs)),
          el('td', { class: 'num' }, ''),
          el('td', { class: 'num' }, t.tests ? `${t.tests} (${t.tests - t.okTests})` : '—'),
        ));
      }
      for (const r of list) {
        body.push(el('tr', {},
          el('td', {},
            el('div', { class: 'svc-name' }, el('span', { class: 'check-tag' }, CHECK_TAG[r.checkType] || 'PING'), r.name,
              r.paused ? el('span', { class: 'muted' }, ' (pausado)') : null,
              r.downAtEnd ? el('span', { class: 'av-bad' }, ' · fora no fim do período') : null),
            el('div', { class: 'svc-addr' }, r.address)),
          el('td', { class: `num ${availClass(r.availability)}` }, pct(r.availability)),
          el('td', { class: 'num' }, r.outages),
          el('td', { class: 'num' }, duration(r.downMs)),
          el('td', { class: 'num' }, duration(r.longestMs)),
          el('td', { class: 'num' }, latency(r.avgLatencyMs)),
          el('td', { class: 'num' }, r.tests ? `${r.tests} (${r.tests - r.okTests})` : '—'),
        ));
      }
    }
    $('reportBody').replaceChildren(...body);

    const since = report.checksSince ? new Date(report.checksSince) : null;
    $('retentionNote').textContent = since && since > new Date(report.from)
      ? `Testes e latência média só existem a partir de ${fmtDateTime.format(since)} (o monitor guarda ${report.retentionDays} dias de testes). Disponibilidade, quedas e tempo fora usam os eventos, que ficam guardados para sempre.`
      : `O monitor guarda ${report.retentionDays} dias de testes individuais; os eventos de queda e retorno ficam guardados para sempre.`;
  }

  // ---------- Exportar ----------
  function csv() {
    const num = (v, d = 2) => (v === null || v === undefined ? '' : v.toFixed(d).replace('.', ','));
    const minutes = (ms) => num(ms / 60_000, 1);
    const q = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
    const head = ['Grupo', 'Serviço', 'Endereço', 'Verificação', 'Disponibilidade (%)', 'Quedas', 'Tempo fora (min)', 'Maior queda (min)', 'Latência média (ms)', 'Testes', 'Testes com falha', 'Tempo monitorado (h)'];
    const lines = [head.map(q).join(';')];
    for (const r of report.rows) {
      lines.push([
        q(r.group || 'Sem grupo'), q(r.name), q(r.address), q(CHECK_TAG[r.checkType] || 'PING'),
        r.availability === null ? '' : num(r.availability * 100, 3), r.outages, minutes(r.downMs), minutes(r.longestMs),
        num(r.avgLatencyMs, 1), r.tests, r.tests - r.okTests, num(r.monitoredMs / 3600_000, 1),
      ].join(';'));
    }
    // BOM + ";" para o Excel em português abrir com acentos e colunas certas.
    const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = el('a', { href: URL.createObjectURL(blob), download: `disponibilidade_${report.label.replace(/\//g, '-').replace(/ /g, '_')}.csv` });
    document.body.append(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  $('preset').addEventListener('change', () => { syncCustom(); if ($('preset').value !== 'custom') load(); });
  $('periodForm').addEventListener('submit', (e) => { e.preventDefault(); load(); });
  $('csvBtn').addEventListener('click', csv);
  $('printBtn').addEventListener('click', () => window.print());
  syncCustom();
  load();
})();
