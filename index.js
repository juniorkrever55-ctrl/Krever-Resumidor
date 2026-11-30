'use strict';

require('dotenv').config();

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const express = require('express');
const pino = require('pino');
const QRCode = require('qrcode');
const { classificarConversa, lerJsonlConfiavel } = require('./followup-analise');
const { requisicaoLocal, requisicaoExtensao, lerModelos } = require('./followup-local');
const { criarPareamento } = require('./followup-pareamento');
const { temConteudoNaoTextual, chaveTelefone, chaveCelularPossivel } = require('./followup-midia');
const makeWASocket = require('@whiskeysockets/baileys').default;
const {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  extractMessageContent,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} = require('@whiskeysockets/baileys');

const ROOT_DIR = __dirname;
const PORT = Number(process.env.PORT || 3000);
const OPEN_BROWSER = process.env.OPEN_BROWSER !== 'false';
const AUTH_DIR = path.resolve(process.env.AUTH_DIR || path.join(ROOT_DIR, 'auth'));
const DATA_DIR = path.join(ROOT_DIR, 'data');
const pareamentoFollowup = criarPareamento({ arquivo: path.join(DATA_DIR, 'followup-vinculo.json') });
const CONVERSATIONS_DIR = path.join(DATA_DIR, 'conversations');
const AUDIO_DIR = path.join(DATA_DIR, 'audio');
const IMAGE_DIR = path.join(DATA_DIR, 'images');
const AI_REQUESTS_DIR = path.join(DATA_DIR, 'ai-requests');
const CONVERSATIONS_INDEX_FILE = path.join(DATA_DIR, 'conversations.json');
const PROCESSED_MESSAGE_IDS_FILE = path.join(DATA_DIR, 'processed-message-ids.json');
const CONTACTS_FILE = path.join(DATA_DIR, 'contacts.json');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const GROQ_API_KEY = process.env.GROQ_API_KEY;
const GROQ_CHAT_MODEL = process.env.GROQ_CHAT_MODEL || 'llama-3.1-8b-instant';
const GROQ_TRANSCRIPTION_MODEL = process.env.GROQ_TRANSCRIPTION_MODEL || 'whisper-large-v3-turbo';
// Groq visão em set/2026: APENAS qwen/qwen3.6-27b e qwen/qwen3.8-27b suportam image_url
// gpt-oss-20b/120b são texto puro e retornam vazio se mandar imagem -> causa "não retornou análise válida"
// scout/maverick foram descontinuados mar/jul 2026
const GROQ_VISION_MODEL = process.env.GROQ_VISION_MODEL || 'qwen/qwen3.6-27b';
const GROQ_VISION_FALLBACKS = [
  'qwen/qwen3.6-27b',
  'qwen/qwen3.8-27b',
];
const DEFAULT_GEMINI_CHAT_URL = 'https://gemini.google.com/app';
const GEMINI_CHAT_URL = (() => {
  try {
    const url = new URL(process.env.GEMINI_CHAT_URL || DEFAULT_GEMINI_CHAT_URL);
    return url.hostname === 'gemini.google.com' ? url.toString() : DEFAULT_GEMINI_CHAT_URL;
  } catch {
    return DEFAULT_GEMINI_CHAT_URL;
  }
})();
// Para transcrever sob demanda, o áudio precisa ficar salvo somente neste computador.
const STORE_AUDIO_FOR_MANUAL_TRANSCRIPTION = process.env.STORE_AUDIO_FOR_MANUAL_TRANSCRIPTION !== 'false';
const STORE_IMAGES_FOR_SUMMARY = process.env.STORE_IMAGES_FOR_SUMMARY !== 'false';
const SAVE_AI_REQUESTS = process.env.SAVE_AI_REQUESTS !== 'false';
const WHATSAPP_LOG_LEVEL = process.env.DEBUG_WHATSAPP === 'true' ? 'info' : 'silent';
// O histórico é importado localmente; não chama IA.
const IMPORT_HISTORY = process.env.IMPORT_HISTORY !== 'false';
const MAX_TRACKED_MESSAGE_IDS = Number(process.env.MAX_TRACKED_MESSAGE_IDS || 100000);
const MAX_AUDIO_BYTES = Number(process.env.MAX_AUDIO_BYTES || 24 * 1024 * 1024);
const MAX_SUBMITTED_SUMMARY_CHARS = Number(process.env.MAX_SUBMITTED_SUMMARY_CHARS || 1000000);
const ON_DEMAND_HISTORY_PAGE_SIZE = 50;
const BULK_TRANSCRIPTION_DELAY_MS = 1200;
const BULK_TRANSCRIPTION_MAX_ATTEMPTS = 3;
const MAX_VISION_IMAGE_BYTES = Number(process.env.MAX_VISION_IMAGE_BYTES || 14 * 1024 * 1024);
// Fuso de TODA data/hora exibida/exportada (painel, TXT do Gemini e transcrição enviada à Groq).
// As mensagens continuam GRAVADAS em ISO UTC (correto p/ ordenar/comparar instantes);
// só a APRESENTAÇÃO converte p/ este fuso. Sem isso, o TXT levava "2026-...T17:29Z" (UTC)
// e o Gemini lia como horário local, mostrando a conversa 3h adiantada no Brasil.
const APP_TIME_ZONE = (() => {
  const candidate = process.env.APP_TIME_ZONE || 'America/Sao_Paulo';
  try {
    new Intl.DateTimeFormat('pt-BR', { timeZone: candidate });
    return candidate;
  } catch {
    console.warn(`APP_TIME_ZONE inválido ("${candidate}"); usando America/Sao_Paulo.`);
    return 'America/Sao_Paulo';
  }
})();
const exportDateTimeFormatter = new Intl.DateTimeFormat('pt-BR', {
  timeZone: APP_TIME_ZONE,
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function formatTimestampForExport(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value || '');
  return exportDateTimeFormatter.format(date);
}

const DEFAULT_SUMMARY_INSTRUCTIONS = `Você é assistente de vendas de consórcio. Gere uma nota interna de CRM em português do Brasil, objetiva e profissional.

REGRAS:
- 2 a 4 parágrafos em 3ª pessoa: "Cliente informou...", "Foi apresentado...", "Negociação ficou...", "Próximo passo: ...". Nunca cumprimente, não use 1ª pessoa, não faça perguntas.
- No final, adicione "Dados relevantes:" com lista apenas dos dados que APARECERAM na conversa. Omita ausentes, sem "Não informado".
- Priorize na lista: CPF/CNPJ, renda mensal, valor carta/crédito, parcelas, aluguel, prazo, profissão, lance de recurso próprio (SOMENTE dinheiro que cliente disse ter guardado/possuir - nunca use parcela, taxa, entrada ou lance embutido/fidelidade como recurso próprio), objeção, status e próximo passo.
- Lance embutido/fidelidade pode ser citado na narrativa como benefício, mas nunca como recurso próprio.
- CPF = 11 dígitos explícitos, CNPJ = 14 dígitos explícitos. Não suponha tipo.
- Ignore LID/JID técnicos (números longos no cabeçalho) - não são dados comerciais.
- Não invente, não estime, não complete. Apenas fatos da conversa.
- Entregue apenas texto simples, sem PDF, link ou anexo.`;

const connection = {
  status: 'starting',
  qrImage: null,
  qrUpdatedAt: null,
  connectedAt: null,
  error: null,
  reconnectAttempt: 0,
};

let activeSocket = null;
let connectionGeneration = 0;
let reconnectTimer = null;
let conversationIndexCache = null;
let conversationIndexWriteTimer = null;
let processedMessageIds = null;
let processedMessageIdsDirty = false;
let processedMessageIdsWriteTimer = null;
let contactsCache = null;
let contactsWriteTimer = null;
let ownDisplayName = '';
const pendingTranscriptions = new Map();
const onDemandHistoryRequestAt = new Map();
const bulkTranscriptionJobs = new Map();
const activeBulkJobByConversation = new Map();
const bulkImageJobs = new Map();
const activeBulkImageJobByConversation = new Map();

ensureDirectories();

function ensureDirectories() {
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  fs.mkdirSync(CONVERSATIONS_DIR, { recursive: true });
  if (STORE_AUDIO_FOR_MANUAL_TRANSCRIPTION) fs.mkdirSync(AUDIO_DIR, { recursive: true });
  if (STORE_IMAGES_FOR_SUMMARY) fs.mkdirSync(IMAGE_DIR, { recursive: true });
  if (SAVE_AI_REQUESTS) fs.mkdirSync(AI_REQUESTS_DIR, { recursive: true });
}

function clearLocalConversationHistory() {
  clearTimeout(conversationIndexWriteTimer);
  clearTimeout(processedMessageIdsWriteTimer);
  clearTimeout(contactsWriteTimer);
  conversationIndexWriteTimer = null;
  processedMessageIdsWriteTimer = null;
  contactsWriteTimer = null;
  conversationIndexCache = null;
  processedMessageIds = null;
  processedMessageIdsDirty = false;
  contactsCache = null;
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  ensureDirectories();
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn(`Não foi possível ler ${path.basename(file)}: ${error.message}`);
    return fallback;
  }
}

function writeJson(file, value) {
  const temporaryFile = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryFile, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporaryFile, file);
}

function getConversationId(jid) {
  return crypto.createHash('sha256').update(jid).digest('hex').slice(0, 24);
}

function getConversationFile(id) {
  if (!/^[a-f0-9]{24}$/.test(id)) return null;
  return path.join(CONVERSATIONS_DIR, `${id}.jsonl`);
}

function phoneFromJid(jid) {
  if (typeof jid !== 'string' || !jid.endsWith('@s.whatsapp.net')) return '';
  return jid.split('@')[0].split(':')[0].replace(/\D/g, '');
}

function isTechnicalWhatsAppIdentifier(value) {
  // LIDs são identificadores internos do WhatsApp e não representam CPF/CNPJ/nome do cliente.
  return /^\d{14,}(?::\d+)?$/.test(String(value || '').trim());
}

function normalizeNameForComparison(name) {
  return String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
}

