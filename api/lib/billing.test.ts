import test from 'node:test'
import assert from 'node:assert/strict'
import type StripeTypes from 'stripe'

process.env.SUPABASE_URL = 'https://supabase.test'
process.env.SUPABASE_SECRET_KEY = 'service-role-key-for-tests'
process.env.SUPABASE_PUBLISHABLE_KEY = 'anon-key-for-tests'
process.env.STRIPE_SECRET_KEY = 'sk_test_for_tests'
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_for_tests'
// Empty, not deleted: a module that loads .env on import would set it again
process.env.SMTP_HOST = ''

const { default: Stripe } = await import('stripe')
const { activateAddon, activatePaidPlan, checkBotAllowance, createPlanCheckout, getAppointmentsAccess, getTenantBillingStatus, getTrialPlan, handleStripeWebhook, startTenantTrial } =
  await import('./billing.js')

type Call = { method: string; table: string; query: URLSearchParams; body: Record<string, unknown> | undefined }

// A fake Supabase REST: each test says how it answers; every call is recorded
function fakeSupabase(answer: (call: Call) => { status?: number; body?: unknown } | undefined) {
  const calls: Call[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input))
    const call: Call = {
      method: init.method || 'GET',
      table: url.pathname.replace('/rest/v1/', ''),
      query: url.searchParams,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    }
    calls.push(call)
    const reply = answer(call) || { status: 200, body: [] }
    return new Response(reply.body === undefined ? '' : JSON.stringify(reply.body), { status: reply.status || 200 })
  }) as typeof fetch
  return { calls, restore: () => { globalThis.fetch = original } }
}

const trialPlan = { id: 'trial', conversations: 200, duration_days: 30 }
// Each test asks at its own time, so the 5-minute plan cache never carries over
let clock = Date.parse('2026-11-05T12:00:00Z')
const nextNow = () => new Date((clock += 60 * 60 * 1000))

test('without the trial plan in the table, the trial cannot start', async () => {
  const supabase = fakeSupabase(() => undefined)
  try {
    await assert.rejects(getTrialPlan(nextNow().getTime()), /Falta el plan "trial"/)
  } finally {
    supabase.restore()
  }
})

test('a new business gets a 30-day trial, only once', async () => {
  let created = false
  const supabase = fakeSupabase((call) => {
    if (call.table === 'plans') return { body: [trialPlan] }
    if (call.table === 'subscriptions' && call.method === 'GET') return { body: created ? [{ id: 'sub-1' }] : [] }
    if (call.table === 'subscriptions' && call.method === 'POST') {
      created = true
      return { status: 201 }
    }
    return undefined
  })
  try {
    const now = nextNow()
    await startTenantTrial('tenant-1', 'user-1', now)
    await startTenantTrial('tenant-1', 'user-1', now)
    const inserts = supabase.calls.filter((call) => call.table === 'subscriptions' && call.method === 'POST')
    assert.equal(inserts.length, 1)
    const endsAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString()
    assert.deepEqual(inserts[0].body, {
      tenant_id: 'tenant-1',
      plan_id: 'trial',
      status: 'trialing',
      purchased_by: 'user-1',
      trial_ends_at: endsAt,
      current_period_start: now.toISOString(),
      current_period_end: endsAt,
    })
  } finally {
    supabase.restore()
  }
})

test('a trial created at the same moment by another request is not an error', async () => {
  const supabase = fakeSupabase((call) => {
    if (call.table === 'plans') return { body: [trialPlan] }
    if (call.table === 'subscriptions' && call.method === 'POST') {
      return { status: 409, body: { code: '23505', message: 'duplicate key value violates unique constraint "subscriptions_one_trial_per_tenant"' } }
    }
    return undefined
  })
  try {
    await startTenantTrial('tenant-1', 'user-1', nextNow())
  } finally {
    supabase.restore()
  }
})

const period = { start: '2026-11-01T00:00:00.000Z', end: '2026-11-16T00:00:00.000Z' }
const during = new Date('2026-11-05T12:00:00Z')

function billingStatus(overrides: Record<string, unknown> = {}) {
  return {
    subscription_id: 'sub-1',
    plan_id: 'trial',
    status: 'trialing',
    has_access: true,
    current_period_start: period.start,
    current_period_end: period.end,
    conversations_limit: 200,
    conversations_used: 10,
    ...overrides,
  }
}

