import assert from 'node:assert/strict'
import test from 'node:test'
import { generateDbAgentAnswer, type DbConversationMessage } from './dbChat.js'

const salubel = '988d43bb-2d2c-4f07-a731-a0a02c9a3060'

test('Salubel course access questions work without FAQ and do not change unrelated tenants or topics', async () => {
  const keys = ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'SUPABASE_PUBLISHABLE_KEY', 'LLM_API_KEY', 'LLM_BASE_URL'] as const
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  process.env.SUPABASE_URL = 'https://supabase.test'
  process.env.SUPABASE_SECRET_KEY = 'test-secret'
  process.env.SUPABASE_PUBLISHABLE_KEY = 'test-anon'
  process.env.LLM_API_KEY = 'test-llm'
  process.env.LLM_BASE_URL = 'https://model.test'
  const originalFetch = globalThis.fetch
  const modelRequests: string[] = []
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.hostname === 'model.test') {
      const body = JSON.parse(String(init?.body))
      modelRequests.push(body.messages.map((item: { content: string }) => item.content).join('\n'))
      return Response.json({ choices: [{ message: { content: '[NO_RESPONDER]' }, finish_reason: 'stop' }] })
    }
    assert.equal(url.hostname, 'supabase.test')
    return Response.json([
      { id: 'courses', tenant_id: salubel, title: 'cursos.md', doc_type: 'markdown', is_active: true, updated_at: '2026-01-01', content_markdown: '[CURSO]\nNombre del curso: Fibroblast\nDescripción: Técnica de Plasma Pen.' },
      { id: 'products', tenant_id: salubel, title: 'productos.md', doc_type: 'markdown', is_active: true, updated_at: '2026-01-01', content_markdown: '[PRODUCTO]\nNombre del producto: Regenerant\nPrecio: $395 MXN' },
    ])
  }
  const ask = (message: string, history: DbConversationMessage[] = [], tenantId = salubel) =>
    generateDbAgentAnswer({ tenantId, prompt: '', message, history }, { autocuratorEnabled: false })
  try {
    for (const message of [
      'si me funciona el curso si no tengo conocimiento de nada?',
      '¿Necesito experiencia previa para tomar el curso?',
      '¿Puedo inscribirme al curso si soy principiante?',
      '¿El curso es para alguien que no sabe nada y no tiene conocimientos?',
      '¿Puedo tomar el curso desde cero?',
      '¿Puedo tomar el curso sin conocimiento de tratamientos?',
    ]) {
      const result = await ask(message)
      assert.match(result.answer, /sin conocimientos|no tengas conocimientos/, message)
      assert.match(result.answer, /experiencia previa/, message)
      assert.equal(result.autoEval.blocked, false)
    }
    const history: DbConversationMessage[] = [
      { role: 'user', content: 'Información del curso Fibroblast' },
      { role: 'assistant', content: 'Es una técnica de Plasma Pen.' },
      { role: 'user', content: 'gracias' },
    ]
    assert.match((await ask('¿Y si no tengo experiencia?', history)).answer, /principiantes/)
    assert.match((await ask('¿Necesito experiencia previa?', history)).answer, /principiantes/)
    assert.match((await ask('¿Puedo tomarlo si no sé nada?', history)).answer, /principiantes/)
    const mixed = await ask('¿Cuál es el precio del curso Fibroblast y puedo tomarlo sin experiencia?')
    assert.match(mixed.answer, /confirmar el precio/)
    assert.match(mixed.answer, /sin experiencia|experiencia previa/)
    const switched = await ask('¿Y si no tengo experiencia?', [
      ...history, { role: 'user', content: 'Información del producto Regenerant' },
    ])
    assert.doesNotMatch(switched.answer, /cursos aunque no tengas/)
    const count = modelRequests.length
    const product = await ask('¿Puedo usar el producto Regenerant si no tengo experiencia?', history)
    assert.doesNotMatch(product.answer, /cursos aunque no tengas/)
    assert.ok(modelRequests.length > count)
    const otherTenant = await ask('¿Necesito experiencia previa para tomar el curso?', [], 'another-business')
    assert.doesNotMatch(otherTenant.answer, /cursos aunque no tengas/)
    const treatment = await ask('¿Puedo aplicar tratamientos sin estudios?', history)
    assert.doesNotMatch(treatment.answer, /cursos aunque no tengas/)
  } finally {
    globalThis.fetch = originalFetch
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  }
})
