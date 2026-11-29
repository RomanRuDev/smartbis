import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { generateDbAgentAnswer } from './dbChat.js'
import { createSearchIndex, findProductNameVariants } from './searchIndex.js'
import type { WorkspaceDocument } from './workspace.js'

const products: WorkspaceDocument = {
  id: 'products', title: 'productos.md', docType: 'productos', section: 'productos',
  isActive: true, updatedAt: '2026-01-01T00:00:00Z',
  content: `[PRODUCTO]
Nombre del producto: DM CEUTICAL REGENERANT D-LUXE
Descripción: Crema para cuidado diario.
Código: DMCREGDLX
Familia: Cosmética
Categoría: Cuidado en casa
Unidad: Pieza
Disponibilidad: 4 piezas
Precio: $1,100 MXN

[PRODUCTO]
Nombre del producto: REGENERANT COLOR SUNSCREEN
Descripcion:
Protector solar con color.
Para uso diario.
Código: DMCRSC
Precio: $395 MXN

[PRODUCTO]
Nombre del producto: Regenerant Sunscreen 50 ml
Código: CACREG
Familia: Cosmética
Precio: $395 MXN

[PRODUCTO]
Nombre del producto: Producto diferente
Precio: $300 MXN`,
}
const courses: WorkspaceDocument = {
  ...products, id: 'courses', title: 'cursos.md', docType: 'cursos', section: 'cursos',
  content: '[CURSO]\nNombre del curso: Regenerant\nPrecio: $900 MXN',
}
const index = createSearchIndex({ tenantId: 'variants', documents: [products, courses] })

test('finds product variants by name, including a typo, without matching courses or unknown qualifiers', () => {
  for (const query of ['Más información del producto Regenerant', 'Más información del producto Regenrant']) {
    assert.deepEqual(findProductNameVariants(index, query).map((card) => card.fields.name), [
      'DM CEUTICAL REGENERANT D-LUXE', 'REGENERANT COLOR SUNSCREEN', 'Regenerant Sunscreen 50 ml',
    ])
  }
  assert.deepEqual(findProductNameVariants(index, 'información del producto regenerant inexistente'), [])
  assert.deepEqual(findProductNameVariants(index, 'información del producto desconocido'), [])
})

test('explicit product info includes documented details for every variant with or without prior course context', async () => {
  const keys = ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'SUPABASE_PUBLISHABLE_KEY', 'LLM_API_KEY', 'LLM_BASE_URL'] as const
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  process.env.SUPABASE_URL = 'https://supabase.test'
  process.env.SUPABASE_SECRET_KEY = 'test-secret'
  process.env.SUPABASE_PUBLISHABLE_KEY = 'test-anon'
  process.env.LLM_API_KEY = 'test-llm'
  process.env.LLM_BASE_URL = 'https://model.test'
  const originalFetch = globalThis.fetch
  const tenantId = `variants-${randomUUID()}`
  const storePath = path.resolve(process.cwd(), 'clientsdata', '_meta_store', `pos_${tenantId}.json`)
  let productDoc = products
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    assert.equal(url.hostname, 'supabase.test', 'The deterministic reply must not call the model')
    return Response.json([productDoc, courses].map((doc) => ({
      id: doc.id, tenant_id: tenantId, title: doc.title, doc_type: 'markdown',
      is_active: doc.isActive, updated_at: doc.updatedAt, content_markdown: doc.content,
    })))
  }
  try {
    const expected = [
      'DM CEUTICAL REGENERANT D-LUXE: $1,100 MXN\nDescripción: Crema para cuidado diario.\nCódigo: DMCREGDLX\nFamilia: Cosmética\nCategoría: Cuidado en casa\nUnidad / Presentación: Pieza\nDisponibilidad: 4 piezas',
      'REGENERANT COLOR SUNSCREEN: $395 MXN\nDescripción: Protector solar con color. Para uso diario.\nCódigo: DMCRSC',
      'Regenerant Sunscreen 50 ml: $395 MXN\nCódigo: CACREG\nFamilia: Cosmética',
    ].join('\n\n')
    for (const history of [
      [],
      [{ role: 'user' as const, content: 'Me interesa el curso Regenerant' },
        { role: 'assistant' as const, content: '¿Quieres información del curso?' }],
    ]) {
      for (const message of ['Más información del producto Regenerant', 'Más información del producto Regenrant']) {
        for (const autocuratorEnabled of [false, true]) {
          const result = await generateDbAgentAnswer({
            tenantId, prompt: 'Pregunta si busca un curso o producto.', message, history,
          }, { autocuratorEnabled })
          assert.equal(result.answer, expected)
          assert.equal(result.autoEval.blocked, false)
          assert.deepEqual(result.sources.map((source) => source.id), ['products'])
        }
      }
    }
    productDoc = {
      ...products,
      content: [
        ['DM CEUTICAL REGENERANT D-LUXE', 'DMCREGDLX', '3 unidades disponibles', '$1,100 MXN'],
        ['REGENERANT COLOR SUNSCREEN', 'DMCRSC', 'consultar disponibilidad por WhatsApp', '$395 MXN'],
        ['Regenerant Sunscreen 50 ml', 'CACREG', '15 unidades disponibles', '$395 MXN'],
      ].map(([name, code, stock, price]) =>
        `[PRODUCTO]\nNombre del producto: ${name}\nCódigo: ${code}\nFamilia: Ácido Hialurónico\nCategoría: Ácido Hialurónico\nUnidad: Pieza\nStock / Disponibilidad: ${stock}\nPrecio: ${price}`,
      ).join('\n\n'),
    }
    const documented = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'Más información del producto Regenerant', history: [],
    }, { autocuratorEnabled: false })
    for (const stock of ['3 unidades disponibles', 'consultar disponibilidad por WhatsApp', '15 unidades disponibles']) {
      assert.ok(documented.answer.includes(`Disponibilidad: ${stock}`))
    }
    assert.equal((documented.answer.match(/Familia \/ Categoría: Ácido Hialurónico/g) || []).length, 3)
    assert.equal((documented.answer.match(/Unidad \/ Presentación: Pieza/g) || []).length, 3)
    assert.doesNotMatch(documented.answer, /Descripción no disponible/)
    productDoc = {
      ...products,
      content: Array.from({ length: 10 }, (_, i) =>
        `[PRODUCTO]\nNombre del producto: Variante Regenerant ${i + 1}\nDescripción: ${'Descripción documentada extensa '.repeat(15)}\nCódigo: CODIGO${i + 1}\nCategoría: Cuidado cosmético\nPrecio: $${100 + i} MXN`,
      ).join('\n\n'),
    }
    const many = await generateDbAgentAnswer({
      tenantId, prompt: '', message: 'Más información del producto Regenerant', history: [],
    }, { autocuratorEnabled: false })
    assert.ok(many.answer.length < 2000)
    for (let i = 0; i < 10; i++) {
      assert.match(many.answer, new RegExp(`Variante Regenerant ${i + 1}: \\$${100 + i} MXN`))
    }
    assert.equal((many.answer.match(/Descripción:/g) || []).length, 10)
  } finally {
    globalThis.fetch = originalFetch
    for (const file of [storePath, `${storePath}.tmp`]) {
      if (fs.existsSync(file)) fs.unlinkSync(file)
    }
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  }
})