function isOwnDisplayName(name) {
  const candidate = normalizeNameForComparison(name);
  const own = normalizeNameForComparison(ownDisplayName);
  return Boolean(candidate && own && candidate === own);
}

function loadContacts() {
  if (contactsCache) return contactsCache;
  const saved = readJson(CONTACTS_FILE, { contacts: {} });
  contactsCache = (!saved || typeof saved !== 'object' || !saved.contacts || typeof saved.contacts !== 'object')
    ? { contacts: {} }
    : saved;
  return contactsCache;
}

function flushContacts() {
  if (!contactsCache) return;
  clearTimeout(contactsWriteTimer);
  contactsWriteTimer = null;
  writeJson(CONTACTS_FILE, contactsCache);
}

function queueContactsWrite() {
  if (contactsWriteTimer) return;
  contactsWriteTimer = setTimeout(flushContacts, 350);
  contactsWriteTimer.unref?.();
}

function knownContactFor(jid) {
  if (!jid) return null;
  return loadContacts().contacts[jid] || null;
}

function knownNameFor(jid, pushName) {
  const savedName = knownContactFor(jid)?.name;
  if (savedName && !isOwnDisplayName(savedName)) return savedName;
  const receivedName = pushName && String(pushName).trim() ? String(pushName).trim().slice(0, 100) : '';
  // Em alguns históricos o WhatsApp associa o próprio push name ao contato remoto.
  if (receivedName && !isOwnDisplayName(receivedName)) return receivedName;
  return '';
}

function getDisplayName(jid, pushName) {
  const knownName = knownNameFor(jid, pushName);
  if (knownName) return knownName;
  const localPart = jid.split('@')[0] || 'Conversa';
  if (jid.endsWith('@lid') || isTechnicalWhatsAppIdentifier(localPart)) return 'Cliente';
  return jid.endsWith('@g.us') ? `Grupo ${localPart}` : 'Cliente';
}

function updateConversationContactMetadata(jid) {
  const contact = knownContactFor(jid);
  if (!contact) return;
  const index = loadConversationIndex();
  let changed = false;
  for (const conversation of Object.values(index.conversations)) {
    if (conversation.jid !== jid) continue;
    if (contact.name && conversation.name !== contact.name) {
      conversation.name = contact.name;
      changed = true;
    }
    if (contact.phone && conversation.phone !== contact.phone) {
      conversation.phone = contact.phone;
      changed = true;
    }
  }
  if (changed) queueConversationIndexWrite();
}

function rememberContacts(records) {
  if (!Array.isArray(records)) return;
  const directory = loadContacts();
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    const ids = [record.id, record.lid, record.phoneNumber].filter((id) => typeof id === 'string' && id);
    if (!ids.length) continue;
    const name = [record.name, record.verifiedName, record.notify, record.subject]
      .find((value) => typeof value === 'string' && value.trim());
    const phone = phoneFromJid(record.phoneNumber) || phoneFromJid(record.id) || phoneFromJid(record.lid);
    for (const id of ids) {
      const previous = directory.contacts[id] || {};
      directory.contacts[id] = {
        name: name ? name.trim().slice(0, 100) : previous.name || '',
        phone: phone || previous.phone || '',
      };
      updateConversationContactMetadata(id);
    }
  }
  queueContactsWrite();
}

function loadConversationIndex() {
  if (conversationIndexCache) return conversationIndexCache;

  const index = readJson(CONVERSATIONS_INDEX_FILE, { conversations: {} });
  conversationIndexCache = (!index || typeof index !== 'object' || !index.conversations || typeof index.conversations !== 'object')
    ? { conversations: {} }
    : index;
  return conversationIndexCache;
}

function flushConversationIndex() {
  if (!conversationIndexCache) return;
  clearTimeout(conversationIndexWriteTimer);
  conversationIndexWriteTimer = null;
  writeJson(CONVERSATIONS_INDEX_FILE, conversationIndexCache);
}

function queueConversationIndexWrite() {
  if (conversationIndexWriteTimer) return;
  conversationIndexWriteTimer = setTimeout(flushConversationIndex, 350);
  conversationIndexWriteTimer.unref?.();
}

function loadProcessedMessageIds() {
  if (processedMessageIds) return processedMessageIds;
  const saved = readJson(PROCESSED_MESSAGE_IDS_FILE, { ids: [] });
  const ids = Array.isArray(saved?.ids) ? saved.ids.filter((id) => typeof id === 'string') : [];
  processedMessageIds = new Set(ids.slice(-MAX_TRACKED_MESSAGE_IDS));
  return processedMessageIds;
}

function flushProcessedMessageIds() {
  if (!processedMessageIdsDirty || !processedMessageIds) return;
  clearTimeout(processedMessageIdsWriteTimer);
  processedMessageIdsWriteTimer = null;
  const ids = Array.from(processedMessageIds).slice(-MAX_TRACKED_MESSAGE_IDS);
  processedMessageIds = new Set(ids);
  writeJson(PROCESSED_MESSAGE_IDS_FILE, { ids });
  processedMessageIdsDirty = false;
}

function queueProcessedMessageIdsWrite() {
  if (processedMessageIdsWriteTimer) return;
  processedMessageIdsWriteTimer = setTimeout(flushProcessedMessageIds, 500);
  processedMessageIdsWriteTimer.unref?.();
}

function hasProcessedMessage(messageId) {
  return Boolean(messageId && loadProcessedMessageIds().has(messageId));
}

function markMessageAsProcessed(messageId) {
  if (!messageId) return;
  const ids = loadProcessedMessageIds();
  ids.add(messageId);
  if (ids.size > MAX_TRACKED_MESSAGE_IDS) {
    processedMessageIds = new Set(Array.from(ids).slice(-MAX_TRACKED_MESSAGE_IDS));
  }
  processedMessageIdsDirty = true;
  queueProcessedMessageIdsWrite();
}

function toPublicConversation(conversation) {
  const name = isTechnicalWhatsAppIdentifier(conversation.name) || isOwnDisplayName(conversation.name)
    ? 'Cliente'
    : (conversation.name || 'Cliente');
  return {
    id: conversation.id,
    name,
    phone: conversation.phone || '',
    isGroup: Boolean(conversation.isGroup),
    messageCount: conversation.messageCount || 0,
    lastMessageAt: conversation.lastMessageAt || null,
    preview: conversation.preview || '',
  };
}

function getSummarySpeaker(entry) {
  if (entry.fromMe) return 'Você';
  const sender = String(entry.sender || '').trim();
  return !sender || isTechnicalWhatsAppIdentifier(sender) || isOwnDisplayName(sender) ? 'Cliente' : sender;
}

function toPublicEntry(entry) {
  return {
    ...entry,
    sender: getSummarySpeaker(entry),
  };
}

function safeExportFileName(name) {
  const safe = String(name || 'cliente')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return safe || 'cliente';
}

function buildConversationExport(conversation) {
  const publicConversation = toPublicConversation(conversation);
  const entries = readAllConversationEntries(conversation.id);
  const heading = [
    `CONVERSA: ${publicConversation.name}`,
    publicConversation.phone ? `NÚMERO: +${publicConversation.phone}` : null,
    `EXPORTADO EM: ${formatTimestampForExport(new Date())}`,
    `FUSO HORÁRIO: ${APP_TIME_ZONE} (horários abaixo já convertidos para este fuso)`,
    '',
    '=== HISTÓRICO ===',
    '',
  ].filter((line) => line !== null).join('\n');
  const messages = entries.map((entry) => `[${formatTimestampForExport(entry.timestamp)}] ${getSummarySpeaker(entry)}: ${entry.text}`).join('\n\n');
  return `${heading}${messages ? `\n${messages}` : '\nNenhuma mensagem registrada.'}\n`;
}

function appendConversationEntry({ jid, pushName, fromMe, sender, type, text, timestamp, audio, image, sourceMessageId }) {
  const id = getConversationId(jid);
  const index = loadConversationIndex();
  const existing = index.conversations[id];
  const entry = {
    id: sourceMessageId || crypto.randomUUID(),
    sourceMessageId: sourceMessageId || null,
    timestamp: timestamp || new Date().toISOString(),
    fromMe: Boolean(fromMe),
    sender: sender || (fromMe ? 'Você' : getDisplayName(jid, pushName)),
    type: type || 'text',
    text: String(text || '').slice(0, 30000),
  };

  if (audio) entry.audio = audio;
  if (image) entry.image = image;

  const preview = entry.text.replace(/\s+/g, ' ').trim().slice(0, 140);
  const knownName = knownNameFor(jid, jid.endsWith('@g.us') ? undefined : pushName);
  const phone = knownContactFor(jid)?.phone || phoneFromJid(jid) || existing?.phone || '';
  const existingTimestamp = Date.parse(existing?.lastMessageAt || '');
  const entryTimestamp = Date.parse(entry.timestamp);
  const isNewest = !existing || !Number.isFinite(existingTimestamp) || (Number.isFinite(entryTimestamp) && entryTimestamp >= existingTimestamp);
  index.conversations[id] = {
    id,
    jid,
    name: knownName || existing?.name || getDisplayName(jid, pushName),
    phone,
    isGroup: jid.endsWith('@g.us'),
    messageCount: (existing?.messageCount || 0) + 1,
    lastMessageAt: isNewest ? entry.timestamp : existing.lastMessageAt,
    preview: isNewest ? preview : existing.preview,
  };

  queueConversationIndexWrite();
  fs.appendFileSync(getConversationFile(id), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  return entry;
}

function readAllConversationEntries(id) {
  const file = getConversationFile(id);
  if (!file || !fs.existsSync(file)) return [];

  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => {
      const timestampA = Date.parse(a.timestamp || '') || 0;
      const timestampB = Date.parse(b.timestamp || '') || 0;
      return timestampA - timestampB || String(a.id || '').localeCompare(String(b.id || ''));
    });
}

function loadConversationEntries(id, limit = 250) {
  const entries = readAllConversationEntries(id);
  return entries.slice(-Math.max(1, Math.min(Number(limit) || 250, 1000)));
}

