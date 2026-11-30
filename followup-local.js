'use strict';

// Esta análise recebe conteúdo sensível. Não aceitar chamadas da rede local,
// de outros sites ou Host falsificado, inclusive em caso de DNS rebinding.
function hostLoopback(req, port) {
  const ip = req.socket?.remoteAddress || '';
  const host = String(req.headers.host || '').toLowerCase();
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip) &&
    new Set([`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]).has(host);
}
function requisicaoLocal(req, port) {
  return hostLoopback(req, port) && req.headers.origin === `http://${String(req.headers.host).toLowerCase()}`;
}
function requisicaoExtensao(req, port) {
  return hostLoopback(req, port) && /^chrome-extension:\/\/[a-p]{32}$/.test(String(req.headers.origin || ''));
}

function lerModelos(codigo) {
  if (typeof codigo !== 'string' || codigo.length > 50000 || !/^[a-zA-Z0-9+/=\s]+$/.test(codigo)) throw new Error('Código de configuração inválido.');
  let dados;
  try { dados = JSON.parse(Buffer.from(codigo.replace(/\s/g, ''), 'base64').toString('utf8')); }
  catch { throw new Error('Não foi possível ler o código de configuração.'); }
  const modelos = dados?.follow?.mensagens;
  if (!Array.isArray(modelos) || modelos.length !== 5 || modelos.some(x => typeof x !== 'string' || x.trim().length < 12 || x.length > 5000)) {
    throw new Error('O código precisa conter as cinco mensagens de follow-up.');
  }
  return modelos;
}
module.exports = { requisicaoLocal, requisicaoExtensao, lerModelos };
