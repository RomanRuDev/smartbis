import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { findExplicitCourseSyllabus, generateDbAgentAnswer, splitMessengerText } from './dbChat.js'
import { createSearchIndex } from './searchIndex.js'
import type { WorkspaceDocument } from './workspace.js'

const syllabus = `[Temario]
Temario FIBROBLAST
Introducción
Antecedentes
¿Qué es el plasma?
Plasma Pen
Indicaciones
Usos del Plasma Pen
Ventajas del Plasma Pen
Piel
Estructura de la piel
Epidermis
Tipos de piel
Envejecimiento cutáneo
Factores que aceleran el envejecimiento
Tipos de envejecimiento
Clasificación del envejecimiento
Fototipos
Alteraciones de la piel
Verrugas
Tipos de verrugas
Alteraciones de la piel
Tatuajes
Lesiones de la piel
Historia clínica
Consentimiento informado
No candidatos
Procedimiento
Tratamiento previo
Lifting de párpado
Arrugas
Lifting de abdomen y eliminación de estrías
Eliminación de verrugas
Eliminación de tatuajes
Eliminación de manchas
Cuidados Post Procedimiento`

const doc: WorkspaceDocument = {
  id: 'courses', title: 'cursos.md', docType: 'cursos', section: 'cursos',
  isActive: true, updatedAt: '2026-01-01T00:00:00Z',
  content: `${syllabus}\n\nSOFT PLASMA\n[Temario]\nTEMARIO SOFT PLASMA\nProcedimiento con fibroblast\nOtros temas`,
}

const taggedContent = `[TEMARIOS]
[Temario]
[Curso] Fibroblast técnica para verrugas y manchas con Plasma Pen
[TEMARIO_DEL_CURSO]
Introducción
Plasma Pen
Eliminación de verrugas
Cuidados Post Procedimiento

[Temario]
[CURSO] PDRN SALMÓN
PDRN
Mecanismo de acción
Evidencia clínica

[Temario]
[Curso] BÓTOX INF Y SUP
[TEMARIO_DEL_CURSO]
Toxina Botulínica
Anatomía
Conclusiones

[Temario]
[CURSO] HIDROFACIAL
[TEMARIO_DEL_CURSO]
TEMARIO TÉCNICO EN HIDRO-FACIAL
Introducción
Conclusiones

[CURSO]
Nombre del curso: Fibroblast técnica para verrugas y manchas con Plasma Pen.
Descripción: Técnica de cauterización controlada.

[CURSO]
Nombre del curso: PDRN SALMÓN
Descripción: Curso de PDRN.

[CURSO]
Nombre del curso: Otro curso
Precio: $500 MXN`

test('new tagged syllabuses keep each course and its topics separate', () => {
  const index = createSearchIndex({ tenantId: 'tagged', documents: [{ ...doc, content: taggedContent }] })
  const first = findExplicitCourseSyllabus(index, 'temario del curso de técnica de verrugas y manchas con Plasma Pen')
  assert.equal(first?.name, 'Fibroblast técnica para verrugas y manchas con Plasma Pen')
  assert.equal(first?.topics, 'Introducción\nPlasma Pen\nEliminación de verrugas\nCuidados Post Procedimiento')
  assert.equal(findExplicitCourseSyllabus(index, 'temario de pdrn salmón')?.topics, 'PDRN\nMecanismo de acción\nEvidencia clínica')
  assert.equal(findExplicitCourseSyllabus(index, 'temario de bótox inf y sup')?.topics, 'Toxina Botulínica\nAnatomía\nConclusiones')
  assert.equal(findExplicitCourseSyllabus(index, 'temario del curso hidrofacial')?.topics, 'TEMARIO TÉCNICO EN HIDRO-FACIAL\nIntroducción\nConclusiones')
  assert.equal(findExplicitCourseSyllabus(index, 'cuáles son los temas que ven en el curso de Fibroblast técnica para verrugas y manchas con Plasma Pen')?.name, 'Fibroblast técnica para verrugas y manchas con Plasma Pen')
  const duplicate = createSearchIndex({ tenantId: 'ambiguous', documents: [{
    ...doc, content: `${taggedContent}\n[Temario]\n[Curso] Plasma Pen avanzado\n[TEMARIO_DEL_CURSO]\nOtro tema`,
  }] })
  assert.equal(findExplicitCourseSyllabus(duplicate, 'temario de plasma pen'), null)
})

