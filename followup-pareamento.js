'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Código inicial de uso único expira; a sessão vinculada persiste até revogação.
// Em disco fica apenas o hash do segredo, nunca o token de acesso em texto.
function criarPareamento({ agora = () => Date.now(), aleatorio = () => crypto.randomBytes(32).toString('hex'), arquivo = null } = {}) {
  let desafio = null;
  let sessao = null;
  const hash = valor => crypto.createHash('sha256').update(valor).digest();
  const igual = (valor, esperado) => typeof valor === 'string' && /^[0-9a-f]{64}$/.test(valor) &&
    Buffer.isBuffer(esperado) && crypto.timingSafeEqual(hash(valor), esperado);
  if (arquivo) {
    try {
      const dados = JSON.parse(fs.readFileSync(arquivo, 'utf8'));
      if (/^[0-9a-f]{64}$/.test(dados.hash) && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(dados.empresa) && /^chrome-extension:\/\/[a-p]{32}$/.test(dados.origem))
        sessao = { hash: Buffer.from(dados.hash, 'hex'), empresa: dados.empresa, origem: dados.origem };
    } catch (e) { if (e.code !== 'ENOENT') console.warn('Não foi possível carregar o vínculo local; gere outro código.'); }
  }
  function gravar(valor) {
    if (!arquivo) return;
    if (!valor) { try { fs.unlinkSync(arquivo); } catch (e) { if (e.code !== 'ENOENT') throw e; } return; }
    fs.mkdirSync(path.dirname(arquivo), { recursive: true });
    const temp = arquivo + '.tmp';
    fs.writeFileSync(temp, JSON.stringify({ hash: valor.hash.toString('hex'), empresa: valor.empresa, origem: valor.origem }), { mode: 0o600 });
    fs.renameSync(temp, arquivo);
  }
  function criar() {
    const codigo = aleatorio();
    if (!/^[0-9a-f]{64}$/.test(codigo)) throw new Error('Não foi possível gerar código seguro.');
    gravar(null);
    desafio = { hash: hash(codigo), expira: agora() + 5 * 60_000, tentativas: 0 };
    sessao = null;
    return { codigo, expiraEm: desafio.expira };
  }
  function trocar(codigo, empresa, origem) {
    if (!desafio || agora() >= desafio.expira || desafio.tentativas >= 5) { desafio = null; return null; }
    desafio.tentativas++;
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(String(empresa || '')) || !/^chrome-extension:\/\/[a-p]{32}$/.test(String(origem || '')) || !igual(codigo, desafio.hash)) return null;
    const token = aleatorio();
    if (!/^[0-9a-f]{64}$/.test(token)) throw new Error('Não foi possível gerar sessão segura.');
    const nova = { hash: hash(token), empresa, origem };
    gravar(nova);
    desafio = null; sessao = nova;
    return { token, permanente: true };
  }
  function validar(token, empresa, origem) { return !!sessao && empresa === sessao.empresa && origem === sessao.origem && igual(token, sessao.hash); }
  function revogar() { gravar(null); desafio = null; sessao = null; }
  return { criar, trocar, validar, revogar };
}
module.exports = { criarPareamento };
