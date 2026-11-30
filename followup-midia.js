'use strict';

// Conservar a existência de mensagens que antes eram descartadas. Não baixa mídia
// nem guarda seu conteúdo; uma resposta não textual basta para não sugerir contato.
function temConteudoNaoTextual(content) {
  if (!content || typeof content !== 'object') return false;
  return ['stickerMessage', 'videoMessage', 'documentMessage', 'contactMessage',
    'contactsArrayMessage', 'locationMessage', 'liveLocationMessage', 'reactionMessage']
    .some(chave => Boolean(content[chave]));
}
function chaveTelefone(valor) {
  const texto = String(valor || '').trim();
  if (!texto || /[a-z@]/i.test(texto)) return '';
  const digitos = texto.replace(/\D/g, '');
  const local = (digitos.length === 12 || digitos.length === 13) && digitos.startsWith('55') ? digitos.slice(2) : digitos;
  return /^[1-9][0-9][2-9][0-9]{7,8}$/.test(local) ? `55${local}` : '';
}
function chaveCelularPossivel(valor) {
  const numero = chaveTelefone(valor);
  if (!numero) return '';
  const ddd = numero.slice(2, 4), assinante = numero.slice(4);
  if (/^[6-9]\d{7}$/.test(assinante)) return `55${ddd}${assinante}`;
  if (/^9[6-9]\d{7}$/.test(assinante)) return `55${ddd}${assinante.slice(1)}`;
  return '';
}
module.exports = { temConteudoNaoTextual, chaveTelefone, chaveCelularPossivel };
