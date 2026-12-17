// Agenda / Citas: the weekly rules of each business and its booked appointments
// (tables appointment_settings and appointments, see the 20261216 migration)
import { DateTime } from 'luxon'
import { AppError, isValidEmailFormat, normalizeEmail } from './accountSecurity.js'
import {
  APPOINTMENT_SERVICES,
  DEFAULT_BOOKING_REQUIREMENTS,
  MAX_ADDRESS_LENGTH,
  MAX_REQUIREMENTS_LENGTH,
} from './appointmentServices.js'
import { restRequest } from './supabaseRest.js'
import { getTenantTimeZone, resolveTimeZone } from './timeZone.js'

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const
export type Weekday = (typeof WEEKDAYS)[number]
export type TimeRange = { start: string; end: string }
export type WeeklyHours = Record<Weekday, TimeRange[]>

export type AppointmentSettings = {
  enabled: boolean
  slotMinutes: number
  capacity: number
  timeZone: string
  weeklyHours: WeeklyHours
  // Where the appointments take place (the bot gives it when asked)
  address: string
  // Services offered with an appointment, from APPOINTMENT_SERVICES
  serviceTypes: string[]
  // What the bot asks before booking
  bookingRequirements: string
  updatedAt: string | null
}

export type AppointmentSource = 'messenger' | 'ad' | 'whatsapp' | 'manual'
export type AppointmentStatus = 'confirmed' | 'cancelled' | 'completed' | 'no_show'

export type Appointment = {
  id: string
  startsAt: string
  endsAt: string
  status: AppointmentStatus
  customerName: string
  customerPhone: string | null
  customerEmail: string | null
  partySize: number
  notes: string | null
  details: Record<string, unknown>
  source: AppointmentSource
  chatPsid: string | null
  adId: string | null
  adTitle: string | null
  // One of the services the business offers with an appointment
  serviceType: string | null
  createdAt: string
}

type SettingsRow = {
  enabled: boolean
  slot_minutes: number
  capacity: number
  time_zone: string
  weekly_hours: unknown
  // Missing until the 20261218 migration adds them
  address?: string | null
  service_types?: unknown
  booking_requirements?: string | null
  updated_at: string | null
}

const BASE_COLUMNS = 'enabled,slot_minutes,capacity,time_zone,weekly_hours,updated_at'
const DETAIL_COLUMNS = 'address,service_types,booking_requirements'

type AppointmentRow = {
  id: string
  starts_at: string
  ends_at: string
  status: AppointmentStatus
  customer_name: string
  customer_phone: string | null
  customer_email: string | null
  party_size: number | null
  notes: string | null
  details: Record<string, unknown> | null
  source: AppointmentSource
  chat_psid: string | null
  ad_id: string | null
  ad_title: string | null
  // Missing until the 20261219 migration adds it
  service_type?: string | null
  created_at: string
}

const APPOINTMENT_COLUMNS = 'id,starts_at,ends_at,status,customer_name,customer_phone,customer_email,party_size,notes,details,source,chat_psid,ad_id,ad_title,created_at'

const MIN_SLOT_MINUTES = 5
const MAX_SLOT_MINUTES = 480
const MAX_CAPACITY = 100
const MAX_RANGES_PER_DAY = 6
// Longest calendar read at once (a month view shows up to 6 weeks)
const MAX_RANGE_DAYS = 62

// Monday to Friday, 9:00 to 17:00: what a business sees before saving anything
export function defaultWeeklyHours(): WeeklyHours {
  const workday = () => [{ start: '09:00', end: '17:00' }]
  return { mon: workday(), tue: workday(), wed: workday(), thu: workday(), fri: workday(), sat: [], sun: [] }
}

function defaultSettings(timeZone: string): AppointmentSettings {
  return {
    enabled: false,
    slotMinutes: 30,
    capacity: 1,
    timeZone,
    weeklyHours: defaultWeeklyHours(),
    address: '',
    serviceTypes: [],
    bookingRequirements: DEFAULT_BOOKING_REQUIREMENTS,
    updatedAt: null,
  }
}

