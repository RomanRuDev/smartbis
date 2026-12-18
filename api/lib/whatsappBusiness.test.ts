import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

process.env.META_REPLY_DEBOUNCE_MS = '0'
process.env.SUPABASE_URL = 'https://supabase.test'
process.env.SUPABASE_SECRET_KEY = 'test-secret'
process.env.SUPABASE_PUBLISHABLE_KEY = 'test-anon'
process.env.LLM_API_KEY = 'test-llm'
process.env.LLM_BASE_URL = 'https://model.test'

const { handleWhatsAppWebhook, whatsAppMessageText, whatsAppReferral, getWhatsAppMessages, getWhatsAppBusinessStatus } = await import('./whatsappBusiness.js')

const STORE = path.resolve(process.cwd(), 'clientsdata', '_meta_store')
const created: string[] = []

function writeConfig(tenantId: string, extra: Record<string, unknown> = {}) {
  const file = path.join(STORE, `whatsapp_${tenantId}.json`)
  fs.writeFileSync(file, JSON.stringify({
    tenantId,
    accessToken: 'wa-token',
    wabaId: 'WABA1',
    phoneNumberId: `PN-${tenantId}`,
    displayPhoneNumber: '+52 662 000 0000',
    state: 'START',
    subscribed: true,
    updatedAt: new Date().toISOString(),
    ...extra,
  }))
  // The autocurator follows the business's Messenger setting
  fs.writeFileSync(path.join(STORE, `config_${tenantId}.json`), JSON.stringify({ tenantId, state: 'PAUSE', testMode: false, autocuratorEnabled: false, webhookSubscribed: false, updatedAt: new Date().toISOString() }))
  created.push(file, path.join(STORE, `whatsapp_messages_${tenantId}.json`), path.join(STORE, `config_${tenantId}.json`), path.join(STORE, `referrals_${tenantId}.json`), path.join(STORE, `pos_${tenantId}.json`))
}

test.after(() => {
  for (const file of created) { try { fs.unlinkSync(file) } catch { /* se ignora */ } }
})

function webhook(tenantId: string, message: Record<string, unknown>) {
  return {
    object: 'whatsapp_business_account',
    entry: [{
      id: 'WABA1',
      changes: [{
        field: 'messages',
        value: {
          messaging_product: 'whatsapp',
          metadata: { phone_number_id: `PN-${tenantId}` },
          contacts: [{ wa_id: '5216620000001', profile: { name: 'Ana López' } }],
          messages: [{ from: '5216620000001', id: `wamid.${tenantId}`, timestamp: '1', type: 'text', text: { body: '¿Cuánto cuesta el corte?' }, ...message }],
        },
      }],
    }],
  }
}

async function withFakeMeta(run: (sent: Array<{ url: string; body: any; method: string }>) => Promise<void>) {
  const originalFetch = globalThis.fetch
  const sent: Array<{ url: string; body: any; method: string }> = []
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.hostname === 'model.test') {
      return Response.json({ choices: [{ message: { content: 'El corte de cabello cuesta $200 MXN.' }, finish_reason: 'stop' }] })
    }
    if (url.hostname === 'graph.facebook.com') {
      const body = init?.body ? JSON.parse(String(init.body)) : null
      sent.push({ url: url.pathname, body, method: init?.method || 'GET' })
      return Response.json(body?.type === 'text' ? { messages: [{ id: 'wamid.out' }] } : { success: true })
    }
    if (url.pathname.endsWith('/documents')) {
      return Response.json([{ id: 'p', tenant_id: 'x', title: 'productos.md', doc_type: 'markdown', content_markdown: '[PRODUCTO]\nNombre: Corte de cabello\nPrecio: $200 MXN', is_active: true, updated_at: '2026-01-01T00:00:00Z' }])
    }
    // Sin plan contratado: un negocio de antes de los planes, con todo incluido
    return Response.json([])
  }) as typeof fetch
  try {
    await run(sent)
  } finally {
    globalThis.fetch = originalFetch
  }
}

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 25))
}

