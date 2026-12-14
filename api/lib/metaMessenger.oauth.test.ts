import assert from 'node:assert/strict'
import test from 'node:test'
import { buildOAuthLoginURL, compareFacebookUserTokens, hasCommonGranularResource, listUserPages, matchGranularPagePermissions, probeCommonGranularResources, summarizeGranularPageCounts } from './metaMessenger.js'

test('solicita solo permisos aprobados para conectar Messenger', () => {
  const url = new URL(buildOAuthLoginURL('test-tenant'))
  assert.deepEqual(url.searchParams.get('scope')?.split(','), [
    'pages_show_list', 'pages_messaging', 'pages_manage_metadata', 'public_profile',
  ])
})

test('identifica la falta del permiso de páginas cuando Facebook devuelve una lista vacía', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = String(input)
    if (url.includes('/me/accounts?')) return Response.json({ data: [] })
    if (url.includes('/me/permissions?')) return Response.json({ data: [{ permission: 'pages_show_list', status: 'declined' }] })
    throw new Error('Unexpected request')
  }
  try {
    const result = await listUserPages('test-token')
    assert.equal(result.success, false)
    assert.match(result.error || '', /pages_show_list/)
    assert.equal(result.diagnostic?.permissions?.pages_show_list, 'declined')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('mantiene la lista vacía cuando el permiso fue concedido o no se puede verificar', async () => {
  const originalFetch = globalThis.fetch
  try {
    for (const permissions of [Response.json({ data: [{ permission: 'pages_show_list', status: 'granted' }] }), Response.json({ error: {} }, { status: 500 })]) {
      globalThis.fetch = async (input) => String(input).includes('/me/accounts?') ? Response.json({ data: [] }) : permissions
      const result = await listUserPages('test-token')
      assert.equal(result.success, true)
      assert.deepEqual(result.pages, [])
      assert.equal(result.diagnostic?.accountsHttpStatus, 200)
      assert.equal(result.diagnostic?.minimalAccountsHttpStatus, 200)
      assert.equal(result.diagnostic?.minimalAccountsResult, 'empty')
      assert.equal(result.diagnostic?.permissionsHttpStatus, permissions.status)
      assert.equal(result.diagnostic?.permissionsResult, permissions.ok ? 'success' : 'invalid_response')
    }
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('devuelve las páginas sin consultar permisos adicionales', async () => {
  const originalFetch = globalThis.fetch
  let requests = 0
  globalThis.fetch = async () => {
    requests += 1
    return Response.json({ data: [{ id: 'page-id', name: 'Page', access_token: 'page-token' }] })
  }
  try {
    const result = await listUserPages('test-token')
    assert.equal(result.success, true)
    assert.equal(result.pages[0].id, 'page-id')
    assert.equal(requests, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('el diagnóstico no incluye tokens ni otros datos de la respuesta de Meta', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => String(input).includes('/me/accounts?')
    ? Response.json({ data: [], access_token: 'secret-page-token' })
    : Response.json({ data: [{ permission: 'pages_show_list', status: 'granted', access_token: 'secret-user-token' }, { permission: 'other_permission', status: 'granted' }] })
  try {
    const result = await listUserPages('test-token')
    assert.deepEqual(result.diagnostic?.permissions, {
      pages_show_list: 'granted',
      pages_messaging: 'not_returned',
      pages_manage_metadata: 'not_returned',
      public_profile: 'not_returned',
    })
    assert.doesNotMatch(JSON.stringify(result.diagnostic), /secret|other_permission|test-token/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('resume autorizaciones por pagina sin incluir identificadores', () => {
  const result = summarizeGranularPageCounts([
    { scope: 'pages_show_list', target_ids: ['private-page-1', 'private-page-2'] },
    { scope: 'pages_messaging', target_ids: [] },
    { scope: 'pages_manage_metadata' },
  ])
  assert.deepEqual(result, { pages_show_list: 2, pages_messaging: 0, pages_manage_metadata: null })
  assert.doesNotMatch(JSON.stringify(result), /private-page/)
  assert.equal(summarizeGranularPageCounts(undefined), null)
})

test('compara recursos granulares sin devolver identificadores', () => {
  const scopes = [
    { scope: 'pages_show_list', target_ids: ['private-page-1', 'private-page-2'] },
    { scope: 'pages_messaging', target_ids: ['private-page-2'] },
    { scope: 'pages_manage_metadata', target_ids: ['private-page-2'] },
  ]
  assert.equal(hasCommonGranularResource(scopes), true)
  assert.equal(hasCommonGranularResource([scopes[0], scopes[1], { scope: 'pages_manage_metadata', target_ids: ['private-page-3'] }]), false)
  assert.equal(hasCommonGranularResource([scopes[0], scopes[1], { scope: 'pages_manage_metadata', target_ids: [] }]), false)
  assert.equal(hasCommonGranularResource(scopes.slice(0, 2)), null)
  assert.equal(hasCommonGranularResource([scopes[0], scopes[1], { scope: 'pages_manage_metadata', target_ids: [null] }]), null)
  assert.equal(hasCommonGranularResource([...scopes, scopes[0]]), null)
})

test('recupera páginas con campos mínimos si la consulta completa está vacía', async () => {
  const originalFetch = globalThis.fetch
  const fields: string[] = []
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    fields.push(url.searchParams.get('fields') || '')
    return Response.json({ data: fields.length === 1 ? [] : [{ id: 'page-id', name: 'Page', access_token: 'page-token' }] })
  }
  try {
    const result = await listUserPages('test-token')
    assert.equal(result.success, true)
    assert.equal(result.pages[0].id, 'page-id')
    assert.deepEqual(fields, ['id,name,access_token,category,cover,picture{url}', 'id,name,access_token'])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('no conecta una respuesta mínima sin token de página', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/me/accounts')) {
      return Response.json({ data: url.searchParams.get('fields') === 'id,name,access_token' ? [{ id: 'page-id', name: 'Page' }] : [] })
    }
    return Response.json({ data: [{ permission: 'pages_show_list', status: 'granted' }] })
  }
  try {
    const result = await listUserPages('test-token')
    assert.equal(result.success, true)
    assert.deepEqual(result.pages, [])
    assert.equal(result.diagnostic?.minimalAccountsResult, 'invalid_response')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('consulta directamente recursos comunes sin exponer IDs ni tokens', async () => {
  const originalFetch = globalThis.fetch
  const scopes = ['pages_show_list', 'pages_messaging', 'pages_manage_metadata'].map((scope) => ({ scope, target_ids: ['12345', '67890'] }))
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    if (url.searchParams.get('fields') === 'id,name') return Response.json({ id: '67890', name: 'Private page' })
    assert.equal(url.searchParams.get('fields'), 'id,name,access_token')
    if (url.pathname.endsWith('/12345')) return Response.json({ id: '12345', name: 'Private page', access_token: 'secret-page-token' })
    return Response.json({ error: { code: 100, error_subcode: 33, fbtrace_id: 'trace_example', message: 'Unsupported get request. Object with ID 67890 cannot be loaded due to missing permissions. secret-user-token' } }, { status: 400 })
  }
  try {
    const result = await probeCommonGranularResources(scopes, 'secret-user-token')
    assert.deepEqual(result, {
      checked: 2,
      truncated: false,
      results: [
        { httpStatus: 200, result: 'page_token', errorCode: null, errorSubcode: null, errorCategory: null, traceId: null, identityProbe: null },
        { httpStatus: 400, result: 'api_error', errorCode: 100, errorSubcode: 33, errorCategory: 'unsupported_object_or_access', traceId: 'trace_example', identityProbe: { httpStatus: 200, idMatches: true, errorCode: null, traceId: null } },
      ],
    })
    assert.doesNotMatch(JSON.stringify(result), /12345|67890|secret|Private page|private error/)
    assert.equal(await probeCommonGranularResources(scopes.slice(0, 2), 'secret-user-token'), null)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('compara la pagina solicitada sin revelar otros recursos', () => {
  const scopes = [
    { scope: 'pages_show_list', target_ids: ['12345', '9999'] },
    { scope: 'pages_messaging', target_ids: ['9999'] },
    { scope: 'pages_manage_metadata' },
  ]
  const result = matchGranularPagePermissions(scopes, '12345')
  assert.deepEqual(result, { pages_show_list: true, pages_messaging: false, pages_manage_metadata: null })
  assert.doesNotMatch(JSON.stringify(result), /12345|9999/)
  assert.equal(matchGranularPagePermissions(undefined, '12345'), null)
  assert.equal(matchGranularPagePermissions(scopes, 'invalid/id'), null)
})

test('compara tokens y primera página sin exponer credenciales ni identidades', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/debug_token')) {
      return Response.json({ data: { is_valid: true, type: 'USER', app_id: 'private-app', user_id: 'private-user' } })
    }
    assert.equal(url.searchParams.get('fields'), 'id,name,access_token')
    return Response.json({ data: url.searchParams.get('access_token') === 'initial-secret' ? [{ id: 'private-page', access_token: 'page-secret' }] : [], paging: { next: 'private-pagination-url' } })
  }
  try {
    const result = await compareFacebookUserTokens('initial-secret', 'final-secret', { appId: 'private-app', appSecret: 'app-secret' })
    assert.equal(result.sameToken, false)
    assert.equal(result.sameUser, true)
    assert.equal(result.sameApp, true)
    assert.equal(result.initial.valid, true)
    assert.equal(result.initial.type, 'USER')
    assert.equal(result.initial.expectedApp, true)
    assert.equal(result.initial.firstPageCount, 1)
    assert.equal(result.final.firstPageCount, 0)
    assert.equal(result.final.hasNextPage, true)
    assert.doesNotMatch(JSON.stringify(result), /secret|private/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('distingue fallos de Meta de una lista vacía al comparar tokens', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/debug_token')) return Response.json({ error: { message: 'secret' } }, { status: 400 })
    return Response.json({ error: { message: 'secret' } }, { status: 429 })
  }
  try {
    const result = await compareFacebookUserTokens('same-secret', 'same-secret', { appId: 'app', appSecret: 'app-secret' })
    assert.equal(result.sameToken, true)
    assert.equal(result.sameUser, null)
    assert.equal(result.sameApp, null)
    assert.equal(result.initial.valid, null)
    assert.equal(result.initial.accountsResult, 'api_error')
    assert.equal(result.initial.accountsHttpStatus, 429)
    assert.equal(result.initial.firstPageCount, null)
    assert.doesNotMatch(JSON.stringify(result), /secret/)
  } finally {
    globalThis.fetch = originalFetch
  }
})