import assert from 'node:assert/strict'
import test from 'node:test'
import { DateTime } from 'luxon'
import {
  claimsBooked,
  describeWeeklyHours,
  extractBookingRequest,
  freeRanges,
  isAppointmentConversation,
  isPureBookingRequest,
  missingBookingData,
} from './appointmentBot.js'
import { generateDbAgentAnswer } from './dbChat.js'

const ZONE = 'America/Hermosillo'
const workday = [{ start: '09:00', end: '17:00' }]
const allWeek = { mon: workday, tue: workday, wed: workday, thu: workday, fri: workday, sat: workday, sun: workday }

test('detects appointment talk, but not reserving a seat in a course', () => {
  assert.equal(isAppointmentConversation('Quiero agendar una cita para un facial', []), true)
  assert.equal(isAppointmentConversation('¿Tienen disponible el martes a las 10?', [{ role: 'assistant', content: '¿Qué día te gustaría tu cita?' }]), true)
  assert.equal(isAppointmentConversation('Quiero reservar mi lugar en el curso de Mesobotox', []), false)
  assert.equal(isAppointmentConversation('¿Cuánto cuesta el tratamiento?', []), false)
  assert.equal(isPureBookingRequest('Hola, ¿puedo agendar una cita?'), true)
  assert.equal(isPureBookingRequest('¿Cuánto cuesta el facial y puedo agendar cita?'), false)
})

test('the weekly hours read as a short summary and free slots join into ranges', () => {
  const settings = { weeklyHours: { ...allWeek, sat: [{ start: '10:00', end: '14:00' }], sun: [] } }
  assert.equal(describeWeeklyHours(settings), 'lunes a viernes: 9:00 am a 5:00 pm; sábado: 10:00 am a 2:00 pm; domingo: cerrado')
  const slot = (start: string, end: string, remaining: number) => ({ start, end, startsAt: '', endsAt: '', remaining })
  assert.deepEqual(freeRanges([slot('09:00', '09:30', 1), slot('09:30', '10:00', 1), slot('10:00', '10:30', 0), slot('10:30', '11:00', 2)]), [
    { start: '09:00', end: '10:00' },
    { start: '10:30', end: '11:00' },
  ])
})

test('the booking line is read and always removed from the reply', () => {
  const reply = '¡Perfecto, Ana!\n[AGENDAR_CITA]{"fecha":"2026-12-21","hora":"9:30","servicio":"Facial","nombre":"Ana López","telefono":"662 123 4567","correo":"","personas":1,"notas":"","otros_datos":{"edad":30}}[/AGENDAR_CITA]'
  const { cleaned, request, found } = extractBookingRequest(reply)
  assert.equal(found, true)
  assert.equal(cleaned, '¡Perfecto, Ana!')
  assert.equal(request?.start, '09:30')
  assert.deepEqual(request?.extra, { edad: '30' })
  // Only what the business asks for is required
  assert.deepEqual(missingBookingData(request!, 'Pide nombre completo y teléfono'), [])
  assert.deepEqual(missingBookingData(request!, 'Pide nombre, teléfono y correo electrónico'), ['tu correo electrónico'])
  assert.equal(claimsBooked('Tu cita quedó agendada para el lunes'), true)
  assert.equal(claimsBooked('¿Te gustaría agendar tu cita?'), false)
})

// ===== The whole answer, with a fake Supabase and a fake model =====

type Scenario = { tenantId: string; settings: Record<string, unknown> | null; modelAnswer: string }

