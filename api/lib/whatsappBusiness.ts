// WhatsApp Business (Cloud API de Meta): conexión del número del negocio y
// respuestas del bot, con el mismo cerebro que Messenger (documentos, catálogos,
// anuncios y agenda). Distinto de whatsappNotifications.ts, que avisa al
// negocio por WhatsApp Web.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { generateDbAgentAnswer, MESSENGER_MAX_TEXT, shortenForMessenger, splitMessengerText } from './dbChat.js'
import { loadDbWorkspace } from './dbWorkspace.js'
import { type BotAllowance, checkBotAllowance } from './billing.js'
import { createAutoEval } from './posStore.js'
import {
  type MetaMessageRow,
  type MetaReferral,
  debugAccessToken,
  exchangeCodeForUserToken,
  exchangeLongLivedUserToken,
  getStoredReferral,
  getTenantMetaConfig,
  referralContextText,
  setWhatsAppWebhookHandler,
  storeReferral,
  syncedAdTitle,
} from './metaMessenger.js'

const APP_ID = process.env.FACEBOOK_APP_ID || ''
const APP_SECRET = process.env.FACEBOOK_APP_SECRET || ''
const GRAPH_VERSION = process.env.META_GRAPH_API_VERSION || 'v22.0'
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`
// La URL de WhatsApp de la app puede apuntar a otro sistema: cada cuenta que se
// conecta en Smartbis manda sus mensajes aquí (override por cuenta de WhatsApp Business)
const WEBHOOK_URL = process.env.META_WHATSAPP_WEBHOOK_URL || 'https://api.smartbis.ai/api/webhooks/facebook'
const VERIFY_TOKEN = process.env.FACEBOOK_WEBHOOK_VERIFY_TOKEN || 'smartbisfacebook_verify_token'
// WhatsApp acepta hasta 4096 caracteres por mensaje
const WHATSAPP_MAX_TEXT = 4000

const DATA_DIR = path.resolve(process.cwd(), 'clientsdata', '_meta_store')
try { fs.mkdirSync(DATA_DIR, { recursive: true }) } catch { /* se ignora */ }

// =========================
// Tipos y almacenamiento
// =========================
export type WhatsAppBotState = 'START' | 'PAUSE'

export interface WhatsAppNumberOption {
  phoneNumberId: string
  wabaId: string
  wabaName?: string
  displayPhoneNumber?: string
  verifiedName?: string
  qualityRating?: string
  platformType?: string
}

export interface TenantWhatsAppConfig {
  tenantId: string
  accessToken?: string
  tokenExpiresAt?: string
  wabaId?: string
  wabaName?: string
  phoneNumberId?: string
  displayPhoneNumber?: string
  verifiedName?: string
  qualityRating?: string
  state: WhatsAppBotState
  subscribed: boolean
  // Aviso de Meta al registrar el número en la Cloud API (si falló)
  registerError?: string
  // Números que devolvió Facebook al autorizar, para elegir uno
  candidates?: WhatsAppNumberOption[]
  // El número sigue en la app WhatsApp Business del celular (coexistencia)
  coexistence?: boolean
  // Última vez que el negocio contestó a mano desde la app, por cliente (wa_id)
  humanRepliedAt?: Record<string, string>
  linkedAt?: string
  updatedAt: string
}

export interface WhatsAppBusinessStatus {
  linked: boolean
  state: WhatsAppBotState
  subscribed: boolean
  phoneNumberId?: string
  displayPhoneNumber?: string
  verifiedName?: string
  wabaName?: string
  qualityRating?: string
  registerError?: string
  tokenExpiresAt?: string
  linkedAt?: string
  candidates: WhatsAppNumberOption[]
  embeddedSignup: boolean
  coexistence: boolean
}

function safe(s: string) { return String(s || 'default').replace(/[^A-Za-z0-9_-]/g, '_') }
function configPath(tenantId: string) { return path.join(DATA_DIR, `whatsapp_${safe(tenantId)}.json`) }
function messagesPath(tenantId: string) { return path.join(DATA_DIR, `whatsapp_messages_${safe(tenantId)}.json`) }
function nowISO() { return new Date().toISOString() }

function readJSON<T>(file: string, fallback: T): T {
  try {
    if (!fs.existsSync(file)) return fallback
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as T
  } catch {
    return fallback
  }
}
function writeJSON(file: string, data: unknown) {
  try {
    fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf-8')
  } catch (e) {
    console.error('[whatsapp] write fail', e)
  }
}

export function getWhatsAppConfig(tenantId: string): TenantWhatsAppConfig {
  const cfg = readJSON<TenantWhatsAppConfig | null>(configPath(tenantId), null)
  return cfg
    ? { ...cfg, state: cfg.state || 'START', subscribed: Boolean(cfg.subscribed) }
    : { tenantId, state: 'START', subscribed: false, updatedAt: nowISO() }
}

function saveWhatsAppConfig(tenantId: string, next: Partial<TenantWhatsAppConfig>): TenantWhatsAppConfig {
  const updated: TenantWhatsAppConfig = { ...getWhatsAppConfig(tenantId), ...next, tenantId, updatedAt: nowISO() }
  writeJSON(configPath(tenantId), updated)
  return updated
}

// ID de la configuración de Embedded Signup (Facebook Login for Business)
export function embeddedSignupConfigId(): string {
  return String(process.env.META_WHATSAPP_CONFIG_ID || '').trim()
}

export function getEmbeddedSignupSettings() {
  const configId = embeddedSignupConfigId()
  return { enabled: Boolean(configId && APP_ID), appId: APP_ID, configId, graphVersion: GRAPH_VERSION }
}

function isLinked(cfg: TenantWhatsAppConfig) {
  return Boolean(cfg.phoneNumberId && cfg.accessToken)
}

export function getWhatsAppBusinessStatus(tenantId: string): WhatsAppBusinessStatus {
  const cfg = getWhatsAppConfig(tenantId)
  return {
    linked: isLinked(cfg),
    state: cfg.state,
    subscribed: cfg.subscribed,
    phoneNumberId: cfg.phoneNumberId,
    displayPhoneNumber: cfg.displayPhoneNumber,
    verifiedName: cfg.verifiedName,
    wabaName: cfg.wabaName,
    qualityRating: cfg.qualityRating,
    registerError: cfg.registerError,
    tokenExpiresAt: cfg.tokenExpiresAt,
    linkedAt: cfg.linkedAt,
    // Sin el token no se muestran números para elegir
    candidates: cfg.accessToken && !cfg.phoneNumberId ? cfg.candidates || [] : [],
    embeddedSignup: Boolean(embeddedSignupConfigId()),
    coexistence: Boolean(cfg.coexistence),
  }
}

// El negocio dueño del número (el webhook solo trae el phone_number_id)
function findConfigByPhoneNumberId(phoneNumberId: string): TenantWhatsAppConfig | null {
  try {
    const files = fs.readdirSync(DATA_DIR).filter((f) => /^whatsapp_(?!messages_).+\.json$/.test(f))
    const matches: TenantWhatsAppConfig[] = []
    for (const f of files) {
      const cfg = readJSON<TenantWhatsAppConfig | null>(path.join(DATA_DIR, f), null)
      if (cfg?.phoneNumberId === phoneNumberId && cfg.accessToken) matches.push(cfg)
    }
    matches.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
    return matches[0] || null
  } catch {
    return null
  }
}

// Un número solo puede estar en un negocio: al conectarlo, se suelta de los demás
function releaseNumberFromOtherTenants(tenantId: string, phoneNumberId: string) {
  try {
    const files = fs.readdirSync(DATA_DIR).filter((f) => /^whatsapp_(?!messages_).+\.json$/.test(f))
    for (const f of files) {
      const file = path.join(DATA_DIR, f)
      const other = readJSON<TenantWhatsAppConfig | null>(file, null)
      if (!other || other.tenantId === tenantId || other.phoneNumberId !== phoneNumberId) continue
      writeJSON(file, { ...other, phoneNumberId: undefined, displayPhoneNumber: undefined, verifiedName: undefined, subscribed: false, updatedAt: nowISO() })
      console.warn(`[whatsapp] número ${phoneNumberId} soltado de ${other.tenantId}: ahora está en ${tenantId}`)
    }
  } catch { /* se ignora */ }
}

export function getWhatsAppMessages(tenantId: string): MetaMessageRow[] {
  return readJSON<MetaMessageRow[]>(messagesPath(tenantId), [])
}

function saveWhatsAppMessage(tenantId: string, msg: MetaMessageRow) {
  const list = getWhatsAppMessages(tenantId)
  if (msg.mid) {
    const i = list.findIndex((m) => m.mid === msg.mid && m.direction === msg.direction)
    if (i >= 0) { list[i] = msg; writeJSON(messagesPath(tenantId), list); return }
  }
  list.push(msg)
  writeJSON(messagesPath(tenantId), list)
}

function messagesOf(tenantId: string, waId: string) {
  return getWhatsAppMessages(tenantId)
    .filter((m) => m.psid === waId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

// =========================
// Graph API
// =========================
async function graph<T = any>(pathPart: string, token: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const url = `${GRAPH_BASE}/${pathPart}`
  const response = await fetch(url, {
    method: init?.method || 'GET',
    headers: { Authorization: `Bearer ${token}`, ...(init?.body ? { 'Content-Type': 'application/json' } : {}) },
    body: init?.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(15_000),
  })
  const data = await response.json().catch(() => ({})) as any
  if (!response.ok || data?.error) {
    const message = String(data?.error?.error_user_msg || data?.error?.message || `HTTP ${response.status}`)
    throw Object.assign(new Error(message), { metaCode: Number(data?.error?.code) || undefined })
  }
  return data as T
}

// Las cuentas de WhatsApp Business que el usuario autorizó en la ventana de Facebook
async function grantedWabaIds(token: string): Promise<string[]> {
  const ids = new Set<string>()
  if (APP_ID && APP_SECRET) {
    try {
      const url = `${GRAPH_BASE}/debug_token?input_token=${encodeURIComponent(token)}&access_token=${encodeURIComponent(`${APP_ID}|${APP_SECRET}`)}`
      const data = await (await fetch(url, { signal: AbortSignal.timeout(15_000) })).json() as any
      for (const grant of data?.data?.granular_scopes || []) {
        if (!/^whatsapp_business_(management|messaging)$/.test(String(grant?.scope || ''))) continue
        for (const id of grant?.target_ids || []) ids.add(String(id))
      }
    } catch (e) {
      console.warn('[whatsapp] debug_token falló', (e as Error)?.message)
    }
  }
  if (!ids.size) {
    // Sin granular_scopes: las cuentas de los negocios del usuario (requiere business_management)
    try {
      const data = await graph<any>('me/businesses?fields=owned_whatsapp_business_accounts{id},client_whatsapp_business_accounts{id}', token)
      for (const business of data?.data || []) {
        for (const waba of business?.owned_whatsapp_business_accounts?.data || []) ids.add(String(waba.id))
        for (const waba of business?.client_whatsapp_business_accounts?.data || []) ids.add(String(waba.id))
      }
    } catch { /* se ignora */ }
  }
  return [...ids]
}

export async function listWhatsAppNumbers(token: string, extraWabaIds: string[] = []): Promise<WhatsAppNumberOption[]> {
  const options: WhatsAppNumberOption[] = []
  const wabaIds = [...new Set([...extraWabaIds, ...(await grantedWabaIds(token))])]
  for (const wabaId of wabaIds) {
    let wabaName: string | undefined
    try { wabaName = (await graph<{ name?: string }>(`${wabaId}?fields=name`, token)).name } catch { /* se ignora */ }
    try {
      const data = await graph<any>(`${wabaId}/phone_numbers?fields=id,display_phone_number,verified_name,quality_rating,platform_type`, token)
      for (const phone of data?.data || []) {
        options.push({
          phoneNumberId: String(phone.id),
          wabaId,
          wabaName,
          displayPhoneNumber: phone.display_phone_number,
          verifiedName: phone.verified_name,
          qualityRating: phone.quality_rating,
          platformType: phone.platform_type,
        })
      }
    } catch (e) {
      console.warn(`[whatsapp] no se pudieron leer los números de la cuenta ${wabaId}:`, (e as Error)?.message)
    }
  }
  return options
}

// =========================
// Conexión
// =========================
export type WhatsAppOAuthResult = { ok: boolean; error?: string; numbers?: number; connected?: boolean }

// Guarda el token del negocio y los números autorizados
async function saveAuthorization(
  tenantId: string,
  short: { access_token: string; expires_in?: number },
  options: { coexistence: boolean; extraWabaIds?: string[] },
): Promise<WhatsAppNumberOption[]> {
  // El registro insertado entrega un token del negocio que no vence; un login normal, uno de 60 días
  const tokenInfo = await debugAccessToken(short.access_token)
  const neverExpires = tokenInfo?.expires_at === 0
  const finalToken = neverExpires ? short : (await exchangeLongLivedUserToken(short.access_token)) || short
  const expiresIn = typeof finalToken.expires_in === 'number' ? finalToken.expires_in : neverExpires ? 0 : 60 * 24 * 60 * 60
  const numbers = await listWhatsAppNumbers(finalToken.access_token, options.extraWabaIds)
  saveWhatsAppConfig(tenantId, {
    accessToken: finalToken.access_token,
    tokenExpiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : undefined,
    candidates: numbers,
    coexistence: options.coexistence,
  })
  return numbers
}

// Con un solo número (o el que eligió en el asistente) lo conecta directo
async function connectAfterAuthorization(tenantId: string, numbers: WhatsAppNumberOption[], chosenPhoneNumberId?: string): Promise<WhatsAppOAuthResult> {
  if (!numbers.length) return { ok: false, error: 'no_numbers', numbers: 0 }
  const chosen = chosenPhoneNumberId ? numbers.find((n) => n.phoneNumberId === chosenPhoneNumberId) : undefined
  if (chosen || numbers.length === 1) {
    await connectWhatsAppNumber(tenantId, (chosen || numbers[0]).phoneNumberId)
    return { ok: true, numbers: numbers.length, connected: true }
  }
  return { ok: true, numbers: numbers.length, connected: false }
}

// Tras la ventana de Facebook (login normal): guarda el token y los números autorizados
export async function completeWhatsAppOAuth(tenantId: string, code: string): Promise<WhatsAppOAuthResult> {
  const short = await exchangeCodeForUserToken(code)
  if (!short?.access_token) return { ok: false, error: 'token_exchange' }
  const numbers = await saveAuthorization(tenantId, short, { coexistence: process.env.META_WHATSAPP_COEXISTENCE === '1' })
  return connectAfterAuthorization(tenantId, numbers)
}

// Tras el asistente de Embedded Signup (SDK de Facebook): el asistente ya creó o
// eligió la cuenta y el número, y avisa cuáles fueron
export async function completeWhatsAppEmbeddedSignup(
  tenantId: string,
  input: { code: string; wabaId?: string; phoneNumberId?: string; coexistence: boolean; pageUrl?: string },
): Promise<WhatsAppOAuthResult> {
  // Un código del SDK se canjea sin redirect_uri; según cómo lo emitió Facebook,
  // Meta pide la URL de la página o un redirect_uri vacío. Un rechazo por
  // redirect_uri no gasta el código, así que se prueban las tres
  let short: Awaited<ReturnType<typeof exchangeCodeForUserToken>> = null
  for (const redirectUri of [null, input.pageUrl, ''] as Array<string | null | undefined>) {
    if (redirectUri === undefined) continue
    short = await exchangeCodeForUserToken(input.code, redirectUri)
    if (short?.access_token) break
  }
  if (!short?.access_token) return { ok: false, error: 'token_exchange' }
  const numbers = await saveAuthorization(tenantId, short, {
    coexistence: input.coexistence,
    extraWabaIds: input.wabaId ? [input.wabaId] : [],
  })
  return connectAfterAuthorization(tenantId, numbers, input.phoneNumberId)
}

export async function connectWhatsAppNumber(tenantId: string, phoneNumberId: string): Promise<WhatsAppBusinessStatus> {
  const cfg = getWhatsAppConfig(tenantId)
  const option = (cfg.candidates || []).find((candidate) => candidate.phoneNumberId === phoneNumberId)
    || (cfg.phoneNumberId === phoneNumberId && cfg.wabaId ? { phoneNumberId, wabaId: cfg.wabaId } as WhatsAppNumberOption : undefined)
  if (!cfg.accessToken || !option) {
    throw Object.assign(new Error('Ese número no está en tu autorización de Facebook. Vuelve a conectar WhatsApp.'), { status: 409 })
  }

  // La app recibe los mensajes de esta cuenta de WhatsApp Business, en la URL de
  // Smartbis aunque la URL de WhatsApp de la app sea la de otro sistema
  let subscribed = false
  try {
    await graph(`${option.wabaId}/subscribed_apps`, cfg.accessToken, {
      method: 'POST',
      body: { override_callback_uri: WEBHOOK_URL, verify_token: VERIFY_TOKEN },
    })
    subscribed = true
  } catch (e) {
    console.warn(`[whatsapp] no se pudo suscribir la app a la cuenta ${option.wabaId} con la URL de Smartbis:`, (e as Error)?.message)
  }

  // Un número nuevo en la Cloud API se registra una vez; los que ya están (o los
  // que siguen en la app de WhatsApp Business, en coexistencia) no lo necesitan
  let registerError: string | undefined
  let current: any = null
  try { current = await graph(`${phoneNumberId}?fields=display_phone_number,verified_name,quality_rating,platform_type`, cfg.accessToken) } catch { /* se ignora */ }
  const platform = String(current?.platform_type || option.platformType || '')
  if (platform && platform !== 'CLOUD_API' && !cfg.coexistence) {
    try {
      const pin = String(crypto.randomInt(100000, 1000000))
      await graph(`${phoneNumberId}/register`, cfg.accessToken, { method: 'POST', body: { messaging_product: 'whatsapp', pin } })
    } catch (e) {
      registerError = (e as Error)?.message?.slice(0, 300)
      console.warn(`[whatsapp] no se pudo registrar el número ${phoneNumberId}:`, registerError)
    }
  }

  releaseNumberFromOtherTenants(tenantId, phoneNumberId)
  saveWhatsAppConfig(tenantId, {
    wabaId: option.wabaId,
    wabaName: option.wabaName,
    phoneNumberId,
    displayPhoneNumber: current?.display_phone_number || option.displayPhoneNumber,
    verifiedName: current?.verified_name || option.verifiedName,
    qualityRating: current?.quality_rating || option.qualityRating,
    subscribed,
    registerError,
    state: 'START',
    candidates: [],
    linkedAt: nowISO(),
  })
  return getWhatsAppBusinessStatus(tenantId)
}

export function setWhatsAppBotState(tenantId: string, state: WhatsAppBotState): WhatsAppBusinessStatus {
  saveWhatsAppConfig(tenantId, { state })
  return getWhatsAppBusinessStatus(tenantId)
}

// Se olvida aquí y la app deja de estar suscrita a la cuenta de WhatsApp Business:
// sus mensajes ya no se envían a ningún sistema de la app (ni a Smartbis ni a la
// URL general de WhatsApp de la app, que puede ser la de otro sistema)
export async function disconnectWhatsApp(tenantId: string): Promise<WhatsAppBusinessStatus> {
  const cfg = getWhatsAppConfig(tenantId)
  if (cfg.accessToken && cfg.wabaId) {
    try {
      await graph(`${cfg.wabaId}/subscribed_apps`, cfg.accessToken, { method: 'DELETE' })
    } catch (e) {
      console.warn(`[whatsapp] no se pudo dar de baja la suscripción de la app a la cuenta ${cfg.wabaId}:`, (e as Error)?.message)
    }
  }
  writeJSON(configPath(tenantId), { tenantId, state: 'START', subscribed: false, updatedAt: nowISO() } satisfies TenantWhatsAppConfig)
  return getWhatsAppBusinessStatus(tenantId)
}

// =========================
// Mensajes entrantes (webhook)
// =========================
export async function sendWhatsAppText(cfg: TenantWhatsAppConfig, to: string, text: string): Promise<{ mid?: string; error?: string }> {
  if (!cfg.accessToken || !cfg.phoneNumberId) return { error: 'WhatsApp no está conectado' }
  try {
    const data = await graph<any>(`${cfg.phoneNumberId}/messages`, cfg.accessToken, {
      method: 'POST',
      body: { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { body: text, preview_url: false } },
    })
    return { mid: data?.messages?.[0]?.id }
  } catch (e) {
    return { error: (e as Error)?.message || 'Error al enviar' }
  }
}

// Las palomitas azules: el cliente ve que su mensaje se leyó
async function markAsRead(cfg: TenantWhatsAppConfig, messageId?: string) {
  if (!messageId || !cfg.accessToken || !cfg.phoneNumberId) return
  try {
    await graph(`${cfg.phoneNumberId}/messages`, cfg.accessToken, {
      method: 'POST',
      body: { messaging_product: 'whatsapp', status: 'read', message_id: messageId },
    })
  } catch { /* se ignora */ }
}

// Texto de cualquier tipo de mensaje de WhatsApp
export function whatsAppMessageText(message: any): string {
  const type = String(message?.type || '')
  const text = message?.text?.body
    || message?.button?.text
    || message?.interactive?.button_reply?.title
    || message?.interactive?.list_reply?.title
    || message?.[type]?.caption
    || ''
  if (String(text).trim()) return String(text).trim()
  if (type === 'location') return `[Ubicación: ${message?.location?.name || message?.location?.address || 'compartida'}]`
  return type ? `[Adjunto: ${type}]` : ''
}

// Anuncio "Clic a WhatsApp": el mismo formato que el referral de Messenger
export function whatsAppReferral(message: any): Record<string, unknown> | undefined {
  const referral = message?.referral
  if (!referral || typeof referral !== 'object') return undefined
  const isAd = String(referral.source_type || '').toLowerCase() === 'ad'
  return {
    source: 'ADS',
    type: 'OPEN_THREAD',
    ad_id: isAd ? referral.source_id : undefined,
    ref: isAd ? undefined : referral.source_id,
    referer_uri: referral.source_url,
    ads_context_data: {
      ad_title: referral.headline || referral.body,
      photo_url: referral.image_url,
      video_url: referral.video_url,
    },
  }
}

const processingIds = new Set<string>()

export async function handleWhatsAppWebhook(body: any): Promise<void> {
  for (const entry of Array.isArray(body?.entry) ? body.entry : []) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      if (change?.field === 'smb_message_echoes') {
        const echoValue = change.value || {}
        const echoPhoneId = String(echoValue?.metadata?.phone_number_id || '')
        const echoCfg = echoPhoneId ? findConfigByPhoneNumberId(echoPhoneId) : null
        if (!echoCfg) continue
        for (const echo of Array.isArray(echoValue.message_echoes) ? echoValue.message_echoes : []) {
          processBusinessEcho(echoCfg, echo)
        }
        continue
      }
      if (change?.field !== 'messages') continue
      const value = change.value || {}
      const phoneNumberId = String(value?.metadata?.phone_number_id || '')
      const cfg = phoneNumberId ? findConfigByPhoneNumberId(phoneNumberId) : null
      if (!cfg) continue

      const names = new Map<string, string>()
      for (const contact of Array.isArray(value.contacts) ? value.contacts : []) {
        if (contact?.wa_id) names.set(String(contact.wa_id), String(contact?.profile?.name || '').trim())
      }
      for (const message of Array.isArray(value.messages) ? value.messages : []) {
        await processIncomingMessage(cfg, message, names.get(String(message?.from || '')) || '')
      }
      for (const status of Array.isArray(value.statuses) ? value.statuses : []) {
        processStatus(cfg, status)
      }
    }
  }
}

function processStatus(cfg: TenantWhatsAppConfig, status: any) {
  const mid = String(status?.id || '')
  if (!mid) return
  const list = getWhatsAppMessages(cfg.tenantId)
  const row = list.find((m) => m.mid === mid && m.direction !== 'IN')
  if (!row) return
  if (status.status === 'delivered' && !row.deliveredAt) row.deliveredAt = nowISO()
  if (status.status === 'read' && !row.readByUserAt) row.readByUserAt = nowISO()
  if (status.status === 'failed') {
    row.sentToUser = false
    row.sendError = String(status?.errors?.[0]?.title || status?.errors?.[0]?.message || 'WhatsApp no entregó el mensaje').slice(0, 300)
  }
  writeJSON(messagesPath(cfg.tenantId), list)
}

// =========================
// Coexistencia: el negocio contesta a mano desde la app WhatsApp Business
// =========================
const HUMAN_PAUSE_MS = (() => {
  const minutes = Number.parseInt(process.env.META_WHATSAPP_HUMAN_PAUSE_MINUTES?.trim() || '', 10)
  return (Number.isFinite(minutes) && minutes >= 0 ? minutes : 120) * 60_000
})()

// Meta avisa (smb_message_echoes) de cada mensaje que el negocio manda desde su
// celular: se guarda en el historial y el bot deja de contestar a ese cliente un
// rato, para no responder encima de una persona
function processBusinessEcho(cfg: TenantWhatsAppConfig, echo: any) {
  const waId = String(echo?.to || '')
  const mid = String(echo?.id || '')
  if (!waId || !mid) return
  if (getWhatsAppMessages(cfg.tenantId).some((m) => m.mid === mid)) return
  saveWhatsAppMessage(cfg.tenantId, {
    id: crypto.randomUUID(),
    tenantId: cfg.tenantId,
    pageId: cfg.phoneNumberId || '',
    psid: waId,
    mid,
    direction: 'OUT_HUMAN',
    content: whatsAppMessageText(echo),
    sentToUser: true,
    createdAt: nowISO(),
  })
  const current = getWhatsAppConfig(cfg.tenantId)
  saveWhatsAppConfig(cfg.tenantId, { humanRepliedAt: { ...(current.humanRepliedAt || {}), [waId]: nowISO() } })
  // Lo que el bot iba a contestar a ese cliente se cancela
  const pending = pendingReplies.get(`${cfg.tenantId}:${waId}`)
  if (pending?.timer) clearTimeout(pending.timer)
  pendingReplies.delete(`${cfg.tenantId}:${waId}`)
}

export function isHumanHandling(cfg: TenantWhatsAppConfig, waId: string, now = Date.now()): boolean {
  const at = cfg.humanRepliedAt?.[waId]
  if (!at || !HUMAN_PAUSE_MS) return false
  return now - new Date(at).getTime() < HUMAN_PAUSE_MS
}

// Los referrals de WhatsApp se guardan aparte de los PSID de Messenger
function referralKey(waId: string) { return `wa:${waId}` }

async function processIncomingMessage(cfg: TenantWhatsAppConfig, message: any, profileName: string) {
  const waId = String(message?.from || '')
  const mid = String(message?.id || crypto.randomUUID())
  if (!waId || message?.type === 'reaction' || message?.type === 'system') return
  const key = `${cfg.tenantId}:${mid}`
  if (processingIds.has(key)) return
  // Meta reintenta el webhook: un mensaje ya guardado no se vuelve a procesar
  if (getWhatsAppMessages(cfg.tenantId).some((m) => m.direction === 'IN' && m.mid === mid)) return
  processingIds.add(key)
  try {
    const rawReferral = whatsAppReferral(message)
    const referral = rawReferral
      ? await storeReferral(cfg.tenantId, referralKey(waId), rawReferral)
      : await getStoredReferral(cfg.tenantId, referralKey(waId))
    const [firstName, ...rest] = profileName.split(/\s+/).filter(Boolean)
    saveWhatsAppMessage(cfg.tenantId, {
      id: crypto.randomUUID(),
      tenantId: cfg.tenantId,
      pageId: cfg.phoneNumberId || '',
      psid: waId,
      mid,
      userFirstName: firstName,
      userLastName: rest.join(' ') || undefined,
      direction: 'IN',
      content: whatsAppMessageText(message),
      referral,
      sentToUser: false,
      createdAt: nowISO(),
    })
    if (cfg.state !== 'START') return
    if (isHumanHandling(cfg, waId)) return
    scheduleReply(cfg.tenantId, waId, mid, referral)
  } finally {
    processingIds.delete(key)
  }
}

// =========================
// Respuesta del bot (agrupa mensajes seguidos, como Messenger)
// =========================
const REPLY_DEBOUNCE_MS = (() => {
  const parsed = Number.parseInt(process.env.META_REPLY_DEBOUNCE_MS?.trim() || '', 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 6000
})()

type PendingReply = { timer: ReturnType<typeof setTimeout> | null; generation: number; lastMid?: string; referral?: MetaReferral }
const pendingReplies = new Map<string, PendingReply>()

function scheduleReply(tenantId: string, waId: string, mid: string, referral?: MetaReferral) {
  const key = `${tenantId}:${waId}`
  const pending: PendingReply = pendingReplies.get(key) ?? { timer: null, generation: 0 }
  if (pending.timer) clearTimeout(pending.timer)
  pending.generation += 1
  pending.lastMid = mid
  pending.referral = referral ?? pending.referral
  const generation = pending.generation
  pending.timer = setTimeout(() => {
    pending.timer = null
    replyToPendingMessages(tenantId, waId, generation).catch((e) => console.error('[whatsapp] reply error', e?.message || e))
  }, REPLY_DEBOUNCE_MS)
  pendingReplies.set(key, pending)
}

function isStale(tenantId: string, waId: string, generation: number) {
  return pendingReplies.get(`${tenantId}:${waId}`)?.generation !== generation
}

async function replyToPendingMessages(tenantId: string, waId: string, generation: number): Promise<void> {
  const key = `${tenantId}:${waId}`
  const pending = pendingReplies.get(key)
  if (!pending || isStale(tenantId, waId, generation)) return
  const cfg = getWhatsAppConfig(tenantId)
  if (cfg.state !== 'START' || !isLinked(cfg) || isHumanHandling(cfg, waId)) {
    pendingReplies.delete(key)
    return
  }
  const pageId = `whatsapp:${cfg.phoneNumberId}`

  // Mismo plan y conteo de conversaciones que Messenger
  const allowance: BotAllowance = await checkBotAllowance(tenantId, referralKey(waId), pageId).catch((e: unknown) => {
    console.error('[billing] no se pudo revisar el plan; el bot responde sin contar', { tenantId, error: e instanceof Error ? e.message : e })
    return { allowed: true, record: null }
  })
  if (allowance.allowed === false) {
    pendingReplies.delete(key)
    console.log(`[billing] bot sin responder por WhatsApp a ${waId}: ${allowance.reason}. Tenant=${tenantId}`)
    return
  }

  const history = messagesOf(tenantId, waId)
  let lastOutIndex = -1
  history.forEach((m, i) => { if (m.direction !== 'IN') lastOutIndex = i })
  const unanswered = history.slice(lastOutIndex + 1).filter((m) => m.direction === 'IN')
  if (!unanswered.length) {
    pendingReplies.delete(key)
    return
  }
  const text = unanswered.map((m) => m.content.trim()).filter(Boolean).join('\n')
  const mid = unanswered[unanswered.length - 1].mid
  const prior = history.slice(0, lastOutIndex + 1).filter((m) => !m.blockedByAutocurator)
  const toTurn = (m: MetaMessageRow): { role: 'user' | 'assistant'; content: string } => ({
    role: m.direction === 'IN' ? 'user' : 'assistant',
    content: m.content,
  })
  void markAsRead(cfg, mid)

  let prompt = ''
  try { prompt = String(((await loadDbWorkspace(tenantId)) as any)?.prompt || '') } catch { /* se ignora */ }
  if (!prompt) prompt = 'Eres un asistente de atención a clientes.'

  // El autocurador y el contexto de anuncios usan la configuración de Messenger del negocio
  const metaCfg = await getTenantMetaConfig(tenantId)
  const referral = pending.referral
  let answer = ''
  let preserveFullAnswer = false
  let autoEval: any = null
  try {
    const res: any = await generateDbAgentAnswer({
      tenantId,
      prompt,
      message: text,
      history: prior.slice(-20).map(toTurn),
      topicHistory: prior.filter((m) => m.direction === 'IN' || m.sentToUser).map(toTurn),
      referralContext: await referralContextText(metaCfg, referral),
      psid: waId,
      triggerMessageId: mid,
      booking: {
        create: true,
        psid: waId,
        channel: 'whatsapp',
        adId: referral?.ad_id,
        adTitle: referral?.ads_context_data?.ad_title || syncedAdTitle(tenantId, referral?.ad_id),
      },
    }, { autocuratorEnabled: metaCfg.autocuratorEnabled })
    answer = String(res?.answer || '')
    preserveFullAnswer = res?.preserveFullAnswer === true
    autoEval = res?.autoEval || null
  } catch (e: any) {
    console.error('[whatsapp] LLM error', e?.message || e)
    autoEval = { id: '', category: 'judge_failed', judgeReason: `Excepción en generateDbAgentAnswer: ${e?.message || e}`.slice(0, 600), blocked: true }
    try {
      const saved = await createAutoEval(tenantId, {
        psid: waId,
        triggerMessageId: mid,
        triggerMessageText: text,
        botAnswerText: '',
        category: 'judge_failed',
        judgeReason: 'No se envió respuesta porque falló la generación o validación de una respuesta respaldada.',
        matchedBlocks: [],
      })
      autoEval.id = saved.id
    } catch { /* se ignora */ }
  }

  // Las mismas reglas que Messenger: sin respuesta respaldada, no se envía nada
  const unsafeFallback = !answer.trim() || /\[NO_RESPONDER\]|\[NO_ENTENDI\]|no cuento con la información|whatsapp de mi superior/i.test(answer)
  const blocked = Boolean(autoEval?.blocked) || unsafeFallback
  const evalCategory = autoEval?.category || (unsafeFallback ? 'noinfo' : undefined)

  if (!blocked && !preserveFullAnswer && answer.length > WHATSAPP_MAX_TEXT) {
    answer = await shortenForMessenger(answer)
  }
  if (isStale(tenantId, waId, generation)) return
  pendingReplies.delete(key)
  const createdAt = nowISO()
  const base = {
    tenantId,
    pageId: cfg.phoneNumberId || '',
    psid: waId,
    userFirstName: unanswered[unanswered.length - 1].userFirstName,
    userLastName: unanswered[unanswered.length - 1].userLastName,
    direction: 'OUT_BOT' as const,
    autoEvalId: autoEval?.id || undefined,
    autoEvalCategory: evalCategory,
  }

  if (blocked) {
    saveWhatsAppMessage(tenantId, {
      ...base,
      id: crypto.randomUUID(),
      content: `[⛔ BLOQUEADO POR AUTO-CURADOR · ${String(evalCategory).toUpperCase()}]\nMotivo: ${autoEval?.judgeReason || 'Respuesta sin información respaldada.'}\n--- Respuesta original no enviada al cliente ---\n${answer || '(sin texto)'}`,
      sentToUser: false,
      createdAt,
      blockedByAutocurator: true,
    })
    return
  }

  const chunks = answer.length > WHATSAPP_MAX_TEXT || (preserveFullAnswer && answer.length > MESSENGER_MAX_TEXT) ? splitMessengerText(answer) : [answer]
  let anySent = false
  for (const [index, chunk] of chunks.entries()) {
    const sent = await sendWhatsAppText(cfg, waId, chunk)
    if (!sent.error) anySent = true
    saveWhatsAppMessage(tenantId, {
      ...base,
      id: crypto.randomUUID(),
      mid: sent.mid,
      content: sent.error ? chunks.slice(index).join('') : chunk,
      sentToUser: !sent.error,
      createdAt: index === 0 ? createdAt : nowISO(),
      blockedByAutocurator: false,
      sendError: sent.error,
    })
    if (sent.error) {
      console.warn(`[whatsapp] no se pudo enviar a ${waId} (tenant ${tenantId}): ${sent.error}`)
      break
    }
  }

  if (anySent && allowance.record) {
    await allowance.record().catch((e: unknown) => {
      console.error('[billing] no se pudo contar la conversación de WhatsApp', { tenantId, waId, error: e instanceof Error ? e.message : e })
    })
  }
}

setWhatsAppWebhookHandler(handleWhatsAppWebhook)