// The detail columns (address, services, requirements) do not exist yet
function isMissingColumn(error: unknown) {
  const code = (error as { code?: string })?.code || ''
  return code === '42703' || code === 'PGRST204'
}

// Services from the app's list only, without repeats, in the list's order
export function normalizeServiceTypes(value: unknown, strict: boolean): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    if (strict) throw new AppError(400, 'Los servicios no tienen el formato correcto.', 'appointments_invalid')
    return []
  }
  const chosen = new Set(value.map((item) => String(item)))
  if (strict) {
    const unknown = [...chosen].find((item) => !APPOINTMENT_SERVICES.includes(item))
    if (unknown) throw new AppError(400, `"${unknown.slice(0, 60)}" no está en la lista de servicios.`, 'appointments_invalid')
  }
  return APPOINTMENT_SERVICES.filter((service) => chosen.has(service))
}

// The tables do not exist yet: the migration was not applied
function isMissingTable(error: unknown) {
  const code = (error as { code?: string })?.code || ''
  return code === 'PGRST205' || code === '42P01'
}

function minutesOf(time: string) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time)
  return match ? Number(match[1]) * 60 + Number(match[2]) : null
}

// Ranges of one day: valid "HH:MM" times, start before end, sorted and not overlapping
export function normalizeDayRanges(value: unknown, day: string): TimeRange[] {
  if (!Array.isArray(value)) return []
  if (value.length > MAX_RANGES_PER_DAY) {
    throw new AppError(400, `Máximo ${MAX_RANGES_PER_DAY} horarios por día.`, 'appointments_invalid')
  }
  const ranges = value.map((range) => {
    const start = String((range as TimeRange)?.start ?? '')
    const end = String((range as TimeRange)?.end ?? '')
    const from = minutesOf(start)
    const to = minutesOf(end)
    if (from === null || to === null) {
      throw new AppError(400, `Hay una hora con formato incorrecto en ${dayLabel(day)}.`, 'appointments_invalid')
    }
    if (to <= from) {
      throw new AppError(400, `En ${dayLabel(day)} la hora de fin debe ser después de la de inicio.`, 'appointments_invalid')
    }
    return { start, end, from, to }
  }).sort((a, b) => a.from - b.from)
  for (let index = 1; index < ranges.length; index++) {
    if (ranges[index].from < ranges[index - 1].to) {
      throw new AppError(400, `En ${dayLabel(day)} hay horarios que se enciman.`, 'appointments_invalid')
    }
  }
  return ranges.map(({ start, end }) => ({ start, end }))
}

const DAY_LABELS: Record<Weekday, string> = {
  mon: 'lunes', tue: 'martes', wed: 'miércoles', thu: 'jueves', fri: 'viernes', sat: 'sábado', sun: 'domingo',
}

function dayLabel(day: string) {
  return DAY_LABELS[day as Weekday] || day
}

export function normalizeWeeklyHours(value: unknown): WeeklyHours {
  const source = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  const result = {} as WeeklyHours
  for (const day of WEEKDAYS) result[day] = normalizeDayRanges(source[day], day)
  return result
}

function readStoredWeeklyHours(value: unknown): WeeklyHours {
  try {
    return normalizeWeeklyHours(value)
  } catch {
    return defaultWeeklyHours()
  }
}

function toSettings(row: SettingsRow): AppointmentSettings {
  return {
    enabled: row.enabled,
    slotMinutes: row.slot_minutes,
    capacity: row.capacity,
    timeZone: row.time_zone,
    weeklyHours: readStoredWeeklyHours(row.weekly_hours),
    address: String(row.address || ''),
    serviceTypes: normalizeServiceTypes(row.service_types, false),
    bookingRequirements: row.booking_requirements?.trim() ? row.booking_requirements : DEFAULT_BOOKING_REQUIREMENTS,
    updatedAt: row.updated_at,
  }
}

