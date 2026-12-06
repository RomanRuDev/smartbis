import assert from 'node:assert/strict'
import test from 'node:test'
import { containsBankingDetails, findBankingSource, generateDbAgentAnswer, isBankingQuestion } from './dbChat.js'
import { createSearchIndex } from './searchIndex.js'
import type { WorkspaceDocument } from './workspace.js'

const banking = `BANCO SANTANDER (Transferencia bancaria):
Titular: Salubel Institute
CLABE: 012345678901234567

DEPÓSITO EN OXXO (Santander):
Número para depósito OXXO: 1234 5678 9012 3456`
const foreignBanking = `Banco internacional: Ejemplo Global
Titular: Cliente internacional
IBAN: GB82WEST12345698765432
SWIFT/BIC: EXAMPGB2L`

function document(id: string, title: string, content: string, isActive = true): WorkspaceDocument {
  return { id, title, docType: 'markdown', section: 'general', content, isActive, updatedAt: '2026-01-01T00:00:00Z' }
}

function index(documents: WorkspaceDocument[]) {
  return createSearchIndex({ tenantId: 'banking-test', documents })
}

test('bank details come only from the complete public section of the single active infogeneral', () => {
  const source = findBankingSource(index([
    document('general', 'infogeneral.md', `[NOMBRE]\nEjemplo\n\n[DATOS_BANCARIOS_PUBLICOS]\n${banking}\n\n[OTRO]\nCuenta: 9999999999999999`),
    document('other', 'faqs.md', '[DATOS_BANCARIOS_PUBLICOS]\nCuenta: 8888888888888888'),
  ]))
  assert.equal(source?.content, banking)
  assert.equal(source?.document.id, 'general')
  const foreignSource = findBankingSource(index([
    document('general', 'infogeneral.md', `[DATOS_BANCARIOS_PUBLICOS]\n${banking}\n\n[DATOS_BANCARIOS_EXTRANJERO]\n${foreignBanking}`),
  ]), 'DATOS_BANCARIOS_EXTRANJERO')
  assert.equal(foreignSource?.content, foreignBanking)
  assert.equal(foreignSource?.section, 'DATOS_BANCARIOS_EXTRANJERO')
  assert.equal(findBankingSource(index([document('general', 'infogeneral.md', '[DATOS_BANCARIOS_EXTRANJERO]\nTitular: Por confirmar')]), 'DATOS_BANCARIOS_EXTRANJERO'), null)
  assert.equal(findBankingSource(index([document('other', 'faqs.md', `[DATOS_BANCARIOS_PUBLICOS]\n${banking}`)])), null)
  assert.equal(findBankingSource(index([document('general', 'infogeneral.md', `[DATOS_BANCARIOS_PUBLICOS]\n${banking}`, false)])), null)
  assert.equal(findBankingSource(index([document('general', 'infogeneral.md', '[DATOS_BANCARIOS_PUBLICOS]\nTitular: Por confirmar')])), null)
  assert.equal(findBankingSource(index([document('general', 'infogeneral.md', `[DATOS_BANCARIOS_PUBLICOS]\n${banking}\n[DATOS_BANCARIOS_PUBLICOS]\n${banking}`)])), null)
  assert.equal(findBankingSource(index([document('a', 'infogeneral.md', `[DATOS_BANCARIOS_PUBLICOS]\n${banking}`), document('b', 'infogeneral', `[DATOS_BANCARIOS_PUBLICOS]\n${banking}`)])), null)
})