test('reads text, buttons and attachments, and Click-to-WhatsApp ads as a referral', () => {
  assert.equal(whatsAppMessageText({ type: 'text', text: { body: ' Hola ' } }), 'Hola')
  assert.equal(whatsAppMessageText({ type: 'interactive', interactive: { button_reply: { title: 'Ver precios' } } }), 'Ver precios')
  assert.equal(whatsAppMessageText({ type: 'image', image: { caption: '¿Tienen este?' } }), '¿Tienen este?')
  assert.equal(whatsAppMessageText({ type: 'audio', audio: {} }), '[Adjunto: audio]')
  assert.deepEqual(whatsAppReferral({ referral: { source_type: 'ad', source_id: '120200', headline: 'Promo corte', source_url: 'https://fb.me/x' } }), {
    source: 'ADS',
    type: 'OPEN_THREAD',
    ad_id: '120200',
    ref: undefined,
    referer_uri: 'https://fb.me/x',
    ads_context_data: { ad_title: 'Promo corte', photo_url: undefined, video_url: undefined },
  })
  assert.equal(whatsAppReferral({ type: 'text' }), undefined)
})

test('a WhatsApp message gets the same bot answer, sent through the Cloud API', async () => {
  const tenantId = 'wa-test-reply'
  writeConfig(tenantId)
  await withFakeMeta(async (sent) => {
    await handleWhatsAppWebhook(webhook(tenantId, {}))
    await waitFor(() => sent.some((call) => call.body?.type === 'text'))
    const reply = sent.find((call) => call.body?.type === 'text')
    assert.ok(reply, `the bot answered: ${JSON.stringify(getWhatsAppMessages(tenantId).map((row) => row.content))}`)
    assert.equal(reply.url, `/v22.0/PN-${tenantId}/messages`)
    assert.equal(reply.body.to, '5216620000001')
    assert.match(reply.body.text.body, /\$200/)
    // The customer's message is marked as read
    assert.ok(sent.some((call) => call.body?.status === 'read' && call.body?.message_id === `wamid.${tenantId}`))

    const rows = getWhatsAppMessages(tenantId)
    assert.equal(rows[0].direction, 'IN')
    assert.equal(rows[0].userFirstName, 'Ana')
    assert.equal(rows[1].direction, 'OUT_BOT')
    assert.equal(rows[1].sentToUser, true)

    // Meta retries the webhook: the same message is not answered twice
    await handleWhatsAppWebhook(webhook(tenantId, {}))
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.equal(sent.filter((call) => call.body?.type === 'text').length, 1)
  })
})

test('with the WhatsApp bot paused or an unknown number, nothing is sent', async () => {
  const tenantId = 'wa-test-paused'
  writeConfig(tenantId, { state: 'PAUSE' })
  await withFakeMeta(async (sent) => {
    await handleWhatsAppWebhook(webhook(tenantId, {}))
    await handleWhatsAppWebhook(webhook('wa-test-unknown', {}))
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(sent.length, 0)
    // The message is still kept
    assert.equal(getWhatsAppMessages(tenantId).length, 1)
  })
  assert.equal(getWhatsAppBusinessStatus(tenantId).linked, true)
  assert.equal(getWhatsAppBusinessStatus(tenantId).state, 'PAUSE')
})