test('a business registered before plans existed keeps its bot, nothing counted', async () => {
  const supabase = fakeSupabase(() => undefined)
  try {
    assert.deepEqual(await checkBotAllowance('tenant-1', 'psid-1', 'page-1', during), { allowed: true, record: null })
  } finally {
    supabase.restore()
  }
})

test('without a current plan, or with the trial over, the bot does not answer', async () => {
  const ended = fakeSupabase((call) => (call.table === 'subscriptions' ? { body: [{ id: 'sub-1' }] } : undefined))
  try {
    assert.deepEqual(await checkBotAllowance('tenant-1', 'psid-1', 'page-1', during), { allowed: false, reason: 'no_plan' })
  } finally {
    ended.restore()
  }
  const expired = fakeSupabase((call) => (call.table === 'tenant_billing_status' ? { body: [billingStatus({ has_access: false })] } : undefined))
  try {
    assert.deepEqual(await checkBotAllowance('tenant-1', 'psid-1', 'page-1', during), { allowed: false, reason: 'expired' })
  } finally {
    expired.restore()
  }
})

test('a new contact is answered while there is room and counted once the bot answered', async () => {
  const supabase = fakeSupabase((call) => (call.table === 'tenant_billing_status' ? { body: [billingStatus()] } : undefined))
  try {
    const allowance = await checkBotAllowance('tenant-1', 'psid-1', 'page-1', during)
    assert.equal(allowance.allowed, true)
    assert.ok(allowance.allowed && allowance.record)
    assert.ok(!supabase.calls.some((call) => call.method === 'POST'), 'nothing counted before the answer is sent')

    await allowance.record()
    const insert = supabase.calls.find((call) => call.table === 'bot_conversations' && call.method === 'POST')
    assert.deepEqual(insert?.body, { tenant_id: 'tenant-1', page_id: 'page-1', contact_id: 'psid-1' })
    const lookup = supabase.calls.find((call) => call.table === 'bot_conversations' && call.method === 'GET')
    assert.equal(lookup?.query.get('started_at'), `gte.${period.start}`)
  } finally {
    supabase.restore()
  }
})

test('with the limit reached, a contact already counted is answered and a new one is not', async () => {
  const supabase = fakeSupabase((call) => {
    if (call.table === 'tenant_billing_status') return { body: [billingStatus({ conversations_used: 200 })] }
    if (call.table === 'bot_conversations') return { body: call.query.get('contact_id') === 'eq.psid-known' ? [{ id: 1 }] : [] }
    return undefined
  })
  try {
    assert.deepEqual(await checkBotAllowance('tenant-1', 'psid-known', 'page-1', during), { allowed: true, record: null })
    assert.deepEqual(await checkBotAllowance('tenant-1', 'psid-new', 'page-1', during), { allowed: false, reason: 'limit' })
  } finally {
    supabase.restore()
  }
})

test('active paid rollover credits extend the current conversation limit', async () => {
  const supabase = fakeSupabase((call) => {
    if (call.table === 'tenant_billing_status') return { body: [billingStatus({ plan_id: 'base_449', conversations_used: 200 })] }
    if (call.table === 'subscriptions') return { body: [{ rollover_conversations: 500 }] }
    if (call.table === 'bot_conversations') return { body: [] }
    return undefined
  })
  try {
    const allowance = await checkBotAllowance('tenant-1', 'psid-new', 'page-1', during)
    assert.equal(allowance.allowed, true)
    assert.ok(allowance.allowed && allowance.record)
  } finally {
    supabase.restore()
  }
})

test('trial conversations do not consume paid rollover credits', async () => {
  const supabase = fakeSupabase((call) => {
    if (call.table === 'tenant_billing_status') return { body: [billingStatus({ conversations_used: 200 })] }
    if (call.table === 'bot_conversations') return { body: [] }
    return undefined
  })
  try {
    assert.deepEqual(await checkBotAllowance('tenant-1', 'psid-new', 'page-1', during), { allowed: false, reason: 'limit' })
    assert.ok(!supabase.calls.some((call) => call.table === 'subscriptions' && call.query.get('select') === 'rollover_conversations'))
  } finally {
    supabase.restore()
  }
})

const basePlan = { id: 'base_849', name: 'Paquete Básico', kind: 'base', price_cents: 84900, currency: 'mxn', conversations: 200, duration_days: 30, is_active: true }