test('long Messenger messages are split without losing or altering any topics', () => {
  const text = `Temario HIDROFACIAL:\n\n${Array.from({ length: 150 }, (_, i) => `Tema ${i + 1}: ${'contenido documentado '.repeat(4)}🧴`).join('\n')}`
  const chunks = splitMessengerText(text)
  assert.ok(chunks.length > 1)
  assert.equal(chunks.join(''), text)
  assert.ok(chunks.every((chunk) => chunk.length <= 1900 && !/[\uD800-\uDBFF]$/.test(chunk)))
})

test('selects only the uniquely named syllabus, including misspellings', () => {
  const index = createSearchIndex({ tenantId: 'syllabus', documents: [doc] })
  for (const question of ['Temario de fibroblast', '¿Cuál es el temario de fibroplast?', 'Temario del curso de fibroblast']) {
    const result = findExplicitCourseSyllabus(index, question)
    assert.equal(result?.name, 'FIBROBLAST')
    assert.equal(result?.topics, syllabus.split('\n').slice(2).join('\n'))
  }
  assert.equal(findExplicitCourseSyllabus(index, 'temario de eliminación de verrugas con fibroblast'), null)
  assert.equal(findExplicitCourseSyllabus(index, '¿Qué precio tiene fibroblast?'), null)
  assert.equal(findExplicitCourseSyllabus(index, 'temario de otro curso'), null)
  const duplicate = createSearchIndex({ tenantId: 'duplicate', documents: [doc, { ...doc, id: 'other' }] })
  assert.equal(findExplicitCourseSyllabus(duplicate, 'temario de fibroblast'), null)
})

test('the repository temario is explicitly linked to the Fibroblast course', () => {
  const content = fs.readFileSync(path.resolve(process.cwd(), 'content', 'cursos.md'), 'utf8')
  const index = createSearchIndex({ tenantId: 'repository-syllabus', documents: [{ ...doc, content }] })
  const result = findExplicitCourseSyllabus(index, 'temas del curso de eliminación de verrugas y manchas con Fibroblast')
  assert.equal(result?.name, 'Eliminación de verrugas y manchas con Fibroblast')
  assert.match(result?.topics || '', /Plasma Pen/)
  assert.match(result?.topics || '', /Eliminación de manchas/)

  const legacyContent = content.replace(
    /\[Temario\]\r?\n\[Curso\] Eliminación de verrugas y manchas con Fibroblast\r?\n\[TEMARIO_DEL_CURSO\]\r?\nTemario FIBROBLAST/,
    'FIBROBLAST\n[Temario]\nTemario FIBROBLAST',
  )
  const legacyIndex = createSearchIndex({ tenantId: 'legacy-syllabus', documents: [{ ...doc, content: legacyContent }] })
  const legacy = findExplicitCourseSyllabus(legacyIndex, 'temas del curso de eliminación de verrugas y manchas con Fibroblast')
  assert.equal(legacy?.name, 'FIBROBLAST')
  assert.match(legacy?.topics || '', /Eliminación de manchas/)
})

