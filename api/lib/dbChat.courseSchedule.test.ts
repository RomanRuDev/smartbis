import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { buildDbDocumentsContextBlock, findAskedCourseSchedule, generateDbAgentAnswer } from './dbChat.js'
import { createSearchIndex } from './searchIndex.js'
import type { WorkspaceDocument } from './workspace.js'

const content = `[FECHAS_CURSOS]
En línea:
25 Noviembre 2099 - Lipoenzimas
Presencial:
Sin cursos presenciales por el momento.

[CURSO]
Nombre del curso: Lipoenzimas.
Descripción: Aplicación de enzimas lipolíticas.
Modalidades: Online, Presencial
Precio: Online: $595 MXN / Presencial: $1350 MXN
Horario: 1:00 pm a 5:00 pm (Hora local de Hermosillo, Sonora)

[CURSO]
Nombre del curso: Peptonas y Lipoenzimas.
Precio: $400 MXN
Horario: 9:00 am a 6:00 pm.

[CURSO]
Nombre del curso: Microrellenos.
Precio: $500 MXN`

const document: WorkspaceDocument = {
  id: 'courses', title: 'cursos.md', docType: 'cursos', section: 'cursos',
  isActive: true, updatedAt: '2026-01-01T00:00:00Z', content,
}

test('the requested course schedule is retrieved from its card without losing catalog classification', () => {
  const index = createSearchIndex({ tenantId: 'schedule', documents: [document] })
  const question = 'Cual es el horario del curso del lipoenzimas'
  const result = buildDbDocumentsContextBlock(index, question, false, new Date('2026-11-21T12:00:00Z'))
  assert.equal(result.askedSchedule?.schedule, '1:00 pm a 5:00 pm (Hora local de Hermosillo, Sonora)')
  assert.match(result.contextBlock, /\[HORARIO DEL CURSO PREGUNTADO\][\s\S]*1:00 pm a 5:00 pm/)
  assert.ok(result.matchedBlocks.some((block) => block.body.includes('Horario: 1:00 pm')))
  assert.equal(index.blocks.find((block) => block.fields.name === 'Lipoenzimas.')?.kind, 'catalog_item')
  assert.equal(findAskedCourseSchedule(index.blocks, 'horario de curso Microrellenos'), null)
  assert.equal(findAskedCourseSchedule(index.blocks, 'horario de producto Lipoenzimas'), null)
  assert.equal(findAskedCourseSchedule(index.blocks, 'horario de Lipoenzimas y Peptonas y Lipoenzimas'), null)
  assert.equal(buildDbDocumentsContextBlock(index, 'Hola aun hay cupo para el curso de Lipoenzimas?').askedSchedule?.schedule, '1:00 pm a 5:00 pm (Hora local de Hermosillo, Sonora)')
})