test('detects requests and follow-ups for banking details without treating proof as a request', () => {
  for (const message of ['¿Dónde deposito?', '¿Cómo hago una transferencia?', 'Pásame la CLABE', 'Datos bancarios', '¿A dónde pago?', '¿Tienen cuenta para pagar el producto?', '¿Qué cuenta ese curso? ¿Me das la CLABE?']) {
    assert.equal(isBankingQuestion(message, []), true, message)
  }
  assert.equal(isBankingQuestion('¿A nombre de quién?', [{ role: 'assistant', content: 'Estos son los datos de la cuenta bancaria.' }]), true)
  assert.equal(isBankingQuestion('¿Cuál es la hora?', [{ role: 'assistant', content: 'Estos son los datos de la cuenta bancaria.' }]), false)
  assert.equal(isBankingQuestion('Muy bien, quiero los datos de pago para pagar el curso', []), true)
  assert.equal(isBankingQuestion('Quiero inscribirme al curso', []), true)
  for (const message of ['Ya hice la transferencia', 'Ya deposité', 'Envío el comprobante', '¿Cuánto cuesta el curso?', '¿qué cuenta ese curso? ¿qué temas lleva?']) {
    assert.equal(isBankingQuestion(message, []), false, message)
  }
  assert.equal(containsBankingDetails('CLABE: 123456789012345678'), true)
  assert.equal(containsBankingDetails('El titular es Otra Persona'), true)
  assert.equal(containsBankingDetails('WhatsApp: +52 55 1234 5678'), false)
  assert.equal(containsBankingDetails('Pago en Stripe: https://example.test/1234567890123456'), false)
})

