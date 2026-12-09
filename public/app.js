'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const STATUS_LABEL = {
    respondendo: 'Respondendo',
    sem_resposta: 'Sem resposta',
    sem_dados: 'Sem dados',
    pausado: 'Pausado',
  };
  // Problemas primeiro: quem olha o painel vê de cara o que está fora.
  const STATUS_ORDER = { sem_resposta: 0, sem_dados: 1, respondendo: 2, pausado: 3 };
  const EVENT_LABEL = {
    sem_resposta: 'Sem resposta',
    retorno: 'Voltou a responder',
    cadastro: 'Cadastro',
    edicao: 'Edição',
    pausa: 'Pausado',
    reativacao: 'Reativado',
  };
  const CHECK_TAG = { ping: 'PING', tcp: 'TCP', http: 'HTTP' };
  const CHECK_NAME = { ping: 'Ping (ICMP)', tcp: 'Porta TCP', http: 'URL HTTP/HTTPS' };
  const SPARK_MINUTES = 60;

  let config = { refreshMs: 30000, loginEnabled: false, failThreshold: 3 };
  let targets = [];
  let sparkData = { series: {} };
  let editingId = null;
  let detailId = null;
  let refreshTimer = null;
  let followUpTimer = null;

  const fmtDateTime = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'medium' });
  const fmtTime = new Intl.DateTimeFormat('pt-BR', { timeStyle: 'medium' });

  function when(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    const sameDay = d.toDateString() === new Date().toDateString();
    return sameDay ? fmtTime.format(d) : fmtDateTime.format(d);
  }
  function ms(v) {
    if (v === null || v === undefined) return '—';
    if (v < 1) return '<1 ms';
    return `${v < 10 ? v.toFixed(1).replace('.', ',') : Math.round(v)} ms`;
  }
  function el(tag, attrs = {}, ...children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      e.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return e;
  }
  function store(key, value) {
    try {
      if (value === undefined) return localStorage.getItem(key);
      localStorage.setItem(key, value);
    } catch { /* armazenamento indisponível */ }
    return null;
  }

  // ---------- API ----------
  async function api(method, url, body) {
    const headers = { Accept: 'application/json' };
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
    let data = null;
    try { data = await res.json(); } catch { /* sem corpo */ }
    if (res.status === 401 && data && data.loginRequired) {
      location.href = '/login.html'; // sessão expirou: volta para a tela de login
      const err = new Error('Sessão expirada.');
      err.cancelled = true;
      throw err;
    }
    if (!res.ok) {
      const err = new Error((data && data.error) || `Erro ${res.status}`);
      err.field = data && data.field;
      throw err;
    }
    return data;
  }

  async function logout() {
    try { await fetch('/api/logout', { method: 'POST' }); } finally { location.href = '/login.html'; }
  }

  // ---------- Atualização ----------
  async function refresh() {
    clearTimeout(refreshTimer);
    try {
      const [{ targets: list }, { events }, spark] = await Promise.all([
        api('GET', '/api/targets'),
        api('GET', `/api/events?limit=300${historyFilter() ? `&targetId=${historyFilter()}` : ''}${$('includePings').checked ? '&pings=1' : ''}`),
        api('GET', `/api/latency?minutes=${SPARK_MINUTES}`),
      ]);
      targets = list;
      sparkData = spark;
      renderBlocks();
      renderSummary();
      renderFilter();
      renderEvents($('events'), events, true);
      $('eventsEmpty').hidden = events.length > 0;
      if (detailId !== null) refreshDetail({ live: true });
      $('loadError').hidden = true;
      $('updated').textContent = `Atualizado às ${fmtTime.format(new Date())}`;
    } catch (e) {
      if (e.cancelled) return;
      $('loadError').hidden = false;
      $('loadError').textContent = `Não foi possível atualizar o painel: ${e.message}. Nova tentativa em ${Math.round(config.refreshMs / 1000)} s.`;
    } finally {
      refreshTimer = setTimeout(refresh, config.refreshMs);
    }
  }

  /** Atualiza alguns segundos após cadastro/edição/reativação para mostrar o primeiro teste. */
  function followUp() {
    clearTimeout(followUpTimer);
    followUpTimer = setTimeout(refresh, (config.timeoutMs || 3000) + 1500);
  }

  function historyFilter() {
    return $('historyFilter').value;
  }

  // ---------- Textos de status ----------
  function statusNote(t) {
    if (t.status === 'pausado') return { text: 'Fora da rotina de testes' };
    if (t.status === 'sem_resposta' && t.downSince) return { text: `Sem resposta desde ${when(t.downSince)}`, warn: true };
    if (t.status === 'sem_dados') {
      if (t.lastCheckOk === false && t.consecutiveFailures > 0) {
        return { text: `${t.consecutiveFailures} de ${config.failThreshold} falhas para confirmar`, warn: true };
      }
      return { text: 'Aguardando teste' };
    }
    if (t.status === 'respondendo' && t.lastCheckOk === false) {
      return { text: `Falha recente (${t.consecutiveFailures} de ${config.failThreshold})`, warn: true };
    }
    return null;
  }
  function checkLabel(checkType, ok) {
    const what = { ping: 'Ping', tcp: 'Porta', http: 'HTTP' }[checkType] || 'Ping';
    return ok ? `${what} OK` : `${what} falhou`;
  }
  function sortedTargets() {
    return [...targets].sort((a, b) => (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9)
      || a.name.localeCompare(b.name, 'pt-BR'));
  }

  // ---------- Blocos ----------
  // Os blocos são atualizados no lugar (o elemento <button> de cada serviço é mantido),
  // para que um clique não se perca quando o tempo real redesenha o painel.
  const blockEls = new Map();
  function renderBlocks() {
    const grid = $('blocks');
    const list = sortedTargets().filter((t) => !statusFilter || t.status === statusFilter);
    const alive = new Set(list.map((t) => t.id));
    for (const [id, node] of blockEls) {
      if (!alive.has(id)) { node.remove(); blockEls.delete(id); }
    }
    list.forEach((t, i) => {
      let block = blockEls.get(t.id);
      if (!block) {
        block = el('button', { type: 'button', 'data-id': t.id, onclick: () => openDetail(t.id) });
        blockEls.set(t.id, block);
      }
      const note = statusNote(t);
      block.className = `block st-${t.status}`;
      block.setAttribute('aria-label', `${t.name}: ${STATUS_LABEL[t.status]}. Abrir detalhes`);
      block.replaceChildren(...blockContent(t, note));
      if (grid.children[i] !== block) grid.insertBefore(block, grid.children[i] || null);
    });
    $('empty').hidden = targets.length > 0;
    drawSparks();
  }

  function blockContent(t, note) {
    return [
      el('div', { class: 'block-top' },
        el('span', { class: `badge ${t.status}` }, STATUS_LABEL[t.status] || t.status),
        el('span', { class: 'check-tag', title: CHECK_NAME[t.checkType] }, CHECK_TAG[t.checkType] || 'PING'),
      ),
      el('div', { class: 'block-name' }, t.name),
      el('div', { class: 'block-addr', title: t.address }, t.address),
      el('div', { class: 'block-value' },
        el('span', { class: 'big' }, t.status === 'sem_resposta' ? '—' : ms(t.lastLatencyMs)),
        el('span', { class: 'muted' }, t.lastCheckAt ? `às ${when(t.lastCheckAt)}` : ''),
      ),
      el('div', { class: 'spark', 'aria-hidden': 'true' }),
      el('div', { class: `block-note${note && note.warn ? ' warn' : ''}` }, note ? note.text : ' '),
    ];
  }

  function drawSparks() {
    for (const node of document.querySelectorAll('#blocks .block')) {
      const id = node.getAttribute('data-id');
      const points = (sparkData.series && sparkData.series[id]) || [];
      window.LatencyChart.render(node.querySelector('.spark'), points, sparkData, { compact: true });
    }
  }

  // Contadores do topo = filtros. Clique filtra os blocos por status; clique de novo mostra todos.
  const FILTER_LABEL = { respondendo: 'Respondendo', sem_resposta: 'Sem resposta', sem_dados: 'Sem dados', pausado: 'Pausados' };
  let statusFilter = FILTER_LABEL[store('statusFilter')] ? store('statusFilter') : '';

  function setStatusFilter(value) {
    statusFilter = statusFilter === value ? '' : value;
    store('statusFilter', statusFilter);
    renderSummary();
    renderBlocks();
  }

  // Botões criados uma vez e atualizados no lugar (um clique não se perde com o tempo real).
  const pillEls = new Map();
  function renderSummary() {
    const count = (s) => targets.filter((t) => t.status === s).length;
    for (const [status, label] of Object.entries(FILTER_LABEL)) {
      let pill = pillEls.get(status);
      if (!pill) {
        pill = el('button', { type: 'button', class: `pill pill-${status}`, onclick: () => setStatusFilter(status) },
          el('b', {}), el('span', {}, label));
        pillEls.set(status, pill);
        $('summary').append(pill);
      }
      const active = statusFilter === status;
      pill.querySelector('b').textContent = count(status);
      pill.setAttribute('aria-pressed', String(active));
      pill.title = active ? 'Mostrar todos' : `Mostrar só: ${label}`;
    }

    const note = $('filterNote');
    if (statusFilter) {
      const shown = count(statusFilter);
      note.replaceChildren(
        `Mostrando ${shown} de ${targets.length} serviços: ${FILTER_LABEL[statusFilter]}.`,
        el('button', { type: 'button', class: 'linkish', onclick: () => setStatusFilter(statusFilter) }, 'Mostrar todos'),
      );
      note.hidden = false;
    } else {
      note.hidden = true;
    }
  }

  function renderFilter() {
    const sel = $('historyFilter');
    const current = sel.value;
    sel.replaceChildren(
      el('option', { value: '' }, 'Todos'),
      ...targets.map((t) => el('option', { value: t.id }, `${t.name} (${t.address})`)),
    );
    sel.value = targets.some((t) => String(t.id) === current) ? current : '';
  }

  function renderEvents(listEl, events, showName) {
    listEl.replaceChildren(
      ...events.map((ev) => {
        const isPing = ev.type === 'ping_ok' || ev.type === 'ping_falha';
        const label = isPing ? checkLabel(ev.check_type, ev.type === 'ping_ok') : (EVENT_LABEL[ev.type] || ev.type);
        const detail = ev.type === 'ping_ok' ? ms(ev.latency_ms) : ev.detail;
        return el('li', { class: isPing ? 'is-ping' : null },
          el('time', { datetime: ev.at }, fmtDateTime.format(new Date(ev.at))),
          el('div', {},
            el('span', { class: `ev-type ${ev.type}` }, label),
            showName ? `${ev.target_name}${ev.address ? ` (${ev.address})` : ''}` : null,
            detail ? el('span', { class: isPing ? 'inline-detail' : 'detail' }, detail) : null,
          ),
        );
      }),
    );
  }

  // ---------- Detalhe ----------
  const detail = $('detailDialog');
  let detailRange = Number(store('detailRange')) || 60;

  function currentDetailTarget() {
    return targets.find((t) => t.id === detailId);
  }

  function openDetail(id) {
    detailId = id;
    refreshDetail();
    if (!detail.open) detail.showModal();
    $('dClose').focus();
  }

  function closeDetail() {
    detailId = null;
    if (detail.open) detail.close();
  }

  function fact(label, ...value) {
    return [el('dt', {}, label), el('dd', {}, ...value)];
  }

  async function refreshDetail(opts = {}) {
    const t = currentDetailTarget();
    if (!t) return closeDetail();
    $('dTitle').textContent = t.name;
    $('dType').textContent = t.type || '';
    const badge = $('dBadge');
    badge.className = `badge ${t.status}`;
    badge.textContent = STATUS_LABEL[t.status] || t.status;
    $('dPause').textContent = t.paused ? 'Reativar' : 'Pausar';
    for (const b of $('dRange').querySelectorAll('button')) {
      b.setAttribute('aria-pressed', String(Number(b.dataset.min) === detailRange));
    }

    const note = statusNote(t);
    const address = t.checkType === 'http'
      ? el('a', { href: t.address, target: '_blank', rel: 'noopener noreferrer', class: 'addr' }, t.address)
      : el('span', { class: 'addr' }, t.address);
    const lastResult = t.lastCheckAt
      ? [when(t.lastCheckAt), ' · ', t.lastCheckOk ? 'OK' : el('span', { class: 'warn-text' }, t.lastCheckError || 'Falhou')]
      : ['—'];

    let latency;
    let events;
    try {
      [latency, { events }] = await Promise.all([
        api('GET', `/api/latency?minutes=${detailRange}&targetId=${t.id}`),
        api('GET', `/api/events?limit=150&targetId=${t.id}${$('dPings').checked ? '&pings=1' : ''}`),
      ]);
    } catch (e) {
      if (!e.cancelled) $('dFacts').replaceChildren(...fact('Erro', e.message));
      return;
    }
    if (detailId !== t.id) return; // o usuário já abriu outro bloco
    const points = latency.series[t.id] || [];
    const tests = points.reduce((s, p) => s + p.tests, 0);
    const fails = points.reduce((s, p) => s + p.fails, 0);
    const okPts = points.filter((p) => p.avg !== null);
    const okN = okPts.reduce((s, p) => s + (p.tests - p.fails), 0);
    const avg = okN ? okPts.reduce((s, p) => s + p.avg * (p.tests - p.fails), 0) / okN : null;
    const max = okPts.length ? Math.max(...okPts.map((p) => p.max ?? p.avg)) : null;
    const rangeLabel = $('dRange').querySelector(`[data-min="${detailRange}"]`).textContent;

    $('dFacts').replaceChildren(
      ...fact('Endereço', address),
      ...fact('Verificação', CHECK_NAME[t.checkType] || 'Ping'),
      ...fact('Latência atual', el('strong', {}, t.status === 'sem_resposta' ? '—' : ms(t.lastLatencyMs))),
      ...fact(`Média (${rangeLabel})`, ms(avg), max !== null ? el('span', { class: 'muted' }, ` · máx ${ms(max)}`) : null),
      ...fact(`Disponibilidade (${rangeLabel})`, tests ? `${(((tests - fails) / tests) * 100).toFixed(1).replace('.', ',')}% · ${fails} ${fails === 1 ? 'falha' : 'falhas'} em ${tests} testes` : '—'),
      ...fact('Última verificação', ...lastResult),
      ...fact('Último sucesso', when(t.lastSuccessAt)),
      ...(note ? fact('Situação', el('span', { class: note.warn ? 'warn-text' : '' }, note.text)) : []),
    );
    // Atualização automática não redesenha o gráfico enquanto alguém lê um ponto nele.
    const chart = $('dChart');
    const reading = chart.matches(':hover') || document.activeElement === chart;
    if (!(opts.live && reading)) window.LatencyChart.render(chart, points, latency);
    renderEvents($('dEvents'), events, false);
  }

  async function togglePause(t, btn) {
    btn.disabled = true;
    try {
      await api('POST', `/api/targets/${t.id}/${t.paused ? 'resume' : 'pause'}`);
      if (t.paused) followUp();
    } catch (e) {
      if (!e.cancelled) alert(e.message);
    } finally {
      btn.disabled = false;
      refresh();
    }
  }

  $('dClose').addEventListener('click', closeDetail);
  detail.addEventListener('close', () => { detailId = null; });
  detail.addEventListener('click', (e) => { if (e.target === detail) closeDetail(); }); // clique fora fecha
  $('dEdit').addEventListener('click', () => {
    const t = currentDetailTarget();
    if (t) openForm(t);
  });
  $('dPause').addEventListener('click', (e) => {
    const t = currentDetailTarget();
    if (t) togglePause(t, e.currentTarget);
  });
  $('dRange').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-min]');
    if (!b) return;
    detailRange = Number(b.dataset.min);
    store('detailRange', String(detailRange));
    refreshDetail();
  });
  $('dPings').addEventListener('change', () => refreshDetail());

  // ---------- Formulário ----------
  const form = $('targetForm');
  const dialog = $('formDialog');

  function clearErrors() {
    $('formError').hidden = true;
    form.querySelectorAll('.field-error').forEach((s) => (s.textContent = ''));
    form.querySelectorAll('[aria-invalid]').forEach((i) => i.removeAttribute('aria-invalid'));
  }

  function openForm(t) {
    editingId = t ? t.id : null;
    form.reset();
    clearErrors();
    $('formTitle').textContent = t ? 'Editar equipamento' : 'Adicionar equipamento';
    if (t) {
      form.name.value = t.name;
      form.type.value = t.type || '';
      form.checkType.value = t.checkType || 'ping';
      const hp = t.checkType === 'tcp' ? /^\[?(.+?)\]?:(\d+)$/.exec(t.address) : null;
      form.address.value = hp ? hp[1] : t.address;
      form.port.value = hp ? hp[2] : '';
    }
    updateCheckFields();
    dialog.showModal();
    form.name.focus();
  }

  const CHECK_UI = {
    ping: { label: 'IP ou hostname', placeholder: 'Ex.: 192.168.0.1 ou srv-arquivos', hint: 'Um único endereço, sem http:// ou porta.' },
    tcp: { label: 'IP ou hostname', placeholder: 'Ex.: 201.48.152.98', hint: 'Testa se a porta aceita conexão (ex.: autorizador, banco, VPN).' },
    http: { label: 'URL', placeholder: 'Ex.: https://191.242.202.33:6029/ao/', hint: 'URL completa. Responder com status abaixo de 500 conta como OK; o certificado não é validado.' },
  };
  function updateCheckFields() {
    const ui = CHECK_UI[form.checkType.value] || CHECK_UI.ping;
    $('addressLabel').textContent = ui.label;
    form.address.placeholder = ui.placeholder;
    $('addressHint').textContent = editingId ? `${ui.hint} Alterar a verificação reinicia a contagem.` : ui.hint;
    $('portField').hidden = form.checkType.value !== 'tcp';
  }
  form.checkType.addEventListener('change', updateCheckFields);

  function fieldError(field, msg) {
    const slot = form.querySelector(`.field-error[data-for="${field}"]`);
    if (slot && form[field]) {
      slot.textContent = msg;
      form[field].setAttribute('aria-invalid', 'true');
      form[field].focus();
    } else {
      $('formError').hidden = false;
      $('formError').textContent = msg;
    }
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearErrors();
    const body = {
      name: form.name.value, address: form.address.value, type: form.type.value,
      checkType: form.checkType.value, port: form.port.value,
    };
    if (!body.name.trim()) return fieldError('name', 'Informe o nome do equipamento.');
    if (!body.address.trim()) return fieldError('address', 'Informe o endereço.');
    const btn = $('saveBtn');
    btn.disabled = true;
    try {
      if (editingId) await api('PUT', `/api/targets/${editingId}`, body);
      else await api('POST', '/api/targets', body);
      dialog.close();
      await refresh();
      followUp();
    } catch (err) {
      if (!err.cancelled) fieldError(err.field, err.message);
    } finally {
      btn.disabled = false;
    }
  });

  $('cancelBtn').addEventListener('click', () => dialog.close());
  $('addBtn').addEventListener('click', () => openForm(null));
  $('refreshBtn').addEventListener('click', () => refresh());
  $('logoutBtn').addEventListener('click', logout);
  $('historyFilter').addEventListener('change', () => refresh());
  $('includePings').checked = store('includePings') !== '0';
  $('includePings').addEventListener('change', (e) => {
    store('includePings', e.target.checked ? '1' : '0');
    refresh();
  });

  // Redesenha os gráficos quando a largura muda (celular girando, janela redimensionada).
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      drawSparks();
      if (detailId !== null) refreshDetail();
    }, 200);
  });

  // ---------- Tempo real (SSE) ----------
  // O servidor avisa a cada resultado de teste ou alteração; o painel recarrega na hora.
  // A atualização periódica continua como reserva (e para alvos que ficam sem resultado).
  let liveDebounce = null;
  function setLive(state) {
    const dot = $('live');
    dot.className = `live ${state}`;
    dot.textContent = state === 'on' ? 'Tempo real' : 'Reconectando…';
    dot.title = state === 'on'
      ? 'Conectado: o painel muda assim que sai um resultado de teste'
      : `Sem conexão em tempo real; atualizando a cada ${Math.round(config.refreshMs / 1000)} s`;
  }
  function connectLive() {
    if (!('EventSource' in window)) return;
    const es = new EventSource('/api/stream');
    let wasDown = false;
    es.addEventListener('open', () => {
      setLive('on');
      if (wasDown) refresh(); // recupera o que mudou enquanto estava desconectado
      wasDown = false;
    });
    es.addEventListener('error', () => {
      setLive('off');
      wasDown = true;
    });
    es.addEventListener('change', () => {
      clearTimeout(liveDebounce);
      liveDebounce = setTimeout(refresh, 400);
    });
  }

  // ---------- Início ----------
  (async () => {
    try {
      config = { ...config, ...(await api('GET', '/api/config')) };
      $('subtitle').textContent =
        `Teste a cada ${Math.round(config.intervalMs / 1000)} s · timeout ${Math.round(config.timeoutMs / 1000)} s (HTTP ${Math.round((config.httpTimeoutMs || 10000) / 1000)} s)`;
      $('logoutBtn').hidden = !config.loginEnabled;
    } catch { /* usa padrões */ }
    refresh();
    connectLive();
  })();
})();