test('the profile shows unlimited, the current trial, or the plan that expired', async () => {
  const legacy = fakeSupabase(() => undefined)
  try {
    assert.deepEqual(await getTenantBillingStatus('tenant-1', during), { kind: 'unlimited' })
  } finally {
    legacy.restore()
  }

  const trial = fakeSupabase((call) => {
    if (call.table === 'tenant_billing_status') return { body: [{ ...billingStatus(), plan_id: 'trial' }] }
    if (call.table === 'plans') return { body: [{ ...trialPlan, name: 'Prueba gratis' }] }
    return undefined
  })
  try {
    assert.deepEqual(await getTenantBillingStatus('tenant-1', during), {
      kind: 'trial', planId: 'trial', planName: 'Prueba gratis', active: true,
      periodEnd: period.end, conversationsUsed: 10, conversationsLimit: 200, extraConversations: 0,
    })
  } finally {
    trial.restore()
  }

  const expired = fakeSupabase((call) => {
    if (call.table === 'subscriptions') return { body: [{ id: 'sub-1', plan_id: 'base_849', status: 'expired', current_period_end: period.start }] }
    if (call.table === 'plans') return { body: [basePlan] }
    return undefined
  })
  try {
    const status = await getTenantBillingStatus('tenant-1', during)
    assert.ok(status.kind === 'paid' && !status.active)
  } finally {
    expired.restore()
  }
})

test('the profile includes rollover credits only while the paid plan is active', async () => {
  const active = fakeSupabase((call) => {
    if (call.table === 'tenant_billing_status') return { body: [{ ...billingStatus({ plan_id: 'base_449' }), conversations_used: 100 }] }
    if (call.table === 'subscriptions') return { body: [{ rollover_conversations: 500 }] }
    if (call.table === 'plans') return { body: [basePlan] }
    return undefined
  })
  try {
    const status = await getTenantBillingStatus('tenant-1', during)
    assert.ok(status.kind === 'paid' && status.active)
    assert.equal(status.conversationsLimit, 700)
  } finally {
    active.restore()
  }

  const expired = fakeSupabase((call) => {
    if (call.table === 'tenant_billing_status') return { body: [{ ...billingStatus({ has_access: false, plan_id: 'base_449' }), current_period_end: period.start }] }
    if (call.table === 'plans') return { body: [basePlan] }
    if (call.table === 'subscriptions') return { body: [{ id: 'sub-1', plan_id: 'base_449', status: 'expired', current_period_end: period.start, rollover_conversations: 500 }] }
    return undefined
  })
  try {
    const status = await getTenantBillingStatus('tenant-1', during)
    assert.ok(status.kind === 'paid' && !status.active)
    assert.equal(status.conversationsLimit, 200)
  } finally {
    expired.restore()
  }
})

const DAY = 24 * 60 * 60 * 1000

test('paying during the trial keeps the free days left: the 30 paid days start when the trial ends', async () => {
  // Trial ends on day 16 (period.end); paid on day 5 (during)
  const supabase = fakeSupabase((call) => {
    if (call.table === 'plans') return { body: [basePlan] }
    if (call.table === 'subscriptions' && call.method === 'GET') {
      return { body: [{ id: 'sub-trial', status: 'trialing', current_period_end: period.end }] }
    }
    return undefined
  })
  try {
    const result = await activatePaidPlan({ tenantId: 'tenant-1', planId: 'base_849', userId: 'user-1', stripeCustomerId: 'cus_1' }, during)
    const end = new Date(Date.parse(period.end) + 30 * DAY).toISOString()
    assert.deepEqual(result, { planName: 'Paquete Básico', periodEnd: end })
    const lookup = supabase.calls.find((call) => call.table === 'subscriptions' && call.method === 'GET')
    assert.equal(lookup?.query.get('status'), 'in.(trialing,active,past_due)')
    const update = supabase.calls.find((call) => call.method === 'PATCH')
    assert.equal(update?.query.get('id'), 'eq.sub-trial')
    assert.deepEqual(update?.body, {
      plan_id: 'base_849', status: 'active', current_period_start: during.toISOString(), current_period_end: end,
      rollover_conversations: 0, canceled_at: null, purchased_by: 'user-1', stripe_customer_id: 'cus_1', updated_at: during.toISOString(),
    })
    assert.ok(!supabase.calls.some((call) => call.table === 'subscriptions' && call.method === 'POST'))
  } finally {
    supabase.restore()
  }
})

