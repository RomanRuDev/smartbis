import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeWeeklyHours, parseSettingsInput } from './appointments.js'

const validInput = {
  enabled: true,
  slotMinutes: 30,
  capacity: 5,
  timeZone: 'America/Hermosillo',
  bookingRequirements: 'Pide nombre completo, teléfono y correo.',
  weeklyHours: {
    mon: [{ start: '16:00', end: '19:00' }, { start: '09:00', end: '14:00' }],
    fri: [{ start: '09:00', end: '17:00' }],
    sat: [],
  },
}

test('las reglas válidas se guardan con los días ordenados y los cerrados vacíos', () => {
  const settings = parseSettingsInput(validInput)
  assert.equal(settings.slotMinutes, 30)
  assert.equal(settings.capacity, 5)
  assert.deepEqual(settings.weeklyHours.mon, [{ start: '09:00', end: '14:00' }, { start: '16:00', end: '19:00' }])
  assert.deepEqual(settings.weeklyHours.tue, [])
  assert.deepEqual(settings.weeklyHours.sun, [])
})

test('rechaza horarios encimados, al revés o con formato incorrecto', () => {
  assert.throws(() => normalizeWeeklyHours({ mon: [{ start: '09:00', end: '12:00' }, { start: '11:00', end: '13:00' }] }), /enciman/)
  assert.throws(() => normalizeWeeklyHours({ tue: [{ start: '17:00', end: '09:00' }] }), /después/)
  assert.throws(() => normalizeWeeklyHours({ wed: [{ start: '9am', end: '17:00' }] }), /formato/)
})

test('rechaza duración, personas o zona horaria fuera de rango', () => {
  assert.throws(() => parseSettingsInput({ ...validInput, slotMinutes: 0 }), /duración/)
  assert.throws(() => parseSettingsInput({ ...validInput, capacity: 0 }), /personas/)
  assert.throws(() => parseSettingsInput({ ...validInput, capacity: 2.5 }), /personas/)
  assert.throws(() => parseSettingsInput({ ...validInput, timeZone: 'Marte/Olympus' }), /zona horaria/)
})

test('los servicios solo se aceptan de la lista, sin repetir y en su orden', async () => {
  const { APPOINTMENT_SERVICES } = await import('./appointmentServices.js')
  assert.equal(APPOINTMENT_SERVICES.length, 53)
  const settings = parseSettingsInput({ ...validInput, serviceTypes: ['Masaje relajante', 'Corte de cabello', 'Masaje relajante'] })
  assert.deepEqual(settings.serviceTypes, ['Corte de cabello', 'Masaje relajante'])
  assert.throws(() => parseSettingsInput({ ...validInput, serviceTypes: ['Lavado de autos espacial'] }), /no está en la lista/)
})

test('la dirección es opcional y los datos para agendar son obligatorios', async () => {
  const { MAX_ADDRESS_LENGTH } = await import('./appointmentServices.js')
  const settings = parseSettingsInput({ ...validInput, address: '  Av. Juárez 120, Centro  ' })
  assert.equal(settings.address, 'Av. Juárez 120, Centro')
  assert.throws(() => parseSettingsInput({ ...validInput, bookingRequirements: '   ' }), /qué datos debe pedir/)
  assert.throws(() => parseSettingsInput({ ...validInput, address: 'x'.repeat(MAX_ADDRESS_LENGTH + 1) }), /dirección/)
})

test('los horarios de un día salen de las reglas, sin los ya pasados y descontando lugares', async () => {
  const { buildDaySlots } = await import('./appointments.js')
  const settings = {
    slotMinutes: 30,
    capacity: 2,
    timeZone: 'America/Hermosillo',
    weeklyHours: { mon: [{ start: '09:00', end: '10:30' }], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] },
  }
  // Lunes 21 de diciembre de 2026, 9:10 en Hermosillo (UTC-7): el de 9:00 ya empezó
  const now = new Date('2026-12-21T16:10:00Z')
  const booked = [{ startsAt: '2026-12-21T16:30:00Z', endsAt: '2026-12-21T17:00:00Z', partySize: 2 }]
  const slots = buildDaySlots(settings, '2026-12-21', booked, now)
  assert.deepEqual(slots.map((slot) => [slot.start, slot.end, slot.remaining]), [['09:30', '10:00', 0], ['10:00', '10:30', 2]])
  assert.equal(slots[1].startsAt, '2026-12-21T17:00:00.000Z')
  // El martes está cerrado
  assert.deepEqual(buildDaySlots(settings, '2026-12-22', [], now), [])
})

test('una cita a mano pide nombre, teléfono válido y un servicio del negocio', async () => {
  const { parseManualAppointment } = await import('./appointments.js')
  const base = { date: '2026-12-21', start: '10:00', customerName: '  Ana   López ', customerPhone: '662 123 4567', serviceType: 'Corte de cabello' }
  const parsed = parseManualAppointment(base, ['Corte de cabello'])
  assert.equal(parsed.customerName, 'Ana López')
  assert.equal(parsed.customerEmail, null)
  assert.equal(parsed.partySize, 1)
  assert.throws(() => parseManualAppointment({ ...base, customerPhone: '12' }, []), /teléfono/)
  assert.throws(() => parseManualAppointment({ ...base, serviceType: 'Masaje relajante' }, ['Corte de cabello']), /servicio/)
  assert.throws(() => parseManualAppointment({ ...base, customerEmail: 'ana@' }, []), /correo/)
  // Sin servicios elegidos por el negocio, vale cualquiera de la lista
  assert.equal(parseManualAppointment({ ...base, serviceType: 'Masaje relajante' }, []).serviceType, 'Masaje relajante')
})