async function readSettingsRow(tenantId: string) {
  const query = (select: string) => ({ select, tenant_id: `eq.${tenantId}`, limit: '1' })
  try {
    const [row] = await restRequest<SettingsRow[]>('appointment_settings', { query: query(`${BASE_COLUMNS},${DETAIL_COLUMNS}`) })
    return row
  } catch (error) {
    // Before the 20261218 migration: the rules without the details
    if (!isMissingColumn(error)) throw error
    const [row] = await restRequest<SettingsRow[]>('appointment_settings', { query: query(BASE_COLUMNS) })
    return row
  }
}

// ready: false means the tables are missing; the page then explains it
export async function getAppointmentSettings(tenantId: string): Promise<{ ready: boolean; settings: AppointmentSettings }> {
  try {
    const row = await readSettingsRow(tenantId)
    if (row) return { ready: true, settings: toSettings(row) }
    return { ready: true, settings: defaultSettings(await getTenantTimeZone(tenantId)) }
  } catch (error) {
    if (!isMissingTable(error)) throw error
    return { ready: false, settings: defaultSettings(await getTenantTimeZone(tenantId)) }
  }
}

export function parseSettingsInput(input: unknown): Omit<AppointmentSettings, 'updatedAt'> {
  const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const slotMinutes = Number(body.slotMinutes)
  if (!Number.isInteger(slotMinutes) || slotMinutes < MIN_SLOT_MINUTES || slotMinutes > MAX_SLOT_MINUTES) {
    throw new AppError(400, `La duración de la cita debe ser de ${MIN_SLOT_MINUTES} a ${MAX_SLOT_MINUTES} minutos.`, 'appointments_invalid')
  }
  const capacity = Number(body.capacity)
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > MAX_CAPACITY) {
    throw new AppError(400, `Las personas por horario deben ser de 1 a ${MAX_CAPACITY}.`, 'appointments_invalid')
  }
  const timeZone = resolveTimeZone(String(body.timeZone || ''))
  if (!timeZone) {
    throw new AppError(400, 'La zona horaria no es correcta.', 'appointments_invalid')
  }
  const address = String(body.address ?? '').trim()
  if (address.length > MAX_ADDRESS_LENGTH) {
    throw new AppError(400, `La dirección puede tener hasta ${MAX_ADDRESS_LENGTH} caracteres.`, 'appointments_invalid')
  }
  const bookingRequirements = String(body.bookingRequirements ?? '').trim()
  if (!bookingRequirements) {
    throw new AppError(400, 'Escribe qué datos debe pedir el bot para agendar una cita.', 'appointments_invalid')
  }
  if (bookingRequirements.length > MAX_REQUIREMENTS_LENGTH) {
    throw new AppError(400, `Los datos para agendar pueden tener hasta ${MAX_REQUIREMENTS_LENGTH} caracteres.`, 'appointments_invalid')
  }
  return {
    enabled: body.enabled === true,
    slotMinutes,
    capacity,
    timeZone,
    weeklyHours: normalizeWeeklyHours(body.weeklyHours),
    address,
    serviceTypes: normalizeServiceTypes(body.serviceTypes, true),
    bookingRequirements,
  }
}

// canEnable: the business paid the agenda (Agenda de citas); without it the
// rules are saved paused
export async function saveAppointmentSettings(tenantId: string, input: unknown, updatedBy: string, canEnable: boolean) {
  const parsed = parseSettingsInput(input)
  const settings = { ...parsed, enabled: parsed.enabled && canEnable }
  try {
    const [row] = await restRequest<SettingsRow[]>('appointment_settings', {
      method: 'POST',
      query: { on_conflict: 'tenant_id' },
      headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
      body: {
        tenant_id: tenantId,
        enabled: settings.enabled,
        slot_minutes: settings.slotMinutes,
        capacity: settings.capacity,
        time_zone: settings.timeZone,
        weekly_hours: settings.weeklyHours,
        address: settings.address,
        service_types: settings.serviceTypes,
        // The default text is kept as null, so a better default later reaches everyone who never changed it
        booking_requirements: settings.bookingRequirements === DEFAULT_BOOKING_REQUIREMENTS ? null : settings.bookingRequirements,
        updated_by: updatedBy,
        updated_at: new Date().toISOString(),
      },
    })
    return toSettings(row)
  } catch (error) {
    if (isMissingTable(error)) {
      throw new AppError(503, 'La agenda aún no está lista: faltan sus tablas en la base de datos.', 'appointments_not_ready')
    }
    if (isMissingColumn(error)) {
      throw new AppError(503, 'Falta agregar la dirección, los servicios y los datos para agendar a la base de datos (migración 20261218).', 'appointments_not_ready')
    }
    throw error
  }
}