test('Fibroblast schedule stays available for abbreviated questions and contextual follow-ups', async () => {
  const keys = ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'SUPABASE_PUBLISHABLE_KEY', 'LLM_API_KEY', 'LLM_BASE_URL'] as const
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  process.env.SUPABASE_URL = 'https://supabase.test'
  process.env.SUPABASE_SECRET_KEY = 'test-secret'
  process.env.SUPABASE_PUBLISHABLE_KEY = 'test-anon'
  process.env.LLM_API_KEY = 'test-llm'
  process.env.LLM_BASE_URL = 'https://model.test'
  const originalFetch = globalThis.fetch
  const tenantId = `schedule-fibroblast-${randomUUID()}`
  const storePath = path.resolve(process.cwd(), 'clientsdata', '_meta_store', `pos_${tenantId}.json`)
  const courseName = 'Fibroblast técnica para verrugas y manchas con Plasma Pen'
  const courseContent = `[CURSO]
Nombre del curso: ${courseName}.

Descripción: Técnica avanzada de cauterización controlada.

Modalidades: Online, Presencial

Precio: Online: $595 MXN ($33 USD) / Presencial: $1350 MXN

Horario: 10:00 am a 2:00 pm (Hora local de Hermosillo, Sonora)

Incluye:
Online: Práctica demostrativa.`
  let activeContent = courseContent
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.hostname === 'supabase.test') return Response.json([{
      id: 'courses', tenant_id: tenantId, title: 'cursos.md', doc_type: 'markdown', is_active: true,
      updated_at: '2026-01-01', content_markdown: activeContent,
    }])
    assert.equal(url.hostname, 'model.test')
    const body = JSON.parse(String(init?.body))
    const judge = body.messages.some((item: { content: string }) => /juez|auto.curador/i.test(item.content))
    const answer = judge ? JSON.stringify({ category: 'correct', reason: 'Respaldado por la ficha.' })
      : /dicienbre/i.test(body.messages.at(-1)?.content || '') ? 'Sí, el curso es el 2 de diciembre, pero no podemos confirmar la hora porque no contamos con ella.'
      : `Curso ${courseName}\n\nTécnica avanzada. El costo online es $595 MXN.`
    return Response.json({ choices: [{ message: { content: answer }, finish_reason: 'stop' }] })
  }
  try {
    const index = createSearchIndex({ tenantId, documents: [{ ...document, content: courseContent }] })
    assert.equal(findAskedCourseSchedule(index.blocks, `horario de ${courseName}`)?.schedule, '10:00 am a 2:00 pm (Hora local de Hermosillo, Sonora)')
    const initial = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'Más información técnica de verrugas plasma pen online', history: [],
    }, { autocuratorEnabled: false })
    assert.match(initial.answer, /10:00 am a 2:00 pm/)
    assert.equal(initial.preserveFullAnswer, true)
    const history = [
      { role: 'user' as const, content: 'Más información técnica de verrugas plasma pen online' },
      { role: 'assistant' as const, content: `Curso ${courseName}\n\nTécnica avanzada. El costo online es $595 MXN.` },
    ]
    const followUp = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'Cual es el horario del curso', history,
    }, { autocuratorEnabled: false })
    assert.match(followUp.answer, /10:00 am a 2:00 pm/)
    assert.match(followUp.answer, /Fibroblast/)
    assert.equal(followUp.preserveFullAnswer, true)
    const timeFollowUp = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'Y la hora?', history,
    }, { autocuratorEnabled: false })
    assert.match(timeFollowUp.answer, /Fibroblast.*10:00 am a 2:00 pm/)
    const dateAndTime = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'Es el dos de dicienbre verdad?, y la hora?', history,
    }, { autocuratorEnabled: false })
    assert.match(dateAndTime.answer, /2 de diciembre/)
    assert.match(dateAndTime.answer, /Fibroblast.*10:00 am a 2:00 pm/)
    assert.doesNotMatch(dateAndTime.answer, /no podemos confirmar/)
    const availability = await generateDbAgentAnswer({
      tenantId, prompt: '', message: `Hola aun hay cupo para el curso de ${courseName}?`, history: [],
    }, { autocuratorEnabled: false })
    assert.match(availability.answer, /10:00 am a 2:00 pm/)
    const withCurator = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'Cual es el horario del curso', history,
    }, { autocuratorEnabled: true })
    assert.match(withCurator.answer, /10:00 am a 2:00 pm/)
    assert.equal(withCurator.autoEval.blocked, false)
    const afterClarification = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'Cual es el horario del curso',
      history: [...history, { role: 'user', content: 'gracias' }, { role: 'assistant', content: 'Con gusto.' }],
    }, { autocuratorEnabled: false })
    assert.match(afterClarification.answer, /10:00 am a 2:00 pm/)
    activeContent += '\n\n[CURSO]\nNombre del curso: Plasma Pen verrugas técnica avanzada\nHorario: 3:00 pm a 5:00 pm'
    const ambiguousPartial = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'Más información técnica de verrugas plasma pen online', history: [],
    }, { autocuratorEnabled: false })
    assert.doesNotMatch(ambiguousPartial.answer, /10:00 am a 2:00 pm|3:00 pm a 5:00 pm/)
    const ambiguous = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'Cual es el horario del curso', history: [
        { role: 'assistant', content: `Ofrecemos ${courseName} y Plasma Pen verrugas técnica avanzada.` },
      ],
    }, { autocuratorEnabled: false })
    assert.match(ambiguous.answer, /¿Te refieres a/)
    assert.doesNotMatch(ambiguous.answer, /10:00 am|3:00 pm/)
    const switched = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'Cual es el horario del curso',
      history: [...history, { role: 'user', content: 'información del curso Microblading' }],
    }, { autocuratorEnabled: false })
    assert.doesNotMatch(switched.answer, /10:00 am a 2:00 pm/)
    activeContent += '\n\n[CURSO]\nNombre del curso: Microblading\nDescripción: Curso sin horario.'
    const noSchedule = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'Cual es el horario del curso',
      history: [{ role: 'user', content: 'información del curso Microblading' }],
    }, { autocuratorEnabled: false })
    assert.doesNotMatch(noSchedule.answer, /10:00 am a 2:00 pm|3:00 pm a 5:00 pm/)
  } finally {
    globalThis.fetch = originalFetch
    for (const file of [storePath, `${storePath}.tmp`]) if (fs.existsSync(file)) fs.unlinkSync(file)
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  }
})