function writeConversationEntries(id, entries) {
  const file = getConversationFile(id);
  if (!file) {
    const error = new Error('Identificador de conversa inválido.');
    error.statusCode = 400;
    throw error;
  }
  const temporaryFile = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryFile, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`, { mode: 0o600 });
  fs.renameSync(temporaryFile, file);
}

function getAudioEntry(id, messageId) {
  const entry = readAllConversationEntries(id)
    .find((item) => item.type === 'audio' && item.sourceMessageId === messageId);
  if (!entry) {
    const error = new Error('Áudio não encontrado nesta conversa.');
    error.statusCode = 404;
    throw error;
  }
  return entry;
}

function updateConversationEntry(id, messageId, update) {
  const entries = readAllConversationEntries(id);
  const position = entries.findIndex((item) => item.type === 'audio' && item.sourceMessageId === messageId);
  if (position === -1) {
    const error = new Error('Áudio não encontrado nesta conversa.');
    error.statusCode = 404;
    throw error;
  }

  const before = entries[position];
  const after = update({ ...before, audio: { ...(before.audio || {}) } });
  entries[position] = after;
  writeConversationEntries(id, entries);

  const index = loadConversationIndex();
  const conversation = index.conversations[id];
  if (conversation && conversation.lastMessageAt === before.timestamp) {
    conversation.preview = String(after.text || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    queueConversationIndexWrite();
  }
  return after;
}

function getImageEntry(id, messageId) {
  const entry = readAllConversationEntries(id)
    .find((item) => item.type === 'image' && item.sourceMessageId === messageId);
  if (!entry) {
    const error = new Error('Imagem não encontrada nesta conversa.');
    error.statusCode = 404;
    throw error;
  }
  return entry;
}

function updateImageEntry(id, messageId, update) {
  const entries = readAllConversationEntries(id);
  const position = entries.findIndex((item) => item.type === 'image' && item.sourceMessageId === messageId);
  if (position === -1) {
    const error = new Error('Imagem não encontrada nesta conversa.');
    error.statusCode = 404;
    throw error;
  }

  const before = entries[position];
  const after = update({ ...before, image: { ...(before.image || {}) } });
  entries[position] = after;
  writeConversationEntries(id, entries);

  const index = loadConversationIndex();
  const conversation = index.conversations[id];
  if (conversation && conversation.lastMessageAt === before.timestamp) {
    conversation.preview = String(after.text || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    queueConversationIndexWrite();
  }
  return after;
}

function deleteStoredAudio(entry) {
  const filePath = getAudioFilePath(entry.audio?.fileName);
  if (filePath) fs.rmSync(filePath, { force: true });
}

function deleteStoredImage(entry) {
  const filePath = getImageFilePath(entry.image?.fileName);
  if (filePath) fs.rmSync(filePath, { force: true });
}

function deleteStoredMedia(entry) {
  if (entry.type === 'audio') deleteStoredAudio(entry);
  if (entry.type === 'image') deleteStoredImage(entry);
}

function removeConversationEntries(conversationId, messageIds) {
  const ids = new Set(messageIds.filter(Boolean));
  if (!ids.size) return 0;

  const entries = readAllConversationEntries(conversationId);
  const removed = entries.filter((entry) => ids.has(entry.sourceMessageId));
  if (!removed.length) return 0;

  removed.forEach(deleteStoredMedia);
  const remaining = entries.filter((entry) => !ids.has(entry.sourceMessageId));
  const index = loadConversationIndex();

  if (!remaining.length) {
    const file = getConversationFile(conversationId);
    if (file) fs.rmSync(file, { force: true });
    delete index.conversations[conversationId];
  } else {
    writeConversationEntries(conversationId, remaining);
    const conversation = index.conversations[conversationId];
    const last = remaining[remaining.length - 1];
    if (conversation) {
      conversation.messageCount = remaining.length;
      conversation.lastMessageAt = last.timestamp;
      conversation.preview = String(last.text || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    }
  }
  queueConversationIndexWrite();
  return removed.length;
}

function removeEntireConversation(jid) {
  if (!jid) return 0;
  const conversationId = getConversationId(jid);
  const entries = readAllConversationEntries(conversationId);
  if (!entries.length) return 0;
  entries.forEach(deleteStoredMedia);
  const file = getConversationFile(conversationId);
  if (file) fs.rmSync(file, { force: true });
  const index = loadConversationIndex();
  delete index.conversations[conversationId];
  queueConversationIndexWrite();
  return entries.length;
}

function removeMessagesFromWhatsAppEvent(keys) {
  let removed = 0;
  const byJid = new Map();
  for (const key of keys || []) {
    const jid = key?.remoteJid || key?.remoteJidAlt;
    if (!jid || !key?.id) continue;
    if (!byJid.has(jid)) byJid.set(jid, []);
    byJid.get(jid).push(key.id);
  }
  for (const [jid, messageIds] of byJid) {
    removed += removeConversationEntries(getConversationId(jid), messageIds);
  }
  if (removed) console.log(`Sincronização: ${removed} mensagem(ns) apagada(s) também foram removidas do histórico local.`);
}

async function requestOlderConversationHistory(conversationId) {
  const index = loadConversationIndex();
  const conversation = index.conversations[conversationId];
  if (!conversation) {
    const error = new Error('Conversa não encontrada.');
    error.statusCode = 404;
    throw error;
  }
  if (!activeSocket || connection.status !== 'connected') {
    const error = new Error('Conecte o WhatsApp antes de buscar mensagens antigas.');
    error.statusCode = 409;
    throw error;
  }

  const lastRequestAt = onDemandHistoryRequestAt.get(conversationId) || 0;
  if (Date.now() - lastRequestAt < 4000) {
    const error = new Error('Aguarde alguns segundos antes de pedir outra página de histórico.');
    error.statusCode = 429;
    throw error;
  }

  const oldest = readAllConversationEntries(conversationId)
    .filter((entry) => entry.sourceMessageId && entry.timestamp)
    .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp))[0];
  if (!oldest) {
    const error = new Error('Não há uma mensagem-base nesta conversa para buscar um histórico anterior.');
    error.statusCode = 400;
    throw error;
  }

  const oldestTimestamp = Math.floor(new Date(oldest.timestamp).getTime() / 1000);
  if (!Number.isFinite(oldestTimestamp)) {
    const error = new Error('A mensagem-base desta conversa não possui uma data válida.');
    error.statusCode = 400;
    throw error;
  }

  onDemandHistoryRequestAt.set(conversationId, Date.now());
  await activeSocket.fetchMessageHistory(ON_DEMAND_HISTORY_PAGE_SIZE, {
    remoteJid: conversation.jid,
    id: oldest.sourceMessageId,
    fromMe: Boolean(oldest.fromMe),
  }, oldestTimestamp);

  return { requested: ON_DEMAND_HISTORY_PAGE_SIZE, oldestTimestamp: oldest.timestamp };
}

function safeAudioFileName(conversationId, messageId, mimeType) {
  const safeMessageId = String(messageId || crypto.randomUUID()).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 160);
  return `${conversationId}-${safeMessageId}.${extensionForMimeType(mimeType)}`;
}

function getAudioFilePath(fileName) {
  if (typeof fileName !== 'string' || !/^[a-f0-9]{24}-[a-zA-Z0-9_-]+\.[a-z0-9]+$/i.test(fileName)) return null;
  return path.join(AUDIO_DIR, fileName);
}

function extensionForImageMimeType(mimeType) {
  const type = (mimeType || '').toLowerCase();
  if (type.includes('png')) return 'png';
  if (type.includes('webp')) return 'webp';
  if (type.includes('gif')) return 'gif';
  return 'jpg';
}

function safeImageFileName(conversationId, messageId, mimeType) {
  const safeMessageId = String(messageId || crypto.randomUUID()).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 160);
  return `${conversationId}-${safeMessageId}.${extensionForImageMimeType(mimeType)}`;
}

function getImageFilePath(fileName) {
  if (typeof fileName !== 'string' || !/^[a-f0-9]{24}-[a-zA-Z0-9_-]+\.(jpg|png|webp|gif)$/i.test(fileName)) return null;
  return path.join(IMAGE_DIR, fileName);
}

function getMessageTimestamp(message) {
  const value = message.messageTimestamp;
  const seconds = typeof value === 'object' && value?.toNumber ? value.toNumber() : Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return new Date().toISOString();
  return new Date(seconds * 1000).toISOString();
}

function getMessageText(content) {
  return [
    content?.conversation,
    content?.extendedTextMessage?.text,
    content?.imageMessage?.caption,
    content?.videoMessage?.caption,
    content?.documentMessage?.caption,
  ].find((value) => typeof value === 'string' && value.trim()) || '';
}

function getAudioContent(content) {
  if (content?.audioMessage) return content.audioMessage;
  const document = content?.documentMessage;
  if (document && /^audio\//i.test(document.mimetype || '')) return document;
  return null;
}

function getImageContent(content) {
  return content?.imageMessage || null;
}

function extensionForMimeType(mimeType) {
  const type = (mimeType || '').toLowerCase();
  if (type.includes('ogg')) return 'ogg';
  if (type.includes('mpeg') || type.includes('mp3')) return 'mp3';
  if (type.includes('wav')) return 'wav';
  if (type.includes('mp4') || type.includes('m4a') || type.includes('aac')) return 'm4a';
  if (type.includes('webm')) return 'webm';
  return 'bin';
}

async function callGroq(url, options) {
  if (!GROQ_API_KEY) {
    const error = new Error('GROQ_API_KEY não configurada. Crie o arquivo .env a partir de .env.example e informe a sua chave.');
    error.statusCode = 503;
    throw error;
  }

  const response = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${GROQ_API_KEY}`,
      ...(options.headers || {}),
    },
  });

  const rawBody = await response.text();
  let body;
  try {
    body = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    body = { message: rawBody };
  }

  if (!response.ok) {
    const error = new Error(body?.error?.message || body?.message || `Groq respondeu com HTTP ${response.status}.`);
    error.statusCode = response.status >= 500 ? 502 : response.status;
    throw error;
  }

  return body;
}