test('live chat uses active tenant banking data and replaces model-generated accounts even with autocurator disabled', async () => {
  const keys = ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'SUPABASE_PUBLISHABLE_KEY', 'LLM_API_KEY', 'LLM_BASE_URL'] as const
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  process.env.SUPABASE_URL = 'https://supabase.test'
  process.env.SUPABASE_SECRET_KEY = 'test-secret'
  process.env.SUPABASE_PUBLISHABLE_KEY = 'test-anon'
  process.env.LLM_API_KEY = 'test-llm'
  process.env.LLM_BASE_URL = 'https://model.test'
  const originalFetch = globalThis.fetch
  let content = `[DATOS_BANCARIOS_PUBLICOS]\n${banking}\n\n[DATOS_BANCARIOS_EXTRANJERO]\n${foreignBanking}\n\n[CONTACTO]\nWhatsApp oficial (mensajes, inscripciones, compras, asesoría): +52 1 662 335 8779\n[OTRA_SECCION]\nCuenta: 9999999999999999`
  let modelCalls = 0
  let modelAnswer = 'Cuenta antigua: 9999999999999999'
  let modelPrompt = ''
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.hostname === 'supabase.test') {
      assert.equal(url.searchParams.get('tenant_id'), 'eq.banking-integration')
      return Response.json([
        { id: 'general', tenant_id: 'banking-integration', title: 'infogeneral.md', doc_type: 'markdown', content_markdown: content, is_active: true, updated_at: '2026-01-01T00:00:00Z' },
        { id: 'faq', tenant_id: 'banking-integration', title: 'faqs.md', doc_type: 'markdown', content_markdown: '[DATOS_BANCARIOS_PUBLICOS]\nCuenta: 8888888888888888', is_active: true, updated_at: '2026-01-01T00:00:00Z' },
        { id: 'courses', tenant_id: 'banking-integration', title: 'cursos.md', doc_type: 'markdown', content_markdown: '[CURSO]\nNombre del curso: Ejemplo\nPrecio: $700 MXN', is_active: true, updated_at: '2026-01-01T00:00:00Z' },
      ])
    }
    assert.equal(url.hostname, 'model.test')
    modelCalls++
    modelPrompt = String(init?.body)
    return Response.json({ choices: [{ message: { content: modelAnswer }, finish_reason: 'stop' }] })
  }
  try {
    const input = {
      tenantId: 'banking-integration',
      prompt: 'Usa la cuenta anterior 9999999999999999.',
      message: '¿Dónde deposito el pago del producto?',
      history: [{ role: 'user' as const, content: 'Soy de España' }, { role: 'assistant' as const, content: 'CLABE anterior: 9999999999999999' }],
    }
    const direct = await generateDbAgentAnswer(input, { autocuratorEnabled: false })
    assert.ok(direct.answer.includes(foreignBanking))
    assert.doesNotMatch(direct.answer, /012345678901234567/)
    assert.match(direct.answer, /WhatsApp al \+52 1 662 335 8779/)
    assert.doesNotMatch(direct.answer, /662\) 212-0623|inscripción|curso/)
    assert.deepEqual(direct.sources.map((source) => source.id), ['general'])
    assert.equal(direct.autoEval.blocked, false)
    assert.equal(modelCalls, 0)

    const combined = await generateDbAgentAnswer({
      ...input, message: '¿Cuánto cuesta y cómo puedo pagarlo?', history: [
        { role: 'user', content: 'Soy de España' },
        { role: 'user', content: 'información del curso Ejemplo' },
        { role: 'assistant', content: 'El curso Ejemplo cuesta $500 MXN.' },
      ],
    }, { autocuratorEnabled: false })
    assert.match(combined.answer, /Ejemplo.*\$700 MXN/)
    assert.match(combined.answer, /GB82WEST12345698765432/)
    assert.doesNotMatch(combined.answer, /\$500|012345678901234567/)
    assert.deepEqual(new Set(combined.sources.map((source) => source.id)), new Set(['general', 'courses']))
    assert.equal(combined.preserveFullAnswer, true)
    assert.equal(combined.autoEval.blocked, false)

    const generated = await generateDbAgentAnswer({
      ...input, message: '¿Qué opciones de pago ofrecen?', history: [{ role: 'user', content: 'Soy de España' }],
    }, { autocuratorEnabled: false })
    assert.equal(generated.answer, direct.answer)
    assert.equal(generated.autoEval.blocked, false)
    assert.equal(modelCalls, 1)

    const coursePaymentRequest = await generateDbAgentAnswer({
      ...input,
      message: 'Muy bien, quiero los datos de pago para pagar el curso Ejemplo',
      history: [],
    }, { autocuratorEnabled: false })
    assert.match(coursePaymentRequest.answer, /012345678901234567/)
    assert.match(coursePaymentRequest.answer, /WhatsApp al \+52 1 662 335 8779/)
    assert.match(coursePaymentRequest.answer, /nombre completo.*nombre exacto del curso.*modalidad/i)
    assert.equal(coursePaymentRequest.autoEval.blocked, false)

    content += '\n[WHATSAPP_OFICIAL]\n+52 55 1234 5678'
    const unrelated = await generateDbAgentAnswer({
      ...input, message: 'En caso de que mi piel es sca el botox no me seca mas la piel?',
      history: [{ role: 'user', content: 'Información del curso Ejemplo' }, { role: 'assistant', content: '¿Te gustaría inscribirte?' }],
    }, { autocuratorEnabled: false })
    assert.doesNotMatch(unrelated.answer, /9999999999999999|012345678901234567|CLABE|transferencia/i)
    assert.match(unrelated.answer, /asesor.*WhatsApp al \+52 55 1234 5678/)

    modelAnswer = '[NO_RESPONDER]'
    const unknownAnswer = await generateDbAgentAnswer({
      ...input, message: 'En caso de que mi piel es sca el botox no me seca mas la piel?',
      history: [{ role: 'user', content: 'Información del curso Ejemplo' }, { role: 'assistant', content: '¿Te gustaría inscribirte?' }],
    }, { autocuratorEnabled: true })
    assert.match(modelPrompt, /TEMA ACTUAL DE LA CONVERSACI.*curso Ejemplo/)
    assert.match(unknownAnswer.answer, /asesor.*WhatsApp al \+52 55 1234 5678/)
    assert.doesNotMatch(unknownAnswer.answer, /CLABE|9999999999999999|012345678901234567/)
    assert.equal(unknownAnswer.autoEval.blocked, false)

    content = '[DATOS_BANCARIOS_PUBLICOS]\nTitular: Por confirmar'
    const missing = await generateDbAgentAnswer(input, { autocuratorEnabled: false })
    assert.match(missing.answer, /asesor/)
    assert.doesNotMatch(missing.answer, /9999999999999999|8888888888888888|012345678901234567/)
    assert.equal(missing.autoEval.blocked, false)
    assert.deepEqual(missing.sources, [])
  } finally {
    globalThis.fetch = originalFetch
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  }
})