// Turns the agenda on or off, keeping its rules. A business that never saved
// rules gets the default ones (Monday to Friday, 9 to 17).
// Who may turn it on (paid agenda) is checked by the caller.
export async function setAppointmentsEnabled(tenantId: string, enabled: boolean, updatedBy: string) {
  const updatedAt = new Date().toISOString()
  try {
    const [existing] = await restRequest<Array<{ tenant_id: string }>>('appointment_settings', {
      query: { select: 'tenant_id', tenant_id: `eq.${tenantId}`, limit: '1' },
    })
    if (existing) {
      await restRequest('appointment_settings', {
        method: 'PATCH',
        query: { tenant_id: `eq.${tenantId}` },
        body: { enabled, updated_by: updatedBy, updated_at: updatedAt },
        headers: { Prefer: 'return=minimal' },
      })
      return
    }
    const defaults = defaultSettings(await getTenantTimeZone(tenantId))
    await restRequest('appointment_settings', {
      method: 'POST',
      query: { on_conflict: 'tenant_id' },
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: {
        tenant_id: tenantId,
        enabled,
        slot_minutes: defaults.slotMinutes,
        capacity: defaults.capacity,
        time_zone: defaults.timeZone,
        weekly_hours: defaults.weeklyHours,
        updated_by: updatedBy,
        updated_at: updatedAt,
      },
    })
  } catch (error) {
    if (isMissingTable(error)) {
      throw new AppError(503, 'La agenda aún no está lista: faltan sus tablas en la base de datos.', 'appointments_not_ready')
    }
    throw error
  }
}

function toAppointment(row: AppointmentRow): Appointment {
  return {
    id: row.id,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    status: row.status,
    customerName: row.customer_name,
    customerPhone: row.customer_phone,
    customerEmail: row.customer_email,
    partySize: row.party_size || 1,
    notes: row.notes,
    details: row.details || {},
    source: row.source,
    chatPsid: row.chat_psid,
    adId: row.ad_id,
    adTitle: row.ad_title,
    serviceType: row.service_type || null,
    createdAt: row.created_at,
  }
}

// Rows overlapping [from, to), with the service once the 20261219 migration added it
async function readAppointmentRows(tenantId: string, from: Date, to: Date, extra: Record<string, string> = {}) {
  const query = (select: string) => ({
    select,
    tenant_id: `eq.${tenantId}`,
    and: `(starts_at.lt.${to.toISOString()},ends_at.gt.${from.toISOString()})`,
    order: 'starts_at.asc',
    limit: '2000',
    ...extra,
  })
  try {
    return await restRequest<AppointmentRow[]>('appointments', { query: query(`${APPOINTMENT_COLUMNS},service_type`) })
  } catch (error) {
    if (!isMissingColumn(error)) throw error
    return restRequest<AppointmentRow[]>('appointments', { query: query(APPOINTMENT_COLUMNS) })
  }
}