async function transcribeAudioBuffer(buffer, mimeType, fileName) {
  if (!GROQ_API_KEY) {
    const error = new Error('GROQ_API_KEY não configurada. Configure a chave antes de transcrever.');
    error.statusCode = 503;
    throw error;
  }
  if (buffer.length > MAX_AUDIO_BYTES) {
    const error = new Error(`O áudio excede o limite configurado de ${Math.floor(MAX_AUDIO_BYTES / 1024 / 1024)} MB para transcrição.`);
    error.statusCode = 413;
    throw error;
  }

  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mimeType }), fileName);
  form.append('model', GROQ_TRANSCRIPTION_MODEL);
  form.append('language', 'pt');
  form.append('response_format', 'json');

  const data = await callGroq('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    body: form,
  });

  const transcription = typeof data.text === 'string' ? data.text.trim() : '';
  return {
    text: transcription ? `[Áudio transcrito] ${transcription}` : '[Áudio recebido — a transcrição retornou vazia.]',
    transcriptionStatus: transcription ? 'completed' : 'empty',
  };
}

async function storeAudioForManualTranscription(message, audioContent, conversationId) {
  const mimeType = audioContent.mimetype || 'audio/ogg';
  if (!STORE_AUDIO_FOR_MANUAL_TRANSCRIPTION) {
    return { mimeType, transcriptionStatus: 'not_stored' };
  }

  const fileName = safeAudioFileName(conversationId, message.key?.id, mimeType);
  const filePath = getAudioFilePath(fileName);
  if (!filePath) throw new Error('Não foi possível preparar o arquivo de áudio.');

  if (fs.existsSync(filePath)) {
    return { mimeType, fileName, bytes: fs.statSync(filePath).size, transcriptionStatus: 'pending' };
  }

  const buffer = await downloadMediaMessage(message, 'buffer', {});
  fs.mkdirSync(AUDIO_DIR, { recursive: true });
  fs.writeFileSync(filePath, buffer, { mode: 0o600 });
  return { mimeType, fileName, bytes: buffer.length, transcriptionStatus: 'pending' };
}

async function storeImageForSummary(message, imageContent, conversationId) {
  const mimeType = imageContent.mimetype || 'image/jpeg';
  if (!STORE_IMAGES_FOR_SUMMARY) return { mimeType, analysisStatus: 'not_stored' };

  const fileName = safeImageFileName(conversationId, message.key?.id, mimeType);
  const filePath = getImageFilePath(fileName);
  if (!filePath) throw new Error('Não foi possível preparar o arquivo de imagem.');
  if (fs.existsSync(filePath)) {
    return { mimeType, fileName, bytes: fs.statSync(filePath).size, analysisStatus: 'pending' };
  }

  const buffer = await downloadMediaMessage(message, 'buffer', {});
  fs.mkdirSync(IMAGE_DIR, { recursive: true });
  fs.writeFileSync(filePath, buffer, { mode: 0o600 });
  return { mimeType, fileName, bytes: buffer.length, analysisStatus: 'pending' };
}

async function analyzeImageBuffer(buffer, mimeType) {
  if (!GROQ_API_KEY) {
    const error = new Error('GROQ_API_KEY não configurada. Configure a chave antes de analisar imagens.');
    error.statusCode = 503;
    throw error;
  }
  if (buffer.length > MAX_VISION_IMAGE_BYTES) {
    const error = new Error(`A imagem excede o limite configurado de ${Math.floor(MAX_VISION_IMAGE_BYTES / 1024 / 1024)} MB para análise.`);
    error.statusCode = 413;
    throw error;
  }

  const base64 = buffer.toString('base64');
  // Groq visão set/2026: só qwen/qwen3.6-27b e qwen/qwen3.8-27b suportam image_url
  // https://console.groq.com/docs/vision - gpt-oss são texto puro e retornam vazio
  const rawModels = [GROQ_VISION_MODEL, ...GROQ_VISION_FALLBACKS.filter(m => m !== GROQ_VISION_MODEL)];
  const modelsToTry = [...new Set(rawModels)];
  let lastError = null;
  let lastRawResponse = '';

  const visionSystemPrompt = process.env.GROQ_VISION_PROMPT || 'Você analisa imagens de simulação de consórcio. Extraia APENAS dados visíveis na imagem, sem inventar. Retorne em formato curto e objetivo, sem explicar raciocínio, sem usar <think>. Formato:\nAdministradora: ...\nCrédito/Carta: ...\nParcela: ...\nPrazo: ...\nTaxa/Adesão/Condições: ...\nLance recurso próprio (SOMENTE se estiver escrito explicitamente como recurso próprio/dinheiro guardado): ... ou Não informado\nObservações: ...\nNão inclua raciocínio passo a passo, apenas o resultado final.';
  const visionUserPrompt = process.env.GROQ_VISION_USER_PROMPT || 'Analise esta imagem de simulação de consórcio e extraia apenas os dados que conseguir ler. Retorne apenas o resultado final, sem <think>.';

  for (const model of modelsToTry) {
    if (model.includes('gpt-oss') || model.includes('llama-3.1') || model.includes('llama-3.3')) {
      console.warn(`Pulando ${model} - modelo texto puro, não suporta visão (só qwen/qwen3.6-27b e qwen/qwen3.8-27b têm visão em set/2026)`);
      continue;
    }
    try {
      console.log(`Tentando análise de imagem com modelo: ${model}`);
      const isQwen = model.includes('qwen');
      const body = {
        model,
        temperature: 0.2,
        max_completion_tokens: 900,
        ...(isQwen ? { reasoning_format: 'hidden', reasoning_effort: 'default' } : { reasoning_format: 'hidden' }),
        messages: [
          { role: 'system', content: visionSystemPrompt },
          {
            role: 'user',
            content: [
              { type: 'text', text: visionUserPrompt },
              { type: 'image_url', image_url: { url: `data:${mimeType};base64,${base64}` } },
            ],
          },
        ],
      };
      const data = await callGroq('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      lastRawResponse = JSON.stringify(data).slice(0, 2500);

      let content = data?.choices?.[0]?.message?.content?.trim() || '';
      if (!content) {
        content = (data?.choices?.[0]?.message?.reasoning || '').trim();
      }
      content = content.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<\|channel\|>[\s\S]*?<\/\|channel\|>/gi, '').replace(/<\|[^|]+\|>/g, '').trim();

      if (!content) {
        console.warn(`Modelo ${model} retornou vazio. Resposta: ${lastRawResponse.slice(0, 500)}`);
        lastError = new Error(`Modelo ${model} retornou resposta vazia`);
        lastError.statusCode = 502;
        continue;
      }

      console.log(`Sucesso com modelo de visão: ${model} -> ${content.slice(0, 80)}...`);
      return content;
    } catch (error) {
      lastError = error;
      const msg = String(error.message || '').toLowerCase();
      const isModelError = msg.includes('does not exist') || msg.includes('decommissioned') || msg.includes('deprecated') || msg.includes('vision') || msg.includes('does not support') || msg.includes('image_url') || msg.includes('must be a string') || msg.includes('invalid') || error.statusCode === 400 || error.statusCode === 404 || error.statusCode === 502;
      console.warn(`Modelo ${model} falhou: ${error.message}`);
      if (!isModelError) throw error;
    }
  }

  const attempted = modelsToTry.join(', ');
  const detail = lastRawResponse ? ` Última resposta: ${lastRawResponse.slice(0, 400)}` : '';
  const err = new Error(lastError ? `${lastError.message} | Modelos tentados: ${attempted} | Use GROQ_VISION_MODEL=qwen/qwen3.6-27b (único com visão válido em set/2026).${detail}` : `Falha - nenhum modelo de visão retornou conteúdo. Tentados: ${attempted}.${detail}`);
  err.statusCode = lastError?.statusCode || 502;
  throw err;
}


async function analyzeStoredConversationImage(conversationId, messageId) {
  const entry = getImageEntry(conversationId, messageId);
  if (entry.image?.analysisStatus === 'completed') return entry;
  const filePath = getImageFilePath(entry.image?.fileName);
  if (!filePath || !fs.existsSync(filePath)) {
    const error = new Error('O arquivo local desta imagem não está disponível para análise.');
    error.statusCode = 409;
    throw error;
  }

  const analysis = await analyzeImageBuffer(fs.readFileSync(filePath), entry.image?.mimeType || 'image/jpeg');
  return updateImageEntry(conversationId, messageId, (current) => ({
    ...current,
    text: `[Imagem analisada] ${analysis}`,
    image: {
      ...current.image,
      analysisStatus: 'completed',
      analyzedAt: new Date().toISOString(),
    },
  }));
}

async function hydrateStoredAudioIfNeeded(message, content, jid, sourceMessageId) {
  const audioContent = getAudioContent(content);
  if (!audioContent || !sourceMessageId) return;

  const conversationId = getConversationId(jid);
  let existing;
  try {
    existing = getAudioEntry(conversationId, sourceMessageId);
  } catch {
    return;
  }
  if (existing.audio?.fileName) return;

  try {
    const storedAudio = await storeAudioForManualTranscription(message, audioContent, conversationId);
    const wasTranscribed = existing.audio?.transcriptionStatus === 'completed';
    const pendingText = storedAudio.transcriptionStatus === 'pending'
      ? '[Áudio recebido — escolha “Transcrever este áudio” se quiser enviar para a IA.]'
      : '[Áudio recebido — o arquivo não está disponível para transcrição manual.]';
    updateConversationEntry(conversationId, sourceMessageId, (current) => ({
      ...current,
      text: wasTranscribed ? current.text : pendingText,
      audio: {
        ...current.audio,
        ...storedAudio,
        seconds: current.audio?.seconds || Number(audioContent.seconds) || null,
        transcriptionStatus: wasTranscribed ? 'completed' : storedAudio.transcriptionStatus,
      },
    }));
  } catch (error) {
    console.error(`Não foi possível recuperar um áudio histórico: ${error.message}`);
  }
}