async function withFakeServices(scenario: Scenario, run: (state: { posts: Record<string, unknown>[]; prompts: string[]; modelCalls: () => number }) => Promise<void>) {
  const keys = ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'SUPABASE_PUBLISHABLE_KEY', 'LLM_API_KEY', 'LLM_BASE_URL'] as const
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  process.env.SUPABASE_URL = 'https://supabase.test'
  process.env.SUPABASE_SECRET_KEY = 'test-secret'
  process.env.SUPABASE_PUBLISHABLE_KEY = 'test-anon'
  process.env.LLM_API_KEY = 'test-llm'
  process.env.LLM_BASE_URL = 'https://model.test'
  const originalFetch = globalThis.fetch
  const posts: Record<string, unknown>[] = []
  const prompts: string[] = []
  let calls = 0
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.hostname === 'model.test') {
      calls++
      prompts.push(String(init?.body))
      return Response.json({ choices: [{ message: { content: scenario.modelAnswer }, finish_reason: 'stop' }] })
    }
    const table = url.pathname.replace('/rest/v1/', '')
    if (table === 'documents') {
      return Response.json([
        { id: 'general', tenant_id: scenario.tenantId, title: 'infogeneral.md', doc_type: 'markdown', content_markdown: '[NEGOCIO]\nNombre: Estética Luna\n[WHATSAPP_OFICIAL]\n+52 662 111 2233', is_active: true, updated_at: '2026-01-01T00:00:00Z' },
        { id: 'treatments', tenant_id: scenario.tenantId, title: 'tratamientos.md', doc_type: 'markdown', content_markdown: '[TRATAMIENTO]\nNombre: Botox capilar\nPrecio: $900 MXN', is_active: true, updated_at: '2026-01-01T00:00:00Z' },
      ])
    }
    if (table === 'appointment_settings') return Response.json(scenario.settings ? [scenario.settings] : [])
    if (table === 'appointments' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body))
      posts.push(body)
      return Response.json([{ id: 'apt-1', created_at: new Date().toISOString(), party_size: 1, details: {}, ...body }], { status: 201 })
    }
    // No subscription: an account from before plans, with every feature
    return Response.json([])
  }) as typeof fetch
  try {
    await run({ posts, prompts, modelCalls: () => calls })
  } finally {
    globalThis.fetch = originalFetch
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  }
}

const activeSettings = {
  enabled: true,
  slot_minutes: 30,
  capacity: 1,
  time_zone: ZONE,
  weekly_hours: allWeek,
  address: 'Av. Juárez 120, Centro',
  service_types: ['Limpieza facial'],
  booking_requirements: 'Pide nombre completo y teléfono.',
  updated_at: null,
}

test('with the agenda off, a booking request goes to an advisor without the model', async () => {
  await withFakeServices({ tenantId: 'agenda-off', settings: { ...activeSettings, enabled: false }, modelAnswer: 'No debería usarse' }, async ({ modelCalls, posts }) => {
    const result = await generateDbAgentAnswer({ tenantId: 'agenda-off', prompt: 'Atiende a clientes.', message: 'Hola, quiero agendar una cita', history: [] }, { autocuratorEnabled: false })
    assert.match(result.answer, /asesor por WhatsApp al \+52 662 111 2233/)
    assert.equal(modelCalls(), 0)
    assert.equal(posts.length, 0)
  })
})

