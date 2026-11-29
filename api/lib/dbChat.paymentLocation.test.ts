import assert from 'node:assert/strict'
import test from 'node:test'
import { findStripeOptions, generateDbAgentAnswer, isPaymentOptionsRequest, paymentLocation, type DbConversationMessage } from './dbChat.js'
import { createSearchIndex } from './searchIndex.js'
import type { WorkspaceDocument } from './workspace.js'

const tenantId = '988d43bb-2d2c-4f07-a731-a0a02c9a3060'
const prompt = 'Curso online:\n- $595 MXN ($33 USD): https://buy.stripe.com/example595\n- $895 MXN ($48 USD): https://buy.stripe.com/example895'
const banking = '[DATOS_BANCARIOS_PUBLICOS]\nBanco: Ejemplo\nTitular: Cliente\nCLABE: 012345678901234567'
const doc: WorkspaceDocument = {
  id: 'general', title: 'infogeneral.md', docType: 'markdown', section: 'general',
  content: banking, isActive: true, updatedAt: '2026-01-01T00:00:00Z',
}
const history: DbConversationMessage[] = [
  { role: 'assistant', content: 'Para las opciones de pago, ¿desde qué ciudad o país nos escribes?' },
]

test('resolves known locations and treats unrecognized or contradictory locations as uncertain', () => {
  assert.equal(paymentLocation('Tijuana bj', history), 'mexico')
  assert.equal(paymentLocation('Soy de España', history), 'international')
  assert.equal(paymentLocation('Soy de una ciudad desconocida', history), 'unknown')
  assert.equal(paymentLocation('México y Colombia', history), 'unknown')
  assert.equal(paymentLocation('Fuera de México', history), 'international')
  assert.equal(paymentLocation('No vivo en México', history), 'unknown')
  assert.equal(paymentLocation('¿Cómo pago el curso en México?', []), 'unknown')
  assert.equal(paymentLocation('¿Cómo pago?', [...history, { role: 'user', content: 'Tijuana BC' }]), 'mexico')
  assert.equal(isPaymentOptionsRequest('Tijuana bj', history), true)
  assert.equal(isPaymentOptionsRequest('Ya hice la transferencia', history), false)
  assert.equal(isPaymentOptionsRequest('¿Cuánto tarda la transferencia?', history), false)
  assert.equal(isPaymentOptionsRequest('¿Qué incluye el curso?', history), false)
  assert.equal(isPaymentOptionsRequest('¿Cómo pago y envío mi comprobante?', []), true)
})

test('extracts priced Stripe links only from active documents or the tenant prompt', () => {
  const index = createSearchIndex({ tenantId, documents: [doc, {
    ...doc, id: 'inactive', isActive: false, content: 'Curso 100 Stripe: https://buy.stripe.com/inactive',
  }] })
  assert.deepEqual(findStripeOptions(index, prompt), [
    { price: '595', url: 'https://buy.stripe.com/example595' },
    { price: '895', url: 'https://buy.stripe.com/example895' },
  ])
  assert.deepEqual(findStripeOptions(index, 'Curso 595: https://buy.stripe.com/a\nCurso 595: https://buy.stripe.com/b'), [])
  assert.deepEqual(findStripeOptions(index, 'Stripe: https://buy.stripe.com/unpriced'), [])
  assert.deepEqual(findStripeOptions(index, '$33 USD: https://buy.stripe.com/usd'), [])
  assert.deepEqual(findStripeOptions(index, 'Producto $595 MXN: https://buy.stripe.com/product'), [])
  assert.deepEqual(findStripeOptions(index, '$595 MXN: https://buy.stripe.com/a https://buy.stripe.com/b'), [])
  assert.deepEqual(findStripeOptions(index, '$595 MXN: https://buy.stripe.com/a\n$895 MXN: https://buy.stripe.com/a'), [])
  assert.deepEqual(findStripeOptions(index, 'Curso 595 o 33 USD Stripe: https://buy.stripe.com/a'), [{ price: '595', url: 'https://buy.stripe.com/a' }])
})