async function hydrateStoredImageIfNeeded(message, content, jid, sourceMessageId) {
  const imageContent = getImageContent(content);
  if (!imageContent || !sourceMessageId) return;

  const conversationId = getConversationId(jid);
  let existing;
  try {
    existing = getImageEntry(conversationId, sourceMessageId);
    if (existing.image?.fileName) return;
  } catch {
    existing = null;
  }

  try {
    const storedImage = await storeImageForSummary(message, imageContent, conversationId);
    if (existing) {
      const wasAnalyzed = existing.image?.analysisStatus === 'completed';
      updateImageEntry(conversationId, sourceMessageId, (current) => ({
        ...current,
        text: wasAnalyzed ? current.text : '[Imagem recebida — será analisada se você confirmar ao gerar o resumo.]',
        image: {
          ...current.image,
          ...storedImage,
          analysisStatus: wasAnalyzed ? 'completed' : storedImage.analysisStatus,
        },
      }));
      return;
    }

    const fromMe = Boolean(message.key?.fromMe);
    const pushName = message.pushName;
    const senderJid = message.key?.participant || jid;
    appendConversationEntry({
      jid,
      pushName,
      fromMe,
      sender: fromMe ? 'Você' : getDisplayName(senderJid, pushName),
      type: 'image',
      text: '[Imagem recebida — será analisada se você confirmar ao gerar o resumo.]',
      timestamp: getMessageTimestamp(message),
      sourceMessageId,
      image: storedImage,
    });
  } catch (error) {
    console.error(`Não foi possível recuperar uma imagem histórica: ${error.message}`);
  }
}

async function processWhatsAppMessage(message) {
  const jid = message.key?.remoteJid;
  const sourceMessageId = message.key?.id;
  if (!jid || jid === 'status@broadcast' || jid.endsWith('@broadcast')) return;

  const content = extractMessageContent(message.message);
  if (!content) return;
  if (hasProcessedMessage(sourceMessageId)) {
    // Caso o histórico seja sincronizado novamente, completa áudios antigos que foram
    // registrados antes de existir o modo manual, sem duplicar os textos.
    await hydrateStoredAudioIfNeeded(message, content, jid, sourceMessageId);
    await hydrateStoredImageIfNeeded(message, content, jid, sourceMessageId);
    return;
  }

  // Eventos de histórico podem chegar em mais de um lote. Marca antes de processar
  // para que o mesmo áudio/texto não seja salvo mais de uma vez.
  markMessageAsProcessed(sourceMessageId);

  const fromMe = Boolean(message.key?.fromMe);
  const pushName = message.pushName;
  const senderJid = message.key?.participant || jid;
  const sender = fromMe ? 'Você' : getDisplayName(senderJid, pushName);
  const timestamp = getMessageTimestamp(message);
  const text = getMessageText(content);

  if (text) {
    appendConversationEntry({ jid, pushName, fromMe, sender, type: 'text', text, timestamp, sourceMessageId });
  }

  const conversationId = getConversationId(jid);
  const audioContent = getAudioContent(content);
  if (audioContent) {
    let audio;
    try {
      // Guardar o arquivo é local e não chama a Groq. A transcrição só ocorre no botão do painel.
      audio = await storeAudioForManualTranscription(message, audioContent, conversationId);
    } catch (error) {
      console.error(`Não foi possível salvar um áudio de ${getDisplayName(jid, pushName)}: ${error.message}`);
      audio = { mimeType: audioContent.mimetype || 'audio/ogg', transcriptionStatus: 'download_failed' };
    }

    const pendingCopy = audio.transcriptionStatus === 'pending'
      ? '[Áudio recebido — escolha “Transcrever este áudio” se quiser enviar para a IA.]'
      : '[Áudio recebido — o arquivo não está disponível para transcrição manual.]';
    appendConversationEntry({
      jid,
      pushName,
      fromMe,
      sender,
      type: 'audio',
      text: pendingCopy,
      timestamp,
      sourceMessageId,
      audio: {
        ...audio,
        seconds: Number(audioContent.seconds) || null,
      },
    });
  }

  const imageContent = getImageContent(content);
  if (imageContent) {
    let image;
    try {
      // A imagem é salva localmente; a análise de visão só acontece após confirmação no resumo.
      image = await storeImageForSummary(message, imageContent, conversationId);
    } catch (error) {
      console.error(`Não foi possível salvar uma imagem de ${getDisplayName(jid, pushName)}: ${error.message}`);
      image = { mimeType: imageContent.mimetype || 'image/jpeg', analysisStatus: 'download_failed' };
    }
    const pendingCopy = image.analysisStatus === 'pending'
      ? '[Imagem recebida — será analisada se você confirmar ao gerar o resumo.]'
      : '[Imagem recebida — o arquivo não está disponível para análise.]';
    appendConversationEntry({
      jid,
      pushName,
      fromMe,
      sender,
      type: 'image',
      text: pendingCopy,
      timestamp,
      sourceMessageId,
      image,
    });
  }

  // Figurinhas, vídeos sem legenda, documentos, contatos e reações também podem
  // representar resposta. Antes eram descartados e pareciam silêncio no follow-up.
  if (!text && !audioContent && !imageContent && temConteudoNaoTextual(content)) {
    appendConversationEntry({ jid, pushName, fromMe, sender, type: 'other',
      text: '[Mensagem não textual]', timestamp, sourceMessageId });
  }
}

async function transcribeStoredConversationAudio(conversationId, messageId) {
  const jobKey = `${conversationId}:${messageId}`;
  if (pendingTranscriptions.has(jobKey)) return pendingTranscriptions.get(jobKey);

  const job = (async () => {
    const entry = getAudioEntry(conversationId, messageId);
    if (entry.audio?.transcriptionStatus === 'completed') return entry;

    const filePath = getAudioFilePath(entry.audio?.fileName);
    if (!filePath || !fs.existsSync(filePath)) {
      const error = new Error('O arquivo local deste áudio não está disponível. Apenas áudios recebidos depois de ativar a transcrição manual podem ser transcritos.');
      error.statusCode = 409;
      throw error;
    }

    const buffer = fs.readFileSync(filePath);
    const transcription = await transcribeAudioBuffer(buffer, entry.audio?.mimeType || 'audio/ogg', entry.audio.fileName);
    return updateConversationEntry(conversationId, messageId, (current) => ({
      ...current,
      text: transcription.text,
      audio: {
        ...current.audio,
        transcriptionStatus: transcription.transcriptionStatus,
        transcribedAt: new Date().toISOString(),
      },
    }));
  })();

  pendingTranscriptions.set(jobKey, job);
  try {
    return await job;
  } finally {
    pendingTranscriptions.delete(jobKey);
  }
}

function getPendingAudioStats(conversationId) {
  const entries = readAllConversationEntries(conversationId)
    .filter((entry) => entry.type === 'audio' && entry.audio?.transcriptionStatus !== 'completed');
  const available = entries.filter((entry) => {
    const filePath = getAudioFilePath(entry.audio?.fileName);
    return Boolean(filePath && fs.existsSync(filePath) && entry.sourceMessageId);
  });
  return {
    totalPending: entries.length,
    available: available.length,
    unavailable: entries.length - available.length,
    entries: available,
  };
}

