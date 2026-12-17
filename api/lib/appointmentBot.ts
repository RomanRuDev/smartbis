// The bot and the agenda (Agenda / Citas):
// - Agenda off (not paid, expired or paused): the bot never books; it sends the
//   customer to an advisor with the business's contact.
// - Agenda on: the bot sees the services, the weekly hours, the free slots of
//   the coming days, the address and what it must ask; once the customer
//   confirms, it writes a hidden [AGENDAR_CITA] line that becomes an appointment
//   in the business's calendar here, after checking the slot again.
import { DateTime } from 'luxon'
import { normalizeText } from './searchIndex.js'
import {
  WEEKDAYS,
  createBotAppointment,
  getAppointmentSettings,
  getAvailabilityOverview,
  type Appointment,
  type AppointmentSettings,
  type AppointmentSlot,
  type DayAvailability,
  type Weekday,
} from './appointments.js'
import { getAppointmentsAccess } from './billing.js'

// Days of real availability the bot sees (today included)
export const AGENDA_DAYS_AHEAD = 21
// Messages back where an appointment talk still counts as going on
const RECENT_MESSAGES = 6

const APPOINTMENT_WORD = /\bcitas?\b/
const BOOKING_VERBS = /\b(?:agendar|agendo|agendame|agendarme|agendemos|agendad[ao]|reservar|reservo|reservame|reservarme|reservacion|reservaciones|reserva|apartar|aparto|apartame|apartarme|turno|turnos)\b/
// Reserving a seat in a course is enrollment, not an appointment
const COURSE_WORDS = /\b(?:curso|cursos|clase|clases|taller|talleres|diplomado|inscripcion|inscribirme|inscribo|cupo|cupos)\b/

function talksAboutAppointment(value: string) {
  const text = normalizeText(value)
  return APPOINTMENT_WORD.test(text) || (BOOKING_VERBS.test(text) && !COURSE_WORDS.test(text))
}

// The customer asks to book, or the recent conversation is about booking
export function isAppointmentConversation(message: string, history: Array<{ role: string; content: string }>) {
  if (talksAboutAppointment(message)) return true
  return history.slice(-RECENT_MESSAGES).some((item) => talksAboutAppointment(String(item.content || '')))
}

// Only booking, with no other question the documents should answer
export function isPureBookingRequest(message: string) {
  const text = normalizeText(message)
  return talksAboutAppointment(message) && !COURSE_WORDS.test(text) &&
    !/\b(?:precio|precios|costo|costos|cuesta|cuanto|vale|incluye|dura|duracion|donde|ubicacion|direccion|informacion|info|detalles|requisitos?|que es|en que consiste|promocion|descuento)\b/.test(text)
}

export type BotAgenda =
  | { active: false }
  | { active: true; settings: AppointmentSettings; days: DayAvailability[] }

// Whether the bot may book now: paid (or super admin) and switched on. Any
// failure reads as off, so the bot never offers what it cannot book.
export async function getBotAgenda(tenantId: string, now = new Date()): Promise<BotAgenda> {
  try {
    const [{ ready, settings }, access] = await Promise.all([getAppointmentSettings(tenantId), getAppointmentsAccess(tenantId, now)])
    if (!ready || !settings.enabled || !access.active) return { active: false }
    return { active: true, settings, days: await getAvailabilityOverview(tenantId, settings, AGENDA_DAYS_AHEAD, now) }
  } catch (error) {
    console.error('[agenda] no se pudo leer la agenda; el bot no agenda citas', { tenantId, error: error instanceof Error ? error.message : error })
    return { active: false }
  }
}

const DAY_NAMES: Record<Weekday, string> = {
  mon: 'lunes', tue: 'martes', wed: 'miércoles', thu: 'jueves', fri: 'viernes', sat: 'sábado', sun: 'domingo',
}

export function formatHour(time: string) {
  const [hours, minutes] = time.split(':').map(Number)
  const suffix = hours < 12 ? 'am' : 'pm'
  const display = hours % 12 === 0 ? 12 : hours % 12
  return `${display}:${String(minutes).padStart(2, '0')} ${suffix}`
}

