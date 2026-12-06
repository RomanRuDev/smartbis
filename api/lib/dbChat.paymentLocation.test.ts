import assert from 'node:assert/strict'
import test from 'node:test'
import { findStripeOptions, generateDbAgentAnswer, isPaymentOptionsRequest, paymentLocation, type DbConversationMessage } from './dbChat.js'
import { createSearchIndex } from './searchIndex.js'
import type { WorkspaceDocument } from './workspace.js'

const tenantId = '988d43bb-2d2c-4f07-a731-a0a02c9a3060'
const prompt = 'Curso online:\n- $595 MXN ($33 USD): https://buy.stripe.com/example595\n- $895 MXN ($48 USD): https://buy.stripe.com/example895'
const banking = '[DATOS_BANCARIOS_PUBLICOS]\nBanco: Ejemplo\nTitular: Cliente\nCLABE: 012345678901234567'
const foreignBanking = '[DATOS_BANCARIOS_EXTRANJERO]\nBanco: Global\nTitular: Cliente internacional\nIBAN: GB82WEST12345698765432\nSWIFT/BIC: EXAMPGB2L'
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
  assert.equal(paymentLocation('Francia', history), 'international')
  assert.equal(paymentLocation('vivo en el extranjero', history), 'international')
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
  assert.equal(isPaymentOptionsRequest('mi piel se seca mas', history), false)
  assert.equal(isPaymentOptionsRequest('Quiero inscribirme', []), true)
  assert.equal(isPaymentOptionsRequest('¿Cuánto cuesta el curso?', []), false)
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
  let content = `${banking}\n\n${foreignBanking}\n\n[CONTACTO]\nWhatsApp oficial (mensajes, inscripciones, compras, asesoría): +52 1 662 335 8779\nTeléfono del local (solo llamadas en horario de atención): (662) 212-0623`
  let courses = ''
  let products = ''
  let faq = ''
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    assert.equal(url.hostname, 'supabase.test')
    return Response.json([
      { id: doc.id, tenant_id: tenantId, title: doc.title, doc_type: 'markdown', content_markdown: content, is_active: true, updated_at: doc.updatedAt },
      ...(courses ? [{ id: 'courses', tenant_id: tenantId, title: 'cursos.md', doc_type: 'markdown', content_markdown: courses, is_active: true, updated_at: doc.updatedAt }] : []),
      ...(products ? [{ id: 'products', tenant_id: tenantId, title: 'productos.md', doc_type: 'markdown', content_markdown: products, is_active: true, updated_at: doc.updatedAt }] : []),
      ...(faq ? [{ id: 'faq', tenant_id: tenantId, title: 'faqs.md', doc_type: 'markdown', content_markdown: faq, is_active: true, updated_at: doc.updatedAt }] : []),
    ])
  }
  try {
    const get = (message: string, previousMessages: DbConversationMessage[] = history) =>
      generateDbAgentAnswer({ tenantId, prompt, message, history: previousMessages }, { autocuratorEnabled: process.env.TEST_PAYMENT_AUTOCURATOR === 'true' })
    const mexico = await get('Tijuana bj')
    assert.match(mexico.answer, /012345678901234567/)
    assert.doesNotMatch(mexico.answer, /GB82WEST|EXAMPGB2L/)
    assert.doesNotMatch(mexico.answer, /buy\.stripe\.com/)
    const foreign = await get('Soy de España')
    assert.doesNotMatch(foreign.answer, /012345678901234567/)
    assert.match(foreign.answer, /GB82WEST12345698765432/)
    assert.match(foreign.answer, /EXAMPGB2L/)
    assert.match(foreign.answer, /\$595 MXN: https:\/\/buy\.stripe\.com\/example595/)
    assert.match(foreign.answer, /\$895 MXN: https:\/\/buy\.stripe\.com\/example895/)
    const uncertain = await get('Soy de una ciudad desconocida')
    assert.match(uncertain.answer, /dentro de México[\s\S]*012345678901234567/)
    assert.match(uncertain.answer, /fuera de México[\s\S]*GB82WEST12345698765432/)
    assert.match(uncertain.answer, /fuera de México[\s\S]*example595[\s\S]*example895/)
    const direct = await get('¿Cómo pago?', [])
    assert.match(direct.answer, /012345678901234567/)
    assert.match(direct.answer, /WhatsApp al \+52 1 662 335 8779/)
    assert.match(direct.answer, /example595/)
    assert.equal(direct.autoEval.blocked, false)
    assert.deepEqual(direct.sources.map((source) => source.id), ['general'])
    courses = '[CURSO]\nNombre del curso: Mesobotox\nModalidad: Online\nPrecio: $595 MXN'
    const course = await get('¿Cómo pago el curso Mesobotox online?', [])
    assert.match(course.answer, /example595/)
    assert.doesNotMatch(course.answer, /example895/)
    assert.match(course.answer, /confirmaremos la inscripción.*enlace de la plataforma online/)
    assert.match(course.answer, /WhatsApp al \+52 1 662 335 8779/)
    assert.match(course.answer, /comprobante.*nombre completo.*nombre exacto del curso.*modalidad/i)
    const priceAndPayment = await get('¿Cuánto cuesta el curso Mesobotox y dónde pago?', [])
    assert.match(priceAndPayment.answer, /Mesobotox.*\$595 MXN/)
    assert.match(priceAndPayment.answer, /dentro de México[\s\S]*012345678901234567/)
    assert.match(priceAndPayment.answer, /WhatsApp al \+52 1 662 335 8779/)
    assert.match(priceAndPayment.answer, /comprobante.*nombre completo.*nombre exacto del curso.*modalidad/i)
    assert.deepEqual(new Set(priceAndPayment.sources.map((source) => source.id)), new Set(['general', 'courses']))
    const courseHistory: DbConversationMessage[] = [
      { role: 'user', content: 'Más información de Mesobotox online' },
      { role: 'assistant', content: 'El curso Mesobotox online cuesta $595 MXN.' },
    ]
    for (const question of ['cuanto cuesta y como puedo pargarlo?', '¿cuánto cuesta y cómo puedo pagarlo?', '¿precio y datos para transferencia?']) {
      const followUp = await get(question, courseHistory)
      assert.match(followUp.answer, /Mesobotox.*\$595 MXN/, question)
      assert.match(followUp.answer, /012345678901234567/, question)
      assert.match(followUp.answer, /example595/, question)
      assert.doesNotMatch(followUp.answer, /example895/, question)
      assert.match(followUp.answer, /WhatsApp al \+52 1 662 335 8779/, question)
      assert.match(followUp.answer, /comprobante.*nombre completo.*nombre exacto del curso.*modalidad/i, question)
      assert.deepEqual(new Set(followUp.sources.map((source) => source.id)), new Set(['general', 'courses']))
      assert.equal(followUp.preserveFullAnswer, true)
    }
    const longHistory: DbConversationMessage[] = [...courseHistory, ...Array.from({ length: 24 }, () => ({ role: 'user' as const, content: 'gracias' }))]
    const longFollowUp = await generateDbAgentAnswer({
      tenantId, prompt, message: 'cuanto cuesta y como puedo pagarlo?', history: longHistory.slice(-20), topicHistory: longHistory,
    }, { autocuratorEnabled: false })
    assert.match(longFollowUp.answer, /Mesobotox.*\$595 MXN/)
    const assistantIdentified = await get('cuanto cuesta y como puedo pagarlo?', [
      { role: 'user', content: 'información sobre rejuvenecimiento online' },
      { role: 'assistant', content: 'El curso Mesobotox online cuesta $595 MXN.' },
    ])
    assert.match(assistantIdentified.answer, /Mesobotox.*\$595 MXN/)
    const foreignFollowUp = await get('¿cuánto cuesta y cómo puedo pagarlo?', [
      ...courseHistory, { role: 'user', content: 'Soy de España' },
    ])
    assert.match(foreignFollowUp.answer, /Mesobotox.*\$595 MXN/)
    assert.match(foreignFollowUp.answer, /GB82WEST12345698765432/)
    assert.doesNotMatch(foreignFollowUp.answer, /012345678901234567/)
    products = '[PRODUCTO]\nNombre del producto: Regenerant\nPrecio: $395 MXN\n[PRODUCTO]\nNombre del producto: Otro producto\nPrecio: $500 MXN'
    const productFollowUp = await get('¿cuánto cuesta y cómo puedo pagarlo?', [
      ...courseHistory, { role: 'user', content: 'información del producto Regenerant' },
      { role: 'assistant', content: 'Regenerant cuesta $395 MXN.' },
    ])
    assert.match(productFollowUp.answer, /producto Regenerant.*\$395 MXN/)
    assert.match(productFollowUp.answer, /012345678901234567/)
    assert.doesNotMatch(productFollowUp.answer, /Mesobotox|buy\.stripe\.com/)
    assert.doesNotMatch(productFollowUp.answer, /nombre exacto del curso|modalidad \(Online/, 'product payment should not request course details')
    const ambiguous = await get('¿cuánto cuesta y cómo puedo pagarlo?', [
      { role: 'user', content: 'información de Regenerant y Otro producto' },
    ])
    assert.match(ambiguous.answer, /¿De cuál.*Regenerant.*Otro producto/)
    assert.doesNotMatch(ambiguous.answer, /Precio documentado/)
    const unknown = await get('¿cuánto cuesta y cómo puedo pagarlo?', [
      ...courseHistory, { role: 'user', content: 'información del curso Microblading' },
    ])
    assert.match(unknown.answer, /¿De qué curso o producto/)
    assert.doesNotMatch(unknown.answer, /Precio documentado.*Mesobotox/)
    const noContext = await get('¿cuánto cuesta y cómo puedo pagarlo?', [])
    assert.match(noContext.answer, /¿De qué curso o producto/)
    assert.doesNotMatch(noContext.answer, /Precio documentado/)
    const switched = await get('¿cuánto cuesta y cómo puedo pagarlo?', [
      ...courseHistory,
      { role: 'user', content: 'precio del producto Regenerant' },
      { role: 'assistant', content: 'Regenerant cuesta $395 MXN.' },
      { role: 'user', content: 'información del curso Mesobotox' },
    ])
    assert.match(switched.answer, /curso Mesobotox.*\$595 MXN/)
    assert.doesNotMatch(switched.answer, /\$395 MXN|producto Regenerant/)
    products = ''
    const priceOnly = await get('¿Cuál es el precio del curso Mesobotox?', [])
    assert.match(priceOnly.answer, /Mesobotox.*\$595 MXN/)
    assert.doesNotMatch(priceOnly.answer, /012345678901234567|GB82WEST|buy\.stripe\.com/)
    const enrollment = await get('Quiero inscribirme al curso Mesobotox', [])
    assert.match(enrollment.answer, /012345678901234567/)
    assert.match(enrollment.answer, /GB82WEST12345698765432/)
    faq = '[FAQ]\nPregunta: Los cursos quedan grabados?\nRespuesta: Sí, el curso queda grabado y estará listo el lunes.'
    const combined = await get('¿Cuánto cuesta el curso Mesobotox, dónde pago y queda grabado?', [])
    assert.match(combined.answer, /Mesobotox.*\$595 MXN/)
    assert.match(combined.answer, /012345678901234567/)
    assert.match(combined.answer, /grabado y estará listo el lunes/)
    assert.deepEqual(new Set(combined.sources.map((source) => source.id)), new Set(['general', 'courses', 'faq']))
    faq = ''
    const foreignPrice = await get('¿Cuál es el precio del curso Mesobotox y cómo pago?', [{ role: 'user', content: 'Soy de España' }])
    assert.match(foreignPrice.answer, /\$595 MXN/)
    assert.match(foreignPrice.answer, /GB82WEST12345698765432/)
    assert.doesNotMatch(foreignPrice.answer, /012345678901234567/)
    courses = '[CURSO]\nNombre del curso: Mesobotox\nPrecio: Online: $595 MXN / Presencial: $895 MXN'
    const modalityPrices = await get('¿Cuál es el precio del curso Mesobotox y cómo pago?', [])
    assert.match(modalityPrices.answer, /Online: \$595 MXN/)
    assert.match(modalityPrices.answer, /Presencial: \$895 MXN/)
    courses = '[CURSO]\nNombre del curso: Mesobotox\nDescripción: Curso sin precio documentado.'
    const missingPrice = await get('¿Cuál es el precio del curso Mesobotox?', [])
    assert.match(missingPrice.answer, /confirmar el precio/)
    assert.doesNotMatch(missingPrice.answer, /Precio documentado/)
    const missingFollowUp = await get('¿cuánto cuesta y cómo puedo pagarlo?', courseHistory)
    assert.match(missingFollowUp.answer, /confirmar el precio.*Mesobotox/)
    assert.match(missingFollowUp.answer, /012345678901234567/)
    assert.doesNotMatch(missingFollowUp.answer, /Precio documentado/)
    courses = ''
    const product = await get('¿Cómo pago el producto?', [])
    assert.match(product.answer, /012345678901234567/)
    assert.doesNotMatch(product.answer, /buy\.stripe\.com|inscripción|plataforma online/)
    assert.match(product.answer, /GB82WEST12345698765432/)
    const foreignProduct = await get('¿Cómo pago el producto?', [
      { role: 'user', content: 'Soy de España' },
    ])
    assert.match(foreignProduct.answer, /GB82WEST12345698765432/)
    assert.doesNotMatch(foreignProduct.answer, /012345678901234567/)
    const presencial = await get('¿Cómo pago el curso presencial?', [])
    assert.doesNotMatch(presencial.answer, /buy\.stripe\.com/)
    assert.match(presencial.answer, /GB82WEST12345698765432/)
    content = '[DATOS_BANCARIOS_PUBLICOS]\nTitular: Por confirmar'
    const missing = await get('¿Cómo pago?', [])
    assert.match(missing.answer, /asesor puede confirmar los datos bancarios/)
    assert.doesNotMatch(missing.answer, /012345678901234567/)
    assert.match(missing.answer, /example895/)
    const missingForeign = await get('¿Cómo pago?', [
      { role: 'user', content: 'Soy de España' },
    ])
    assert.match(missingForeign.answer, /asesor puede confirmar los datos bancarios/)
    assert.doesNotMatch(missingForeign.answer, /012345678901234567|GB82WEST12345698765432/)
    assert.match(missingForeign.answer, /example595/)
  } finally {
    globalThis.fetch = originalFetch
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  }
})
