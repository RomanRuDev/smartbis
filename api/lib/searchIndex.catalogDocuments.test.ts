import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveConversationTopic } from './dbChat.js'
import { createSearchIndex, detectCatalogDocument, searchIndex } from './searchIndex.js'
import type { WorkspaceDocument } from './workspace.js'

const places = ['Las Palmas', 'Bosques', 'Del Mar', 'Altavista', 'El Encino', 'Lomas', 'Valle Real', 'San Pedro']
const lot = (place: string, i: number) => `[TERRENO]
Nombre: Lote ${i + 1} ${place}
Superficie: ${200 + i * 50} m2
Precio: $${450 + i * 60},000 MXN
Ubicación del lote: Fraccionamiento ${place}`

const doc = (title: string, content: string, section: WorkspaceDocument['section'] = 'general'): WorkspaceDocument => ({
  id: title, title, docType: 'markdown', section, content, isActive: true, updatedAt: '2026-01-01T00:00:00Z',
})
const general = doc('infogeneral.md', `[INFO]
Somos Terrenos del Norte.

[HORARIOS]
Atendemos de lunes a viernes de 9:00 a 18:00.

[FINANCIAMIENTO]
Ofrecemos financiamiento a 24 meses sin intereses.`)
const terrenos = doc('terrenos.md', places.map(lot).join('\n\n'))
const index = createSearchIndex({ tenantId: 'catalog-documents', documents: [general, terrenos] })
const lotsIn = (context: string) => new Set(context.match(/Lote \d/g) || []).size

test('un documento hecho de fichas con nombre y precio se trata como catálogo, sin importar su nombre', () => {
  const detected = detectCatalogDocument(terrenos)
  assert.equal(detected.section, 'productos')
  assert.equal(detected.catalogName, 'Terrenos')
  assert.equal(detectCatalogDocument(doc('autos_usados.md', places.map(lot).join('\n\n'))).catalogName, 'Autos usados')

  // Documentos generales, tratamientos, anuncios y una sola ficha suelta no cambian
  assert.equal(detectCatalogDocument(general).section, 'general')
  assert.equal(detectCatalogDocument(doc('tratamientos.md', places.map(lot).join('\n\n'))).section, 'general')
  assert.equal(detectCatalogDocument(doc('anuncios.md', places.map(lot).join('\n\n'))).section, 'general')
  assert.equal(detectCatalogDocument(doc('info.md', `${lot('Las Palmas', 0)}\n\n[MISION]\nServir.\n\n[VISION]\nCrecer.`)).section, 'general')
  // Mayoría de texto general con algunas fichas: sigue siendo general
  const mostlyText = doc('empresa.md', `${lot('Las Palmas', 0)}\n\n${lot('Bosques', 1)}\n\n[A]\nTexto.\n\n[B]\nTexto.\n\n[C]\nTexto.`)
  assert.equal(detectCatalogDocument(mostlyText).section, 'general')
  // productos.md y cursos.md conservan la sección que les da su nombre
  assert.equal(detectCatalogDocument(doc('productos.md', places.map(lot).join('\n\n'), 'productos')).catalogName, undefined)
})

test('las preguntas generales sobre el catálogo reciben todas sus fichas con sus datos', () => {
  for (const question of ['que terrenos tienen', 'tienen terrenos de 300 m2', 'cuanto cuesta el terreno mas barato', 'donde estan los terrenos']) {
    const context = searchIndex(index, question).contextBlock
    assert.match(context, /^Catalogo completo de Terrenos encontrado en los documentos \(8 en total/, question)
    assert.equal(lotsIn(context), 8, question)
    assert.match(context, /- Lote 3 Del Mar \| Superficie: 300 m2 \| Precio: \$570,000 MXN/, question)
  }
  // Lo documentado en otro lado acompaña a la lista
  assert.match(searchIndex(index, 'los terrenos tienen financiamiento').contextBlock, /\[FINANCIAMIENTO\][\s\S]*24 meses/)
  assert.match(searchIndex(index, 'horario para ver los terrenos').contextBlock, /\[HORARIOS\]/)
  // El resumen de todo lo que ofrece el negocio usa el nombre del catálogo
  assert.match(searchIndex(index, 'que ofrecen').contextBlock, /- Terrenos \(8\): Lote 1 Las Palmas/)
})

test('una pregunta que nombra un elemento sigue la búsqueda normal', () => {
  for (const question of ['cuanto cuesta el lote las palmas', 'donde esta el lote las palmas', 'precio del lote 3']) {
    const context = searchIndex(index, question).contextBlock
    assert.doesNotMatch(context, /^Catalogo completo/, question)
    assert.match(context, /\[SECCION: TERRENOS \| DOCUMENTO: terrenos\.md/, question)
  }
  assert.match(searchIndex(index, 'cuanto cuesta el lote las palmas').contextBlock, /Lote 1 Las Palmas/)
  assert.match(searchIndex(index, 'precio del lote 3').contextBlock, /Lote 3 Del Mar/)
  // Preguntas del negocio sin mencionar el catálogo no cambian
  assert.doesNotMatch(searchIndex(index, 'cual es su horario').contextBlock, /Lote/)
})

test('un catálogo grande se recorta con aviso, y un precio preguntado lo filtra', () => {
  const many = Array.from({ length: 120 }, (_, i) => lot(`Zona ${i + 1}`, i)).join('\n\n')
  const big = createSearchIndex({ tenantId: 'catalog-big', documents: [general, doc('terrenos.md', many)] })
  const list = searchIndex(big, 'que terrenos tienen').contextBlock
  assert.match(list, /^Catalogo de Terrenos encontrado en los documentos \(se muestran \d+ de 120;/)
  assert.ok(list.length < 12000)
  const priced = searchIndex(big, 'terrenos de 2000000 pesos').contextBlock
  assert.match(priced, /^Catalogo con precio cercano a \$2000000/)
  assert.ok(lotsIn(priced) > 0 && lotsIn(priced) <= 25)
})

test('el tema de la conversación y el anuncio funcionan con un catálogo detectado', () => {
  const followUp = resolveConversationTopic(index, 'y cuanto cuesta', [
    { role: 'user', content: 'me interesa el lote 3 del mar' },
    { role: 'assistant', content: 'El Lote 3 Del Mar tiene 300 m2.' },
  ])
  assert.equal(followUp?.kind, 'selected')
  if (followUp?.kind === 'selected') assert.equal(followUp.card.fields.name, 'Lote 3 Del Mar')

  const named = createSearchIndex({ tenantId: 'catalog-ad', documents: [general, doc('terrenos.md', `${lot('Las Palmas', 0).replace('Lote 1 ', 'Lote ')}\n\n${lot('El Encino', 4).replace('Lote 5 ', 'Lote ')}`)] })
  const fromAd = resolveConversationTopic(named, 'mas info', [], 'El cliente llegó desde este anuncio: ID de anuncio 1 · anuncio Lote El Encino')
  assert.equal(fromAd?.kind, 'selected')
  if (fromAd?.kind === 'selected') assert.equal(fromAd.card.fields.name, 'Lote El Encino')
})