function formatDay(date: string, timeZone: string) {
  return DateTime.fromISO(date, { zone: timeZone }).setLocale('es').toFormat("cccc d 'de' LLLL")
}

function joinSpanish(items: string[]) {
  return items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} y ${items[items.length - 1]}`
}

// "lunes a viernes: 9:00 am a 5:00 pm; sábado: 10:00 am a 2:00 pm; domingo: cerrado"
export function describeWeeklyHours(settings: Pick<AppointmentSettings, 'weeklyHours'>) {
  const describe = (day: Weekday) => settings.weeklyHours[day].length
    ? settings.weeklyHours[day].map((range) => `${formatHour(range.start)} a ${formatHour(range.end)}`).join(' y ')
    : 'cerrado'
  const groups: Array<{ days: Weekday[]; hours: string }> = []
  for (const day of WEEKDAYS) {
    const hours = describe(day)
    const last = groups[groups.length - 1]
    if (last && last.hours === hours) last.days.push(day)
    else groups.push({ days: [day], hours })
  }
  return groups.map((group) => {
    const first = DAY_NAMES[group.days[0]]
    const label = group.days.length === 1
      ? first
      : group.days.length === 2
        ? `${first} y ${DAY_NAMES[group.days[1]]}`
        : `${first} a ${DAY_NAMES[group.days[group.days.length - 1]]}`
    return `${label}: ${group.hours}`
  }).join('; ')
}

// Free time of one day as ranges ("9:00 am a 12:30 pm"), joining the free slots in a row
export function freeRanges(slots: AppointmentSlot[]) {
  const ranges: Array<{ start: string; end: string }> = []
  for (const slot of slots) {
    if (slot.remaining <= 0) continue
    const last = ranges[ranges.length - 1]
    if (last && last.end === slot.start) last.end = slot.end
    else ranges.push({ start: slot.start, end: slot.end })
  }
  return ranges
}

function describeDay(day: DayAvailability, settings: AppointmentSettings) {
  const label = formatDay(day.date, settings.timeZone)
  const weekday = WEEKDAYS[DateTime.fromISO(day.date, { zone: settings.timeZone }).weekday - 1]
  if (!settings.weeklyHours[weekday].length) return `- ${label}: cerrado`
  if (!day.slots.length) return `- ${label}: sin horarios (ya pasaron)`
  const ranges = freeRanges(day.slots)
  if (!ranges.length) return `- ${label}: LLENO, sin lugares`
  // The last start of each range: the time an appointment can begin at the latest
  const starts = ranges.map((range) => {
    const lastStart = day.slots.filter((slot) => slot.remaining > 0 && slot.start >= range.start && slot.end <= range.end).pop()
    return `${formatHour(range.start)} a ${formatHour(range.end)} (última cita a las ${formatHour(lastStart?.start || range.start)})`
  })
  return `- ${label}: libre de ${starts.join(' y de ')}`
}

// The rules the bot follows while the agenda is on
export function buildAgendaActiveBlock(agenda: Extract<BotAgenda, { active: true }>, now = new Date()) {
  const { settings, days } = agenda
  const today = DateTime.fromJSDate(now, { zone: settings.timeZone }).setLocale('es')
  const services = settings.serviceTypes.length ? joinSpanish(settings.serviceTypes) : 'no se eligieron; usa los servicios de la información del negocio'
  const lastDay = formatDay(days[days.length - 1]?.date || today.toISODate() as string, settings.timeZone)
  return `=== AGENDA DE CITAS (ACTIVA: PUEDES AGENDAR CITAS EN ESTE CHAT) ===
Hoy es ${today.toFormat("cccc d 'de' LLLL yyyy, h:mm a")} (zona ${settings.timeZone}).
Servicios con cita marcados por el negocio (referencia): ${services}.
También puedes agendar cualquier servicio o tratamiento que aparezca en la información del negocio y se atienda con cita (por ejemplo los de un documento de tratamientos o servicios). Llama al servicio como aparece en los documentos. No ofrezcas servicios que no estén ni en esta lista ni en los documentos.
Un servicio general de la lista (por ejemplo "Tratamiento estético", "Tratamiento facial" o "Tratamiento de verrugas") abarca todos los tratamientos de ese tipo que aparezcan en los documentos: ofrécelos y agéndalos con su nombre específico (por ejemplo "Hidrafacial"), no con el nombre general.
Duración de cada cita: ${settings.slotMinutes} minutos. Las citas empiezan cada ${settings.slotMinutes} minutos desde la hora de apertura de cada horario.
Horario semanal de citas: ${describeWeeklyHours(settings)}.
${settings.address ? `Dirección donde se atienden las citas: ${settings.address}` : 'Dirección: no está en la agenda; si la piden, usa solo la que aparezca en la información del negocio.'}