test('Salubel replies with the right options for Tijuana, overseas and unknown locations', async () => {
  const keys = ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'SUPABASE_PUBLISHABLE_KEY', 'LLM_API_KEY', 'LLM_BASE_URL'] as const
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  process.env.SUPABASE_URL = 'https://supabase.test'
  process.env.SUPABASE_SECRET_KEY = 'test-secret'
  process.env.SUPABASE_PUBLISHABLE_KEY = 'test-anon'
  process.env.LLM_API_KEY = 'test-llm'
  process.env.LLM_BASE_URL = 'https://model.test'
  const originalFetch = globalThis.fetch
  let content = banking
  let courses = ''
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    assert.equal(url.hostname, 'supabase.test')
    return Response.json([
      { id: doc.id, tenant_id: tenantId, title: doc.title, doc_type: 'markdown', content_markdown: content, is_active: true, updated_at: doc.updatedAt },
      ...(courses ? [{ id: 'courses', tenant_id: tenantId, title: 'cursos.md', doc_type: 'markdown', content_markdown: courses, is_active: true, updated_at: doc.updatedAt }] : []),
    ])
  }
  try {
    const get = (message: string, previousMessages: DbConversationMessage[] = history) =>
      generateDbAgentAnswer({ tenantId, prompt, message, history: previousMessages }, { autocuratorEnabled: process.env.TEST_PAYMENT_AUTOCURATOR === 'true' })
    const mexico = await get('Tijuana bj')
    assert.match(mexico.answer, /012345678901234567/)
    assert.doesNotMatch(mexico.answer, /buy\.stripe\.com/)
    const foreign = await get('Soy de España')
    assert.doesNotMatch(foreign.answer, /012345678901234567/)
    assert.match(foreign.answer, /\$595 MXN: https:\/\/buy\.stripe\.com\/example595/)
    assert.match(foreign.answer, /\$895 MXN: https:\/\/buy\.stripe\.com\/example895/)
    const uncertain = await get('Soy de una ciudad desconocida')
    assert.match(uncertain.answer, /dentro de México[\s\S]*012345678901234567/)
    assert.match(uncertain.answer, /fuera de México[\s\S]*example595[\s\S]*example895/)
    const direct = await get('¿Cómo pago?', [])
    assert.match(direct.answer, /012345678901234567/)
    assert.match(direct.answer, /example595/)
    assert.equal(direct.autoEval.blocked, false)
    assert.deepEqual(direct.sources.map((source) => source.id), ['general'])
    courses = '[CURSO]\nNombre del curso: Mesobotox\nModalidad: Online\nPrecio: $595 MXN'
    const course = await get('¿Cómo pago el curso Mesobotox online?', [])
    assert.match(course.answer, /example595/)
    assert.doesNotMatch(course.answer, /example895/)
    assert.match(course.answer, /confirmaremos la inscripción.*enlace de la plataforma online/)
    courses = ''
    const product = await get('¿Cómo pago el producto?', [])
    assert.match(product.answer, /012345678901234567/)
    assert.doesNotMatch(product.answer, /buy\.stripe\.com|inscripción|plataforma online/)
    assert.match(product.answer, /asesor por el enlace/)
    const presencial = await get('¿Cómo pago el curso presencial?', [])
    assert.doesNotMatch(presencial.answer, /buy\.stripe\.com/)
    assert.match(presencial.answer, /asesor por el enlace/)
    content = '[DATOS_BANCARIOS_PUBLICOS]\nTitular: Por confirmar'
    const missing = await get('¿Cómo pago?', [])
    assert.match(missing.answer, /asesor puede confirmar los datos bancarios/)
    assert.doesNotMatch(missing.answer, /012345678901234567/)
    assert.match(missing.answer, /example895/)
  } finally {
    globalThis.fetch = originalFetch
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  }
})
