'use strict';

// Análise pura: não envia mensagens, não acessa redes e não grava conversas.
// Resultados são candidatos para revisão, nunca prova de histórico completo.
const FUSO = 'America/Sao_Paulo';
const DIA = new Intl.DateTimeFormat('en-CA', { timeZone: FUSO, year: 'numeric', month: '2-digit', day: '2-digit' });

// A análise não deve interpretar registros corrompidos como ausência de resposta.
function lerJsonlConfiavel(conteudo) {
  return String(conteudo).split('\n').filter(linha => linha.trim()).map(linha => {
    const entrada = JSON.parse(linha);
    if (!entrada || typeof entrada !== 'object' || Array.isArray(entrada)) throw new Error('Registro inválido');
    return entrada;
  }).sort((a, b) => {
    const aTempo = Date.parse(a.timestamp || '') || 0, bTempo = Date.parse(b.timestamp || '') || 0;
    return aTempo - bTempo || String(a.id || '').localeCompare(String(b.id || ''));
  });
}

function normalizar(texto) {
  return String(texto || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/^\s*>\s?/gm, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function modeloRegex(modelo) {
  const partes = normalizar(modelo).split(/(\[[a-z_]+\])/g);
  if (!partes.some(p => !/^\[[a-z_]+\]$/.test(p) && p.trim().length >= 12)) return null;
  const padrao = partes.map(p => /^\[[a-z_]+\]$/.test(p)
    ? '.{1,120}?' : p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('');
  return new RegExp(`^${padrao}$`, 'u');
}

function classificarConversa(entradas, modelos, agora = new Date()) {
  if (!Array.isArray(modelos) || modelos.length !== 5 || modelos.some(m => typeof m !== 'string' || !m.trim())) {
    return { estado: 'revisar', motivo: 'Configure as cinco mensagens antes da análise.' };
  }
  if (!Array.isArray(entradas) || !entradas.length) return { estado: 'revisar', motivo: 'Sem histórico disponível.' };
  // Uma resposta conhecida prevalece mesmo se outra mensagem estiver malformada.
  // Não deixe um timestamp inválido transformar resposta em revisão aprovável.
  if (entradas.some(e => e && e.fromMe === false)) return { estado: 'respondeu', motivo: 'Há resposta do cliente no histórico disponível.' };
  if (entradas.some(e => !e || typeof e.fromMe !== 'boolean' || !Number.isFinite(Date.parse(e.timestamp)))) {
    return { estado: 'revisar', motivo: 'Há mensagens sem direção ou data confiável.' };
  }
  const ordenadas = entradas.slice().sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  const padroes = modelos.map(modeloRegex);
  if (padroes.some(p => !p)) return { estado: 'revisar', motivo: 'Um modelo é curto ou inválido demais para reconhecer com segurança.' };
  const reconheceuAlguma = ordenadas.some(e => e.fromMe && e.type === 'text' && padroes.some(p => p.test(normalizar(e.text))));
  const ultima = ordenadas[ordenadas.length - 1];
  if (Date.parse(ultima.timestamp) > agora.getTime()) return { estado: 'revisar', motivo: 'A última mensagem está no futuro.' };
  const enviadoEm = DIA.format(new Date(ultima.timestamp));
  if (ultima.type !== 'text') return { estado: 'revisar', enviadoEm, motivo: 'Último envio não é texto; confirme a etapa manualmente.' };
  if (!reconheceuAlguma) return { estado: 'revisar', enviadoEm, motivo: 'Nenhuma mensagem configurada reconhecida; confirme a etapa manualmente.' };
  const texto = normalizar(ultima.text);
  const correspondencias = padroes.map((p, i) => p.test(texto) ? i + 1 : 0).filter(Boolean);
  if (correspondencias.length !== 1) return { estado: 'revisar', enviadoEm, motivo: 'Último envio não corresponde de forma única às mensagens configuradas.' };
  const etapa = correspondencias[0];
  const hoje = DIA.format(agora);
  if (etapa === 5) return { estado: 'concluido', etapa, enviadoEm, motivo: 'Última mensagem da sequência já identificada.' };
  if (enviadoEm >= hoje) return { estado: 'aguardar', etapa, enviadoEm, motivo: 'A última mensagem foi enviada hoje.' };
  return { estado: 'candidato', etapa, proximaEtapa: etapa + 1, enviadoEm,
    motivo: 'Sem resposta no histórico disponível. Confirme antes de agir.' };
}

module.exports = { normalizar, modeloRegex, classificarConversa, lerJsonlConfiavel };
