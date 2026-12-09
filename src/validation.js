'use strict';
const net = require('node:net');
const dns = require('node:dns').promises;

const TYPES = ['Servidor', 'Equipamento de rede', 'Outro'];

class ValidationError extends Error {
  constructor(field, message, status = 400) {
    super(message);
    this.field = field;
    this.status = status;
  }
}

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/i;

/** Normaliza e valida um único IP ou hostname. Retorna o endereço normalizado. */
function normalizeAddress(raw) {
  let a = String(raw ?? '').trim();
  if (!a) throw new ValidationError('address', 'Informe o IP ou hostname.');
  if (/[\s,;]/.test(a)) {
    throw new ValidationError('address', 'Informe apenas um IP ou hostname por registro.');
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(a) || a.includes('/')) {
    throw new ValidationError('address', 'Informe só o IP ou hostname, sem http://, caminho ou máscara.');
  }
  if (a.startsWith('[') && a.endsWith(']')) a = a.slice(1, -1);
  if (net.isIP(a) === 4) return a;
  if (net.isIP(a) === 6) return a.toLowerCase();
  if (a.includes(':')) {
    throw new ValidationError('address', 'Endereço inválido. Informe só o IP ou hostname, sem porta.');
  }
  if (a.endsWith('.')) a = a.slice(0, -1);
  const labels = a.split('.');
  if (a.length > 253 || !labels.every((l) => LABEL.test(l))) {
    throw new ValidationError('address', `"${a}" não é um IP nem um hostname válido.`);
  }
  if (labels.every((l) => /^\d+$/.test(l))) {
    throw new ValidationError('address', `"${a}" não é um endereço IPv4 válido.`);
  }
  return a.toLowerCase();
}

function validateFields(body) {
  const name = String(body?.name ?? '').trim();
  if (!name) throw new ValidationError('name', 'Informe o nome do equipamento.');
  if (name.length > 80) throw new ValidationError('name', 'O nome deve ter no máximo 80 caracteres.');
  let type = String(body?.type ?? '').trim();
  if (type && !TYPES.includes(type)) {
    throw new ValidationError('type', `Tipo inválido. Use: ${TYPES.join(', ')} ou deixe em branco.`);
  }
  const checkType = String(body?.checkType || 'ping').trim().toLowerCase();
  let address;
  let host;
  if (checkType === 'ping') {
    address = host = normalizeAddress(body?.address);
  } else if (checkType === 'tcp') {
    ({ address, host } = normalizeTcp(body?.address, body?.port));
  } else if (checkType === 'http') {
    ({ address, host } = normalizeUrl(body?.address));
  } else {
    throw new ValidationError('checkType', 'Verificação inválida. Use Ping, Porta TCP ou URL HTTP/HTTPS.');
  }
  return { name, address, host, type: type || null, checkType };
}

/** Porta TCP: aceita host + porta separados, ou "host:porta" no mesmo campo. */
function normalizeTcp(rawAddress, rawPort) {
  let a = String(rawAddress ?? '').trim();
  let p = String(rawPort ?? '').trim();
  const m = /^\[([^\]]+)\]:(\d+)$/.exec(a) || (net.isIP(a) === 6 ? null : /^([^:\s]+):(\d+)$/.exec(a));
  if (m) {
    if (p && p !== m[2]) throw new ValidationError('port', 'A porta informada no endereço é diferente do campo Porta.');
    a = m[1];
    p = m[2];
  }
  const host = normalizeAddress(a);
  if (!p) throw new ValidationError('port', 'Informe a porta TCP.');
  const port = Number(p);
  if (!/^\d+$/.test(p) || port < 1 || port > 65535) throw new ValidationError('port', 'Porta inválida. Use um número de 1 a 65535.');
  return { host, port, address: `${net.isIP(host) === 6 ? `[${host}]` : host}:${port}` };
}

/** URL HTTP/HTTPS completa (ex.: https://191.242.202.33:6029/ao/). */
function normalizeUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!s) throw new ValidationError('address', 'Informe a URL.');
  if (/\s/.test(s)) throw new ValidationError('address', 'Informe apenas uma URL por registro.');
  if (!/^https?:\/\//i.test(s)) throw new ValidationError('address', 'Informe a URL completa, começando com http:// ou https://.');
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new ValidationError('address', 'URL inválida.');
  }
  if (u.username || u.password) throw new ValidationError('address', 'Não coloque usuário ou senha na URL.');
  const host = normalizeAddress(u.hostname.replace(/^\[|\]$/g, ''));
  u.hash = '';
  return { host, address: u.toString() };
}

/** Lista de redes autorizadas (CIDR). "*" desativa a restrição. */
function buildAllowList(spec) {
  const s = String(spec || '').trim();
  if (s === '*') return null;
  const list = new net.BlockList();
  for (const part of s.split(',').map((p) => p.trim()).filter(Boolean)) {
    const [ip, prefixStr] = part.split('/');
    const fam = net.isIP(ip);
    if (!fam) throw new Error(`ALLOWED_NETWORKS: rede inválida "${part}"`);
    const type = fam === 4 ? 'ipv4' : 'ipv6';
    const prefix = prefixStr === undefined ? (fam === 4 ? 32 : 128) : Number(prefixStr);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > (fam === 4 ? 32 : 128)) {
      throw new Error(`ALLOWED_NETWORKS: prefixo inválido em "${part}"`);
    }
    list.addSubnet(ip, prefix, type);
  }
  return list;
}

/** Garante que o destino (ou todos os IPs do hostname) está nas redes autorizadas. */
async function assertAllowed(address, allowList, lookup = dns.lookup) {
  if (!allowList) return;
  let ips;
  if (net.isIP(address)) {
    ips = [{ address, family: net.isIP(address) }];
  } else {
    try {
      ips = await lookup(address, { all: true });
    } catch {
      throw new ValidationError('address', `Não foi possível resolver o hostname "${address}" a partir do monitor.`);
    }
  }
  const outside = ips.filter((r) => !allowList.check(r.address, r.family === 6 ? 'ipv6' : 'ipv4'));
  if (!ips.length || outside.length) {
    const shown = outside.map((r) => r.address).join(', ') || address;
    throw new ValidationError('address', `Destino fora das redes autorizadas pela TI (${shown}).`, 403);
  }
}

module.exports = { TYPES, ValidationError, normalizeAddress, validateFields, buildAllowList, assertAllowed };