test('paying after the trial ended, or renewing a paid month, lasts 30 days from the payment', async () => {
  for (const current of [
    { id: 'sub-1', status: 'trialing', current_period_end: period.start },
    { id: 'sub-1', status: 'active', current_period_end: period.end },
    { id: 'sub-1', status: 'trialing', current_period_end: 'not a date' },
  ]) {
    const supabase = fakeSupabase((call) => {
      if (call.table === 'plans') return { body: [basePlan] }
      if (call.table === 'subscriptions' && call.method === 'GET') return { body: [current] }
      return undefined
    })
    try {
      const result = await activatePaidPlan({ tenantId: 'tenant-1', planId: 'base_849' }, during)
      assert.equal(result.periodEnd, new Date(during.getTime() + 30 * DAY).toISOString(), current.status)
    } finally {
      supabase.restore()
    }
  }
})

test('renewing an active paid plan carries unused conversations forward', async () => {
  const supabase = fakeSupabase((call) => {
    if (call.table === 'plans') return { body: [basePlan] }
    if (call.table === 'subscriptions' && call.method === 'GET') return { body: [{ id: 'sub-1', status: 'active', current_period_end: period.end, rollover_conversations: 100 }] }
    if (call.table === 'tenant_billing_status') return { body: [{ ...billingStatus({ plan_id: 'base_849', conversations_limit: 1000, conversations_used: 500 }), subscription_id: 'sub-1' }] }
    return undefined
  })
  try {
    await activatePaidPlan({ tenantId: 'tenant-1', planId: 'base_449' }, during)
    const update = supabase.calls.find((call) => call.table === 'subscriptions' && call.method === 'PATCH')
    assert.equal(update?.body?.rollover_conversations, 600)
  } finally {
    supabase.restore()
  }
})

test('a payment after the plan ended creates a new current subscription', async () => {
  const supabase = fakeSupabase((call) => (call.table === 'plans' ? { body: [basePlan] } : undefined))
  try {
    await activatePaidPlan({ tenantId: 'tenant-1', planId: 'base_849' }, during)
    const insert = supabase.calls.find((call) => call.table === 'subscriptions' && call.method === 'POST')
    assert.equal(insert?.body?.tenant_id, 'tenant-1')
    assert.equal(insert?.body?.status, 'active')
    assert.equal(insert?.body?.rollover_conversations, 0)
  } finally {
    supabase.restore()
  }
})

function signedCheckoutEvent(id: string, overrides: Record<string, unknown> = {}) {
  const payload = JSON.stringify({
    id,
    object: 'event',
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_test_1',
        object: 'checkout.session',
        payment_status: 'paid',
        customer: 'cus_1',
        customer_details: { email: 'ana@empresa.com' },
        metadata: { tenant_id: 'tenant-1', plan_id: 'base_849', user_id: 'user-1' },
        ...overrides,
      },
    },
  })
  const signature = new Stripe('sk_test_for_tests').webhooks.generateTestHeaderString({ payload, secret: 'whsec_for_tests' })
  return { body: Buffer.from(payload), signature }
}

test('a webhook without a valid Stripe signature changes nothing', async () => {
  const supabase = fakeSupabase(() => undefined)
  try {
    const { body } = signedCheckoutEvent('evt_forged')
    await assert.rejects(handleStripeWebhook(body, 't=1,v1=forged'), (error: { statusCode?: number }) => error.statusCode === 400)
    assert.equal(supabase.calls.length, 0)
  } finally {
    supabase.restore()
  }
})

test('a paid checkout activates the plan once, also when Stripe sends the event again', async () => {
  const seen = new Set<string>()
  const warn = console.warn
  const log = console.log
  console.warn = () => {}
  console.log = () => {}
  const supabase = fakeSupabase((call) => {
    if (call.table === 'stripe_events' && call.method === 'POST') {
      const id = String(call.body?.id)
      if (seen.has(id)) return { status: 409, body: { code: '23505', message: 'duplicate key value' } }
      seen.add(id)
      return { status: 201 }
    }
    if (call.table === 'plans') return { body: [basePlan] }
    if (call.table === 'subscriptions' && call.method === 'GET') return { body: [{ id: 'sub-trial' }] }
    return undefined
  })
  try {
    const event = signedCheckoutEvent('evt_paid')
    await handleStripeWebhook(event.body, event.signature)
    await handleStripeWebhook(event.body, event.signature)
    assert.equal(supabase.calls.filter((call) => call.method === 'PATCH').length, 1)
    const email = supabase.calls.find((call) => call.table === 'billing_emails')
    assert.deepEqual(email?.body, { tenant_id: 'tenant-1', kind: 'plan_paid', reference_id: 'cs_test_1', sent_to: 'ana@empresa.com' })
  } finally {
    supabase.restore()
    console.warn = warn
    console.log = log
  }
})

