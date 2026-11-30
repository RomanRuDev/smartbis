import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { generateDbAgentAnswer, type DbConversationMessage } from './dbChat.js'

test('recording and missed-course questions use the active FAQ in course context', async () => {
  const keys = ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'SUPABASE_PUBLISHABLE_KEY', 'LLM_API_KEY', 'LLM_BASE_URL'] as const
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  process.env.SUPABASE_URL = 'https://supabase.test'
  process.env.SUPABASE_SECRET_KEY = 'test-secret'
  process.env.SUPABASE_PUBLISHABLE_KEY = 'test-anon'
  process.env.LLM_API_KEY = 'test-llm'
  process.env.LLM_BASE_URL = 'https://model.test'
  const tenantId = `recording-${randomUUID()}`
  const storePath = path.resolve(process.cwd(), 'clientsdata', '_meta_store', `pos_${tenantId}.json`)
  const originalFetch = globalThis.fetch
  const faq = `[FAQ]
Pregunta: Los cursos quedan grabados?
Respuesta: Sí, los cursos quedan grabados y suelen estar listos el lunes más próximo. Puedes pagar el curso online y acceder a las sesiones grabadas si te pierdes algunos días.

[FAQ]
Pregunta: La fecha del curso ya pasó o no está programada pero quiero inscribirme?
Respuesta: Tenemos cursos pre-grabados únicamente online para quienes no pueden asistir en la fecha del curso.`
  let faqActive = true
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    if (url.hostname === 'model.test') return Response.json({ choices: [{ message: { content: '[NO_RESPONDER]' }, finish_reason: 'stop' }] })
    assert.equal(url.hostname, 'supabase.test')
    return Response.json([
      { id: 'courses', tenant_id: tenantId, title: 'cursos.md', doc_type: 'markdown', is_active: true, updated_at: '2026-01-01', content_markdown: '[CURSO]\nNombre del curso: Fibroblast\nDescripción: Técnica de Plasma Pen.' },
      { id: 'faq', tenant_id: tenantId, title: 'faqs.md', doc_type: 'markdown', is_active: faqActive, updated_at: '2026-01-01', content_markdown: faq },
    ])
  }
  try {
    const history: DbConversationMessage[] = [
      { role: 'user', content: 'Información del curso Fibroblast' },
      { role: 'assistant', content: 'Fibroblast es una técnica de Plasma Pen.' },
    ]
    for (const message of ['¿Quedan grabadas las sesiones?', 'No puedo verlo todo, ¿qué pasa?', 'No puedo conectarme', '¿Y si me pierdo algunos días?', '¿No tiene sesión grabada?']) {
      const result = await generateDbAgentAnswer({ tenantId, prompt: '', message, history }, { autocuratorEnabled: false })
      assert.match(result.answer, /lunes más próximo/, message)
      assert.match(result.answer, /sesiones grabadas/, message)
      assert.deepEqual(result.sources.map((source) => source.id), ['faq'])
    }
    const past = await generateDbAgentAnswer({ tenantId, prompt: '', message: 'La fecha del curso ya pasó, ¿puedo inscribirme?', history }, { autocuratorEnabled: false })
    assert.match(past.answer, /pre-grabados únicamente online/)
    const prerecorded = await generateDbAgentAnswer({ tenantId, prompt: '', message: '¿Tienen cursos pregrabados?', history: [] }, { autocuratorEnabled: false })
    assert.match(prerecorded.answer, /pre-grabados únicamente online/)
    const withCurator = await generateDbAgentAnswer({ tenantId, prompt: '', message: '¿Quedan grabadas las sesiones?', history }, { autocuratorEnabled: true })
    assert.equal(withCurator.autoEval.blocked, false)
    assert.match(withCurator.answer, /lunes más próximo/)
    faqActive = false
    const missing = await generateDbAgentAnswer({ tenantId, prompt: '', message: '¿Quedan grabadas las sesiones?', history }, { autocuratorEnabled: false })
    assert.doesNotMatch(missing.answer, /lunes más próximo|sesiones grabadas/)
  } finally {
    globalThis.fetch = originalFetch
    for (const file of [storePath, `${storePath}.tmp`]) if (fs.existsSync(file)) fs.unlinkSync(file)
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  }
})