test('the repository schedule list resolves Lipoenzimas without using the combination course', () => {
  const localContent = fs.readFileSync(path.resolve(process.cwd(), 'content', 'cursos.md'), 'utf8')
  const index = createSearchIndex({ tenantId: 'repository-schedule', documents: [{ ...document, content: localContent }] })
  assert.equal(findAskedCourseSchedule(index.blocks, 'horario del curso de Lipoenzimas')?.schedule, '10:00 AM - 2:00 PM')
  const mesobotox = findAskedCourseSchedule(index.blocks, 'horario del curso de Mesobotox')
  assert.equal(mesobotox?.schedule, '10:00 AM - 2:00 PM')
  assert.equal(mesobotox?.source, mesobotox?.card)
})

test('general course information preserves the response and adds only its documented schedule', async () => {
  const keys = ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'SUPABASE_PUBLISHABLE_KEY', 'LLM_API_KEY', 'LLM_BASE_URL'] as const
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  process.env.SUPABASE_URL = 'https://supabase.test'
  process.env.SUPABASE_SECRET_KEY = 'test-secret'
  process.env.SUPABASE_PUBLISHABLE_KEY = 'test-anon'
  process.env.LLM_API_KEY = 'test-llm'
  process.env.LLM_BASE_URL = 'https://model.test'
  const tenantId = `info-schedule-${randomUUID()}`
  const storePath = path.resolve(process.cwd(), 'clientsdata', '_meta_store', `pos_${tenantId}.json`)
  const originalFetch = globalThis.fetch
  const responses = [
    'Lipoenzimas enseña aplicación de enzimas. El precio es $595 MXN.',
    JSON.stringify({ category: 'correct', reason: 'Respaldado por la ficha.' }),
    'Lipoenzimas enseña aplicación de enzimas. El precio es $595 MXN.',
    JSON.stringify({ category: 'correct', reason: 'Respaldado por la ficha.' }),
    '[NO_RESPONDER]',
    'Lipoenzimas enseña aplicación de enzimas. Horario: 1:00 pm a 5:00 pm (Hora local de Hermosillo, Sonora).',
    JSON.stringify({ category: 'correct', reason: 'Respaldado por la ficha.' }),
  ]
  let calls = 0
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    if (url.hostname === 'supabase.test') return Response.json([{
      id: document.id, tenant_id: tenantId, title: document.title, doc_type: 'markdown', is_active: true,
      updated_at: document.updatedAt, content_markdown: `${content.slice(content.indexOf('[CURSO]'))}\n\n[CURSO]\nNombre del curso: Mesobotox\nDescripción: Técnica de rejuvenecimiento.\nHorario: 10:00 am a 2:00 pm`,
    }])
    assert.equal(url.hostname, 'model.test')
    const answer = responses[calls++]
    assert.ok(answer)
    return Response.json({ choices: [{ message: { content: answer }, finish_reason: 'stop' }] })
  }
  try {
    const original = 'Lipoenzimas enseña aplicación de enzimas. El precio es $595 MXN.'
    const added = '\n\nEl horario del curso Lipoenzimas es 1:00 pm a 5:00 pm (Hora local de Hermosillo, Sonora)'
    const direct = await generateDbAgentAnswer({ tenantId, prompt: '', message: 'Más información del curso Lipoenzimas', history: [] })
    assert.equal(direct.answer, original + added)
    const fromAd = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'Mas informaicon del curso', history: [],
      referralContext: 'Anuncio: ID de anuncio 123 · anuncio Curso Lipoenzimas',
    })
    assert.equal(fromAd.answer, original + added)
    const fallback = await generateDbAgentAnswer({ tenantId, prompt: '', message: 'información del curso mesabotoz', history: [] })
    assert.match(fallback.answer, /Técnica de rejuvenecimiento/)
    assert.match(fallback.answer, /10:00 am a 2:00 pm/)
    const alreadyPresent = await generateDbAgentAnswer({ tenantId, prompt: '', message: 'información del curso Lipoenzimas', history: [] })
    assert.equal((alreadyPresent.answer.match(/1:00 pm a 5:00 pm/g) || []).length, 1)
    assert.equal(calls, responses.length)
    for (const result of [direct, fromAd, fallback, alreadyPresent]) assert.equal(result.autoEval.blocked, false)
  } finally {
    globalThis.fetch = originalFetch
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
    if (fs.existsSync(storePath)) fs.unlinkSync(storePath)
  }
})

