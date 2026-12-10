'use strict';

/**
 * Relatório de disponibilidade de um alvo num período [fromMs, toMs).
 *
 * Usa os eventos (guardados para sempre):
 *  - tempo monitorado = período a partir do cadastro, sem o tempo pausado;
 *  - queda = de "sem_resposta" até "retorno" (ou até uma edição que troca o endereço);
 *    o tempo pausado durante uma queda não conta como fora do ar;
 *  - disponibilidade = 1 - tempo fora / tempo monitorado.
 *
 * Quedas curtas que não chegam a ser confirmadas (menos falhas seguidas que o limite) não contam.
 */
function computeAvailability(events, createdAtIso, fromMs, toMs) {
  const createdMs = Date.parse(createdAtIso);
  let paused = false;
  let downStart = null; // instante em que a queda atual começou (null = no ar)
  const downs = []; // [início, fim] de cada queda
  const pauses = []; // [início, fim] de cada pausa
  let pauseStart = null;

  for (const ev of events) {
    const at = Date.parse(ev.at);
    if (ev.type === 'sem_resposta' && downStart === null) downStart = at;
    else if (ev.type === 'retorno' && downStart !== null) {
      downs.push([downStart, at]);
      downStart = null;
    } else if (ev.type === 'edicao' && downStart !== null && /verificação|endereço/.test(ev.detail || '')) {
      downs.push([downStart, at]); // trocou o endereço: a queda do endereço antigo termina aqui
      downStart = null;
    } else if (ev.type === 'pausa' && !paused) {
      paused = true;
      pauseStart = at;
    } else if (ev.type === 'reativacao' && paused) {
      paused = false;
      pauses.push([pauseStart, at]);
    }
  }
  if (downStart !== null) downs.push([downStart, toMs]);
  if (paused) pauses.push([pauseStart, toMs]);

  const start = Math.max(fromMs, Number.isFinite(createdMs) ? createdMs : fromMs);
  const clip = ([a, b]) => [Math.max(a, start), Math.min(b, toMs)];
  const len = ([a, b]) => Math.max(0, b - a);
  const pausedIn = (a, b) => pauses.reduce((sum, p) => sum + len([Math.max(p[0], a), Math.min(p[1], b)]), 0);

  const windowMs = Math.max(0, toMs - start);
  const monitoredMs = Math.max(0, windowMs - pausedIn(start, toMs));
  let downMs = 0;
  let longestMs = 0;
  let outages = 0;
  for (const d of downs) {
    const [a, b] = clip(d);
    if (b <= a) continue;
    const effective = len([a, b]) - pausedIn(a, b);
    if (effective <= 0) continue;
    outages++;
    downMs += effective;
    longestMs = Math.max(longestMs, effective);
  }
  return {
    monitoredMs,
    downMs,
    outages,
    longestMs,
    availability: monitoredMs > 0 ? Math.max(0, 1 - downMs / monitoredMs) : null,
    downAtEnd: downStart !== null, // ainda sem resposta no fim do período
  };
}

module.exports = { computeAvailability };