test('an unpaid checkout activates nothing, and a failed activation can be retried', async () => {
  const unpaid = fakeSupabase(() => undefined)
  try {
    const event = signedCheckoutEvent('evt_unpaid', { payment_status: 'unpaid' })
    await handleStripeWebhook(event.body, event.signature)
    assert.equal(unpaid.calls.length, 0)
  } finally {
    unpaid.restore()
  }

  const failing = fakeSupabase((call) => {
    if (call.table === 'stripe_events' && call.method === 'POST') return { status: 201 }
    if (call.table === 'plans') return { status: 500, body: { message: 'Supabase caído' } }
    return undefined
  })
  try {
    const event = signedCheckoutEvent('evt_retry')
    await assert.rejects(handleStripeWebhook(event.body, event.signature), /Supabase caído/)
    const release = failing.calls.find((call) => call.table === 'stripe_events' && call.method === 'DELETE')
    assert.equal(release?.query.get('id'), 'eq.evt_retry')
  } finally {
    failing.restore()
  }
})

// ===== Extra conversation packs (extra_1000, extra_200) =====

const extraPack = { id: 'extra_200', name: '500 conversaciones extra', kind: 'extra', price_cents: 20000, currency: 'mxn', conversations: 500, duration_days: null, is_active: true }

test('with the plan spent, new contacts use the extra balance and are marked as extra', async () => {
  const supabase = fakeSupabase((call) => {
    if (call.table === 'tenant_billing_status') return { body: [billingStatus({ conversations_used: 200 })] }
    if (call.table === 'tenant_extra_conversations') return { body: [{ available: 3 }] }
    if (call.table === 'bot_conversations' && call.method === 'GET') return { body: [] }
    return undefined
  })
  try {
    const allowance = await checkBotAllowance('tenant-1', 'psid-new', 'page-1', during)
    assert.ok(allowance.allowed && allowance.record)
    await allowance.record()
    const insert = supabase.calls.find((call) => call.table === 'bot_conversations' && call.method === 'POST')
    assert.deepEqual(insert?.body, { tenant_id: 'tenant-1', page_id: 'page-1', contact_id: 'psid-new', uses_extra: true })
  } finally {
    supabase.restore()
  }
})

test('the plan conversations are used before the extra ones, and without either the bot stops', async () => {
  const withRoom = fakeSupabase((call) => {
    if (call.table === 'tenant_billing_status') return { body: [billingStatus({ conversations_used: 150 })] }
    if (call.table === 'tenant_extra_conversations') return { body: [{ available: 500 }] }
    return undefined
  })
  try {
    const allowance = await checkBotAllowance('tenant-1', 'psid-new', 'page-1', during)
    assert.ok(allowance.allowed && allowance.record)
    await allowance.record()
    const insert = withRoom.calls.find((call) => call.table === 'bot_conversations' && call.method === 'POST')
    assert.equal(insert?.body?.uses_extra, undefined)
    assert.ok(!withRoom.calls.some((call) => call.table === 'tenant_extra_conversations'), 'the balance is not even read while the plan has room')
  } finally {
    withRoom.restore()
  }

  // No balance, or the balance cannot be read: the limit holds
  for (const extra of [{ body: [{ available: 0 }] }, { body: [] }, { status: 500, body: { message: 'caído' } }]) {
    const error = console.error
    console.error = () => {}
    const spent = fakeSupabase((call) => {
      if (call.table === 'tenant_billing_status') return { body: [billingStatus({ conversations_used: 200 })] }
      if (call.table === 'tenant_extra_conversations') return extra
      return undefined
    })
    try {
      assert.deepEqual(await checkBotAllowance('tenant-1', 'psid-new', 'page-1', during), { allowed: false, reason: 'limit' })
    } finally {
      spent.restore()
      console.error = error
    }
  }

  // An expired plan does not use the balance
  const expired = fakeSupabase((call) => {
    if (call.table === 'tenant_billing_status') return { body: [billingStatus({ has_access: false })] }
    if (call.table === 'tenant_extra_conversations') return { body: [{ available: 500 }] }
    return undefined
  })
  try {
    assert.deepEqual(await checkBotAllowance('tenant-1', 'psid-new', 'page-1', during), { allowed: false, reason: 'expired' })
  } finally {
    expired.restore()
  }
})