test('a separate schedule list requires an exact and unambiguous course name', () => {
  const index = createSearchIndex({ tenantId: 'schedule-list', documents: [{ ...document, content: `[HORARIOS]
10:00 AM - 2:00 PM
- Lipoenzimas
9:00 AM - 6:00 PM
- Peptonas y Lipoenzimas

[CURSO]
Nombre del curso: Lipoenzimas.

[CURSO]
Nombre del curso: Peptonas y Lipoenzimas.` }] })
  assert.equal(findAskedCourseSchedule(index.blocks, 'horario del curso Lipoenzimas')?.schedule, '10:00 AM - 2:00 PM')
  assert.equal(findAskedCourseSchedule(index.blocks, 'horario del curso Peptonas y Lipoenzimas')?.schedule, '9:00 AM - 6:00 PM')
  const conflicting = createSearchIndex({ tenantId: 'ambiguous', documents: [{ ...document, content: `[HORARIOS]
10:00 AM - 2:00 PM
- Lipoenzimas
9:00 AM - 6:00 PM
- Lipoenzimas

[CURSO]
Nombre del curso: Lipoenzimas.` }] })
  assert.equal(findAskedCourseSchedule(conflicting.blocks, 'horario de Lipoenzimas'), null)
})

test('only a future date for the same course is offered as a modality alternative', () => {
  const now = new Date('2026-11-21T12:00:00Z')
  const context = (calendar: string, question: string) => {
    const index = createSearchIndex({ tenantId: 'alternatives', documents: [{ ...document, content: `[FECHAS_CURSOS]
${calendar}

[CURSO]
Nombre del curso: Lipoenzimas.
[CURSO]
Nombre del curso: Peptonas y Lipoenzimas.` }] })
    return buildDbDocumentsContextBlock(index, question, false, now)
  }
  const question = 'tienes curso de lipoenzimas presencial?'
  const available = context('En línea:\n25 Noviembre 2026 - Lipoenzimas\nPresencial:\nSin cursos presenciales por el momento.', question)
  assert.match(String(available.explicitUnavailableReply), /no hay cursos presenciales/)
  assert.match(String(available.explicitUnavailableReply), /Lipoenzimas sí está programado en línea para el 25 de noviembre de 2026/)
  const past = context('En línea:\n20 Noviembre 2026 - Lipoenzimas\nPresencial:\nSin cursos presenciales por el momento.', question)
  assert.doesNotMatch(String(past.explicitUnavailableReply), /sí está programado/)
  const different = context('En línea:\n25 Noviembre 2026 - Peptonas y Lipoenzimas\nPresencial:\nSin cursos presenciales por el momento.', question)
  assert.doesNotMatch(String(different.explicitUnavailableReply), /sí está programado/)
  const reverse = context('En línea:\nSin cursos en línea por el momento.\nPresencial:\n25 Noviembre 2026 - Lipoenzimas', 'tienes curso de lipoenzimas online?')
  assert.match(String(reverse.explicitUnavailableReply), /Lipoenzimas sí está programado presencial para el 25 de noviembre de 2026/)
  const both = context('En línea:\n25 Noviembre 2026 - Lipoenzimas\nPresencial:\n26 Noviembre 2026 - Lipoenzimas', question)
  assert.equal(both.explicitUnavailableReply, null)
})