// Appointments that overlap [from, to); an empty list while the tables are missing
export async function listAppointments(tenantId: string, fromValue: unknown, toValue: unknown): Promise<Appointment[]> {
  const from = new Date(String(fromValue || ''))
  const to = new Date(String(toValue || ''))
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) {
    throw new AppError(400, 'El rango de fechas no es correcto.', 'appointments_invalid')
  }
  if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * 86_400_000) {
    throw new AppError(400, `El rango de fechas no puede pasar de ${MAX_RANGE_DAYS} días.`, 'appointments_invalid')
  }
  try {
    const rows = await readAppointmentRows(tenantId, from, to)
    return rows.map(toAppointment)
  } catch (error) {
    if (isMissingTable(error)) return []
    throw error
  }
}

// ===== Time slots and appointments registered by hand =====

export type AppointmentSlot = {
  // "HH:MM" in the business's time zone
  start: string
  end: string
  startsAt: string
  endsAt: string
  // Places left (capacity minus the people already booked)
  remaining: number
}

type BookedPlace = { startsAt: string; endsAt: string; partySize: number }

// Bookings that hold a place: confirmed or already attended
const PLACE_STATUSES = 'in.(confirmed,completed)'
// How far ahead an appointment can be booked
const MAX_DAYS_AHEAD = 366
const MAX_NAME_LENGTH = 120
const MAX_PHONE_LENGTH = 30
const MAX_NOTES_LENGTH = 1000

function parseDay(value: unknown, timeZone: string) {
  const text = String(value || '')
  const day = /^\d{4}-\d{2}-\d{2}$/.test(text) ? DateTime.fromISO(text, { zone: timeZone }) : null
  if (!day || !day.isValid) throw new AppError(400, 'La fecha no es correcta.', 'appointments_invalid')
  return day.startOf('day')
}

// The slots of one day from the weekly rules: each range is cut into pieces of
// the appointment's length, from its start. Slots already started are left out.
export function buildDaySlots(
  settings: Pick<AppointmentSettings, 'slotMinutes' | 'capacity' | 'timeZone' | 'weeklyHours'>,
  dateValue: string,
  booked: BookedPlace[],
  now = new Date(),
): AppointmentSlot[] {
  const day = parseDay(dateValue, settings.timeZone)
  const weekday = WEEKDAYS[day.weekday - 1]
  const slots: AppointmentSlot[] = []
  for (const range of settings.weeklyHours[weekday] || []) {
    const from = minutesOf(range.start)
    const to = minutesOf(range.end)
    if (from === null || to === null) continue
    for (let minute = from; minute + settings.slotMinutes <= to; minute += settings.slotMinutes) {
      const starts = day.set({ hour: Math.floor(minute / 60), minute: minute % 60 })
      const ends = starts.plus({ minutes: settings.slotMinutes })
      if (starts.toMillis() <= now.getTime()) continue
      const taken = booked
        .filter((place) => Date.parse(place.startsAt) < ends.toMillis() && Date.parse(place.endsAt) > starts.toMillis())
        .reduce((total, place) => total + (place.partySize || 1), 0)
      slots.push({
        start: starts.toFormat('HH:mm'),
        end: ends.toFormat('HH:mm'),
        startsAt: starts.toUTC().toISO() as string,
        endsAt: ends.toUTC().toISO() as string,
        remaining: Math.max(0, settings.capacity - taken),
      })
    }
  }
  return slots
}

export async function getDaySlots(tenantId: string, dateValue: unknown, now = new Date()) {
  const { ready, settings } = await getAppointmentSettings(tenantId)
  if (!ready) throw new AppError(503, 'La agenda aún no está lista: faltan sus tablas en la base de datos.', 'appointments_not_ready')
  const day = parseDay(dateValue, settings.timeZone)
  const today = DateTime.fromJSDate(now, { zone: settings.timeZone }).startOf('day')
  if (day < today) throw new AppError(400, 'Elige una fecha de hoy en adelante.', 'appointments_invalid')
  if (day.diff(today, 'days').days > MAX_DAYS_AHEAD) {
    throw new AppError(400, 'Solo se pueden agendar citas hasta un año adelante.', 'appointments_invalid')
  }
  const rows = await readAppointmentRows(tenantId, day.toJSDate(), day.plus({ days: 1 }).toJSDate(), { status: PLACE_STATUSES })
  const booked = rows.map((row) => ({ startsAt: row.starts_at, endsAt: row.ends_at, partySize: row.party_size || 1 }))
  return {
    date: day.toISODate() as string,
    timeZone: settings.timeZone,
    capacity: settings.capacity,
    slots: buildDaySlots(settings, day.toISODate() as string, booked, now),
  }
}