test('the profile shows the extra balance apart from the plan limit', async () => {
  const supabase = fakeSupabase((call) => {
    if (call.table === 'tenant_billing_status') return { body: [billingStatus({ conversations_used: 230 })] }
    if (call.table === 'plans') return { body: [{ ...trialPlan, name: 'Prueba gratis' }] }
    if (call.table === 'tenant_extra_conversations') return { body: [{ available: 470 }] }
    return undefined
  })
  try {
    const status = await getTenantBillingStatus('tenant-1', during)
    assert.ok(status.kind === 'trial')
    assert.equal(status.conversationsLimit, 200)
    assert.equal(status.extraConversations, 470)
  } finally {
    supabase.restore()
  }
})

test('extra packs are sold only with an active plan, at the price of the plans table', async () => {
  // The checkout checks the plan at the real current time
  const future = '2099-01-01T00:00:00.000Z'
  for (const [label, status, expected] of [
    ['activo', billingStatus({ current_period_end: future }), null],
    ['vencido', billingStatus({ has_access: false, current_period_end: future }), /paquete activo/],
  ] as const) {
    const supabase = fakeSupabase((call) => {
      if (call.table === 'tenant_billing_status') return { body: [status] }
      if (call.table === 'plans') return { body: [call.query.get('id') === 'eq.extra_200' ? extraPack : { ...trialPlan, name: 'Prueba gratis' }] }
      return undefined
    })
    // Stripe's SDK does not use fetch: its sessions.create is replaced, so no request leaves
    type SessionParams = StripeTypes.Checkout.SessionCreateParams
    const sessions = Object.getPrototypeOf(new Stripe('sk_test_for_tests').checkout.sessions) as { create: (params: SessionParams) => Promise<unknown> }
    const originalCreate = sessions.create
    const stripeCalls: SessionParams[] = []
    sessions.create = async (params: SessionParams) => {
      stripeCalls.push(params)
      return { id: 'cs_test_extra', url: 'https://checkout.stripe.com/c/pay/cs_test_extra' }
    }
    try {
      const checkout = createPlanCheckout({ tenantId: 'tenant-1', userId: 'user-1', email: 'ana@empresa.com', planId: 'extra_200' })
      if (expected) {
        await assert.rejects(checkout, expected, label)
        assert.equal(stripeCalls.length, 0)
      } else {
        assert.deepEqual(await checkout, { url: 'https://checkout.stripe.com/c/pay/cs_test_extra' })
        const params = stripeCalls[0]
        assert.equal(params.line_items?.[0]?.price_data?.unit_amount, 20000)
        assert.equal(params.line_items?.[0]?.price_data?.currency, 'mxn')
        assert.deepEqual(params.metadata, { tenant_id: 'tenant-1', plan_id: 'extra_200', plan_kind: 'extra', user_id: 'user-1' })
        assert.match(String(params.success_url), /\?pago=extra$/)
      }
    } finally {
      sessions.create = originalCreate
      supabase.restore()
    }
  }
})

test('a paid extra pack adds its conversations once and never touches the plan', async () => {
  const seen = new Set<string>()
  const log = console.log
  console.log = () => {}
  const supabase = fakeSupabase((call) => {
    if (call.table === 'stripe_events' && call.method === 'POST') {
      const id = String(call.body?.id)
      if (seen.has(id)) return { status: 409, body: { code: '23505', message: 'duplicate key value' } }
      seen.add(id)
      return { status: 201 }
    }
    if (call.table === 'plans') return { body: [extraPack] }
    // Another event for the same payment (async_payment_succeeded): the session is unique
    if (call.table === 'conversation_credits' && call.method === 'POST' && supabase.calls.filter((c) => c.table === 'conversation_credits').length > 1) {
      return { status: 409, body: { code: '23505', message: 'duplicate key value' } }
    }
    return undefined
  })
  try {
    const metadata = { tenant_id: 'tenant-1', plan_id: 'extra_200', plan_kind: 'extra', user_id: 'user-1' }
    const first = signedCheckoutEvent('evt_extra', { id: 'cs_extra_1', metadata })
    await handleStripeWebhook(first.body, first.signature)
    await handleStripeWebhook(first.body, first.signature)
    const again = signedCheckoutEvent('evt_extra_async', { id: 'cs_extra_1', metadata })
    await handleStripeWebhook(again.body, again.signature)

    const credits = supabase.calls.filter((call) => call.table === 'conversation_credits' && call.method === 'POST')
    assert.equal(credits.length, 2, 'the repeated event is stopped before; the second event reaches the unique session')
    assert.deepEqual(credits[0].body, { tenant_id: 'tenant-1', plan_id: 'extra_200', conversations: 500, stripe_session_id: 'cs_extra_1', purchased_by: 'user-1' })
    assert.ok(!supabase.calls.some((call) => call.table === 'subscriptions'), 'the plan is not changed')
    assert.ok(!supabase.calls.some((call) => call.table === 'billing_emails'))
  } finally {
    supabase.restore()
    console.log = log
  }
})