test('connecting a number sends that account\'s messages to the Smartbis webhook, not the app-wide one', async () => {
  const { connectWhatsAppNumber, disconnectWhatsApp } = await import('./whatsappBusiness.js')
  const tenantId = 'wa-test-connect'
  writeConfig(tenantId, {
    phoneNumberId: undefined,
    candidates: [{ phoneNumberId: '1111111111', wabaId: 'WABA7', displayPhoneNumber: '+52 662 111 1111', platformType: 'CLOUD_API' }],
  })
  await withFakeMeta(async (sent) => {
    const status = await connectWhatsAppNumber(tenantId, '1111111111')
    const subscription = sent.find((call) => call.url.endsWith('/WABA7/subscribed_apps'))
    assert.equal(subscription?.body.override_callback_uri, 'https://api.smartbis.ai/api/webhooks/facebook')
    assert.ok(subscription?.body.verify_token)
    // Already on the Cloud API: it is not registered again
    assert.equal(sent.some((call) => call.url.endsWith('/register')), false)
    assert.equal(status.linked, true)
    assert.equal(status.subscribed, true)
    assert.equal(status.state, 'START')

    // Disconnecting unsubscribes the app: the messages go to no system of the app
    sent.length = 0
    const after = await disconnectWhatsApp(tenantId)
    const unsubscribe = sent.find((call) => call.url.endsWith('/WABA7/subscribed_apps'))
    assert.equal(unsubscribe?.method, 'DELETE')
    assert.equal(after.linked, false)
  })
})

test('the Facebook window asks only for the WhatsApp permissions, or uses the Embedded Signup configuration', async () => {
  const { buildOAuthLoginURL } = await import('./metaMessenger.js')
  delete process.env.META_WHATSAPP_CONFIG_ID
  const plain = new URL(buildOAuthLoginURL('tenant-1', '/', 'whatsapp'))
  assert.equal(plain.searchParams.get('scope'), 'whatsapp_business_management,whatsapp_business_messaging')
  assert.equal(JSON.parse(Buffer.from(plain.searchParams.get('state') || '', 'base64url').toString()).p, 'whatsapp')

  process.env.META_WHATSAPP_CONFIG_ID = '123456'
  try {
    const signup = new URL(buildOAuthLoginURL('tenant-1', '/', 'whatsapp'))
    assert.equal(signup.searchParams.get('config_id'), '123456')
    assert.equal(signup.searchParams.get('scope'), null)
    // Messenger keeps its own permissions
    assert.equal(new URL(buildOAuthLoginURL('tenant-1')).searchParams.get('scope'), 'pages_show_list,pages_messaging,pages_manage_metadata,public_profile')
  } finally {
    delete process.env.META_WHATSAPP_CONFIG_ID
  }
})