// Customer data of an appointment registered by hand
export function parseManualAppointment(input: unknown, offeredServices: string[]) {
  const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const customerName = String(body.customerName ?? '').trim().replace(/\s+/g, ' ')
  if (customerName.length < 2) throw new AppError(400, 'Escribe el nombre del cliente.', 'appointments_invalid')
  if (customerName.length > MAX_NAME_LENGTH) throw new AppError(400, `El nombre puede tener hasta ${MAX_NAME_LENGTH} caracteres.`, 'appointments_invalid')

  const customerPhone = String(body.customerPhone ?? '').trim()
  const phoneDigits = customerPhone.replace(/\D/g, '')
  if (phoneDigits.length < 7 || phoneDigits.length > 15 || customerPhone.length > MAX_PHONE_LENGTH || /[^\d\s()+.-]/.test(customerPhone)) {
    throw new AppError(400, 'Escribe un teléfono válido (de 7 a 15 dígitos).', 'appointments_invalid')
  }

  const rawEmail = String(body.customerEmail ?? '').trim()
  const customerEmail = rawEmail ? normalizeEmail(rawEmail) : null
  if (customerEmail && !isValidEmailFormat(customerEmail)) {
    throw new AppError(400, 'El correo del cliente no es válido.', 'appointments_invalid')
  }

  // The business's services; any of the list while it has not chosen them
  const serviceType = String(body.serviceType ?? '').trim()
  const allowed = offeredServices.length ? offeredServices : APPOINTMENT_SERVICES
  if (!serviceType || !allowed.includes(serviceType)) {
    throw new AppError(400, 'Elige el servicio de la cita.', 'appointments_invalid')
  }

  const partySize = Number(body.partySize ?? 1)
  if (!Number.isInteger(partySize) || partySize < 1) {
    throw new AppError(400, 'Las personas de la cita deben ser 1 o más.', 'appointments_invalid')
  }

  const notes = String(body.notes ?? '').trim()
  if (notes.length > MAX_NOTES_LENGTH) throw new AppError(400, `Las notas pueden tener hasta ${MAX_NOTES_LENGTH} caracteres.`, 'appointments_invalid')

  const start = String(body.start ?? '')
  if (minutesOf(start) === null) throw new AppError(400, 'Elige el horario de la cita.', 'appointments_invalid')

  return { date: body.date, start, customerName, customerPhone, customerEmail, serviceType, partySize, notes: notes || null }
}

// The slot that starts at `start` on that day, if it has room for the party;
// otherwise a 409 saying why
async function findBookableSlot(tenantId: string, date: unknown, start: string, partySize: number, now: Date) {
  const { slots } = await getDaySlots(tenantId, date, now)
  const slot = slots.find((candidate) => candidate.start === start)
  if (!slot) {
    throw new AppError(409, 'Ese horario no está disponible. Elige otro de la lista.', 'appointment_slot_unavailable')
  }
  if (slot.remaining < partySize) {
    throw new AppError(
      409,
      slot.remaining === 0
        ? 'Ese horario ya está lleno. Elige otro.'
        : `En ese horario solo quedan ${slot.remaining} ${slot.remaining === 1 ? 'lugar' : 'lugares'}.`,
      slot.remaining === 0 ? 'appointment_slot_full' : 'appointment_slot_short',
    )
  }
  return slot
}