test('course information and price include the schedule from the correct card', async () => {
  const keys = ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'SUPABASE_PUBLISHABLE_KEY', 'LLM_API_KEY', 'LLM_BASE_URL'] as const
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  process.env.SUPABASE_URL = 'https://supabase.test'
  process.env.SUPABASE_SECRET_KEY = 'test-secret'
  process.env.SUPABASE_PUBLISHABLE_KEY = 'test-anon'
  process.env.LLM_API_KEY = 'test-llm'
  process.env.LLM_BASE_URL = 'https://model.test'
  const tenantId = `general-schedule-${randomUUID()}`
  const storePath = path.resolve(process.cwd(), 'clientsdata', '_meta_store', `pos_${tenantId}.json`)
  const originalFetch = globalThis.fetch
  const requests: string[] = []
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.hostname === 'supabase.test') return Response.json([{
      id: 'courses', tenant_id: tenantId, title: 'cursos.md', doc_type: 'markdown', is_active: true,
      updated_at: document.updatedAt, content_markdown: content.replace('1:00 pm a 5:00 pm (Hora local de Hermosillo, Sonora)', '01:00pm a 5:00 pm'),
    }])
    assert.equal(url.hostname, 'model.test')
    const body = JSON.parse(String(init?.body))
    requests.push(body.messages.map((message: { content: string }) => message.content).join('\n'))
    const answers = [
      'El curso Lipoenzimas enseña aplicación de enzimas. El precio online es $595 MXN. ¿Te gustaría inscribirte?',
      JSON.stringify({ category: 'correct', reason: 'Información documentada.' }),
      'Microrellenos cuesta $500 MXN.',
      JSON.stringify({ category: 'correct', reason: 'Precio documentado.' }),
      'Lipoenzimas cuesta $595 MXN online.',
      JSON.stringify({ category: 'correct', reason: 'Precio documentado.' }),
      'Lipoenzimas enseña aplicación de enzimas.',
      JSON.stringify({ category: 'correct', reason: 'Información documentada.' }),
    ]
    const answer = answers[requests.length - 1]
    assert.ok(answer)
    return Response.json({ choices: [{ message: { content: answer }, finish_reason: 'stop' }] })
  }
  try {
    const info = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'Más información del curso Lipoenzimas', history: [],
    })
    assert.match(info.answer, /01:00pm a 5:00 pm/)
    assert.match(info.answer, /\$595 MXN/)
    assert.match(requests[0], /\[HORARIO DEL CURSO PREGUNTADO\]/)
    assert.match(requests[1], /01:00pm a 5:00 pm/)
    assert.equal(info.autoEval.blocked, false)
    const missing = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'información del curso Microrellenos', history: [],
    })
    assert.doesNotMatch(missing.answer, /horario|01:00pm/)
    const price = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'precio del curso Lipoenzimas online', history: [],
    })
    assert.match(price.answer, /horario.*01:00pm a 5:00 pm/)
    const ad = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'información del curso', history: [],
      referralContext: 'Anuncio: ID de anuncio 123 · anuncio Curso Lipoenzimas',
    })
    assert.match(ad.answer, /01:00pm a 5:00 pm/)
  } finally {
    globalThis.fetch = originalFetch
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
    if (fs.existsSync(storePath)) fs.unlinkSync(storePath)
  }
})

