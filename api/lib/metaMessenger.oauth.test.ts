import assert from 'node:assert/strict'
import test from 'node:test'
import { buildOAuthLoginURL, listUserPages } from './metaMessenger.js'

test('solicita solo permisos aprobados para conectar Messenger', () => {
  const url = new URL(buildOAuthLoginURL('test-tenant'))
  assert.deepEqual(url.searchParams.get('scope')?.split(','), [
    'pages_show_list', 'pages_messaging', 'pages_manage_metadata', 'public_profile',
  ])
})

test('el login de anuncios pide solo ads_read y marca su propósito en el state', () => {
  const url = new URL(buildOAuthLoginURL('test-tenant', '/', 'ads'))
  assert.deepEqual(url.searchParams.get('scope')?.split(','), ['ads_read'])
  const state = JSON.parse(Buffer.from(url.searchParams.get('state') || '', 'base64url').toString('utf-8'))
  assert.equal(state.t, 'test-tenant')
  assert.equal(state.p, 'ads')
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
  } finally {
    globalThis.fetch = originalFetch
  }
})

