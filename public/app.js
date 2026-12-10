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
  };
  const CHECK_TAG = { ping: 'PING', tcp: 'TCP', http: 'HTTP' };
  const CHECK_NAME = { ping: 'Ping (ICMP)', tcp: 'Porta TCP', http: 'URL HTTP/HTTPS' };
  const SPARK_MINUTES = 60;

  let config = { refreshMs: 30000, loginEnabled: false, failThreshold: 3 };
  let targets = [];
  let groups = [];
  let connLostSince = null;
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
    let res;
    try {
      res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
    } catch {
      const err = new Error('sem contato com o servidor');
      err.network = true;
      throw err;
    }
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
      const [{ targets: list }, spark, { groups: gl }] = await Promise.all([
        api('GET', '/api/targets'),
        api('GET', `/api/latency?minutes=${SPARK_MINUTES}`),
        api('GET', '/api/groups'),
      ]);
      targets = list;
      groups = gl;
      setConnection(true);
      sparkData = spark;
      renderBlocks();
      renderSummary();
      checkAlarm();
      if (detailId !== null) refreshDetail({ live: true });
      if (groupsDialog.open) renderGroupList();
      $('loadError').hidden = true;
      $('updated').textContent = `Atualizado às ${fmtTime.format(new Date())}`;
    } catch (e) {
      if (e.cancelled) return;
      if (e.network) {
        setConnection(false);
      } else {
        $('loadError').hidden = false;
        $('loadError').textContent = `Não foi possível atualizar o painel: ${e.message}. Nova tentativa em ${Math.round(config.refreshMs / 1000)} s.`;
      }
    } finally {
      // Sem contato com o servidor: tenta de novo mais rápido para avisar assim que ele voltar.
      refreshTimer = setTimeout(refresh, connLostSince ? Math.min(config.refreshMs, 10_000) : config.refreshMs);
    }
  }

  /** Aviso bem visível quando o painel perde contato com o servidor do monitor. */
  function setConnection(ok) {
    const banner = $('connLost');
    if (ok) {
      if (connLostSince) {
        connLostSince = null;
        banner.hidden = true;
        document.body.classList.remove('disconnected');
      }
      return;
    }
    if (!connLostSince) connLostSince = new Date();
    banner.replaceChildren(
      el('strong', {}, '⚠ Sem contato com o servidor do monitor'),
      ` desde ${fmtTime.format(connLostSince)}. O monitor pode estar parado ou a rede da VM caiu; as informações abaixo podem estar desatualizadas. Tentando reconectar…`,
    );
    banner.hidden = false;
    document.body.classList.add('disconnected');
  }

  /** Atualiza alguns segundos após cadastro/edição/reativação para mostrar o primeiro teste. */
  function followUp() {
    clearTimeout(followUpTimer);
    followUpTimer = setTimeout(refresh, (config.timeoutMs || 3000) + 1500);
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
  /** Ordem definida arrastando os blocos (posição); empate por nome. */
  function sortedTargets() {
    return [...targets].sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || a.name.localeCompare(b.name, 'pt-BR'));
  }

  // ---------- Blocos (agrupados) ----------
  // Os blocos são atualizados no lugar (o elemento <button> de cada serviço é mantido),
  // para que um clique não se perca quando o tempo real redesenha o painel.
  const blockEls = new Map();
  const sectionEls = new Map(); // 'g<id>' | 'none' -> { section, head, title, counts, grid, empty }
  const collapsed = new Set((() => { try { return JSON.parse(store('collapsedGroups') || '[]'); } catch { return []; } })());
  const groupKey = (id) => (id ? `g${id}` : 'none');

  function toggleGroup(key) {
    if (collapsed.has(key)) collapsed.delete(key);
    else collapsed.add(key);
    store('collapsedGroups', JSON.stringify([...collapsed]));
    renderBlocks();
  }

  function sectionFor(key) {
    let entry = sectionEls.get(key);
    if (entry) return entry;
    const title = el('span', { class: 'group-name' });
    const counts = el('span', { class: 'group-counts' });
    const head = el('button', { type: 'button', class: 'group-head', onclick: () => toggleGroup(key) },
      el('span', { class: 'chev', 'aria-hidden': 'true' }), title, counts);
    const grid = el('div', { class: 'blocks' });
    const empty = el('p', { class: 'group-empty' }, 'Nenhum serviço neste grupo. Use Grupos › Serviços para adicionar.');
    const section = el('section', { class: 'group', 'data-key': key }, head, grid, empty);
    entry = { section, head, title, counts, grid, empty };
    sectionEls.set(key, entry);
    return entry;
  }

  function groupCounts(list) {
    const n = (st) => list.filter((t) => t.status === st).length;
    const parts = [el('span', {}, `${list.length} ${list.length === 1 ? 'serviço' : 'serviços'}`)];
    if (n('sem_resposta')) parts.push(el('span', { class: 'gc down' }, `${n('sem_resposta')} sem resposta`));
    if (n('sem_dados')) parts.push(el('span', { class: 'gc nodata' }, `${n('sem_dados')} sem dados`));
    if (n('pausado')) parts.push(el('span', { class: 'gc paused' }, `${n('pausado')} pausado${n('pausado') > 1 ? 's' : ''}`));
    if (list.length && !n('sem_resposta') && !n('sem_dados') && n('respondendo') === list.length - n('pausado')) {
      parts.push(el('span', { class: 'gc ok' }, 'todos respondendo'));
    }
    return parts;
  }

  function renderBlocks({ force = false } = {}) {
    // Durante um arraste, o tempo real espera: redesenhar agora tiraria o bloco do lugar.
    if (drag && drag.active && !force) { renderPending = true; return; }
    renderPending = false;
    const container = $('groups');
    const known = new Set(groups.map((g) => g.id));
    const gid = (t) => (t.groupId && known.has(t.groupId) ? t.groupId : null);
    const hasGroups = groups.length > 0;
    const sections = [...groups.map((g) => ({ key: groupKey(g.id), id: g.id, name: g.name })), { key: 'none', id: null, name: 'Sem grupo' }];
    const all = new Map(sections.map((sec) => [sec.key, []]));
    const shown = new Map(sections.map((sec) => [sec.key, []]));
    for (const t of sortedTargets()) {
      const key = groupKey(gid(t));
      all.get(key).push(t);
      if (!statusFilter || t.status === statusFilter) shown.get(key).push(t);
    }
    // Com filtro, esconde grupos sem nenhum serviço daquele status; sem filtro, mostra grupos vazios (exceto "Sem grupo").
    // Arrastando: todos os grupos (e "Sem grupo") aparecem para receber o bloco.
    const visible = sections.filter((sec) => shown.get(sec.key).length > 0 || (!statusFilter && sec.id !== null)
      || (dropMode && hasGroups));

    const visibleTargets = new Set(visible.flatMap((sec) => shown.get(sec.key).map((t) => t.id)));
    for (const [id, node] of blockEls) {
      if (!visibleTargets.has(id)) { node.remove(); blockEls.delete(id); }
    }
    const visibleKeys = new Set(visible.map((sec) => sec.key));
    for (const [key, entry] of sectionEls) {
      if (!visibleKeys.has(key)) { entry.section.remove(); sectionEls.delete(key); }
    }

    visible.forEach((sec, si) => {
      const entry = sectionFor(sec.key);
      const isCollapsed = hasGroups && collapsed.has(sec.key);
      entry.head.hidden = !hasGroups; // sem grupos criados, o painel fica como antes (só os blocos)
      entry.title.textContent = sec.name;
      entry.counts.replaceChildren(...groupCounts(all.get(sec.key)));
      entry.head.setAttribute('aria-expanded', String(!isCollapsed));
      entry.section.classList.toggle('collapsed', isCollapsed);
      entry.section.classList.toggle('has-down', all.get(sec.key).some((t) => t.status === 'sem_resposta'));
      entry.empty.hidden = shown.get(sec.key).length > 0 || isCollapsed;
      entry.empty.textContent = dropMode
        ? (sec.id === null ? 'Solte aqui para tirar o serviço do grupo' : 'Solte aqui para mover para este grupo')
        : 'Nenhum serviço neste grupo. Arraste um bloco para cá ou use Grupos › Serviços.';
      if (container.children[si] !== entry.section) container.insertBefore(entry.section, container.children[si] || null);

      shown.get(sec.key).forEach((t, i) => {
        let block = blockEls.get(t.id);
        if (!block) {
          block = el('button', { type: 'button', 'data-id': t.id, onclick: () => { if (!suppressClick) openDetail(t.id); } });
          block.addEventListener('pointerdown', (e) => onBlockPointerDown(e, t.id));
          block.addEventListener('dragstart', (e) => e.preventDefault());
          block.addEventListener('contextmenu', (e) => { if (drag) e.preventDefault(); }); // toque longo no celular
          blockEls.set(t.id, block);
        }
        const note = statusNote(t);
        block.className = `block st-${t.status}${groups.length ? ' draggable' : ''}${drag && drag.active && drag.id === t.id ? ' drag-origin' : ''}`;
        block.setAttribute('aria-label', `${t.name}: ${STATUS_LABEL[t.status]}. Abrir detalhes`);
        block.replaceChildren(...blockContent(t, note));
        if (entry.grid.children[i] !== block) entry.grid.insertBefore(block, entry.grid.children[i] || null);
      });
    });
    $('empty').hidden = targets.length > 0 || groups.length > 0;
    drawSparks();
  }

  // ---------- Arrastar blocos entre grupos ----------
  // Mouse: arrasta ao mover mais de 6 px com o botão pressionado (clique simples continua abrindo o detalhe).
  // Toque: segure o bloco por ~0,35 s e arraste. Esc cancela.
  let drag = null;
  let renderPending = false;
  let suppressClick = false;
  let dropMode = false;
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const DRAG_THRESHOLD = 6;
  const LONG_PRESS_MS = 350;

  function animate(node, frames, opts) {
    if (reduceMotion.matches || !node.animate) return Promise.resolve();
    const anim = node.animate(frames, { fill: 'none', ...opts });
    // Garante que o arraste termina mesmo se a animação for interrompida (aba em segundo plano, etc.).
    const limit = new Promise((r) => setTimeout(r, (opts.duration || 300) + 250));
    return Promise.race([anim.finished.catch(() => {}), limit]);
  }

  /** Anima os blocos da posição antiga para a nova depois de "mutate" mudar o layout (técnica FLIP). */
  function flip(mutate) {
    const before = new Map();
    for (const [id, n] of blockEls) before.set(id, n.getBoundingClientRect());
    mutate();
    if (reduceMotion.matches) return;
    for (const [id, n] of blockEls) {
      const b = before.get(id);
      if (!b || n.classList.contains('drag-origin')) continue;
      const a = n.getBoundingClientRect();
      if (!a.width) continue;
      const dx = b.left - a.left;
      const dy = b.top - a.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      n.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: 280, easing: 'cubic-bezier(.2, .8, .2, 1)' });
    }
  }

  function sectionKeyOfTarget(id) {
    const t = targets.find((x) => x.id === id);
    return groupKey(t && t.groupId && groups.some((g) => g.id === t.groupId) ? t.groupId : null);
  }
  function groupNameOfKey(key) {
    if (key === 'none') return 'Sem grupo';
    const g = groups.find((x) => groupKey(x.id) === key);
    return g ? g.name : '';
  }

  function onBlockPointerDown(e, id) {
    if (e.button !== 0 || !groups.length || drag) return;
    const state = {
      id, block: e.currentTarget, pointerId: e.pointerId, touch: e.pointerType === 'touch',
      startX: e.clientX, startY: e.clientY, x: e.clientX, y: e.clientY, active: false, timer: null, hoverKey: null,
    };
    drag = state;
    if (state.touch) state.timer = setTimeout(() => { if (drag === state && !state.active) beginDrag(state); }, LONG_PRESS_MS);
    window.addEventListener('pointermove', onDragMove);
    window.addEventListener('pointerup', onDragEnd);
    window.addEventListener('pointercancel', onDragCancel);
    window.addEventListener('keydown', onDragKey);
  }

  function beginDrag(state) {
    state.active = true;
    state.originKey = sectionKeyOfTarget(state.id);
    const r = state.block.getBoundingClientRect();
    state.offX = state.x - r.left;
    state.offY = state.y - r.top;
    const ghost = state.block.cloneNode(true);
    ghost.removeAttribute('data-id');
    ghost.className = `${state.block.className} block-ghost`;
    ghost.setAttribute('aria-hidden', 'true');
    Object.assign(ghost.style, { width: `${r.width}px`, height: `${r.height}px`, left: `${r.left}px`, top: `${r.top}px` });
    state.dest = el('span', { class: 'ghost-dest' });
    ghost.append(state.dest);
    document.body.append(ghost);
    state.ghost = ghost;
    animate(ghost, [{ transform: 'scale(1) rotate(0deg)' }, { transform: 'scale(1.05) rotate(1.5deg)' }], { duration: 140, easing: 'ease-out', fill: 'forwards' });
    state.block.classList.add('drag-origin');
    document.body.classList.add('dragging-block');
    if (navigator.vibrate && state.touch) navigator.vibrate(15);
    // Mostra todos os grupos como destino; os blocos se acomodam com animação.
    dropMode = true;
    flip(() => renderBlocks({ force: true }));
    state.originNextId = nextBlockId(state.block);
    updateHover(state);
    autoScroll(state);
  }

  function onDragMove(e) {
    const state = drag;
    if (!state || e.pointerId !== state.pointerId) return;
    state.x = e.clientX;
    state.y = e.clientY;
    if (!state.active) {
      const moved = Math.hypot(state.x - state.startX, state.y - state.startY) > DRAG_THRESHOLD;
      if (!moved) return;
      if (state.touch) return endDrag(); // no celular, mexer antes do toque longo é rolar a página
      beginDrag(state);
    }
    state.ghost.style.left = `${state.x - state.offX}px`;
    state.ghost.style.top = `${state.y - state.offY}px`;
    updateHover(state);
  }

  function nextBlockId(node) {
    let n = node.nextElementSibling;
    while (n && !n.dataset.id) n = n.nextElementSibling;
    return n ? Number(n.dataset.id) : null;
  }

  /**
   * Bloco antes do qual o arrastado deve entrar, pela posição do ponteiro na grade (ordem de leitura).
   * Usa a posição de layout (offset), que não muda durante as animações; null = no fim.
   */
  function insertBeforeAt(grid, x, y, moving) {
    const gr = grid.getBoundingClientRect();
    const px = x - gr.left;
    const py = y - gr.top;
    for (const b of grid.children) {
      if (b === moving || !b.dataset.id) continue;
      const left = b.offsetLeft - grid.offsetLeft;
      const top = b.offsetTop - grid.offsetTop;
      if (py < top) return b; // ponteiro numa linha acima deste bloco
      if (py <= top + b.offsetHeight && px < left + b.offsetWidth / 2) return b;
    }
    return null;
  }

  function updateHover(state) {
    const under = document.elementFromPoint(state.x, state.y);
    const section = under && under.closest('.group');
    const key = section ? section.dataset.key : null;
    state.hoverKey = key;
    for (const [k, entry] of sectionEls) {
      entry.section.classList.toggle('drop-target', k === key && k !== state.originKey);
      entry.section.classList.toggle('drop-origin', k === state.originKey);
    }
    // Abre o espaço no lugar onde o bloco vai entrar (os vizinhos deslizam).
    const entry = key && sectionEls.get(key);
    if (entry && !entry.section.classList.contains('collapsed')) {
      const before = insertBeforeAt(entry.grid, state.x, state.y, state.block);
      const alreadyThere = state.block.parentElement === entry.grid
        && (before ? state.block.nextElementSibling === before : nextBlockId(state.block) === null);
      if (!alreadyThere) {
        flip(() => entry.grid.insertBefore(state.block, before));
        entry.empty.hidden = true;
      }
    }
    const moving = key && key !== state.originKey;
    state.dest.textContent = moving ? `→ ${groupNameOfKey(key)}` : '';
    state.dest.hidden = !moving;
  }

  // Rola a página quando o bloco chega perto da borda de cima ou de baixo.
  function autoScroll(state) {
    if (drag !== state || !state.active || state.stopped) return;
    const edge = 70;
    let dy = 0;
    if (state.y < edge) dy = -Math.ceil((edge - state.y) / 4);
    else if (state.y > window.innerHeight - edge) dy = Math.ceil((state.y - (window.innerHeight - edge)) / 4);
    if (dy) { window.scrollBy(0, dy); updateHover(state); }
    requestAnimationFrame(() => autoScroll(state));
  }

  function onDragEnd(e) {
    const state = drag;
    if (!state || e.pointerId !== state.pointerId) return;
    if (!state.active) return endDrag();
    // O "click" que vem depois do soltar não deve abrir o detalhe.
    suppressClick = true;
    setTimeout(() => { suppressClick = false; }, 50);
    const key = state.hoverKey;
    const entry = key && sectionEls.get(key);
    const validKey = key && (key === 'none' || groups.some((g) => groupKey(g.id) === key));
    if (!validKey || !entry) return cancelDrag(state);
    const collapsedDest = entry.section.classList.contains('collapsed');
    // Grupo recolhido: entra no fim. Senão: antes do bloco que ficou logo depois do espaço aberto.
    const beforeId = collapsedDest || state.block.parentElement !== entry.grid ? null : nextBlockId(state.block);
    const changed = key !== state.originKey || beforeId !== state.originNextId;
    if (changed) dropInto(state, key, beforeId);
    else cancelDrag(state);
  }

  function onDragCancel(e) {
    if (drag && e.pointerId === drag.pointerId) { if (drag.active) cancelDrag(drag); else endDrag(); }
  }
  function onDragKey(e) {
    if (e.key === 'Escape' && drag && drag.active) { e.preventDefault(); cancelDrag(drag); }
  }

  /** Remove os ouvintes; "finish" termina o estado visual. */
  function endDrag() {
    const state = drag;
    if (state) clearTimeout(state.timer);
    window.removeEventListener('pointermove', onDragMove);
    window.removeEventListener('pointerup', onDragEnd);
    window.removeEventListener('pointercancel', onDragCancel);
    window.removeEventListener('keydown', onDragKey);
    if (!state || !state.active) drag = null;
  }

  function finishDrag(state) {
    if (state.ghost) state.ghost.remove();
    state.block.classList.remove('drag-origin');
    document.body.classList.remove('dragging-block');
    for (const entry of sectionEls.values()) entry.section.classList.remove('drop-target', 'drop-origin');
    if (drag === state) drag = null;
    dropMode = false;
    flip(() => renderBlocks({ force: true })); // esconde de novo os grupos vazios e aplica o que chegou pelo tempo real
  }

  /** Leva o fantasma (centro a centro) até a posição "rect" com animação. */
  function flyGhost(state, rect, extra = {}) {
    const g = state.ghost;
    const left = parseFloat(g.style.left);
    const top = parseFloat(g.style.top);
    const w = parseFloat(g.style.width);
    const h = parseFloat(g.style.height);
    const dx = rect.left + rect.width / 2 - (left + w / 2);
    const dy = rect.top + rect.height / 2 - (top + h / 2);
    const scale = (rect.width && !extra.scale ? rect.width / w : 1) * (extra.scale || 1);
    return animate(g, [
      { transform: 'scale(1.05) rotate(1.5deg)', opacity: 1 },
      { transform: `translate(${dx}px, ${dy}px) scale(${scale}) rotate(0deg)`, opacity: extra.opacity ?? 1 },
    ], { duration: 240, easing: 'cubic-bezier(.2, .8, .2, 1)', fill: 'forwards' });
  }

  async function cancelDrag(state) {
    endDrag();
    state.stopped = true; // para o auto-scroll; o bloco segue marcado até o fim da animação
    if (state.dest) state.dest.hidden = true;
    flip(() => renderBlocks({ force: true })); // devolve o bloco ao lugar original (os vizinhos deslizam de volta)
    await flyGhost(state, state.block.getBoundingClientRect());
    finishDrag(state);
  }

  async function dropInto(state, key, beforeId) {
    endDrag();
    state.stopped = true;
    const t = targets.find((x) => x.id === state.id);
    const groupId = key === 'none' ? null : Number(key.slice(1));
    // Aplica já na tela (grupo e ordem); o servidor confirma em seguida.
    const snapshot = targets.map((x) => [x, x.groupId, x.position]);
    const known = new Set(groups.map((g) => g.id));
    const sameGroup = (x) => (x.groupId && known.has(x.groupId) ? x.groupId : null) === groupId;
    const members = sortedTargets().filter((x) => x !== t && sameGroup(x));
    let at = beforeId ? members.findIndex((x) => x.id === beforeId) : -1;
    if (at < 0) at = members.length;
    members.splice(at, 0, t);
    t.groupId = groupId;
    members.forEach((x, i) => { x.position = i + 1; });
    state.block.classList.add('drag-origin');
    for (const entry of sectionEls.values()) entry.section.classList.remove('drop-target', 'drop-origin');
    const request = api('POST', `/api/targets/${t.id}/group`, { groupId, beforeId });

    // Abre espaço no grupo de destino (os outros blocos deslizam) e voa o fantasma até lá.
    flip(() => renderBlocks({ force: true }));
    const destSection = sectionEls.get(key);
    const collapsedDest = destSection && destSection.section.classList.contains('collapsed');
    const rect = collapsedDest ? destSection.head.getBoundingClientRect() : state.block.getBoundingClientRect();
    if (state.dest) state.dest.hidden = true;
    await flyGhost(state, rect, collapsedDest ? { scale: 0.3, opacity: 0 } : {});
    finishDrag(state);
    const landed = blockEls.get(t.id);
    if (landed && !collapsedDest) {
      animate(landed, [
        { transform: 'scale(1.06)', boxShadow: '0 0 0 3px var(--primary)' },
        { transform: 'scale(1)', boxShadow: '0 0 0 0 transparent' },
      ], { duration: 420, easing: 'ease-out' });
    }
    if (destSection && key !== state.originKey) animate(destSection.head, [{ backgroundColor: 'color-mix(in srgb, var(--primary) 18%, transparent)' }, { backgroundColor: 'transparent' }], { duration: 700 });

    try {
      await request;
    } catch (e) {
      if (e.cancelled) return;
      for (const [x, g, p] of snapshot) { x.groupId = g; x.position = p; } // não deu certo: volta tudo como estava
      flip(() => renderBlocks({ force: true }));
      $('loadError').hidden = false;
      $('loadError').textContent = `Não foi possível mover "${t.name}": ${e.message}`;
    }
  }

  // No celular, impede a página de rolar enquanto um bloco está sendo arrastado.
  document.addEventListener('touchmove', (e) => { if (drag && drag.active) e.preventDefault(); }, { passive: false });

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
    for (const node of document.querySelectorAll('#groups .group:not(.collapsed) .block')) {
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
    $('groupSelect').replaceChildren(
      el('option', { value: '' }, 'Sem grupo'),
      ...groups.map((g) => el('option', { value: g.id }, g.name)),
    );
    form.groupId.value = t && t.groupId ? String(t.groupId) : '';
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
      checkType: form.checkType.value, port: form.port.value, groupId: form.groupId.value || null,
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

  // ---------- Grupos ----------
  const groupsDialog = $('groupsDialog');
  let openMembers = null; // id do grupo com a lista de serviços aberta

  function groupsError(msg) {
    $('groupsError').hidden = !msg;
    $('groupsError').textContent = msg || '';
  }

  async function groupAction(fn) {
    groupsError('');
    try {
      await fn();
      await refresh();
      renderGroupList();
    } catch (e) {
      if (!e.cancelled) groupsError(e.message);
    }
  }

  function renderGroupList() {
    const list = $('groupList');
    // Não redesenha enquanto alguém digita um nome ou marca serviços (tempo real).
    if (list.contains(document.activeElement) && document.activeElement.matches('input')) return;
    $('groupsEmpty').hidden = groups.length > 0;
    list.replaceChildren(...groups.map((g, i) => {
      const members = targets.filter((t) => t.groupId === g.id);
      const nameInput = el('input', { value: g.name, maxlength: 60, 'aria-label': `Nome do grupo ${g.name}` });
      const rename = () => {
        const name = nameInput.value.trim();
        if (name && name !== g.name) groupAction(() => api('PUT', `/api/groups/${g.id}`, { name }));
        else nameInput.value = g.name;
      };
      nameInput.addEventListener('change', rename);
      nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); nameInput.blur(); } });
      const row = el('li', { class: 'group-row' },
        el('div', { class: 'group-row-main' },
          nameInput,
          el('span', { class: 'muted' }, `${members.length} ${members.length === 1 ? 'serviço' : 'serviços'}`),
          el('button', { type: 'button', class: 'btn small ghost icon', title: 'Subir', 'aria-label': `Subir ${g.name}`, disabled: i === 0,
            onclick: () => groupAction(() => api('POST', `/api/groups/${g.id}/move`, { direction: 'up' })) }, '↑'),
          el('button', { type: 'button', class: 'btn small ghost icon', title: 'Descer', 'aria-label': `Descer ${g.name}`, disabled: i === groups.length - 1,
            onclick: () => groupAction(() => api('POST', `/api/groups/${g.id}/move`, { direction: 'down' })) }, '↓'),
          el('button', { type: 'button', class: 'btn small', 'aria-expanded': String(openMembers === g.id),
            onclick: () => { openMembers = openMembers === g.id ? null : g.id; renderGroupList(); } }, 'Serviços'),
          el('button', { type: 'button', class: 'btn small danger', onclick: () => {
            if (confirm(`Excluir o grupo "${g.name}"? Os ${members.length} serviços dele ficam "Sem grupo" (nada é apagado).`)) {
              if (openMembers === g.id) openMembers = null;
              groupAction(() => api('DELETE', `/api/groups/${g.id}`));
            }
          } }, 'Excluir'),
        ),
      );
      if (openMembers === g.id) row.append(membersPanel(g));
      return row;
    }));
  }

  /** Lista de todos os serviços com caixa de seleção: marcados ficam neste grupo. */
  function membersPanel(g) {
    const byName = [...targets].sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
    const groupName = (id) => (groups.find((x) => x.id === id) || {}).name;
    const boxes = byName.map((t) => {
      const other = t.groupId && t.groupId !== g.id ? groupName(t.groupId) : null;
      return el('label', { class: 'check member' },
        el('input', { type: 'checkbox', value: t.id, checked: t.groupId === g.id }),
        el('span', {}, t.name, el('small', { class: 'muted' }, ` ${t.address}`), other ? el('small', { class: 'other-group' }, ` · hoje em ${other}`) : null),
      );
    });
    const save = el('button', { type: 'button', class: 'btn primary small', onclick: () => {
      const ids = boxes.map((b) => b.querySelector('input')).filter((i) => i.checked).map((i) => Number(i.value));
      openMembers = null;
      groupAction(() => api('PUT', `/api/groups/${g.id}/members`, { targetIds: ids }));
    } }, 'Salvar serviços do grupo');
    return el('div', { class: 'members' },
      el('p', { class: 'hint' }, `Marque os serviços que ficam em "${g.name}". Um serviço fica em um grupo só: marcar aqui tira ele do grupo atual.`),
      el('div', { class: 'member-list' }, ...boxes),
      el('div', { class: 'members-actions' },
        el('button', { type: 'button', class: 'btn small ghost', onclick: () => { openMembers = null; renderGroupList(); } }, 'Cancelar'),
        save),
    );
  }

  $('groupsBtn').addEventListener('click', () => {
    groupsError('');
    openMembers = null;
    renderGroupList();
    groupsDialog.showModal();
    $('groupAddForm').name.focus();
  });
  $('groupsClose').addEventListener('click', () => groupsDialog.close());
  $('groupAddForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = e.currentTarget.name;
    const name = input.value.trim();
    if (!name) return groupsError('Informe o nome do grupo.');
    groupAction(async () => {
      const g = await api('POST', '/api/groups', { name });
      input.value = '';
      openMembers = g.id; // já abre a lista para escolher os serviços do grupo novo
    });
  });

  // ---------- Alertas ----------
  const alertsDialog = $('alertsDialog');
  const alertsForm = $('alertsForm');
  const removeChan = new Set();
  const CHAN_LABEL = { telegram: 'Telegram', teams: 'Teams', webhook: 'Webhook' };

  function alertsError(field, msg) {
    alertsForm.querySelectorAll('.field-error').forEach((x) => (x.textContent = ''));
    $('alertsError').hidden = true;
    if (!msg) return;
    const slot = field && alertsForm.querySelector(`.field-error[data-for="${field}"]`);
    if (slot) {
      slot.textContent = msg;
      alertsForm[field].focus();
    } else {
      $('alertsError').hidden = false;
      $('alertsError').textContent = msg;
    }
  }

  function showLastSend(r) {
    const p = $('lastSend');
    if (!r) { p.hidden = true; return; }
    p.hidden = false;
    p.replaceChildren(
      `Último envio (${when(r.at)}): `,
      ...r.results.map((x, i) => el('span', { class: x.ok ? 'ok-text' : 'warn-text' },
        `${i ? ' · ' : ''}${CHAN_LABEL[x.channel] || x.channel} ${x.ok ? 'OK' : `falhou (${x.error})`}`)),
    );
  }

  function fillAlerts({ settings: s, lastResult }) {
    removeChan.clear();
    alertsError();
    const status = (id, on, extra) => {
      $(id).textContent = on ? `· configurado${extra ? ` (${extra})` : ''}` : '· não configurado';
      $(id).className = `chan-status ${on ? 'on' : ''}`;
    };
    status('stTelegram', s.telegram.configured);
    status('stTeams', s.teams.configured, s.teams.host);
    status('stWebhook', s.webhook.configured, s.webhook.host);
    alertsForm.telegramToken.value = '';
    alertsForm.telegramToken.placeholder = s.telegram.configured ? 'configurado; deixe em branco para manter' : '123456789:ABC...';
    alertsForm.telegramChatId.value = s.telegram.chatId;
    alertsForm.teamsUrl.value = '';
    alertsForm.teamsUrl.placeholder = s.teams.configured ? 'configurado; deixe em branco para manter' : 'https://...logic.azure.com/...';
    alertsForm.webhookUrl.value = '';
    alertsForm.webhookUrl.placeholder = s.webhook.configured ? 'configurado; deixe em branco para manter' : 'https://hooks.slack.com/...';
    alertsForm.delayMinutes.value = s.delayMinutes;
    alertsForm.notifyRecovery.checked = s.notifyRecovery;
    alertsForm.notifyStart.checked = s.notifyStart;
    for (const b of alertsForm.querySelectorAll('.remove-chan')) {
      b.hidden = !s[b.dataset.chan].configured;
      b.textContent = `Remover ${CHAN_LABEL[b.dataset.chan]}`;
    }
    showLastSend(lastResult);
  }

  async function saveAlerts() {
    const body = {
      telegramChatId: alertsForm.telegramChatId.value,
      delayMinutes: alertsForm.delayMinutes.value === '' ? 0 : Number(alertsForm.delayMinutes.value),
      notifyRecovery: alertsForm.notifyRecovery.checked,
      notifyStart: alertsForm.notifyStart.checked,
    };
    for (const k of ['telegramToken', 'teamsUrl', 'webhookUrl']) {
      if (alertsForm[k].value.trim()) body[k] = alertsForm[k].value.trim();
    }
    if (removeChan.has('telegram')) { body.telegramToken = null; body.telegramChatId = ''; }
    if (removeChan.has('teams')) body.teamsUrl = null;
    if (removeChan.has('webhook')) body.webhookUrl = null;
    fillAlerts(await api('PUT', '/api/alerts', body));
  }

  $('alertsBtn').addEventListener('click', async () => {
    try {
      fillAlerts(await api('GET', '/api/alerts'));
      alertsDialog.showModal();
    } catch (e) {
      if (!e.cancelled) alert(e.message);
    }
  });
  $('alertsCancel').addEventListener('click', () => alertsDialog.close());
  alertsForm.addEventListener('click', (e) => {
    const b = e.target.closest('.remove-chan');
    if (!b) return;
    removeChan.add(b.dataset.chan);
    b.textContent = `${CHAN_LABEL[b.dataset.chan]} será removido ao salvar`;
  });
  alertsForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('alertsSave');
    btn.disabled = true;
    try {
      await saveAlerts();
      $('lastSend').hidden = false;
      $('lastSend').replaceChildren(el('span', { class: 'ok-text' }, 'Configuração salva.'));
    } catch (err) {
      if (!err.cancelled) alertsError(err.field, err.message);
    } finally {
      btn.disabled = false;
    }
  });
  $('alertsTest').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await saveAlerts(); // testa o que está na tela
      $('lastSend').hidden = false;
      $('lastSend').textContent = 'Enviando…';
      showLastSend(await api('POST', '/api/alerts/test'));
    } catch (err) {
      if (!err.cancelled) alertsError(err.field, err.message);
    } finally {
      btn.disabled = false;
    }
  });

  $('cancelBtn').addEventListener('click', () => dialog.close());
  $('addBtn').addEventListener('click', () => openForm(null));
  $('refreshBtn').addEventListener('click', () => refresh());
  $('logoutBtn').addEventListener('click', logout);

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
      if (!wasDown) { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, 1500); } // confere logo se o servidor caiu
      wasDown = true;
    });
    es.addEventListener('change', () => {
      clearTimeout(liveDebounce);
      liveDebounce = setTimeout(refresh, 400);
    });
  }

  // ---------- Alarme sonoro ----------
  // Apita no computador quando um serviço fica "Sem resposta" por 1 minuto ou mais.
  // O som precisa ser ligado no botão (o navegador só deixa tocar depois de um clique na página).
  const ALARM_AFTER_MS = 60_000;
  const ALARM_REPEAT_MS = 4_000;
  let soundOn = store('alarmSound') === '1';
  let audioCtx = null;
  let lastBeep = 0;
  const muted = new Map(); // id -> downSince silenciado (uma nova queda volta a apitar)

  function audio() {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      audioCtx = new AC();
      audioCtx.addEventListener('statechange', updateSoundBtn);
    }
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return audioCtx;
  }

  function beep() {
    const ctx = audio();
    if (!ctx || ctx.state !== 'running') return;
    const t0 = ctx.currentTime + 0.02;
    const gain = ctx.createGain();
    gain.connect(ctx.destination);
    gain.gain.setValueAtTime(0, t0);
    const osc = ctx.createOscillator();
    osc.type = 'square';
    osc.connect(gain);
    // 3 pares de tons alternados (sirene curta).
    for (let i = 0; i < 6; i++) {
      const t = t0 + i * 0.22;
      osc.frequency.setValueAtTime(i % 2 ? 660 : 990, t);
      gain.gain.setValueAtTime(0.18, t);
      gain.gain.setValueAtTime(0, t + 0.18);
    }
    osc.start(t0);
    osc.stop(t0 + 6 * 0.22);
  }

  function updateSoundBtn() {
    const b = $('soundBtn');
    const blocked = soundOn && (!audioCtx || audioCtx.state !== 'running');
    b.setAttribute('aria-pressed', String(soundOn));
    b.classList.toggle('blocked', blocked);
    b.textContent = !soundOn ? '🔇 Som desligado' : blocked ? '🔈 Clique para ativar o som' : '🔊 Som ligado';
    b.title = soundOn
      ? 'Apita quando um serviço fica sem resposta por 1 minuto ou mais. Clique para desligar.'
      : 'Ligar o alarme sonoro (apita quando um serviço fica sem resposta por 1 minuto ou mais)';
  }

  function alarmingTargets() {
    if (connLostSince) return []; // dados desatualizados: não apita por engano
    const now = Date.now();
    return sortedTargets().filter((t) =>
      !t.paused && t.status === 'sem_resposta' && t.downSince &&
      now - new Date(t.downSince).getTime() >= ALARM_AFTER_MS);
  }

  function checkAlarm() {
    const down = alarmingTargets();
    for (const [id, since] of muted) {
      const t = down.find((x) => x.id === id);
      if (!t || t.downSince !== since) muted.delete(id); // voltou a responder ou caiu de novo
    }
    const active = down.filter((t) => muted.get(t.id) !== t.downSince);
    const bar = $('alarmBar');
    if (!active.length) {
      bar.hidden = true;
      return;
    }
    const oldest = Math.min(...active.map((t) => new Date(t.downSince).getTime()));
    const mins = Math.max(1, Math.floor((Date.now() - oldest) / 60_000));
    const ago = mins < 60 ? `${mins} min`
      : mins < 1440 ? `${Math.floor(mins / 60)} h ${mins % 60} min`
        : `${Math.floor(mins / 1440)} dia(s)`;
    $('alarmText').replaceChildren(
      el('strong', {}, '🚨 Alarme: '),
      active.length > 1
        ? `${active.map((t) => t.name).join(', ')} estão sem resposta (o mais antigo há ${ago}).`
        : `${active[0].name} está sem resposta há ${ago}.`,
      soundOn ? '' : ' (som desligado)',
    );
    bar.hidden = false;
    if (soundOn && Date.now() - lastBeep >= ALARM_REPEAT_MS) {
      lastBeep = Date.now();
      beep();
    }
  }

  $('soundBtn').addEventListener('click', () => {
    if (soundOn && (!audioCtx || audioCtx.state !== 'running')) {
      // Estava ligado, mas o navegador segurou o áudio: este clique libera.
      const ctx = audio();
      if (ctx) ctx.resume().then(beep).finally(updateSoundBtn);
      return;
    }
    soundOn = !soundOn;
    store('alarmSound', soundOn ? '1' : '0');
    if (soundOn) {
      const ctx = audio();
      if (ctx) ctx.resume().then(beep).catch(() => {}).finally(updateSoundBtn); // bipe de teste
    }
    updateSoundBtn();
    checkAlarm();
  });

  // Toca o alarme na hora (mesmo com o som desligado) para conferir volume e caixa de som.
  $('alarmTestBtn').addEventListener('click', () => {
    const ctx = audio();
    if (!ctx) {
      alert('Este navegador não consegue tocar som.');
      return;
    }
    ctx.resume().then(() => {
      beep();
      setTimeout(beep, 1600);
    }).catch(() => {}).finally(updateSoundBtn);
  });

  $('alarmMute').addEventListener('click', () => {
    for (const t of alarmingTargets()) muted.set(t.id, t.downSince);
    checkAlarm();
  });

  // Som ligado numa visita anterior: o primeiro clique em qualquer lugar da página libera o áudio.
  document.addEventListener('pointerdown', () => { if (soundOn) audio(); }, { capture: true });

  if (soundOn) audio();
  updateSoundBtn();
  setInterval(checkAlarm, 1000);

  // ---------- Início ----------
  (async () => {
    try {
      config = { ...config, ...(await api('GET', '/api/config')) };
      $('subtitle').textContent =
        `Teste a cada ${Math.round(config.intervalMs / 1000)} s · timeout ${Math.round(config.timeoutMs / 1000)} s (HTTP ${Math.round((config.httpTimeoutMs || 10000) / 1000)} s)`;
      $('logoutBtn').hidden = !config.loginEnabled;
      $('alertsBtn').hidden = !config.alertsAvailable;
    } catch { /* usa padrões */ }
    refresh();
    connectLive();
  })();
})();