DISPONIBILIDAD REAL (ya descuenta las citas ocupadas; es la única fuente de horarios libres):
${days.map((day) => describeDay(day, settings)).join('\n')}

DATOS QUE DEBES PEDIR ANTES DE AGENDAR (instrucciones del negocio):
${settings.bookingRequirements}

CÓMO ATENDER UNA CITA:
1. Si pregunta qué horarios hay, resume el horario semanal (por ejemplo "de lunes a viernes de 9:00 am a 5:00 pm") y pregúntale qué día y hora le acomodan. No enumeres todos los días ni todas las horas.
2. Si propone un día y hora, revisa la DISPONIBILIDAD REAL: si está libre, dile que sí está disponible. Si no, ofrécele 2 o 3 horas libres de ese mismo día lo más cercanas antes o después. Si ese día está lleno o cerrado, recomiéndale el siguiente día con lugares y sus horas libres.
3. Solo ofreces horas exactas en que puede empezar una cita (múltiplos de ${settings.slotMinutes} minutos desde la apertura y no después de la "última cita"). No ofrezcas fechas pasadas ni posteriores al ${lastDay}; para fechas más lejanas di que puedes agendar hasta el ${lastDay}.
4. Acuerda con el cliente el servicio, el día y la hora exacta. Pide los datos indicados arriba que falten, sin volver a pedir los que ya dio en la conversación.
5. Con servicio, día, hora y todos los datos, resume la cita y pregunta si la confirmas. NO la agendes sin su confirmación.
6. Cuando el cliente confirme, responde con una confirmación breve y, al final, en una línea aparte, escribe EXACTAMENTE:
[AGENDAR_CITA]{"fecha":"AAAA-MM-DD","hora":"HH:MM","servicio":"...","nombre":"...","telefono":"...","correo":"...","personas":1,"notas":"","otros_datos":{}}[/AGENDAR_CITA]
   La hora va en formato de 24 horas (14:30). "correo" y "notas" van vacíos si no aplican. En "otros_datos" pon cualquier otro dato que el negocio pidió (por ejemplo {"edad":"30"}).
7. Nunca escribas esa línea sin la confirmación del cliente, con datos faltantes o con un horario que no esté libre. Nunca la menciones ni la expliques. Nunca digas que una cita ya quedó agendada si no escribes esa línea.
=== FIN AGENDA DE CITAS ===`
}

// The rules while the agenda is off: never book, send to an advisor
export function buildAgendaOffBlock(whatsapp: string) {
  return `=== AGENDA DE CITAS (NO DISPONIBLE EN ESTE CHAT) ===