test('returns the complete documented syllabus without model or autocurator alterations', async () => {
  const keys = ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'SUPABASE_PUBLISHABLE_KEY', 'LLM_API_KEY', 'LLM_BASE_URL'] as const
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  process.env.SUPABASE_URL = 'https://supabase.test'
  process.env.SUPABASE_SECRET_KEY = 'test-secret'
  process.env.SUPABASE_PUBLISHABLE_KEY = 'test-anon'
  process.env.LLM_API_KEY = 'test-llm'
  process.env.LLM_BASE_URL = 'https://model.test'
  const originalFetch = globalThis.fetch
  const tenantId = `syllabus-${randomUUID()}`
  const storePath = path.resolve(process.cwd(), 'clientsdata', '_meta_store', `pos_${tenantId}.json`)
  let activeContent = doc.content
  globalThis.fetch = async (input) => {
    if (new URL(String(input)).hostname === 'model.test') {
      return Response.json({ choices: [{ message: { content: '[NO_RESPONDER]' }, finish_reason: 'stop' }] })
    }
    assert.equal(new URL(String(input)).hostname, 'supabase.test')
    return Response.json([{ id: doc.id, tenant_id: tenantId, title: doc.title, doc_type: 'markdown', is_active: true, updated_at: doc.updatedAt, content_markdown: activeContent }])
  }
  try {
    for (const autocuratorEnabled of [false, true]) {
      const result = await generateDbAgentAnswer({
        tenantId, prompt: '', message: '¿Cuál es el temario de fibroplast?', history: [],
      }, { autocuratorEnabled })
      assert.equal(result.answer, `Temario FIBROBLAST:\n\n${syllabus.split('\n').slice(2).join('\n')}`)
      assert.deepEqual(result.sources.map((source) => source.id), ['courses'])
      assert.equal(result.autoEval.blocked, false)
      assert.ok(result.answer.length < 1900)
    }
    activeContent = taggedContent
    const result = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'temario del curso de técnica de verrugas y manchas con Plasma Pen', history: [],
    })
    assert.equal(result.answer, 'Temario Fibroblast técnica para verrugas y manchas con Plasma Pen:\n\nIntroducción\nPlasma Pen\nEliminación de verrugas\nCuidados Post Procedimiento')
    assert.equal(result.preserveFullAnswer, true)
    assert.equal(result.autoEval.blocked, false)
    assert.deepEqual(result.sources.map((source) => source.id), ['courses'])
    const history = [
      { role: 'user' as const, content: 'Mas informacion técnica para verrugas y manchas con Plasma Pen online' },
      { role: 'assistant' as const, content: '**Fibroblast técnica para verrugas y manchas con Plasma Pen – modalidad online**\nDescripción: Técnica avanzada. Precio: $595 MXN.' },
    ]
    for (const question of ['mas info', '¿más información?', 'que temario tiene?', '¿Qué temario tiene ese curso?', '¿Y el temario?', 'temario de ese curso', 'que temas brinda?', '¿Qué temas incluye?', '¿qué temas ofrece el curso?', '¿Cuáles son los temas que ven en el curso?', '¿Qué clases ven en el curso?']) {
      for (const autocuratorEnabled of [false, true]) {
        const followUp = await generateDbAgentAnswer({ tenantId, prompt: '', message: question, history }, { autocuratorEnabled })
        assert.equal(followUp.answer, result.answer)
        assert.equal(followUp.preserveFullAnswer, true)
        assert.equal(followUp.autoEval.blocked, false)
        assert.deepEqual(followUp.sources.map((source) => source.id), ['courses'])
      }
    }
    const interruptedHistory = [
      { role: 'user' as const, content: 'mas informacion tecnica de verrugas plasma pen onlie' },
      { role: 'assistant' as const, content: 'Fibroblast técnica para verrugas y manchas con Plasma Pen – modalidad online. Descripción: Técnica avanzada.' },
      { role: 'user' as const, content: 'que temas brinda?' },
      { role: 'assistant' as const, content: '¿De qué curso te gustaría conocer los temas o la descripción?' },
    ]
    const interrupted = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'que temario tiene?', history: interruptedHistory,
    }, { autocuratorEnabled: false })
    assert.equal(interrupted.answer, result.answer)
    const afterBlockedResponse = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'que temario tiene?', history: interruptedHistory.slice(0, 3),
    }, { autocuratorEnabled: false })
    assert.equal(afterBlockedResponse.answer, result.answer)
    const noContext = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'que temas brinda?', history: [],
    }, { autocuratorEnabled: false })
    assert.match(noContext.answer, /¿De qué curso/)
    const greetingsOnly = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'que temas brinda?', history: [
        { role: 'user', content: 'Hola' }, { role: 'assistant', content: 'Buenas tardes' },
      ],
    }, { autocuratorEnabled: false })
    assert.match(greetingsOnly.answer, /¿De qué curso/)
    const noSyllabus = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'que temas brinda?', history: [
        { role: 'user', content: 'información del curso Otro curso' },
        { role: 'assistant', content: 'El curso Otro curso cuesta $500 MXN.' },
      ],
    }, { autocuratorEnabled: false })
    assert.doesNotMatch(noSyllabus.answer, /¿De qué curso|Eliminación de verrugas|\[NO_RESPONDER\]/)
    const longHistory = [...interruptedHistory, ...Array.from({ length: 24 }, () => ({ role: 'user' as const, content: 'gracias' }))]
    const longFollowUp = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'que temas brinda?', history: longHistory.slice(-20), topicHistory: longHistory,
    }, { autocuratorEnabled: false })
    assert.equal(longFollowUp.answer, result.answer)
    const afterPayment = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'que temas brinda?', history: [
        ...interruptedHistory, { role: 'user', content: '¿Cómo pago?' },
        { role: 'assistant', content: 'Estos son los métodos de pago.' },
      ],
    }, { autocuratorEnabled: false })
    assert.equal(afterPayment.answer, result.answer)
    const changed = await generateDbAgentAnswer({
      tenantId, prompt: '', message: '¿qué temas brinda?', history: [
        ...interruptedHistory, { role: 'user', content: 'información del curso Microblading' },
      ],
    }, { autocuratorEnabled: false })
    assert.doesNotMatch(changed.answer, /Eliminación de verrugas/)
    const changedProduct = await generateDbAgentAnswer({
      tenantId, prompt: '', message: '¿qué temas brinda?', history: [
        ...interruptedHistory, { role: 'user', content: 'información del producto Regenerant' },
      ],
    }, { autocuratorEnabled: false })
    assert.doesNotMatch(changedProduct.answer, /Eliminación de verrugas/)
    for (const changedTopic of ['información del producto Regenerant', 'información del curso Microblading']) {
      const afterNewTopic = await generateDbAgentAnswer({
        tenantId, prompt: '', message: 'que temario tiene?', history: [
          ...history, { role: 'user', content: changedTopic },
        ],
      }, { autocuratorEnabled: false })
      assert.doesNotMatch(afterNewTopic.answer, /Eliminación de verrugas|Técnica de cauterización controlada/)
    }
    const changedCourse = await generateDbAgentAnswer({
      tenantId, prompt: '', message: '¿qué temas brinda?', history: [
        ...interruptedHistory, { role: 'user', content: 'información del curso PDRN SALMÓN' },
      ],
    }, { autocuratorEnabled: false })
    assert.match(changedCourse.answer, /Mecanismo de acción/)
    assert.doesNotMatch(changedCourse.answer, /Eliminación de verrugas/)
    const ambiguousHistory = [
      { role: 'assistant' as const, content: 'Tenemos Fibroblast técnica para verrugas y manchas con Plasma Pen y PDRN SALMÓN.' },
    ]
    const ambiguousFollowUp = await generateDbAgentAnswer({ tenantId, prompt: '', message: 'que temario tiene?', history: ambiguousHistory })
    assert.match(ambiguousFollowUp.answer, /varios temarios.*PDRN SALMÓN/)
    assert.doesNotMatch(ambiguousFollowUp.answer, /Eliminación de verrugas|Mecanismo de acción/)
    activeContent += '\n[Temario]\n[Curso] Plasma Pen avanzado\n[TEMARIO_DEL_CURSO]\nOtro tema'
    const ambiguous = await generateDbAgentAnswer({ tenantId, prompt: '', message: 'temario de plasma pen', history: [] })
    assert.match(ambiguous.answer, /varios temarios.*Plasma Pen avanzado/)
    assert.doesNotMatch(ambiguous.answer, /Otro tema|Eliminación de verrugas/)
    activeContent = `[TEMARIOS]\n[Temario]\n[CURSO] HIDROFACIAL\n[TEMARIO_DEL_CURSO]\n${Array.from({ length: 150 }, (_, i) => `Tema ${i + 1}: contenido documentado para el curso`).join('\n')}`
    const long = await generateDbAgentAnswer({ tenantId, prompt: '', message: 'temario de hidrofacial', history: [] })
    assert.ok(long.answer.length > 1900)
    assert.equal(long.preserveFullAnswer, true)
    assert.match(long.answer, /Tema 150:/)
    assert.equal(splitMessengerText(long.answer).join(''), long.answer)
  } finally {
    globalThis.fetch = originalFetch
    for (const file of [storePath, `${storePath}.tmp`]) if (fs.existsSync(file)) fs.unlinkSync(file)
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  }
})