test('schedule-only responses use the documented time even when a modality has no dates', async () => {
  const keys = ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'SUPABASE_PUBLISHABLE_KEY', 'LLM_API_KEY', 'LLM_BASE_URL'] as const
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  process.env.SUPABASE_URL = 'https://supabase.test'
  process.env.SUPABASE_SECRET_KEY = 'test-secret'
  process.env.SUPABASE_PUBLISHABLE_KEY = 'test-anon'
  process.env.LLM_API_KEY = 'test-llm'
  process.env.LLM_BASE_URL = 'https://model.test'
  const tenantId = `schedule-${randomUUID()}`
  const storePath = path.resolve(process.cwd(), 'clientsdata', '_meta_store', `pos_${tenantId}.json`)
  const originalFetch = globalThis.fetch
  const requests: string[] = []
  let activeContent = content
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.hostname === 'supabase.test') {
      return Response.json([{ id: 'courses', tenant_id: tenantId, title: 'cursos.md', doc_type: 'markdown', is_active: true, updated_at: document.updatedAt, content_markdown: activeContent }])
    }
    assert.equal(url.hostname, 'model.test')
    const body = JSON.parse(String(init?.body))
    requests.push(body.messages.map((message: { content: string }) => message.content).join('\n'))
    const answers = [
      'El curso Lipoenzimas online cuesta $595 MXN.',
      JSON.stringify({ category: 'correct', reason: 'Horario y precio documentados.' }),
      'Por el momento no hay cursos presenciales. El precio presencial es $1350 MXN.',
      JSON.stringify({ category: 'correct', reason: 'Disponibilidad, precio y alternativa documentados.' }),
    ]
    const answer = answers[requests.length - 1]
    assert.ok(answer)
    return Response.json({ choices: [{ message: { content: answer }, finish_reason: 'stop' }] })
  }
  try {
    const result = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'Cual es el horario del curso del lipoenzimas', history: [],
    })
    assert.match(result.answer, /1:00 pm a 5:00 pm \(Hora local de Hermosillo, Sonora\)/)
    assert.doesNotMatch(result.answer, /\$1350|9:00 am/)
    assert.equal(result.autoEval.blocked, false)
    const availability = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'tienes curso de lipoenzimas presencial?', history: [],
    })
    assert.match(availability.answer, /no hay cursos presenciales/i)
    assert.match(availability.answer, /Lipoenzimas sí está programado en línea para el 25 de noviembre de 2099/)
    const presencial = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'horario del curso Lipoenzimas presencial', history: [],
    })
    assert.match(presencial.answer, /no hay cursos presenciales/i)
    assert.match(presencial.answer, /1:00 pm a 5:00 pm/)
    assert.match(presencial.answer, /en línea para el 25 de noviembre de 2099/)
    const mixed = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'horario y precio del curso Lipoenzimas online', history: [],
    })
    assert.match(mixed.answer, /1:00 pm a 5:00 pm/)
    assert.match(mixed.answer, /\$595/)
    assert.match(requests[0], /\[HORARIO DEL CURSO PREGUNTADO\]/)
    assert.match(requests[1], /\[HORARIO DEL CURSO PREGUNTADO\]/)
    assert.match(requests[1], /El horario del curso Lipoenzimas/)
    assert.equal(mixed.autoEval.blocked, false)
    activeContent = content.replace('1:00 pm a 5:00 pm', '2:00 pm a 6:00 pm')
    const updated = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'horario del curso de lipoenzimas', history: [
        { role: 'assistant', content: '¿Te interesa la modalidad online?' },
      ],
    })
    assert.match(updated.answer, /2:00 pm a 6:00 pm/)
    assert.doesNotMatch(updated.answer, /1:00 pm a 5:00 pm/)
    assert.equal(requests.length, 2)
    const mixedAvailability = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'cuál es el precio del curso Lipoenzimas presencial?', history: [],
    })
    assert.match(mixedAvailability.answer, /\$1350/)
    assert.match(mixedAvailability.answer, /Lipoenzimas sí está programado en línea para el 25 de noviembre de 2099/)
    assert.match(requests[2], /\[ALTERNATIVA DEL MISMO CURSO\]/)
    assert.match(requests[3], /\[ALTERNATIVA DEL MISMO CURSO\]/)
    assert.equal(mixedAvailability.autoEval.blocked, false)
  } finally {
    globalThis.fetch = originalFetch
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
    if (fs.existsSync(storePath)) fs.unlinkSync(storePath)
  }
})
