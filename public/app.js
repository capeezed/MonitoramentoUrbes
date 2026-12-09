'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const STATUS_LABEL = {
    respondendo: 'Respondendo',
    sem_resposta: 'Sem resposta',
    sem_dados: 'Sem dados',
    pausado: 'Pausado',
  };
  const EVENT_LABEL = {
    sem_resposta: 'Sem resposta',
    retorno: 'Voltou a responder',
    cadastro: 'Cadastro',
    edicao: 'Edição',
    pausa: 'Pausado',
    reativacao: 'Reativado',
    ping_ok: 'Ping OK',
    ping_falha: 'Ping falhou',
  };

  let config = { refreshMs: 30000, loginEnabled: false, failThreshold: 3 };
  let targets = [];
  let editingId = null;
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

  // ---------- Painel ----------
  async function refresh() {
    clearTimeout(refreshTimer);
    try {
      const [{ targets: list }, { events }] = await Promise.all([
        api('GET', '/api/targets'),
        api('GET', `/api/events?limit=300${historyFilter() ? `&targetId=${historyFilter()}` : ''}${$('includePings').checked ? '&pings=1' : ''}`),
      ]);
      targets = list;
      renderTargets();
      renderSummary();
      renderFilter();
      renderEvents(events);
      $('loadError').hidden = true;
      $('updated').textContent = `Atualizado às ${fmtTime.format(new Date())}`;
    } catch (e) {
      $('loadError').hidden = false;
      $('loadError').textContent = `Não foi possível atualizar o painel: ${e.message}. Nova tentativa em ${Math.round(config.refreshMs / 1000)} s.`;
    } finally {
      refreshTimer = setTimeout(refresh, config.refreshMs);
    }
  }

  /** Atualiza alguns segundos após cadastro/edição/reativação para mostrar o primeiro teste. */
  function followUp() {
    clearTimeout(followUpTimer);
    const wait = (config.timeoutMs || 3000) + 1500;
    followUpTimer = setTimeout(refresh, wait);
  }

  function historyFilter() {
    return $('historyFilter').value;
  }

  function statusDetail(t) {
    if (t.status === 'pausado') return el('span', { class: 'detail' }, 'Fora da rotina de ping');
    if (t.status === 'sem_resposta' && t.downSince) {
      return el('span', { class: 'detail' }, `desde ${when(t.downSince)}`);
    }
    if (t.status === 'sem_dados') {
      if (t.lastCheckOk === false && t.consecutiveFailures > 0) {
        return el('span', { class: 'detail warn' }, `${t.consecutiveFailures} de ${config.failThreshold} falhas para confirmar`);
      }
      return el('span', { class: 'detail' }, 'Aguardando teste');
    }
    if (t.status === 'respondendo' && t.lastCheckOk === false) {
      return el('span', { class: 'detail warn' }, `Falha recente (${t.consecutiveFailures} de ${config.failThreshold})`);
    }
    return null;
  }

  const CHECK_TAG = { ping: 'PING', tcp: 'TCP', http: 'HTTP' };
  function checkLabel(checkType, ok) {
    const what = { ping: 'Ping', tcp: 'Porta', http: 'HTTP' }[checkType] || 'Ping';
    return ok ? `${what} OK` : `${what} falhou`;
  }
  function addressCell(t) {
    const ct = t.checkType || 'ping';
    const tag = el('span', { class: 'check-tag', title: { ping: 'Ping (ICMP)', tcp: 'Porta TCP', http: 'URL HTTP/HTTPS' }[ct] }, CHECK_TAG[ct]);
    if (ct === 'http') {
      return [tag, el('span', { class: 'addr url' }, el('a', { href: t.address, target: '_blank', rel: 'noopener noreferrer' }, t.address))];
    }
    return [tag, el('span', { class: 'addr' }, t.address)];
  }

  function lastCheckCell(t) {
    if (!t.lastCheckAt) return ['—'];
    const result = t.lastCheckOk
      ? el('span', { class: 'detail' }, 'OK')
      : el('span', { class: 'detail warn' }, t.lastCheckError || 'Falhou');
    return [when(t.lastCheckAt), result];
  }

  function renderTargets() {
    const tbody = $('rows');
    tbody.replaceChildren(
      ...targets.map((t) =>
        el('tr', { class: t.paused ? 'is-paused' : null, 'data-id': t.id },
          el('td', {}, el('span', { class: 'name' }, t.name), t.type ? el('span', { class: 'type' }, t.type) : null),
          el('td', {}, addressCell(t)),
          el('td', {}, el('span', { class: `badge ${t.status}` }, STATUS_LABEL[t.status] || t.status), statusDetail(t)),
          el('td', { class: 'num', title: t.lastSuccessAt ? `Último sucesso: ${when(t.lastSuccessAt)}` : null }, ms(t.lastLatencyMs)),
          el('td', {}, ...lastCheckCell(t)),
          el('td', { class: 'actions-cell' },
            el('div', { class: 'actions' },
              el('button', { type: 'button', class: 'btn small', onclick: () => openForm(t) }, 'Editar'),
              el('button', { type: 'button', class: 'btn small', onclick: (e) => togglePause(t, e.currentTarget) }, t.paused ? 'Reativar' : 'Pausar'),
              el('button', { type: 'button', class: 'btn small ghost', onclick: () => showHistory(t.id) }, 'Histórico'),
            ),
          ),
        ),
      ),
    );
    $('empty').hidden = targets.length > 0;
  }

  function renderSummary() {
    const count = (s) => targets.filter((t) => t.status === s).length;
    const items = [
      ['Respondendo', count('respondendo')],
      ['Sem resposta', count('sem_resposta')],
      ['Sem dados', count('sem_dados')],
      ['Pausados', count('pausado')],
    ];
    $('summary').replaceChildren(...items.map(([label, n]) => el('div', { class: 'pill' }, el('b', {}, n), el('span', {}, label))));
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

  function renderEvents(events) {
    $('events').replaceChildren(
      ...events.map((ev) => {
        const isPing = ev.type === 'ping_ok' || ev.type === 'ping_falha';
        const label = isPing ? checkLabel(ev.check_type, ev.type === 'ping_ok') : (EVENT_LABEL[ev.type] || ev.type);
        const detail = ev.type === 'ping_ok' ? ms(ev.latency_ms) : ev.detail;
        return el('li', { class: isPing ? 'is-ping' : null },
          el('time', { datetime: ev.at }, fmtDateTime.format(new Date(ev.at))),
          el('div', {},
            el('span', { class: `ev-type ${ev.type}` }, label),
            `${ev.target_name}${ev.address ? ` (${ev.address})` : ''}`,
            detail ? el('span', { class: isPing ? 'inline-detail' : 'detail' }, detail) : null,
          ),
        );
      }),
    );
    $('eventsEmpty').hidden = events.length > 0;
  }

  function showHistory(id) {
    $('historyFilter').value = String(id);
    refresh();
    document.querySelector('.history').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async function togglePause(t, btn) {
    btn.disabled = true;
    try {
      await api('POST', `/api/targets/${t.id}/${t.paused ? 'resume' : 'pause'}`);
      if (t.paused) followUp();
    } catch (e) {
      if (!e.cancelled) alert(e.message);
    } finally {
      refresh();
    }
  }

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
      const hp = t.checkType === 'tcp' ? /^[?(.+?)]?:(d+)$/.exec(t.address) : null;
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
    if (!body.address.trim()) return fieldError('address', 'Informe o IP ou hostname.');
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
  try { $('includePings').checked = localStorage.getItem('includePings') !== '0'; } catch { /* ignore */ }
  $('includePings').addEventListener('change', (e) => {
    try { localStorage.setItem('includePings', e.target.checked ? '1' : '0'); } catch { /* ignore */ }
    refresh();
  });

  // ---------- Tempo real (SSE) ----------
  // O servidor avisa a cada resultado de ping ou alteração; o painel recarrega na hora.
  // A atualização periódica continua como reserva (e para alvos que ficam sem resultado).
  let liveDebounce = null;
  function setLive(state) {
    const dot = $('live');
    dot.className = `live ${state}`;
    dot.textContent = state === 'on' ? 'Tempo real' : 'Reconectando…';
    dot.title = state === 'on'
      ? 'Conectado: o painel muda assim que sai um resultado de ping'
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
      liveDebounce = setTimeout(refresh, 250);
    });
  }

  // ---------- Início ----------
  (async () => {
    try {
      config = { ...config, ...(await api('GET', '/api/config')) };
      $('subtitle').textContent =
        `Teste a cada ${Math.round(config.intervalMs / 1000)} s · timeout ${Math.round(config.timeoutMs / 1000)} s (HTTP ${Math.round((config.httpTimeoutMs || 10000) / 1000)} s) · painel atualiza a cada ${Math.round(config.refreshMs / 1000)} s`;
      $('logoutBtn').hidden = !config.loginEnabled;
    } catch { /* usa padrões */ }
    refresh();
    connectLive();
  })();
})();
