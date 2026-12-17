// Smartbis super admins: their businesses get the paid features (Agenda de
// citas) without paying. A business counts by the email of its owner (the
// Supabase user that created the tenant), so its sub-users and its bot share it.
import { getSupabaseConfig, restRequest } from './supabaseRest.js'

const SUPER_ADMIN_EMAILS = new Set([
  'abracadabrapatasdecabr4@gmail.com',
  'manuelgamez92@gmail.com',
  'devops.rruiz@gmail.com',
])

export function isSuperAdminEmail(email: string | null | undefined) {
  return SUPER_ADMIN_EMAILS.has(String(email || '').trim().toLowerCase())
}

const OWNER_CACHE_MS = 10 * 60 * 1000
const ownerEmailCache = new Map<string, { email: string; at: number }>()

// Email of the user that created the business; '' when it cannot be read
async function getTenantOwnerEmail(tenantId: string, now: number) {
  const cached = ownerEmailCache.get(tenantId)
  if (cached && now - cached.at < OWNER_CACHE_MS) return cached.email

  const [tenant] = await restRequest<Array<{ created_by: string | null }>>('tenants', {
    query: { select: 'created_by', id: `eq.${tenantId}`, limit: '1' },
  })
  let email = ''
  if (tenant?.created_by) {
    const { url, serviceRoleKey } = getSupabaseConfig()
    const response = await fetch(new URL(`/auth/v1/admin/users/${encodeURIComponent(tenant.created_by)}`, url), {
      headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` },
      signal: AbortSignal.timeout(15000),
    })
    if (response.ok) {
      const user = (await response.json()) as { email?: string }
      email = String(user.email || '').trim().toLowerCase()
    }
  }
  ownerEmailCache.set(tenantId, { email, at: now })
  return email
}

// A failed lookup counts as not super admin (the business then needs to pay)
export async function isSuperAdminTenant(tenantId: string, now = Date.now()) {
  try {
    return isSuperAdminEmail(await getTenantOwnerEmail(tenantId, now))
  } catch (error) {
    console.error('[superAdmins] no se pudo leer el dueño del negocio', { tenantId, error: error instanceof Error ? error.message : error })
    return false
  }
}
