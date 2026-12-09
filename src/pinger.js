'use strict';
const { execFile } = require('node:child_process');
const net = require('node:net');

/**
 * Monta o comando ping do sistema operacional com 1 pacote e tempo limite.
 * O endereço já foi validado (IP ou hostname, sem espaços nem "-" inicial) e é passado
 * como argumento separado, sem shell.
 */
function pingArgs(address, timeoutMs, platform = process.platform) {
  const v6 = net.isIP(address) === 6;
  if (platform === 'win32') {
    return ['ping', [...(v6 ? ['-6'] : []), '-n', '1', '-w', String(timeoutMs), address]];
  }
  if (platform === 'darwin') {
    return [v6 ? 'ping6' : 'ping', v6 ? ['-c', '1', address] : ['-c', '1', '-W', String(timeoutMs), address]];
  }
  // Linux (iputils / busybox): -W em segundos
  const secs = String(Math.max(1, Math.ceil(timeoutMs / 1000)));
  return ['ping', [...(v6 ? ['-6'] : []), '-c', '1', '-W', secs, address]];
}

// "time=12.3 ms", "tempo=12ms", "tempo<1ms", "Zeit=3ms" etc.
const LATENCY_RE = /(?:time|tempo|zeit|temps|tiempo|durata)\s*([=<])\s*([\d.,]+)\s*ms/i;

function parseLatency(output) {
  const m = LATENCY_RE.exec(output);
  if (!m) return null;
  const n = Number.parseFloat(m[2].replace(',', '.'));
  if (!Number.isFinite(n)) return null;
  return m[1] === '<' ? n / 2 : n;
}

/**
 * Executa um ping. Resolve sempre com { ok, latencyMs, error } (nunca rejeita).
 */
function ping(address, timeoutMs = 3000, platform = process.platform) {
  const [cmd, args] = pingArgs(address, timeoutMs, platform);
  const started = process.hrtime.bigint();
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout: timeoutMs + 2000, windowsHide: true, encoding: 'latin1' },
      (err, stdout = '', stderr = '') => {
        const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
        const out = `${stdout}\n${stderr}`;
        // No Windows o ping pode sair com código 0 para "Host de destino inacessível";
        // só há resposta real quando a linha contém TTL / "bytes from".
        const replied = /TTL[=:]/i.test(out) || /bytes from/i.test(out);
        // Linux/macOS: com -c 1, código de saída 0 significa que houve resposta.
        const ok = platform === 'win32' ? replied : !err;
        if (ok) {
          resolve({ ok: true, latencyMs: parseLatency(out) ?? Math.round(elapsed), error: null });
        } else {
          let error = 'Sem resposta';
          if (err && err.killed) error = 'Tempo limite excedido';
          else if (err && err.code === 'ENOENT') error = 'Comando ping não encontrado';
          else if (/could not find host|encontrar o host|unknown host|name or service not known|cannot resolve/i.test(out)) {
            error = 'Hostname não resolvido';
          } else if (/inacess|unreachable/i.test(out)) error = 'Destino inacessível';
          else if (/esgotado|timed out|timeout/i.test(out)) error = 'Tempo limite excedido';
          resolve({ ok: false, latencyMs: null, error });
        }
      },
    );
  });
}

module.exports = { ping, pingArgs, parseLatency };