// ===== Agenda de citas (citas_1000, kind 'addon') =====

const appointmentsPack = { id: 'citas_1000', name: 'Agenda de citas', kind: 'addon', price_cents: 20000, currency: 'mxn', conversations: 0, duration_days: 30, is_active: true }

test('the agenda is sold only with an active plan, and comes back to the Citas page', async () => {
  const future = '2099-01-01T00:00:00.000Z'
  for (const [label, status, expected] of [
    ['activo', billingStatus({ current_period_end: future }), null],
    ['vencido', billingStatus({ has_access: false, current_period_end: future }), /paquete activo/],
  ] as const) {
    const supabase = fakeSupabase((call) => {
      if (call.table === 'tenant_billing_status') return { body: [status] }
      if (call.table === 'plans') return { body: [call.query.get('id') === 'eq.citas_1000' ? appointmentsPack : { ...trialPlan, name: 'Prueba gratis' }] }
      return undefined
    })
    type SessionParams = StripeTypes.Checkout.SessionCreateParams
    const sessions = Object.getPrototypeOf(new Stripe('sk_test_for_tests').checkout.sessions) as { create: (params: SessionParams) => Promise<unknown> }
    const originalCreate = sessions.create
    const stripeCalls: SessionParams[] = []
    sessions.create = async (params: SessionParams) => {
      stripeCalls.push(params)
      return { id: 'cs_test_citas', url: 'https://checkout.stripe.com/c/pay/cs_test_citas' }
    }
    try {
      const checkout = createPlanCheckout({ tenantId: 'tenant-1', userId: 'user-1', email: 'ana@empresa.com', planId: 'citas_1000' })
      if (expected) {
        await assert.rejects(checkout, expected, label)
        assert.equal(stripeCalls.length, 0)
      } else {
        assert.deepEqual(await checkout, { url: 'https://checkout.stripe.com/c/pay/cs_test_citas' })
        const params = stripeCalls[0]
        assert.equal(params.line_items?.[0]?.price_data?.unit_amount, 20000)
        assert.deepEqual(params.metadata, { tenant_id: 'tenant-1', plan_id: 'citas_1000', plan_kind: 'addon', user_id: 'user-1' })
        assert.match(String(params.success_url), /\?pago=citas$/)
        assert.match(String(params.cancel_url), /\?pago=citas_cancelado$/)
      }
    } finally {
      sessions.create = originalCreate
      supabase.restore()
    }
  }
})