test('with the agenda on, the confirmed appointment is saved and the reply is written from it', async () => {
  const tomorrow = DateTime.now().setZone(ZONE).plus({ days: 1 }).toISODate() as string
  const line = `[AGENDAR_CITA]{"fecha":"${tomorrow}","hora":"10:00","servicio":"Botox capilar","nombre":"Ana López","telefono":"6621234567","correo":"","personas":1,"notas":"","otros_datos":{}}[/AGENDAR_CITA]`
  await withFakeServices({ tenantId: 'agenda-on', settings: activeSettings, modelAnswer: `¡Perfecto!\n${line}` }, async ({ posts, prompts }) => {
    const result = await generateDbAgentAnswer({
      tenantId: 'agenda-on',
      prompt: 'Atiende a clientes.',
      message: 'Sí, confírmala por favor',
      history: [{ role: 'user', content: 'Quiero una cita para botox capilar mañana a las 10' }],
      psid: 'psid-1',
      booking: { create: true, psid: 'psid-1', adId: 'ad-9', adTitle: 'Promo botox' },
    }, { autocuratorEnabled: false })

    // The model saw the agenda: services, hours, real availability and the requirements
    assert.match(prompts[0], /AGENDA DE CITAS \(ACTIVA/)
    assert.match(prompts[0], /lunes a domingo: 9:00 am a 5:00 pm/)
    assert.match(prompts[0], /Pide nombre completo y teléfono/)

    assert.equal(posts.length, 1)
    assert.equal(posts[0].service_type, 'Botox capilar')
    assert.equal(posts[0].source, 'ad')
    assert.equal(posts[0].chat_psid, 'psid-1')
    assert.equal(posts[0].ad_title, 'Promo botox')
    assert.equal(posts[0].starts_at, DateTime.fromISO(`${tomorrow}T10:00`, { zone: ZONE }).toUTC().toISO())
    assert.match(result.answer, /¡Listo, Ana! Tu cita de Botox capilar quedó agendada para el .+ a las 10:00 am/)
    assert.match(result.answer, /Av\. Juárez 120/)
    assert.doesNotMatch(result.answer, /AGENDAR_CITA/)
    assert.equal(result.autoEval.blocked, false)
  })
})

test('a booking with missing data, a taken hour or in a test chat is not saved', async () => {
  const tomorrow = DateTime.now().setZone(ZONE).plus({ days: 1 }).toISODate() as string
  const noPhone = `Listo [AGENDAR_CITA]{"fecha":"${tomorrow}","hora":"10:00","servicio":"Limpieza facial","nombre":"Ana López","telefono":"","personas":1}[/AGENDAR_CITA]`
  await withFakeServices({ tenantId: 'agenda-missing', settings: activeSettings, modelAnswer: noPhone }, async ({ posts }) => {
    const result = await generateDbAgentAnswer({
      tenantId: 'agenda-missing', prompt: 'Atiende.', message: 'Sí, agéndala', history: [{ role: 'user', content: 'Quiero una cita' }],
      booking: { create: true, psid: 'psid-2' },
    }, { autocuratorEnabled: false })
    assert.equal(result.answer, 'Para agendar tu cita solo me falta tu teléfono. ¿Me lo compartes?')
    assert.equal(posts.length, 0)
  })

  const outsideHours = `Listo [AGENDAR_CITA]{"fecha":"${tomorrow}","hora":"18:00","servicio":"Limpieza facial","nombre":"Ana López","telefono":"6621234567","personas":1}[/AGENDAR_CITA]`
  await withFakeServices({ tenantId: 'agenda-taken', settings: activeSettings, modelAnswer: outsideHours }, async ({ posts }) => {
    const result = await generateDbAgentAnswer({
      tenantId: 'agenda-taken', prompt: 'Atiende.', message: 'Sí', history: [{ role: 'user', content: 'Quiero una cita' }],
      booking: { create: true, psid: 'psid-3' },
    }, { autocuratorEnabled: false })
    assert.match(result.answer, /ese horario ya no está disponible.*4:30 pm/)
    assert.equal(posts.length, 0)
  })

  const valid = `Listo [AGENDAR_CITA]{"fecha":"${tomorrow}","hora":"10:00","servicio":"Limpieza facial","nombre":"Ana López","telefono":"6621234567","personas":1}[/AGENDAR_CITA]`
  await withFakeServices({ tenantId: 'agenda-test-chat', settings: activeSettings, modelAnswer: valid }, async ({ posts }) => {
    const result = await generateDbAgentAnswer({
      tenantId: 'agenda-test-chat', prompt: 'Atiende.', message: 'Sí', history: [{ role: 'user', content: 'Quiero una cita' }],
    }, { autocuratorEnabled: false })
    assert.match(result.answer, /quedó agendada/)
    assert.match(result.answer, /Prueba: esta cita no se guardó/)
    assert.equal(posts.length, 0)
  })
})

test('the bot never says an appointment is booked without saving it', async () => {
  await withFakeServices({ tenantId: 'agenda-claim', settings: activeSettings, modelAnswer: 'Tu cita quedó agendada para mañana a las 10.' }, async ({ posts }) => {
    const result = await generateDbAgentAnswer({
      tenantId: 'agenda-claim', prompt: 'Atiende.', message: 'Sí', history: [{ role: 'user', content: 'Quiero una cita mañana a las 10' }],
      booking: { create: true, psid: 'psid-4' },
    }, { autocuratorEnabled: false })
    assert.match(result.answer, /¿me confirmas el servicio, el día y la hora/)
    assert.equal(posts.length, 0)
  })
})

test('repeating the phone the customer gave is not taken as banking data', async () => {
  const { withoutCustomerNumbers, containsBankingDetails } = await import('./dbChat.js')
  const answer = 'Te resumo: Ana López, 662 123 4567, limpieza facial mañana a las 10:00 am. ¿Confirmo tu cita?'
  assert.equal(containsBankingDetails(answer), true)
  assert.equal(containsBankingDetails(withoutCustomerNumbers(answer, ['Mi número es 6621234567'])), false)
  // An account the customer never wrote is still caught
  assert.equal(containsBankingDetails(withoutCustomerNumbers('Deposita a la cuenta 012345678901234567', ['6621234567'])), true)
})