function waitFor(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function canRetryTranscription(error) {
  const status = Number(error?.statusCode);
  return !status || [429, 500, 502, 503, 504].includes(status);
}

function markAudioTranscriptionFailure(conversationId, messageId, error) {
  const detail = String(error?.message || 'Falha desconhecida').replace(/\s+/g, ' ').slice(0, 180);
  try {
    updateConversationEntry(conversationId, messageId, (current) => ({
      ...current,
      text: '[Áudio recebido — não foi possível transcrever no lote. Você pode tentar este áudio manualmente.]',
      audio: {
        ...current.audio,
        transcriptionStatus: 'failed',
        lastTranscriptionError: detail,
        lastTranscriptionAttemptAt: new Date().toISOString(),
      },
    }));
  } catch (updateError) {
    console.warn(`Não foi possível registrar a falha de transcrição: ${updateError.message}`);
  }
}

async function transcribeAudioWithRetry(conversationId, messageId) {
  let lastError;
  for (let attempt = 1; attempt <= BULK_TRANSCRIPTION_MAX_ATTEMPTS; attempt += 1) {
    try {
      return await transcribeStoredConversationAudio(conversationId, messageId);
    } catch (error) {
      lastError = error;
      if (!canRetryTranscription(error) || attempt === BULK_TRANSCRIPTION_MAX_ATTEMPTS) break;
      // Pausa progressiva para respeitar rate limit/instabilidades temporárias da Groq.
      await waitFor(2000 * attempt);
    }
  }
  markAudioTranscriptionFailure(conversationId, messageId, lastError);
  throw lastError;
}

function publicBulkJob(job) {
  return {
    id: job.id,
    status: job.status,
    total: job.total,
    processed: job.processed,
    succeeded: job.succeeded,
    failed: job.failed,
    current: job.current,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt || null,
  };
}

function retainBulkJobForInspection(job) {
  const timer = setTimeout(() => bulkTranscriptionJobs.delete(job.id), 10 * 60 * 1000);
  timer.unref?.();
}

function startBulkTranscription(conversationId) {
  const activeJobId = activeBulkJobByConversation.get(conversationId);
  const activeJob = activeJobId && bulkTranscriptionJobs.get(activeJobId);
  if (activeJob?.status === 'running') return activeJob;

  const stats = getPendingAudioStats(conversationId);
  const job = {
    id: crypto.randomUUID(),
    conversationId,
    status: 'running',
    total: stats.available,
    processed: 0,
    succeeded: 0,
    failed: 0,
    current: null,
    startedAt: new Date().toISOString(),
  };
  bulkTranscriptionJobs.set(job.id, job);
  activeBulkJobByConversation.set(conversationId, job.id);

  void (async () => {
    for (const entry of stats.entries) {
      job.current = entry.sourceMessageId;
      try {
        await transcribeAudioWithRetry(conversationId, entry.sourceMessageId);
        job.succeeded += 1;
      } catch (error) {
        job.failed += 1;
        console.warn(`Não foi possível transcrever um áudio em lote: ${error.message}`);
      }
      job.processed += 1;
      if (job.processed < job.total) {
        await new Promise((resolve) => setTimeout(resolve, BULK_TRANSCRIPTION_DELAY_MS));
      }
    }
    job.status = job.failed ? 'completed_with_errors' : 'completed';
    job.current = null;
    job.finishedAt = new Date().toISOString();
    activeBulkJobByConversation.delete(conversationId);
    retainBulkJobForInspection(job);
  })().catch((error) => {
    job.status = 'failed';
    job.current = null;
    job.finishedAt = new Date().toISOString();
    job.failed = Math.max(1, job.failed);
    activeBulkJobByConversation.delete(conversationId);
    console.error(`Falha no lote de transcrição: ${error.message}`);
    retainBulkJobForInspection(job);
  });

  return job;
}

function getPendingImageStats(conversationId) {
  const entries = readAllConversationEntries(conversationId)
    .filter((entry) => entry.type === 'image' && entry.image?.analysisStatus !== 'completed');
  const available = entries.filter((entry) => {
    const filePath = getImageFilePath(entry.image?.fileName);
    return Boolean(filePath && fs.existsSync(filePath) && entry.sourceMessageId);
  });
  return {
    totalPending: entries.length,
    available: available.length,
    unavailable: entries.length - available.length,
    entries: available,
  };
}

function markImageAnalysisFailure(conversationId, messageId, error) {
  const detail = String(error?.message || 'Falha desconhecida').replace(/\s+/g, ' ').slice(0, 180);
  try {
    updateImageEntry(conversationId, messageId, (current) => ({
      ...current,
      text: '[Imagem recebida — não foi possível analisar no lote.]',
      image: {
        ...current.image,
        analysisStatus: 'failed',
        lastAnalysisError: detail,
        lastAnalysisAttemptAt: new Date().toISOString(),
      },
    }));
  } catch (updateError) {
    console.warn(`Não foi possível registrar a falha de análise da imagem: ${updateError.message}`);
  }
}

async function analyzeImageWithRetry(conversationId, messageId) {
  let lastError;
  for (let attempt = 1; attempt <= BULK_TRANSCRIPTION_MAX_ATTEMPTS; attempt += 1) {
    try {
      return await analyzeStoredConversationImage(conversationId, messageId);
    } catch (error) {
      lastError = error;
      if (!canRetryTranscription(error) || attempt === BULK_TRANSCRIPTION_MAX_ATTEMPTS) break;
      await waitFor(2000 * attempt);
    }
  }
  markImageAnalysisFailure(conversationId, messageId, lastError);
  throw lastError;
}

function retainImageJobForInspection(job) {
  const timer = setTimeout(() => bulkImageJobs.delete(job.id), 10 * 60 * 1000);
  timer.unref?.();
}

function startBulkImageAnalysis(conversationId) {
  const activeJobId = activeBulkImageJobByConversation.get(conversationId);
  const activeJob = activeJobId && bulkImageJobs.get(activeJobId);
  if (activeJob?.status === 'running') return activeJob;

  const stats = getPendingImageStats(conversationId);
  const job = {
    id: crypto.randomUUID(),
    conversationId,
    status: 'running',
    total: stats.available,
    processed: 0,
    succeeded: 0,
    failed: 0,
    current: null,
    startedAt: new Date().toISOString(),
  };
  bulkImageJobs.set(job.id, job);
  activeBulkImageJobByConversation.set(conversationId, job.id);

  void (async () => {
    for (const entry of stats.entries) {
      job.current = entry.sourceMessageId;
      try {
        await analyzeImageWithRetry(conversationId, entry.sourceMessageId);
        job.succeeded += 1;
      } catch (error) {
        job.failed += 1;
        console.warn(`Não foi possível analisar uma imagem em lote: ${error.message}`);
      }
      job.processed += 1;
      if (job.processed < job.total) await waitFor(BULK_TRANSCRIPTION_DELAY_MS);
    }
    job.status = job.failed ? 'completed_with_errors' : 'completed';
    job.current = null;
    job.finishedAt = new Date().toISOString();
    activeBulkImageJobByConversation.delete(conversationId);
    retainImageJobForInspection(job);
  })().catch((error) => {
    job.status = 'failed';
    job.current = null;
    job.finishedAt = new Date().toISOString();
    job.failed = Math.max(1, job.failed);
    activeBulkImageJobByConversation.delete(conversationId);
    console.error(`Falha no lote de imagens: ${error.message}`);
    retainImageJobForInspection(job);
  });

  return job;
}

function setConnectionStatus(status, changes = {}) {
  Object.assign(connection, { status, ...changes });
}

function getDisconnectCode(lastDisconnect) {
  const error = lastDisconnect?.error;
  return error?.output?.statusCode || error?.data?.statusCode || error?.statusCode;
}

function getDisconnectDetail(lastDisconnect) {
  const error = lastDisconnect?.error;
  const detail = error?.output?.payload?.message || error?.message;
  return typeof detail === 'string' ? detail.replace(/\s+/g, ' ').slice(0, 180) : '';
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  const delay = Math.min(30000, 2000 * Math.max(1, connection.reconnectAttempt));
  reconnectTimer = setTimeout(() => connectWhatsApp().catch((error) => {
    console.error(`Falha ao reconectar ao WhatsApp: ${error.message}`);
  }), delay);
}

async function connectWhatsApp() {
  clearTimeout(reconnectTimer);
  const generation = ++connectionGeneration;
  setConnectionStatus('connecting', { qrImage: null, qrUpdatedAt: null, error: null });

  try {
    ensureDirectories();
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    ownDisplayName = state.creds.me?.name || ownDisplayName;
    let version;
    try {
      ({ version } = await fetchLatestBaileysVersion());
    } catch (error) {
      console.warn(`Não foi possível consultar a versão mais recente do WhatsApp Web; usando a versão padrão do Baileys. (${error.message})`);
    }

    if (generation !== connectionGeneration) return;

    const socket = makeWASocket({
      auth: state,
      ...(version ? { version } : {}),
      // Perfil Chrome/Windows é o mais compatível para iniciar um pareamento novo por QR.
      // A solicitação de histórico continua definida pelas opções seguintes.
      browser: Browsers.windows('Chrome'),
      // Use DEBUG_WHATSAPP=true no .env apenas para diagnosticar uma falha de conexão.
      logger: pino({ level: WHATSAPP_LOG_LEVEL }),
      markOnlineOnConnect: false,
      syncFullHistory: IMPORT_HISTORY,
      shouldSyncHistoryMessage: () => IMPORT_HISTORY,
      connectTimeoutMs: 60000,
      qrTimeout: 60000,
      retryRequestDelayMs: 1000,
      generateHighQualityLinkPreview: false,
    });
    activeSocket = socket;

    socket.ev.on('creds.update', (update) => {
      if (update.me?.name) ownDisplayName = update.me.name;
      saveCreds(update);
    });
    socket.ev.on('contacts.upsert', rememberContacts);
    socket.ev.on('contacts.update', rememberContacts);
    socket.ev.on('chats.upsert', rememberContacts);
    socket.ev.on('chats.update', rememberContacts);
    socket.ev.on('connection.update', async (update) => {
      if (generation !== connectionGeneration) return;

      if (update.qr) {
        try {
          const qrImage = await QRCode.toDataURL(update.qr, {
            errorCorrectionLevel: 'M',
            margin: 2,
            width: 320,
            color: { dark: '#07111f', light: '#ffffff' },
          });
          setConnectionStatus('awaiting_qr', { qrImage, qrUpdatedAt: new Date().toISOString(), error: null });
        } catch (error) {
          setConnectionStatus('error', { qrImage: null, error: `Não foi possível gerar a imagem do QR: ${error.message}` });
        }
        return;
      }

      if (update.connection === 'open') {
        if (socket.user?.name) ownDisplayName = socket.user.name;
        setConnectionStatus('connected', {
          qrImage: null,
          qrUpdatedAt: null,
          connectedAt: new Date().toISOString(),
          error: null,
          reconnectAttempt: 0,
        });
        console.log('WhatsApp conectado. Mensagens, áudios e imagens novas serão armazenados localmente para análise sob demanda.');
        return;
      }

      if (update.connection === 'close') {
        const code = getDisconnectCode(update.lastDisconnect);
        const isLoggedOut = code === DisconnectReason.loggedOut || code === DisconnectReason.forbidden || code === DisconnectReason.multideviceMismatch;

        if (isLoggedOut) {
          setConnectionStatus('logged_out', {
            qrImage: null,
            error: 'A sessão do WhatsApp foi encerrada. Clique em “Refazer conexão” para criar um novo QR.',
          });
          return;
        }

        const reconnectAttempt = connection.reconnectAttempt + 1;
        const detail = getDisconnectDetail(update.lastDisconnect);
        setConnectionStatus('reconnecting', {
          qrImage: null,
          error: `Conexão interrompida${code ? ` (código ${code})` : ''}${detail ? `: ${detail}` : ''}. Tentando novamente…`,
          reconnectAttempt,
        });
        scheduleReconnect();
      }
    });

    socket.ev.on('messages.delete', (event) => {
      if ('keys' in event) {
        removeMessagesFromWhatsAppEvent(event.keys);
      } else if (event.all && event.jid) {
        const removed = removeEntireConversation(event.jid);
        if (removed) console.log('Sincronização: conversa apagada no WhatsApp removida do histórico local.');
      }
    });

    socket.ev.on('messages.update', (updates) => {
      // "Apagar para todos" chega como revogação de mensagem, não como messages.delete.
      const revokedKeys = updates
        .filter(({ key, update }) => key?.id && update?.message === null)
        .map(({ key }) => key);
      removeMessagesFromWhatsAppEvent(revokedKeys);
    });

    socket.ev.on('messages.upsert', ({ messages, type }) => {
      const isHistory = type === 'append';
      if (isHistory && !IMPORT_HISTORY) return;
      for (const message of messages) {
        processWhatsAppMessage(message).catch((error) => {
          console.error(`Erro ao processar mensagem do WhatsApp: ${error.message}`);
        });
      }
    });

    socket.ev.on('messaging-history.set', ({ messages, contacts, chats }) => {
      if (!IMPORT_HISTORY) return;
      rememberContacts(contacts);
      rememberContacts(chats);
      console.log(`Recebido lote de histórico: ${messages.length} mensagem(ns). Importando somente localmente…`);
      for (const message of messages) {
        processWhatsAppMessage(message).catch((error) => {
          console.error(`Erro ao importar mensagem do histórico: ${error.message}`);
        });
      }
    });
  } catch (error) {
    if (generation !== connectionGeneration) return;
    const reconnectAttempt = connection.reconnectAttempt + 1;
    setConnectionStatus('error', {
      qrImage: null,
      error: `Não foi possível iniciar o WhatsApp: ${error.message}`,
      reconnectAttempt,
    });
    scheduleReconnect();
  }
}

function publicConnectionStatus() {
  return {
    status: connection.status,
    qrImage: connection.qrImage,
    qrUpdatedAt: connection.qrUpdatedAt,
    connectedAt: connection.connectedAt,
    error: connection.error,
    groqConfigured: Boolean(GROQ_API_KEY),
    audioTranscriptionEnabled: Boolean(GROQ_API_KEY),
  };
}

function validateText(value, field, maximum) {
  if (typeof value !== 'string' || !value.trim()) {
    const error = new Error(`${field} é obrigatório.`);
    error.statusCode = 400;
    throw error;
  }
  if (value.length > maximum) {
    const error = new Error(`${field} excede o limite de ${maximum.toLocaleString('pt-BR')} caracteres.`);
    error.statusCode = 413;
    throw error;
  }
  return value.trim();
}

function getSummaryPrompt(instructions) {
  return typeof instructions === 'string' && instructions.trim()
    ? instructions.trim().slice(0, 5000)
    : DEFAULT_SUMMARY_INSTRUCTIONS;
}

function estimateTokens(text) {
  return Math.ceil(String(text || '').length / 3.2);
}

function buildConversationTranscript(conversationId) {
  return readAllConversationEntries(conversationId)
    .map((entry) => `[${formatTimestampForExport(entry.timestamp)}] ${getSummarySpeaker(entry)}: ${entry.text}`)
    .join('\n');
}

function saveAiRequestLog({ prompt, originalConversation, compactConversation }) {
  if (!SAVE_AI_REQUESTS) return null;
  try {
    fs.mkdirSync(AI_REQUESTS_DIR, { recursive: true });
    const timestamp = new Date().toISOString();
    const fileName = `${timestamp.replace(/[:.]/g, '-')}-groq-${crypto.randomUUID().slice(0, 8)}.txt`;
    const content = `DATA: ${timestamp}
PROVEDOR: groq
MODELO: ${GROQ_CHAT_MODEL}
CARACTERES ORIGINAIS: ${originalConversation.length}
CARACTERES ENVIADOS: ${compactConversation.length}

=== INSTRUÇÕES ENVIADAS ===
${prompt}

=== CONVERSA ENVIADA À IA ===
${compactConversation}
`;
    fs.writeFileSync(path.join(AI_REQUESTS_DIR, fileName), content, { mode: 0o600 });
    return fileName;
  } catch (error) {
    console.warn(`Não foi possível salvar o arquivo de auditoria da IA: ${error.message}`);
    return null;
  }
}

async function summarize(text, instructions) {
  const conversation = validateText(text, 'A conversa', MAX_SUBMITTED_SUMMARY_CHARS);
  const prompt = getSummaryPrompt(instructions);
  saveAiRequestLog({ prompt, originalConversation: conversation, compactConversation: conversation });

  const data = await callGroq('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: GROQ_CHAT_MODEL,
      temperature: 0.2,
      max_completion_tokens: 900,
      messages: [
        { role: 'system', content: prompt },
        { role: 'user', content: `Conversa para análise:\n\n${conversation}` },
      ],
    }),
  });

  const result = data?.choices?.[0]?.message?.content;
  if (!result) {
    const error = new Error('A Groq não retornou um resumo válido.');
    error.statusCode = 502;
    throw error;
  }
  return result;
}