test('paying the agenda gives 30 days, turns it on, and is applied once', async () => {
  const seen = new Set<string>()
  const log = console.log
  console.log = () => {}
  const supabase = fakeSupabase((call) => {
    if (call.table === 'stripe_events' && call.method === 'POST') {
      const id = String(call.body?.id)
      if (seen.has(id)) return { status: 409, body: { code: '23505', message: 'duplicate key value' } }
      seen.add(id)
      return { status: 201 }
    }
    if (call.table === 'plans') return { body: [appointmentsPack] }
    if (call.table === 'tenant_addons' && call.method === 'GET') return { body: [] }
    if (call.table === 'appointment_settings' && call.method === 'GET') return { body: [{ tenant_id: 'tenant-1' }] }
    return undefined
  })
  try {
    const metadata = { tenant_id: 'tenant-1', plan_id: 'citas_1000', plan_kind: 'addon', user_id: 'user-1' }
    const event = signedCheckoutEvent('evt_citas', { id: 'cs_citas_1', metadata })
    const before = Date.now()
    await handleStripeWebhook(event.body, event.signature)
    await handleStripeWebhook(event.body, event.signature)

    const inserts = supabase.calls.filter((call) => call.table === 'tenant_addons' && call.method === 'POST')
    assert.equal(inserts.length, 1)
    const row = inserts[0].body as Record<string, string>
    assert.equal(row.feature, 'appointments')
    assert.equal(row.stripe_session_id, 'cs_citas_1')
    assert.equal(Date.parse(row.ends_at) - Date.parse(row.starts_at), 30 * DAY)
    assert.ok(Date.parse(row.starts_at) >= before)
    const switched = supabase.calls.filter((call) => call.table === 'appointment_settings' && call.method === 'PATCH')
    assert.equal(switched.length, 1)
    assert.equal(switched[0].body?.enabled, true)
    // The plan and the conversations are not touched
    assert.equal(supabase.calls.some((call) => call.table === 'subscriptions' || call.table === 'conversation_credits'), false)
  } finally {
    console.log = log
    supabase.restore()
  }
})

test('paying the agenda again before it ends adds 30 days after the current end', async () => {
  const now = new Date('2026-12-20T12:00:00Z')
  const currentEnd = '2027-01-10T12:00:00.000Z'
  const supabase = fakeSupabase((call) => {
    if (call.table === 'plans') return { body: [appointmentsPack] }
    if (call.table === 'tenant_addons' && call.method === 'GET') return { body: [{ starts_at: '2026-12-11T12:00:00.000Z', ends_at: currentEnd }] }
    if (call.table === 'appointment_settings' && call.method === 'GET') return { body: [{ tenant_id: 'tenant-1' }] }
    return undefined
  })
  try {
    const result = await activateAddon({ tenantId: 'tenant-1', planId: 'citas_1000', sessionId: 'cs_citas_2' }, now)
    const row = supabase.calls.find((call) => call.table === 'tenant_addons' && call.method === 'POST')?.body as Record<string, string>
    assert.equal(row.starts_at, currentEnd)
    assert.equal(result.endsAt, new Date(Date.parse(currentEnd) + 30 * DAY).toISOString())
  } finally {
    supabase.restore()
  }
})

test('the agenda can be on only while it is paid and the plan is in force', async () => {
  const paid = [{ starts_at: '2026-11-01T00:00:00.000Z', ends_at: '2026-12-01T00:00:00.000Z' }]
  for (const [label, status, addons, expected] of [
    ['pagada y paquete activo', billingStatus(), paid, { active: true, planActive: true }],
    ['pagada pero paquete vencido', billingStatus({ has_access: false }), paid, { active: false, planActive: false }],
    ['sin pagar', billingStatus(), [], { active: false, planActive: true }],
  ] as const) {
    const supabase = fakeSupabase((call) => {
      if (call.table === 'tenant_billing_status') return { body: [status] }
      if (call.table === 'plans') return { body: [{ ...trialPlan, name: 'Prueba gratis' }] }
      if (call.table === 'tenant_addons') return { body: addons }
      return undefined
    })
    try {
      const access = await getAppointmentsAccess('tenant-1', during)
      assert.equal(access.active, expected.active, label)
      assert.equal(access.planActive, expected.planActive, label)
    } finally {
      supabase.restore()
    }
  }
})

test('a super admin business has the agenda without paying or an active plan', async () => {
  const supabase = fakeSupabase((call) => {
    if (call.table === 'tenants') return { body: [{ created_by: 'owner-super' }] }
    if (call.table === 'tenant_billing_status') return { body: [billingStatus({ has_access: false })] }
    if (call.table === 'tenant_addons') return { body: [] }
    return undefined
  })
  // The fake answers every path; the auth one gives the owner's email
  const fakeFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    if (String(input).includes('/auth/v1/admin/users/owner-super')) {
      return new Response(JSON.stringify({ id: 'owner-super', email: 'ManuelGamez92@gmail.com' }), { status: 200 })
    }
    return fakeFetch(input, init)
  }) as typeof fetch
  try {
    const access = await getAppointmentsAccess('tenant-super', during)
    assert.equal(access.active, true)
    assert.equal(access.superAdmin, true)
    // Not even the plan is read
    assert.equal(supabase.calls.some((call) => call.table === 'tenant_billing_status'), false)
  } finally {
    globalThis.fetch = fakeFetch
    supabase.restore()
  }
})
