import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { adSearchText, resolveConversationTopic } from './dbChat.js'
import { buildReferralContext, getSyncedAd, lookupAndStoreAd, saveSyncedAds, type MetaAdSummary, type TenantMetaConfig } from './metaMessenger.js'
import { createSearchIndex } from './searchIndex.js'
import type { WorkspaceDocument } from './workspace.js'

const courses: WorkspaceDocument = {
  id: 'courses', title: 'cursos.md', docType: 'cursos', section: 'cursos',
  isActive: true, updatedAt: '2026-01-01T00:00:00Z',
  content: `[CURSO]
Nombre del curso: Mesobotox.
Descripción: Técnica de rejuvenecimiento.

[CURSO]
Nombre del curso: Lipoenzimas.
Descripción: Aplicación de enzimas.`,
}
const products: WorkspaceDocument = {
  ...courses, id: 'products', title: 'productos.md', docType: 'productos', section: 'productos',
  content: `[PRODUCTO]
Nombre del producto: Revofil.
Precio: $700 MXN`,
}
const index = createSearchIndex({ tenantId: 'ad-context', documents: [courses, products] })

const syncedAd: MetaAdSummary = {
  id: '120260350368110456',
  name: 'Promo diciembre 1026',
  status: 'ACTIVE',
  campaign: 'Diciembre · Mensajes',
  title: 'Curso Lipoenzimas\nInscripciones abiertas',
  body: 'Aprende la técnica completa. Incluye Revofil de regalo · cupo limitado.',
  description: 'Constancia incluida',
}

test('el contexto del anuncio suma el título y el texto del anuncio sincronizado', () => {
  const context = buildReferralContext(
    { ad_id: syncedAd.id, ads_context_data: { ad_title: 'Promo diciembre 1026' } },
    syncedAd,
  )
  const [head, ...details] = context.split('\n')
  assert.match(head, /ID de anuncio 120260350368110456 · anuncio Promo diciembre 1026 · anuncio Curso Lipoenzimas$/)
  assert.match(details.join('\n'), /Campaña: Diciembre , Mensajes/)
  assert.match(details.join('\n'), /Texto del anuncio: Aprende la técnica completa\. Incluye Revofil de regalo , cupo limitado\./)
  assert.match(details.join('\n'), /Estado del anuncio: ACTIVE/)
  // La búsqueda usa solo los títulos, no el texto largo ni la campaña
  assert.equal(adSearchText(context), 'Promo diciembre Curso Lipoenzimas')
})

test('"más info" desde un anuncio con título genérico se resuelve con el anuncio sincronizado', () => {
  const metaOnly = buildReferralContext({ ad_id: syncedAd.id, ads_context_data: { ad_title: 'Promo diciembre 1026' } })
  assert.equal(resolveConversationTopic(index, 'mas info del curso', [], metaOnly), null)

  const withSynced = buildReferralContext({ ad_id: syncedAd.id, ads_context_data: { ad_title: 'Promo diciembre 1026' } }, syncedAd)
  const topic = resolveConversationTopic(index, 'mas info del curso', [], withSynced)
  assert.equal(topic?.kind, 'selected')
  if (topic?.kind === 'selected') assert.match(topic.card.fields.name, /Lipoenzimas/)
})

test('sin anuncio sincronizado se mantiene el contexto de Meta', () => {
  assert.equal(buildReferralContext(undefined, syncedAd), '')
  const context = buildReferralContext({ ad_id: '1', ads_context_data: { ad_title: 'Curso Mesobotox' } })
  assert.equal(context.includes('\n'), false)
  assert.match(context, /ID de anuncio 1 · anuncio Curso Mesobotox$/)
  // Meta no mandó título: se usa el del anuncio sincronizado
  const noMetaTitle = buildReferralContext({ ad_id: syncedAd.id }, syncedAd)
  assert.match(noMetaTitle.split('\n')[0], /ID de anuncio 120260350368110456 · anuncio Curso Lipoenzimas$/)
})

test('guarda y lee el índice de anuncios sincronizados por ID', () => {
  const tenantId = `ads-${randomUUID()}`
  const file = path.resolve(process.cwd(), 'clientsdata', '_meta_store', `ads_${tenantId}.json`)
  try {
    saveSyncedAds(tenantId, [syncedAd])
    assert.equal(getSyncedAd(tenantId, syncedAd.id)?.title, syncedAd.title)
    assert.equal(getSyncedAd(tenantId, 'otro'), undefined)
    assert.equal(getSyncedAd(tenantId, undefined), undefined)
  } finally {
    if (fs.existsSync(file)) fs.unlinkSync(file)
  }
})

test('un anuncio nuevo sin sincronizar se consulta a Meta una vez y queda en el índice', async () => {
  const tenantId = `ads-lookup-${randomUUID()}`
  const file = path.resolve(process.cwd(), 'clientsdata', '_meta_store', `ads_${tenantId}.json`)
  const cfg = { tenantId, pageId: 'page-1', adsUserToken: 'ads-token' } as TenantMetaConfig
  const originalFetch = globalThis.fetch
  const requested: string[] = []
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    requested.push(url.pathname.split('/').pop() || '')
    if (url.pathname.endsWith('/ad-new')) {
      return Response.json({
        id: 'ad-new', name: 'Promo enero', effective_status: 'ACTIVE', campaign: { name: 'Enero' },
        creative: { actor_id: 'page-1', title: 'Curso Mesobotox', body: 'Aprende la técnica.' },
      })
    }
    if (url.pathname.endsWith('/ad-other-page')) {
      return Response.json({ id: 'ad-other-page', name: 'Otra', creative: { actor_id: 'page-2', title: 'Otro curso' } })
    }
    return Response.json({ error: { code: 100, message: 'Unsupported get request' } }, { status: 400 })
  }
  try {
    const found = await lookupAndStoreAd(cfg, 'ad-new')
    assert.equal(found?.title, 'Curso Mesobotox')
    assert.equal(getSyncedAd(tenantId, 'ad-new')?.campaign, 'Enero')

    // De otra página o inexistente: no se guarda ni se vuelve a pedir enseguida
    assert.equal(await lookupAndStoreAd(cfg, 'ad-other-page'), undefined)
    assert.equal(await lookupAndStoreAd(cfg, 'ad-missing'), undefined)
    assert.equal(await lookupAndStoreAd(cfg, 'ad-other-page'), undefined)
    assert.equal(await lookupAndStoreAd(cfg, 'ad-missing'), undefined)
    assert.deepEqual(requested, ['ad-new', 'ad-other-page', 'ad-missing'])
    assert.equal(getSyncedAd(tenantId, 'ad-other-page'), undefined)

    // Un fallo de red no lanza: el agente sigue con el título de Meta
    globalThis.fetch = async () => { throw new Error('network down') }
    assert.equal(await lookupAndStoreAd(cfg, 'ad-network'), undefined)
    // Sin permiso guardado no se consulta
    assert.equal(await lookupAndStoreAd({ tenantId, pageId: 'page-1' } as TenantMetaConfig, 'ad-x'), undefined)
  } finally {
    globalThis.fetch = originalFetch
    if (fs.existsSync(file)) fs.unlinkSync(file)
  }
})