No agendes, reserves ni apartes citas, no ofrezcas horarios disponibles y no pidas datos para una cita.
Si el cliente quiere agendar o reservar una cita, dile que para agendarla se comunique con un asesor ${whatsapp ? `por WhatsApp al ${whatsapp}` : 'usando el WhatsApp o teléfono del bloque [Datos del negocio] (si no aparece ninguno, solo dile que un asesor lo atenderá; no inventes un número)'}.
Responde normalmente las demás preguntas (servicios, precios, ubicación) con la información disponible.
=== FIN AGENDA DE CITAS ===`
}

export function buildAgendaOffReply(whatsapp: string) {
  return `Para agendar tu cita, por favor comunícate con un asesor por WhatsApp al ${whatsapp}. Con gusto te ayudará a encontrar el día y horario que mejor te acomode.`
}

// ===== The [AGENDAR_CITA] line =====

const BOOKING_MARKER = /\[AGENDAR_CITA\]([\s\S]*?)(?:\[\/AGENDAR_CITA\]|$)/i

export type BookingRequest = {
  date: string
  start: string
  serviceType: string
  customerName: string
  customerPhone: string
  customerEmail: string
  partySize: number
  notes: string
  extra: Record<string, unknown>
}

const text = (value: unknown, max: number) => String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, max)

// The booking the model wrote, and its reply without the line
export function extractBookingRequest(answer: string): { cleaned: string; request: BookingRequest | null; found: boolean } {
  const match = BOOKING_MARKER.exec(answer)
  const cleaned = answer.replace(/\[AGENDAR_CITA\][\s\S]*?(?:\[\/AGENDAR_CITA\]|$)/gi, '').replace(/\n{3,}/g, '\n\n').trim()
  if (!match) return { cleaned, request: null, found: false }
  let data: Record<string, unknown> = {}
  try {
    const json = match[1].slice(match[1].indexOf('{'), match[1].lastIndexOf('}') + 1)
    data = JSON.parse(json)
  } catch {
    return { cleaned, request: null, found: true }
  }
  const hour = /^(\d{1,2}):(\d{2})$/.exec(text(data.hora, 5))
  const extra = data.otros_datos && typeof data.otros_datos === 'object' && !Array.isArray(data.otros_datos)
    ? Object.fromEntries(Object.entries(data.otros_datos as Record<string, unknown>).slice(0, 20).map(([key, value]) => [text(key, 60), text(value, 300)]))
    : {}
  return {
    cleaned,
    found: true,
    request: {
      date: text(data.fecha, 10),
      start: hour ? `${hour[1].padStart(2, '0')}:${hour[2]}` : '',
      serviceType: text(data.servicio, 120),
      customerName: text(data.nombre, 120),
      customerPhone: text(data.telefono, 30),
      customerEmail: text(data.correo, 160).toLowerCase(),
      partySize: Math.max(1, Math.min(100, Math.floor(Number(data.personas) || 1))),
      notes: text(data.notas, 1000),
      extra,
    },
  }
}

// What is still missing, by the business's own instructions (name and service always)
export function missingBookingData(request: BookingRequest, requirements: string) {
  const asks = normalizeText(requirements)
  const missing: string[] = []
  if (!request.serviceType) missing.push('el servicio')
  if (!request.date || !request.start) missing.push('el día y la hora')
  if (request.customerName.length < 2) missing.push('tu nombre completo')
  const phoneDigits = request.customerPhone.replace(/\D/g, '').length
  if (/\b(?:telefono|celular|whatsapp)\b/.test(asks) && (phoneDigits < 7 || phoneDigits > 15)) missing.push('tu teléfono')
  if (/\b(?:correo|email|e mail|mail)\b/.test(asks) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(request.customerEmail)) missing.push('tu correo electrónico')
  return missing
}

// The model says the appointment is booked without writing the line
export function claimsBooked(answer: string) {
  return /\b(?:qued[oó]|queda|est[aá]|ha quedado|fue)\s+(?:ya\s+)?(?:agendad[ao]|reservad[ao]|registrad[ao]|confirmad[ao]|apartad[ao])\b|\b(?:agend[eé]|reserv[eé]|registr[eé]|apart[eé])\s+tu\s+cita\b/i.test(answer)
}

export type BookingContext = {
  // Saves the appointment (false: internal test chat or Messenger test mode)
  create: boolean
  psid?: string
  adId?: string
  adTitle?: string
  // Where the chat is; Messenger when not given
  channel?: 'messenger' | 'whatsapp'
}

export type BookingOutcome =
  | { status: 'booked'; reply: string; appointment: Appointment | null }
  | { status: 'missing'; reply: string }
  | { status: 'unavailable'; reply: string }

function confirmationReply(request: BookingRequest, settings: AppointmentSettings, startsAt: string | null, saved: boolean) {
  const starts = startsAt
    ? DateTime.fromISO(startsAt).setZone(settings.timeZone).setLocale('es')
    : DateTime.fromISO(`${request.date}T${request.start}`, { zone: settings.timeZone }).setLocale('es')
  const name = request.customerName.split(' ')[0]
  return [
    `¡Listo, ${name}! Tu cita de ${request.serviceType} quedó agendada para el ${starts.toFormat("cccc d 'de' LLLL")} a las ${formatHour(starts.toFormat('HH:mm'))}.`,
    settings.address ? `Te esperamos en: ${settings.address}` : '',
    saved ? '' : '(Prueba: esta cita no se guardó en el calendario.)',
  ].filter(Boolean).join('\n\n')
}

// Free hours of that day closest to the one asked, or the next days with room
function alternativesReply(request: BookingRequest, agenda: Extract<BotAgenda, { active: true }>) {
  const { settings, days } = agenda
  const asked = request.start ? Number(request.start.slice(0, 2)) * 60 + Number(request.start.slice(3)) : 0
  const sameDay = days.find((day) => day.date === request.date)
  const free = (sameDay?.slots || []).filter((slot) => slot.remaining >= request.partySize)
  if (free.length) {
    const minutes = (slot: AppointmentSlot) => Number(slot.start.slice(0, 2)) * 60 + Number(slot.start.slice(3))
    const closest = [...free].sort((a, b) => Math.abs(minutes(a) - asked) - Math.abs(minutes(b) - asked)).slice(0, 3)
      .sort((a, b) => minutes(a) - minutes(b))
    return `Lo siento, ese horario ya no está disponible. Ese mismo día ${formatDay(request.date, settings.timeZone)} tengo libre a las ${joinSpanish(closest.map((slot) => formatHour(slot.start)))}. ¿Te acomoda alguno?`
  }
  const next = days.filter((day) => day.date > request.date || !sameDay)
    .map((day) => ({ day, free: day.slots.filter((slot) => slot.remaining >= request.partySize) }))
    .find((entry) => entry.free.length)
  if (next) {
    const ranges = freeRanges(next.free).map((range) => `${formatHour(range.start)} a ${formatHour(range.end)}`)
    return `Lo siento, ese día ya no tengo lugares. El siguiente día con disponibilidad es el ${formatDay(next.day.date, settings.timeZone)}, de ${joinSpanish(ranges)}. ¿Qué hora te acomoda?`
  }
  return 'Lo siento, por ahora no tengo horarios disponibles en los próximos días. Un asesor te contactará para ayudarte a agendar.'
}

// Turns the model's [AGENDAR_CITA] into an appointment, checking the data and
// the slot again. The reply to the customer is always written here.
export async function completeBooking(
  tenantId: string,
  request: BookingRequest,
  agenda: Extract<BotAgenda, { active: true }>,
  context: BookingContext,
  now = new Date(),
): Promise<BookingOutcome> {
  const missing = missingBookingData(request, agenda.settings.bookingRequirements)
  if (missing.length) {
    return { status: 'missing', reply: `Para agendar tu cita solo me falta ${joinSpanish(missing)}. ¿Me lo compartes?` }
  }
  if (!context.create) {
    const day = agenda.days.find((candidate) => candidate.date === request.date)
    const slot = day?.slots.find((candidate) => candidate.start === request.start)
    if (!slot || slot.remaining < request.partySize) return { status: 'unavailable', reply: alternativesReply(request, agenda) }
    return { status: 'booked', reply: confirmationReply(request, agenda.settings, slot.startsAt, false), appointment: null }
  }
  try {
    const appointment = await createBotAppointment(tenantId, {
      date: request.date,
      start: request.start,
      serviceType: request.serviceType,
      customerName: request.customerName,
      customerPhone: request.customerPhone || null,
      customerEmail: request.customerEmail || null,
      partySize: request.partySize,
      notes: request.notes || null,
      details: request.extra,
      source: context.adId ? 'ad' : context.channel === 'whatsapp' ? 'whatsapp' : 'messenger',
      chatPsid: context.psid || null,
      adId: context.adId || null,
      adTitle: context.adTitle || null,
    }, now)
    console.log(`[agenda] cita agendada por el bot: tenant=${tenantId} psid=${context.psid || '-'} ${appointment.startsAt}`)
    return { status: 'booked', reply: confirmationReply(request, agenda.settings, appointment.startsAt, true), appointment }
  } catch (error) {
    const code = (error as { code?: string })?.code || ''
    if (/^appointment_slot_/.test(code) || code === 'appointments_invalid') {
      return { status: 'unavailable', reply: alternativesReply(request, agenda) }
    }
    throw error
  }
}