test('the Meta assistant (Embedded Signup) connects the chosen number; with the WhatsApp Business app it is not registered again', async () => {
  const { completeWhatsAppEmbeddedSignup } = await import('./whatsappBusiness.js')
  const tenantId = 'wa-test-signup'
  writeConfig(tenantId, { phoneNumberId: undefined, accessToken: undefined, wabaId: undefined })
  const originalFetch = globalThis.fetch
  const calls: Array<{ url: URL; method: string }> = []
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    calls.push({ url, method: init?.method || 'GET' })
    const p = url.pathname
    if (p.endsWith('/oauth/access_token')) {
      return Response.json(url.searchParams.get('code') ? { access_token: 'es-token' } : { access_token: 'es-token-long', expires_in: 5184000 })
    }
    if (p.endsWith('/me/businesses')) return Response.json({ data: [] })
    if (p.endsWith('/WABA9/phone_numbers')) {
      return Response.json({ data: [
        { id: '2222222222', display_phone_number: '+52 662 222 2222', verified_name: 'Consultorio', platform_type: 'NOT_APPLICABLE' },
        { id: '3333333333', display_phone_number: '+52 662 333 3333', verified_name: 'Otro', platform_type: 'CLOUD_API' },
      ] })
    }
    if (p.endsWith('/WABA9')) return Response.json({ name: 'Consultorio' })
    if (p.endsWith('/2222222222')) return Response.json({ display_phone_number: '+52 662 222 2222', verified_name: 'Consultorio', platform_type: 'NOT_APPLICABLE' })
    return Response.json({ success: true })
  }) as typeof fetch
  try {
    const result = await completeWhatsAppEmbeddedSignup(tenantId, { code: 'sdk-code', wabaId: 'WABA9', phoneNumberId: '2222222222', coexistence: true })
    assert.equal(result.ok, true)
    assert.equal(result.connected, true)
    // A code from the Facebook SDK is exchanged without redirect_uri
    const exchange = calls.find((call) => call.url.searchParams.get('code') === 'sdk-code')
    assert.ok(exchange)
    assert.equal(exchange.url.searchParams.has('redirect_uri'), false)
    // The number the business chose in the assistant, not the first one
    const status = getWhatsAppBusinessStatus(tenantId)
    assert.equal(status.phoneNumberId, '2222222222')
    assert.equal(status.coexistence, true)
    assert.equal(status.subscribed, true)
    // Still in the WhatsApp Business app (coexistence): never registered
    assert.equal(calls.some((call) => call.url.pathname.endsWith('/register')), false)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('when the business answers from the WhatsApp Business app, the bot stops answering that customer for a while', async () => {
  const tenantId = 'wa-test-echo'
  writeConfig(tenantId, { coexistence: true })
  await withFakeMeta(async (sent) => {
    await handleWhatsAppWebhook({
      object: 'whatsapp_business_account',
      entry: [{
        id: 'WABA1',
        changes: [{
          field: 'smb_message_echoes',
          value: {
            messaging_product: 'whatsapp',
            metadata: { phone_number_id: `PN-${tenantId}` },
            message_echoes: [{ from: '526620000000', to: '5216620000001', id: 'wamid.echo1', timestamp: '1', type: 'text', text: { body: 'Hola Ana, te atiendo yo.' } }],
          },
        }],
      }],
    })
    await handleWhatsAppWebhook(webhook(tenantId, { id: 'wamid.after-echo' }))
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(sent.some((call) => call.body?.type === 'text'), false)
    const rows = getWhatsAppMessages(tenantId)
    assert.equal(rows.find((m) => m.mid === 'wamid.echo1')?.direction, 'OUT_HUMAN')
    assert.equal(rows.some((m) => m.mid === 'wamid.after-echo' && m.direction === 'IN'), true)
  })
})

test('if Meta refuses the assistant code without redirect_uri, it retries with the page URL', async () => {
  const { completeWhatsAppEmbeddedSignup } = await import('./whatsappBusiness.js')
  const tenantId = 'wa-test-signup-retry'
  writeConfig(tenantId, { phoneNumberId: undefined, accessToken: undefined, wabaId: undefined })
  const originalFetch = globalThis.fetch
  const exchanges: Array<string | null> = []
  globalThis.fetch = (async (input: string | URL) => {
    const url = new URL(String(input))
    const p = url.pathname
    if (p.endsWith('/oauth/access_token')) {
      if (!url.searchParams.get('code')) return Response.json({ access_token: 'long', expires_in: 5184000 })
      exchanges.push(url.searchParams.get('redirect_uri'))
      return url.searchParams.get('redirect_uri') === 'https://www.smartbis.ai/'
        ? Response.json({ access_token: 'es-token' })
        : Response.json({ error: { message: 'Error validating verification code' } }, { status: 400 })
    }
    if (p.endsWith('/me/businesses')) return Response.json({ data: [] })
    if (p.endsWith('/WABA8/phone_numbers')) return Response.json({ data: [{ id: '4444444444', display_phone_number: '+52 662 444 4444', platform_type: 'CLOUD_API' }] })
    if (p.endsWith('/4444444444')) return Response.json({ display_phone_number: '+52 662 444 4444', platform_type: 'CLOUD_API' })
    return Response.json({ success: true })
  }) as typeof fetch
  try {
    const result = await completeWhatsAppEmbeddedSignup(tenantId, { code: 'sdk-code', wabaId: 'WABA8', coexistence: false, pageUrl: 'https://www.smartbis.ai/' })
    assert.deepEqual(exchanges, [null, 'https://www.smartbis.ai/'])
    assert.equal(result.connected, true)
    assert.equal(getWhatsAppBusinessStatus(tenantId).phoneNumberId, '4444444444')
  } finally {
    globalThis.fetch = originalFetch
  }
})