function openDashboard(url) {
  if (!OPEN_BROWSER) return;

  try {
    if (process.platform === 'win32') {
      const chromePaths = [
        process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
        process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ].filter(Boolean);
      const chrome = chromePaths.find((file) => fs.existsSync(file));
      const child = chrome
        ? execFile(chrome, [url], { windowsHide: true })
        : execFile('cmd.exe', ['/c', 'start', '', url], { windowsHide: true });
      child.unref();
      return;
    }

    const child = process.platform === 'darwin'
      ? execFile('open', ['-a', 'Google Chrome', url])
      : execFile('xdg-open', [url]);
    child.unref();
  } catch (error) {
    console.warn(`Não foi possível abrir o navegador automaticamente: ${error.message}`);
  }
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use(express.static(PUBLIC_DIR, { index: 'index.html', dotfiles: 'deny' }));

app.get('/api/health', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, whatsapp: publicConnectionStatus() });
});

app.get('/api/assistant-config', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ geminiChatUrl: GEMINI_CHAT_URL });
});

app.get('/api/whatsapp/status', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(publicConnectionStatus());
});

app.post('/api/whatsapp/reset', async (req, res, next) => {
  try {
    clearTimeout(reconnectTimer);
    connectionGeneration += 1;
    const oldSocket = activeSocket;
    activeSocket = null;
    try {
      oldSocket?.ws?.close();
    } catch {
      // A conexão pode já estar fechada.
    }

    // Trocar ou refazer a sessão invalida vínculos com o WhatsApp anterior.
    pareamentoFollowup.revogar();
    const clearData = req.body?.clearData === true;
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    if (clearData) clearLocalConversationHistory();
    else ensureDirectories();
    setConnectionStatus('connecting', { qrImage: null, qrUpdatedAt: null, error: null, reconnectAttempt: 0 });
    connectWhatsApp().catch((error) => console.error(`Falha ao gerar novo QR: ${error.message}`));
    res.status(202).json({
      ok: true,
      message: clearData
        ? 'Sessão e histórico local removidos. Aguarde o novo QR aparecer.'
        : 'Sessão local removida. O histórico atual foi preservado. Aguarde o novo QR aparecer.',
    });
  } catch (error) {
    next(error);
  }
});

// Dados mínimos para revisão, nunca o texto das conversas.
function analisarFollowup(modelos, telefones = null) {
  const conversas = Object.values(loadConversationIndex().conversations).filter(c => !c.isGroup);
  // Verifica TODAS as conversas, inclusive respondidas ou sem modelo reconhecido,
  // para não vincular automaticamente dois históricos ao mesmo telefone.
  const contagemTelefones = new Map();
  const contagemCelulares = new Map();
  for (const conversa of conversas) {
    const telefone = chaveTelefone(toPublicConversation(conversa).phone);
    if (telefone) contagemTelefones.set(telefone, (contagemTelefones.get(telefone) || 0) + 1);
    const celular = chaveCelularPossivel(telefone);
    if (celular) contagemCelulares.set(celular, (contagemCelulares.get(celular) || 0) + 1);
  }
  let alvoExato = null, alvoCelular = null;
  if (telefones !== null) {
    if (!Array.isArray(telefones) || telefones.length > 5000 || telefones.some(t => typeof t !== 'string' || !chaveTelefone(t))) throw new Error('Lista de telefones inválida ou maior que 5000.');
    alvoExato = new Set(telefones.map(chaveTelefone));
    alvoCelular = new Set(telefones.map(chaveCelularPossivel).filter(Boolean));
  }
  const resultados = [];
  const contagem = { candidato: 0, revisar: 0, aguardar: 0, concluido: 0, respondeu: 0, ignorado: 0 };
  for (const conversa of conversas) {
    const fone = chaveTelefone(toPublicConversation(conversa).phone);
    if (alvoExato && !alvoExato.has(fone) && !alvoCelular.has(chaveCelularPossivel(fone))) continue;
    try {
      const arquivo = getConversationFile(conversa.id);
      if (!arquivo || !fs.existsSync(arquivo)) throw new Error('Histórico indisponível');
      const entradas = lerJsonlConfiavel(fs.readFileSync(arquivo, 'utf8'));
      const resultado = classificarConversa(entradas, modelos);
      const ultima = entradas[entradas.length - 1];
      const versao = ultima ? crypto.createHash('sha256').update(JSON.stringify([conversa.id, ultima.id, ultima.timestamp, ultima.fromMe, ultima.type])).digest('hex') : null;
      contagem[resultado.estado]++;
      if (['candidato', 'revisar', 'aguardar', 'concluido'].includes(resultado.estado)) {
        const publico = toPublicConversation(conversa);
        resultados.push({ id: publico.id, nome: publico.name, telefone: publico.phone, telefoneDuplicado: (contagemTelefones.get(chaveTelefone(publico.phone)) || 0) > 1 || (contagemCelulares.get(chaveCelularPossivel(publico.phone)) || 0) > 1, verificouVariantes: true, versao, ...resultado });
      }
    } catch {
      contagem.revisar++;
      const publico = toPublicConversation(conversa);
      resultados.push({ id: publico.id, nome: publico.name, telefone: publico.phone, estado: 'revisar', motivo: 'Falha ao ler esta conversa; confira manualmente.' });
    }
  }
  return { conectado: connection.status === 'connected', filtrado: telefones !== null, resultados, contagem };
}

// Apenas revisão local por ação explícita; não grava nem envia mensagens.
app.post('/api/followup/analisar-local', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!requisicaoLocal(req, PORT)) return res.status(403).json({ error: 'Abra o painel neste computador pelo localhost.' });
  try { return res.json(analisarFollowup(lerModelos(req.body?.codigo))); }
  catch (e) { return res.status(400).json({ error: e.message }); }
});