async function insertAppointment(body: Record<string, unknown>) {
  try {
    const [row] = await restRequest<AppointmentRow[]>('appointments', {
      method: 'POST',
      query: { select: `${APPOINTMENT_COLUMNS},service_type` },
      headers: { Prefer: 'return=representation' },
      body,
    })
    return toAppointment(row)
  } catch (error) {
    if (isMissingColumn(error)) {
      throw new AppError(503, 'Falta agregar el servicio de las citas a la base de datos (migración 20261219).', 'appointments_not_ready')
    }
    throw error
  }
}

// An appointment registered by the business, only in one of its free slots
export async function createManualAppointment(tenantId: string, input: unknown, createdBy: string, now = new Date()) {
  const { settings } = await getAppointmentSettings(tenantId)
  const data = parseManualAppointment(input, settings.serviceTypes)
  const slot = await findBookableSlot(tenantId, data.date, data.start, data.partySize, now)
  return insertAppointment({
    tenant_id: tenantId,
    starts_at: slot.startsAt,
    ends_at: slot.endsAt,
    status: 'confirmed',
    customer_name: data.customerName,
    customer_phone: data.customerPhone,
    customer_email: data.customerEmail,
    party_size: data.partySize,
    notes: data.notes,
    service_type: data.serviceType,
    source: 'manual',
    created_by: createdBy,
  })
}

// ===== For the bot =====

export type DayAvailability = { date: string; slots: AppointmentSlot[] }

// Free slots of the next days (today included), from the weekly rules and the bookings
export async function getAvailabilityOverview(
  tenantId: string,
  settings: AppointmentSettings,
  days: number,
  now = new Date(),
): Promise<DayAvailability[]> {
  const today = DateTime.fromJSDate(now, { zone: settings.timeZone }).startOf('day')
  const rows = await readAppointmentRows(tenantId, today.toJSDate(), today.plus({ days }).toJSDate(), { status: PLACE_STATUSES })
  const booked = rows.map((row) => ({ startsAt: row.starts_at, endsAt: row.ends_at, partySize: row.party_size || 1 }))
  return Array.from({ length: days }, (_, offset) => {
    const date = today.plus({ days: offset }).toISODate() as string
    return { date, slots: buildDaySlots(settings, date, booked, now) }
  })
}

export type BotAppointmentInput = {
  date: string
  start: string
  serviceType: string
  customerName: string
  customerPhone: string | null
  customerEmail: string | null
  partySize: number
  notes: string | null
  details: Record<string, unknown>
  source: AppointmentSource
  chatPsid: string | null
  adId: string | null
  adTitle: string | null
}

// An appointment the bot agreed with a customer. The same customer, day and
// hour already booked is returned as it is (a reply sent twice books once).
export async function createBotAppointment(tenantId: string, input: BotAppointmentInput, now = new Date()) {
  if (input.chatPsid) {
    const { settings } = await getAppointmentSettings(tenantId)
    const day = parseDay(input.date, settings.timeZone)
    const startMinutes = minutesOf(input.start)
    if (startMinutes !== null) {
      const startsAt = day.set({ hour: Math.floor(startMinutes / 60), minute: startMinutes % 60 }).toUTC().toISO() as string
      const existing = (await readAppointmentRows(tenantId, new Date(startsAt), new Date(Date.parse(startsAt) + 60_000), {
        status: PLACE_STATUSES,
        chat_psid: `eq.${input.chatPsid}`,
      })).find((row) => Date.parse(row.starts_at) === Date.parse(startsAt))
      if (existing) return toAppointment(existing)
    }
  }
  const slot = await findBookableSlot(tenantId, input.date, input.start, input.partySize, now)
  return insertAppointment({
    tenant_id: tenantId,
    starts_at: slot.startsAt,
    ends_at: slot.endsAt,
    status: 'confirmed',
    customer_name: input.customerName,
    customer_phone: input.customerPhone,
    customer_email: input.customerEmail,
    party_size: input.partySize,
    notes: input.notes,
    details: input.details,
    service_type: input.serviceType,
    source: input.source,
    chat_psid: input.chatPsid,
    ad_id: input.adId,
    ad_title: input.adTitle,
    created_by: 'bot',
  })
}