// Código de uso único gerado pelo próprio dono no painel local, nunca no site.
app.post('/api/followup/criar-pareamento', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!requisicaoLocal(req, PORT)) return res.sendStatus(403);
  return res.json(pareamentoFollowup.criar());
});
app.post('/api/followup/revogar-pareamento', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!requisicaoLocal(req, PORT)) return res.sendStatus(403);
  pareamentoFollowup.revogar();
  return res.json({ ok: true });
});
app.post('/api/followup/parear-extensao', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!requisicaoExtensao(req, PORT)) return res.sendStatus(403);
  const sessao = pareamentoFollowup.trocar(req.body?.codigo, req.body?.empresa, req.headers.origin);
  if (!sessao) return res.status(403).json({ error: 'Código inválido, vencido ou já usado.' });
  return res.json(sessao);
});
app.post('/api/followup/revogar-extensao', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!requisicaoExtensao(req, PORT)) return res.sendStatus(403);
  const token = String(req.headers.authorization || '').replace(/^Bearer /, '');
  if (!pareamentoFollowup.validar(token, req.body?.empresa, req.headers.origin)) return res.sendStatus(403);
  pareamentoFollowup.revogar();
  return res.json({ ok: true });
});
app.post('/api/followup/analisar-extensao', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!requisicaoExtensao(req, PORT)) return res.sendStatus(403);
  const token = String(req.headers.authorization || '').replace(/^Bearer /, '');
  if (!pareamentoFollowup.validar(token, req.body?.empresa, req.headers.origin)) return res.status(403).json({ error: 'Vínculo inválido ou vencido.' });
  // Desconectado, não há como assegurar que não chegou resposta recente.
  if (connection.status !== 'connected') return res.status(409).json({ error: 'WhatsApp desconectado; não é seguro conferir respostas recentes.' });
  try {
    if (!Array.isArray(req.body?.telefones)) throw new Error('Atualize a extensão e o Krever para a consulta por clientes.');
    return res.json(analisarFollowup(lerModelos(req.body?.codigo), req.body.telefones));
  } catch (e) { return res.status(400).json({ error: e.message }); }
});

app.get('/api/conversations', (req, res) => {
  const index = loadConversationIndex();
  const conversations = Object.values(index.conversations)
    .sort((a, b) => String(b.lastMessageAt || '').localeCompare(String(a.lastMessageAt || '')))
    .map(toPublicConversation);
  res.json({ conversations });
});

app.get('/api/conversations/:id', (req, res) => {
  const id = req.params.id;
  const index = loadConversationIndex();
  const conversation = index.conversations[id];
  if (!conversation) return res.status(404).json({ error: 'Conversa não encontrada.' });
  return res.json({ conversation: toPublicConversation(conversation), entries: loadConversationEntries(id, req.query.limit).map(toPublicEntry) });
});

app.get('/api/conversations/:id/export.txt', (req, res) => {
  const conversation = loadConversationIndex().conversations[req.params.id];
  if (!conversation) return res.status(404).json({ error: 'Conversa não encontrada.' });

  const date = new Date().toISOString().slice(0, 10);
  const publicConversation = toPublicConversation(conversation);
  const phone = String(publicConversation.phone || '').replace(/\D/g, '');
  const displayName = publicConversation.name === 'Cliente' ? '' : publicConversation.name;
  // Sem nome: usa o número completo para identificar o cliente. Com nome: só os 4 últimos dígitos evitam colisões.
  const identifier = displayName
    ? `${safeExportFileName(displayName)}${phone ? `-${phone.slice(-4)}` : ''}`
    : `cliente${phone ? `-${phone}` : ''}`;
  const fileName = `${identifier}-${date}.txt`;
  res.set({
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Disposition': `attachment; filename="${fileName}"`,
    'Cache-Control': 'no-store',
  });
  return res.send(buildConversationExport(conversation));
});

app.post('/api/conversations/:id/history', async (req, res, next) => {
  try {
    const result = await requestOlderConversationHistory(req.params.id);
    return res.status(202).json({
      ok: true,
      message: `Solicitação enviada. O WhatsApp pode retornar até ${result.requested} mensagens mais antigas se elas ainda estiverem disponíveis.`,
    });
  } catch (error) {
    return next(error);
  }
});

app.get('/api/conversations/:id/audio/pending', (req, res, next) => {
  try {
    const index = loadConversationIndex();
    if (!index.conversations[req.params.id]) return res.status(404).json({ error: 'Conversa não encontrada.' });
    const stats = getPendingAudioStats(req.params.id);
    return res.json({ totalPending: stats.totalPending, available: stats.available, unavailable: stats.unavailable });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/conversations/:id/audio/transcribe-all', (req, res, next) => {
  try {
    const index = loadConversationIndex();
    if (!index.conversations[req.params.id]) return res.status(404).json({ error: 'Conversa não encontrada.' });
    const job = startBulkTranscription(req.params.id);
    return res.status(202).json({ job: publicBulkJob(job) });
  } catch (error) {
    return next(error);
  }
});

app.get('/api/transcription-jobs/:jobId', (req, res) => {
  const job = bulkTranscriptionJobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Lote de transcrição não encontrado ou expirado.' });
  return res.json({ job: publicBulkJob(job) });
});

app.get('/api/conversations/:id/image/pending', (req, res, next) => {
  try {
    const index = loadConversationIndex();
    if (!index.conversations[req.params.id]) return res.status(404).json({ error: 'Conversa não encontrada.' });
    const stats = getPendingImageStats(req.params.id);
    return res.json({ totalPending: stats.totalPending, available: stats.available, unavailable: stats.unavailable });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/conversations/:id/image/analyze-all', (req, res, next) => {
  try {
    const index = loadConversationIndex();
    if (!index.conversations[req.params.id]) return res.status(404).json({ error: 'Conversa não encontrada.' });
    const job = startBulkImageAnalysis(req.params.id);
    return res.status(202).json({ job: publicBulkJob(job) });
  } catch (error) {
    return next(error);
  }
});

app.get('/api/image-analysis-jobs/:jobId', (req, res) => {
  const job = bulkImageJobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Lote de análise de imagens não encontrado ou expirado.' });
  return res.json({ job: publicBulkJob(job) });
});

app.get('/api/conversations/:id/image/:messageId', (req, res, next) => {
  try {
    const entry = getImageEntry(req.params.id, req.params.messageId);
    const filePath = getImageFilePath(entry.image?.fileName);
    if (!filePath || !fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'O arquivo local desta imagem não está disponível.' });
    }
    const stat = fs.statSync(filePath);
    res.set({
      'Content-Type': entry.image?.mimeType || 'image/jpeg',
      'Content-Length': stat.size,
      'Cache-Control': 'private, max-age=3600',
    });
    const stream = fs.createReadStream(filePath);
    stream.on('error', next);
    return stream.pipe(res);
  } catch (error) {
    return next(error);
  }
});

app.get('/api/conversations/:id/audio/:messageId', (req, res, next) => {
  try {
    const entry = getAudioEntry(req.params.id, req.params.messageId);
    const filePath = getAudioFilePath(entry.audio?.fileName);
    if (!filePath || !fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'O arquivo local deste áudio não está disponível.' });
    }

    const stat = fs.statSync(filePath);
    res.set({
      'Content-Type': entry.audio?.mimeType || 'audio/ogg',
      'Content-Length': stat.size,
      'Cache-Control': 'private, max-age=3600',
    });
    const stream = fs.createReadStream(filePath);
    stream.on('error', next);
    return stream.pipe(res);
  } catch (error) {
    return next(error);
  }
});

app.post('/api/conversations/:id/audio/:messageId/transcribe', async (req, res, next) => {
  try {
    const entry = await transcribeStoredConversationAudio(req.params.id, req.params.messageId);
    return res.json({ entry: toPublicEntry(entry) });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/conversations/:id/image/:messageId/analyze', async (req, res, next) => {
  try {
    const entry = await analyzeStoredConversationImage(req.params.id, req.params.messageId);
    return res.json({ entry: toPublicEntry(entry) });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/summarize', async (req, res, next) => {
  try {
    const summary = await summarize(req.body?.text, req.body?.instructions);
    res.json({ summary });
  } catch (error) {
    next(error);
  }
});

app.post('/api/conversations/:id/token-estimate', (req, res, next) => {
  try {
    const id = req.params.id;
    const index = loadConversationIndex();
    if (!index.conversations[id]) return res.status(404).json({ error: 'Conversa não encontrada.' });

    const transcript = buildConversationTranscript(id);
    const prompt = getSummaryPrompt(req.body?.instructions);
    const inputTokens = estimateTokens(`${prompt}\n${transcript}`);
    const outputTokens = 900;
    return res.json({
      estimatedInputTokens: inputTokens,
      outputTokenBudget: outputTokens,
      estimatedTotalTokens: inputTokens + outputTokens,
      originalCharacters: transcript.length,
      sentCharacters: transcript.length,
      compacted: false,
      provider: 'groq',
      contextLimitCharacters: null,
      note: 'Estimativa aproximada do contexto completo; a Groq pode recusar a chamada se o limite de tokens for excedido.',
    });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/conversations/:id/summarize', async (req, res, next) => {
  try {
    const id = req.params.id;
    const index = loadConversationIndex();
    const conversation = index.conversations[id];
    if (!conversation) return res.status(404).json({ error: 'Conversa não encontrada.' });

    const transcript = buildConversationTranscript(id);
    const summary = await summarize(transcript, req.body?.instructions);
    return res.json({ summary, conversation: toPublicConversation(conversation) });
  } catch (error) {
    return next(error);
  }
});

app.use((error, req, res, next) => { // eslint-disable-line no-unused-vars
  const status = Number(error.statusCode) || 500;
  if (status >= 500) console.error(`Erro em ${req.method} ${req.path}: ${error.message}`);
  res.status(status).json({ error: error.message || 'Ocorreu um erro inesperado.' });
});

process.on('SIGINT', () => {
  flushConversationIndex();
  flushProcessedMessageIds();
  flushContacts();
  process.exit(0);
});
process.on('SIGTERM', () => {
  flushConversationIndex();
  flushProcessedMessageIds();
  flushContacts();
  process.exit(0);
});

app.listen(PORT, '0.0.0.0', () => {
  const dashboardUrl = `http://localhost:${PORT}`;
  console.log(`Painel disponível em ${dashboardUrl}`);
  openDashboard(dashboardUrl);
  if (!GROQ_API_KEY) console.warn('GROQ_API_KEY ausente: resumos, transcrições e análise de imagens ficarão indisponíveis até configurar o .env.');
  connectWhatsApp().catch((error) => console.error(`Falha ao iniciar WhatsApp: ${error.message}`));
});
