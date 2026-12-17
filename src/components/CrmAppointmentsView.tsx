import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import FullCalendar from '@fullcalendar/react'
import dayGridPlugin from '@fullcalendar/daygrid'
import timeGridPlugin from '@fullcalendar/timegrid'
import listPlugin from '@fullcalendar/list'
import interactionPlugin, { type DateClickArg } from '@fullcalendar/interaction'
import luxonPlugin from '@fullcalendar/luxon3'
import esLocale from '@fullcalendar/core/locales/es'
import type { EventClickArg, EventContentArg, EventInput, EventSourceFuncArg } from '@fullcalendar/core'
import { DateTime } from 'luxon'
import {
  CalendarClock,
  CalendarDays,
  Clock,
  Copy,
  Briefcase,
  CalendarPlus,
  Loader2,
  Check,
  ClipboardList,
  Globe2,
  MapPin,
  RotateCcw,
  Search,
  Hash,
  Mail,
  Megaphone,
  MessageCircle,
  Minus,
  NotebookText,
  Phone,
  Plus,
  Save,
  Lock,
  Trash2,
  UserPlus,
  Users,
  X,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { APPOINTMENTS_PACK } from '@/lib/plans'
import PlanCard from '@/components/PlanCard'
import {
  ApiError,
  APPOINTMENT_WEEKDAYS,
  createAppointment,
  getAppointmentSettings,
  getAppointmentSlots,
  listAppointments,
  saveAppointmentSettings,
  setAppointmentsEnabled,
  startPlanCheckout,
  type AppointmentsAccess,
  type AppointmentSlot,
  type NewAppointment,
  type Appointment,
  type AppointmentSettings,
  type AppointmentSource,
  type AppointmentStatus,
  type AppointmentTimeRange,
  type AppointmentWeekday,
  type AppointmentWeeklyHours,
} from '@/lib/api'
import {
  APPOINTMENT_SERVICE_GROUPS,
  APPOINTMENT_SERVICES,
  DEFAULT_BOOKING_REQUIREMENTS,
  MAX_ADDRESS_LENGTH,
  MAX_REQUIREMENTS_LENGTH,
} from '../../api/lib/appointmentServices'
import './appointmentsCalendar.css'

type Props = {
  // Owner and CS admins edit the rules; CS agents only look
  canEdit: boolean
  // Only the account owner pays (Stripe checkout)
  canBuy: boolean
  // Opens the plans window of the profile (the agenda needs a plan in force)
  onViewPlans?: () => void
  // Opens the customer's conversation in Chats
  onOpenChat?: (psid: string) => void
}

type Draft = Omit<AppointmentSettings, 'updatedAt'>

const DAY_NAMES: Record<AppointmentWeekday, string> = {
  mon: 'Lunes',
  tue: 'Martes',
  wed: 'Miércoles',
  thu: 'Jueves',
  fri: 'Viernes',
  sat: 'Sábado',
  sun: 'Domingo',
}

// FullCalendar counts days from Sunday = 0
const DAY_INDEX: Record<AppointmentWeekday, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 }

const WEEKDAY_PRESETS: Array<{ label: string; days: AppointmentWeekday[] }> = [
  { label: 'Lun a Vie', days: ['mon', 'tue', 'wed', 'thu', 'fri'] },
  { label: 'Lun a Sáb', days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'] },
  { label: 'Todos los días', days: [...APPOINTMENT_WEEKDAYS] },
]

const DURATION_PRESETS = [15, 30, 45, 60, 90]
const MAX_CAPACITY = 100
const MAX_RANGES_PER_DAY = 6
const DEFAULT_RANGE: AppointmentTimeRange = { start: '09:00', end: '17:00' }

const TIME_ZONES = [
  { value: 'America/Hermosillo', label: 'Sonora (Hermosillo)' },
  { value: 'America/Mexico_City', label: 'Centro (Ciudad de México)' },
  { value: 'America/Monterrey', label: 'Monterrey' },
  { value: 'America/Mazatlan', label: 'Pacífico (Mazatlán)' },
  { value: 'America/Chihuahua', label: 'Chihuahua' },
  { value: 'America/Tijuana', label: 'Noroeste (Tijuana)' },
  { value: 'America/Cancun', label: 'Sureste (Cancún)' },
]

const SOURCE_INFO: Record<AppointmentSource, { label: string; Icon: typeof MessageCircle; dot: string }> = {
  messenger: { label: 'Chat de Messenger', Icon: MessageCircle, dot: 'bg-[#1090D0]' },
  ad: { label: 'Anuncio de Facebook', Icon: Megaphone, dot: 'bg-violet-500' },
  whatsapp: { label: 'WhatsApp', Icon: Phone, dot: 'bg-emerald-500' },
  manual: { label: 'Registrada a mano', Icon: UserPlus, dot: 'bg-slate-400' },
}

const STATUS_INFO: Record<AppointmentStatus, { label: string; className: string }> = {
  confirmed: { label: 'Confirmada', className: 'border-emerald-400/30 bg-emerald-400/15 text-emerald-200' },
  completed: { label: 'Completada', className: 'border-sky-400/30 bg-sky-400/15 text-sky-200' },
  cancelled: { label: 'Cancelada', className: 'border-rose-400/30 bg-rose-400/15 text-rose-200' },
  no_show: { label: 'No asistió', className: 'border-amber-400/30 bg-amber-400/15 text-amber-200' },
}

function emptyWeek(): AppointmentWeeklyHours {
  return { mon: [], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] }
}

function toDraft(settings: AppointmentSettings): Draft {
  return {
    enabled: settings.enabled,
    slotMinutes: settings.slotMinutes,
    capacity: settings.capacity,
    timeZone: settings.timeZone,
    weeklyHours: { ...emptyWeek(), ...settings.weeklyHours },
    address: settings.address || '',
    serviceTypes: settings.serviceTypes || [],
    bookingRequirements: settings.bookingRequirements || DEFAULT_BOOKING_REQUIREMENTS,
  }
}

function minutesOf(time: string) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time)
  return match ? Number(match[1]) * 60 + Number(match[2]) : null
}

function timeOf(minutes: number) {
  const clamped = Math.max(0, Math.min(24 * 60, minutes))
  return `${String(Math.floor(clamped / 60)).padStart(2, '0')}:${String(clamped % 60).padStart(2, '0')}`
}

// Same check the server makes: valid times, start before end, no overlaps
function dayError(ranges: AppointmentTimeRange[]) {
  const parsed = ranges.map((range) => ({ from: minutesOf(range.start), to: minutesOf(range.end) }))
  if (parsed.some((range) => range.from === null || range.to === null)) return 'Completa las horas.'
  if (parsed.some((range) => (range.to as number) <= (range.from as number))) return 'La hora de fin debe ser después de la de inicio.'
  const sorted = [...parsed].sort((a, b) => (a.from as number) - (b.from as number))
  for (let index = 1; index < sorted.length; index++) {
    if ((sorted[index].from as number) < (sorted[index - 1].to as number)) return 'Hay horarios que se enciman.'
  }
  return ''
}

function slotsInDay(ranges: AppointmentTimeRange[], slotMinutes: number) {
  if (!slotMinutes || slotMinutes < 1) return 0
  return ranges.reduce((total, range) => {
    const from = minutesOf(range.start)
    const to = minutesOf(range.end)
    if (from === null || to === null || to <= from) return total
    return total + Math.floor((to - from) / slotMinutes)
  }, 0)
}

function formatDuration(minutes: number) {
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest ? `${hours} h ${rest} min` : `${hours} h`
}

function formatHour(time: string) {
  const minutes = minutesOf(time)
  if (minutes === null) return time
  const hours = Math.floor(minutes / 60)
  const suffix = hours < 12 || hours === 24 ? 'am' : 'pm'
  const display = hours % 12 === 0 ? 12 : hours % 12
  const rest = minutes % 60
  return `${display}${rest ? `:${String(rest).padStart(2, '0')}` : ''} ${suffix}`
}

function detailLabel(key: string) {
  const text = key.replace(/[_-]+/g, ' ').trim()
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function detailValue(value: unknown) {
  if (value === null || value === undefined || value === '') return '—'
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

// Back from Stripe: ?pago=citas (paid) or ?pago=citas_cancelado
function readPaymentReturn() {
  const value = new URLSearchParams(window.location.search).get('pago')
  return value === 'citas' || value === 'citas_cancelado' ? value : null
}

// How long to wait for Stripe's notice of the payment before saying it is late
const PAYMENT_POLL_MS = 3000
const PAYMENT_POLL_TRIES = 10

export default function CrmAppointmentsView({ canEdit, canBuy, onViewPlans, onOpenChat }: Props) {
  const [access, setAccess] = useState<AppointmentsAccess | null>(null)
  const [switching, setSwitching] = useState(false)
  const [switchError, setSwitchError] = useState('')
  // Activating or pausing asks first; the change runs from that window
  const [confirmSwitch, setConfirmSwitch] = useState<{ enable: boolean; error: string } | null>(null)
  const [showPackModal, setShowPackModal] = useState(false)
  const [checkoutBusy, setCheckoutBusy] = useState(false)
  const [checkoutError, setCheckoutError] = useState('')
  const [paymentNotice, setPaymentNotice] = useState<'pending' | 'success' | 'late' | 'cancelled' | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [saved, setSaved] = useState<Draft | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveMessage, setSaveMessage] = useState('')
  const [saveError, setSaveError] = useState('')
  const [selected, setSelected] = useState<Appointment | null>(null)
  // New appointment window, with the day (and hour) it opens on
  const [newBooking, setNewBooking] = useState<{ date: string; start?: string } | null>(null)
  const [bookingNotice, setBookingNotice] = useState('')
  const [periodCount, setPeriodCount] = useState<number | null>(null)
  const [calendarError, setCalendarError] = useState('')
  const calendarRef = useRef<FullCalendar | null>(null)
  // Hours of a day while it is closed, so opening it again brings them back
  const closedDayMemory = useRef<Partial<AppointmentWeeklyHours>>({})

  const load = useCallback(async (options?: { silent?: boolean }) => {
    if (!options?.silent) {
      setLoading(true)
      setLoadError('')
    }
    try {
      const response = await getAppointmentSettings()
      const next = toDraft(response.settings)
      setSaved(next)
      setDraft(next)
      setAccess(response.access)
      return response.access
    } catch (error) {
      if (!options?.silent) setLoadError(error instanceof Error ? error.message : 'No se pudo cargar la agenda.')
      return null
    } finally {
      if (!options?.silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    const paymentReturn = readPaymentReturn()
    if (paymentReturn) window.history.replaceState(null, '', window.location.pathname)
    let cancelled = false
    let timer: number | undefined
    void (async () => {
      const firstAccess = await load()
      if (cancelled || paymentReturn !== 'citas') {
        if (paymentReturn === 'citas_cancelado') setPaymentNotice('cancelled')
        return
      }
      // The agenda turns on when Stripe tells the server, a few seconds after the payment
      if (firstAccess?.active) {
        setPaymentNotice('success')
        return
      }
      setPaymentNotice('pending')
      let tries = 0
      const poll = async () => {
        tries += 1
        const nextAccess = await load({ silent: true })
        if (cancelled) return
        if (nextAccess?.active) setPaymentNotice('success')
        else if (tries >= PAYMENT_POLL_TRIES) setPaymentNotice('late')
        else timer = window.setTimeout(() => void poll(), PAYMENT_POLL_MS)
      }
      timer = window.setTimeout(() => void poll(), PAYMENT_POLL_MS)
    })()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [load])

  // Paused → active needs the paid agenda; without it, the purchase window opens
  // and the switch stays paused until Stripe confirms the payment
  // With the paid agenda (or to pause), a confirmation window opens first
  function handleSwitch() {
    if (!draft || !canEdit || switching) return
    setSwitchError('')
    const enable = !draft.enabled
    if (enable && !access?.active) {
      setCheckoutError('')
      setShowPackModal(true)
      return
    }
    setConfirmSwitch({ enable, error: '' })
  }

  // Runs from the confirmation window, which closes by itself once it is done
  async function applySwitch() {
    if (!confirmSwitch || switching) return
    const { enable } = confirmSwitch
    setSwitching(true)
    setConfirmSwitch({ enable, error: '' })
    try {
      const response = await setAppointmentsEnabled(enable)
      setAccess(response.access)
      setSaved((current) => (current ? { ...current, enabled: response.enabled } : current))
      setDraft((current) => (current ? { ...current, enabled: response.enabled } : current))
      setConfirmSwitch(null)
    } catch (error) {
      // The paid days may have ended meanwhile: then the purchase window
      if (enable && error instanceof ApiError && error.code === 'appointments_plan_required') {
        setConfirmSwitch(null)
        setCheckoutError('')
        setShowPackModal(true)
      } else {
        setConfirmSwitch({ enable, error: error instanceof Error ? error.message : 'No se pudo cambiar la agenda.' })
      }
      void load({ silent: true })
    } finally {
      setSwitching(false)
    }
  }

  async function buyAppointmentsPack() {
    setCheckoutBusy(true)
    setCheckoutError('')
    try {
      const { url } = await startPlanCheckout(APPOINTMENTS_PACK.planId)
      // Stripe's payment page; it sends the customer back to this page
      window.location.assign(url)
    } catch (error) {
      setCheckoutError(error instanceof Error ? error.message : 'No se pudo abrir el pago.')
      setCheckoutBusy(false)
    }
  }

  useEffect(() => {
    if (!selected) return
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setSelected(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selected])

  const timeZone = draft?.timeZone || saved?.timeZone || 'America/Hermosillo'
  const hasChanges = Boolean(draft && saved && JSON.stringify(draft) !== JSON.stringify(saved))
  const dayErrors = useMemo(() => {
    const errors: Partial<Record<AppointmentWeekday, string>> = {}
    if (!draft) return errors
    for (const day of APPOINTMENT_WEEKDAYS) {
      const error = dayError(draft.weeklyHours[day])
      if (error) errors[day] = error
    }
    return errors
  }, [draft])
  const slotMinutesValid = Boolean(draft && Number.isInteger(draft.slotMinutes) && draft.slotMinutes >= 5 && draft.slotMinutes <= 480)
  const capacityValid = Boolean(draft && Number.isInteger(draft.capacity) && draft.capacity >= 1 && draft.capacity <= MAX_CAPACITY)
  const requirementsValid = Boolean(draft?.bookingRequirements.trim())
  const canSave = canEdit && hasChanges && !saving && slotMinutesValid && capacityValid && requirementsValid && Object.keys(dayErrors).length === 0

  const openDays = draft ? APPOINTMENT_WEEKDAYS.filter((day) => draft.weeklyHours[day].length > 0) : []
  const weeklySlots = draft && slotMinutesValid
    ? APPOINTMENT_WEEKDAYS.reduce((total, day) => total + slotsInDay(draft.weeklyHours[day], draft.slotMinutes), 0)
    : 0

  function updateDraft(change: (current: Draft) => Draft) {
    setDraft((current) => (current ? change(current) : current))
    setSaveMessage('')
    setSaveError('')
  }

  function setDayRanges(day: AppointmentWeekday, ranges: AppointmentTimeRange[]) {
    updateDraft((current) => ({ ...current, weeklyHours: { ...current.weeklyHours, [day]: ranges } }))
  }

  // Hours a day gets when it is opened: its own from before, or the first open day's
  function templateRanges(current: Draft, day?: AppointmentWeekday) {
    const remembered = day ? closedDayMemory.current[day] : undefined
    if (remembered?.length) return remembered.map((range) => ({ ...range }))
    const firstOpen = APPOINTMENT_WEEKDAYS.find((other) => current.weeklyHours[other].length > 0)
    const source = firstOpen ? current.weeklyHours[firstOpen] : [DEFAULT_RANGE]
    return source.map((range) => ({ ...range }))
  }

  function toggleDay(day: AppointmentWeekday) {
    if (!draft) return
    const ranges = draft.weeklyHours[day]
    if (ranges.length) {
      closedDayMemory.current[day] = ranges.map((range) => ({ ...range }))
      setDayRanges(day, [])
    } else {
      setDayRanges(day, templateRanges(draft, day))
    }
  }

  function applyPreset(days: AppointmentWeekday[]) {
    updateDraft((current) => {
      const template = templateRanges(current)
      const weeklyHours = emptyWeek()
      for (const day of APPOINTMENT_WEEKDAYS) {
        if (!days.includes(day)) {
          if (current.weeklyHours[day].length) closedDayMemory.current[day] = current.weeklyHours[day]
          continue
        }
        weeklyHours[day] = current.weeklyHours[day].length
          ? current.weeklyHours[day]
          : template.map((range) => ({ ...range }))
      }
      return { ...current, weeklyHours }
    })
  }

  function copyToOpenDays(source: AppointmentWeekday) {
    updateDraft((current) => {
      const weeklyHours = { ...current.weeklyHours }
      for (const day of APPOINTMENT_WEEKDAYS) {
        if (day !== source && weeklyHours[day].length) {
          weeklyHours[day] = current.weeklyHours[source].map((range) => ({ ...range }))
        }
      }
      return { ...current, weeklyHours }
    })
  }

  function updateRange(day: AppointmentWeekday, index: number, field: keyof AppointmentTimeRange, value: string) {
    if (!draft) return
    setDayRanges(day, draft.weeklyHours[day].map((range, position) => (position === index ? { ...range, [field]: value } : range)))
  }

  function addRange(day: AppointmentWeekday) {
    if (!draft) return
    const ranges = draft.weeklyHours[day]
    if (ranges.length >= MAX_RANGES_PER_DAY) return
    const lastEnd = minutesOf(ranges[ranges.length - 1]?.end || '') ?? 9 * 60
    const start = Math.min(lastEnd + 60, 22 * 60)
    setDayRanges(day, [...ranges, { start: timeOf(start), end: timeOf(Math.min(start + 120, 23 * 60 + 59)) }])
  }

  function removeRange(day: AppointmentWeekday, index: number) {
    if (!draft) return
    setDayRanges(day, draft.weeklyHours[day].filter((_, position) => position !== index))
  }

  async function handleSave() {
    if (!draft || !canSave) return
    setSaving(true)
    setSaveMessage('')
    setSaveError('')
    try {
      const response = await saveAppointmentSettings(draft)
      const next = toDraft(response.settings)
      setSaved(next)
      setDraft(next)
      setAccess(response.access)
      setSaveMessage('Disponibilidad guardada.')
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'No se pudo guardar la disponibilidad.')
    } finally {
      setSaving(false)
    }
  }

  // Shaded open hours in the week and day views, from the rules being edited
  const businessHours = useMemo(() => {
    if (!draft) return false
    const hours = APPOINTMENT_WEEKDAYS.flatMap((day) =>
      draft.weeklyHours[day]
        .filter((range) => minutesOf(range.start) !== null && minutesOf(range.end) !== null)
        .map((range) => ({ daysOfWeek: [DAY_INDEX[day]], startTime: range.start, endTime: range.end })),
    )
    return hours.length ? hours : false
  }, [draft])

  // Hours the week view shows: from an hour before opening to an hour after closing
  const visibleHours = useMemo(() => {
    const starts: number[] = []
    const ends: number[] = []
    for (const day of APPOINTMENT_WEEKDAYS) {
      for (const range of saved?.weeklyHours[day] || []) {
        const from = minutesOf(range.start)
        const to = minutesOf(range.end)
        if (from !== null && to !== null) {
          starts.push(from)
          ends.push(to)
        }
      }
    }
    if (!starts.length) return { min: '08:00:00', max: '20:00:00' }
    const min = Math.max(0, Math.floor(Math.min(...starts) / 60) * 60 - 60)
    const max = Math.min(24 * 60, Math.ceil(Math.max(...ends) / 60) * 60 + 60)
    return { min: `${timeOf(min)}:00`, max: max >= 24 * 60 ? '24:00:00' : `${timeOf(max)}:00` }
  }, [saved])

  const todayStart = DateTime.now().setZone(timeZone).toISODate() || undefined

  const fetchEvents = useCallback(async (info: EventSourceFuncArg): Promise<EventInput[]> => {
    try {
      const { appointments } = await listAppointments(new Date(info.startStr), new Date(info.endStr))
      setCalendarError('')
      setPeriodCount(appointments.filter((appointment) => appointment.status !== 'cancelled').length)
      return appointments.map((appointment) => ({
        id: appointment.id,
        title: appointment.customerName,
        start: appointment.startsAt,
        end: appointment.endsAt,
        classNames: ['sb-appointment', `sb-source-${appointment.source}`, `sb-status-${appointment.status}`],
        extendedProps: { appointment },
      }))
    } catch (error) {
      setCalendarError(error instanceof Error ? error.message : 'No se pudieron cargar las citas.')
      setPeriodCount(null)
      return []
    }
  }, [])

  function renderEvent(arg: EventContentArg) {
    const appointment = arg.event.extendedProps.appointment as Appointment
    const { Icon } = SOURCE_INFO[appointment.source] || SOURCE_INFO.manual
    const isList = arg.view.type.startsWith('list')
    const party = appointment.partySize > 1 ? <span className="shrink-0 opacity-80">· {appointment.partySize} pers.</span> : null
    if (isList) {
      return (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[13px] text-slate-100">
          <Icon className="h-3.5 w-3.5 shrink-0 text-[#5bbfe5]" />
          <span className="font-semibold">{appointment.customerName}</span>
          {appointment.serviceType ? <span className="text-slate-300">· {appointment.serviceType}</span> : null}
          {appointment.customerPhone ? <span className="text-slate-400">· {appointment.customerPhone}</span> : null}
          {party}
        </div>
      )
    }
    // Week and day: a block with the name, the service and the phone
    if (arg.view.type.startsWith('timeGrid')) {
      return (
        <div className="flex h-full min-w-0 flex-col gap-0.5 overflow-hidden px-1.5 py-1 text-[11px] leading-tight">
          <div className="flex min-w-0 items-center gap-1">
            <Icon className="h-3 w-3 shrink-0" />
            {arg.timeText ? <span className="shrink-0 font-bold">{arg.timeText}</span> : null}
            <span className="truncate font-semibold">{appointment.customerName}</span>
            {party}
          </div>
          {appointment.serviceType ? <span className="truncate opacity-90">{appointment.serviceType}</span> : null}
          {appointment.customerPhone ? <span className="truncate opacity-80">{appointment.customerPhone}</span> : null}
        </div>
      )
    }
    return (
      <div className="flex min-w-0 items-center gap-1.5 overflow-hidden px-1.5 py-0.5 text-[11px]">
        <Icon className="h-3 w-3 shrink-0" />
        {arg.timeText ? <span className="shrink-0 font-bold">{arg.timeText}</span> : null}
        <span className="truncate font-semibold">{appointment.customerName}</span>
        {appointment.serviceType ? <span className="truncate opacity-85">· {appointment.serviceType}</span> : null}
      </div>
    )
  }

  function handleEventClick(arg: EventClickArg) {
    arg.jsEvent.preventDefault()
    setSelected(arg.event.extendedProps.appointment as Appointment)
  }

  // A day of the month opens that day's hours; an hour of the week or day
  // opens the new appointment window at that time
  function handleDateClick(arg: DateClickArg) {
    if (arg.view.type === 'dayGridMonth') {
      calendarRef.current?.getApi().changeView('timeGridDay', arg.dateStr)
      return
    }
    if (arg.view.type.startsWith('timeGrid')) {
      setBookingNotice('')
      setNewBooking({ date: arg.dateStr.slice(0, 10), start: arg.dateStr.slice(11, 16) })
    }
  }

  function openNewBooking() {
    setBookingNotice('')
    setNewBooking({ date: todayStart || '' })
  }

  function handleBooked(appointment: Appointment) {
    setNewBooking(null)
    calendarRef.current?.getApi().refetchEvents()
    const starts = DateTime.fromISO(appointment.startsAt).setZone(timeZone).setLocale('es')
    setBookingNotice(`Cita de ${appointment.customerName} agendada el ${starts.toFormat("cccc d 'de' LLLL")} a las ${starts.toFormat('h:mm a')}.`)
  }

  const timeZoneOptions = TIME_ZONES.some((zone) => zone.value === timeZone)
    ? TIME_ZONES
    : [{ value: timeZone, label: timeZone }, ...TIME_ZONES]

  return (
    <section className="flex h-screen min-h-0 w-full max-w-full flex-col gap-4 overflow-hidden bg-[#0c2a47] px-4 py-4">
      <div className="tech-scrollbar grid min-h-0 flex-1 gap-4 overflow-y-auto xl:grid-cols-[minmax(340px,410px)_minmax(0,1fr)] xl:overflow-hidden">
        {/* Weekly availability */}
        <div className="flex min-h-0 flex-col overflow-hidden rounded-[20px] border border-[#1a3a5a] bg-[#0f3151] p-4">
          <div className="mb-4 flex shrink-0 items-start justify-between gap-3">
            <div>
              <h2 className="font-display text-[15px] font-bold text-white">Disponibilidad semanal</h2>
              <p className="text-[11px] text-slate-400">Se repite igual todas las semanas.</p>
            </div>
            {draft ? (
              <button
                type="button"
                role="switch"
                aria-checked={draft.enabled}
                disabled={!canEdit || switching}
                onClick={handleSwitch}
                className="flex shrink-0 items-center gap-2 rounded-[14px] border border-[#1e3e64]/70 bg-[#133558]/40 px-2.5 py-1.5 text-[11px] font-semibold text-slate-200 transition hover:border-[#2a5589] disabled:cursor-not-allowed disabled:opacity-60"
                title={access?.active ? 'Cuando esté activa, el bot podrá agendar citas en estos horarios' : 'Activar la agenda requiere el paquete Agenda de citas'}
              >
                <span className={cn('relative h-4 w-7 rounded-full transition', draft.enabled ? 'bg-emerald-500' : 'bg-slate-600')}>
                  <span className={cn('absolute top-0.5 h-3 w-3 rounded-full bg-white transition-all', draft.enabled ? 'left-3.5' : 'left-0.5')} />
                </span>
                {draft.enabled ? 'Agenda activa' : 'Agenda pausada'}
              </button>
            ) : null}
          </div>

          {paymentNotice ? (
            <div
              role="status"
              className={cn(
                'mb-3 flex shrink-0 items-start justify-between gap-2 rounded-[14px] border px-3 py-2.5 text-[11px] leading-relaxed',
                paymentNotice === 'success'
                  ? 'border-emerald-400/30 bg-emerald-400/10 text-emerald-100'
                  : paymentNotice === 'cancelled'
                    ? 'border-slate-400/25 bg-slate-400/10 text-slate-200'
                    : 'border-sky-400/30 bg-sky-400/10 text-sky-100',
              )}
            >
              <span>
                {paymentNotice === 'success'
                  ? '¡Pago recibido! Tu agenda ya está activa. Puedes pausarla y activarla cuando quieras.'
                  : paymentNotice === 'pending'
                    ? 'Confirmando tu pago con Stripe...'
                    : paymentNotice === 'late'
                      ? 'Tu pago se está confirmando. En unos minutos la agenda se activará sola; recarga la página para verla.'
                      : 'No se completó el pago. La agenda sigue pausada.'}
              </span>
              {paymentNotice !== 'pending' ? (
                <button type="button" aria-label="Cerrar aviso" onClick={() => setPaymentNotice(null)} className="shrink-0 opacity-70 transition hover:opacity-100">
                  <X className="h-3.5 w-3.5" />
                </button>
              ) : null}
            </div>
          ) : null}

          {switchError ? (
            <p className="mb-3 shrink-0 rounded-[14px] border border-rose-400/25 bg-rose-400/10 px-3 py-2 text-[11px] text-rose-100">{switchError}</p>
          ) : null}

          {access?.active && !access.unlimited && access.endsAt ? (
            <p className="mb-3 shrink-0 text-[11px] text-slate-400">
              Paquete Agenda de citas vigente hasta el{' '}
              <b className="text-slate-200">{DateTime.fromISO(access.endsAt).setLocale('es').toFormat("d 'de' LLLL yyyy")}</b>.
            </p>
          ) : null}

          {!canEdit ? (
            <p className="mb-3 shrink-0 rounded-[14px] border border-[#1e3e64]/70 bg-[#133558]/40 px-3 py-2 text-[11px] text-slate-300">
              Solo el propietario o un administrador puede cambiar la disponibilidad.
            </p>
          ) : null}

          {loading ? (
            <div className="flex flex-1 items-center justify-center text-[12px] text-slate-400">Cargando agenda...</div>
          ) : loadError || !draft ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center">
              <p className="text-[12px] text-rose-200">{loadError || 'No se pudo cargar la agenda.'}</p>
              <button
                type="button"
                onClick={() => void load()}
                className="rounded-xl bg-[#1090D0] px-4 py-2 text-[12px] font-bold text-white transition hover:bg-[#0c79ae]"
              >
                Reintentar
              </button>
            </div>
          ) : (
            <>
              <div className="tech-scrollbar min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
                {/* Rules that apply to every day */}
                <div className="space-y-3 rounded-[16px] border border-[#1e3e64]/70 bg-[#0b2641] p-3.5">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Reglas para todos los días</p>

                  <div className="space-y-1.5">
                    <label htmlFor="appointment-duration" className="flex items-center gap-1.5 text-[12px] font-semibold text-slate-200">
                      <Clock className="h-3.5 w-3.5 text-[#1090D0]" />
                      Duración de cada cita
                    </label>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {DURATION_PRESETS.map((minutes) => (
                        <button
                          key={minutes}
                          type="button"
                          disabled={!canEdit}
                          onClick={() => updateDraft((current) => ({ ...current, slotMinutes: minutes }))}
                          className={cn(
                            'rounded-[12px] border px-2.5 py-1 text-[11px] font-semibold transition disabled:cursor-not-allowed',
                            draft.slotMinutes === minutes
                              ? 'border-[#1090D0] bg-[#1090D0] text-white'
                              : 'border-[#1e3e64]/70 bg-[#133558]/40 text-slate-200 hover:border-[#2a5589] disabled:opacity-60',
                          )}
                        >
                          {formatDuration(minutes)}
                        </button>
                      ))}
                      <div className="flex items-center gap-1">
                        <input
                          id="appointment-duration"
                          type="number"
                          min={5}
                          max={480}
                          step={5}
                          disabled={!canEdit}
                          value={Number.isNaN(draft.slotMinutes) ? '' : draft.slotMinutes}
                          onChange={(event) => updateDraft((current) => ({ ...current, slotMinutes: event.target.valueAsNumber }))}
                          className="w-16 rounded-[12px] border border-[#1a3a5a] bg-[#0f3151] px-2 py-1 text-center text-[12px] text-slate-100 outline-none focus:border-[#1090D0]/60 disabled:opacity-60"
                        />
                        <span className="text-[11px] text-slate-400">min</span>
                      </div>
                    </div>
                    {!slotMinutesValid ? <p className="text-[11px] text-rose-300">Escribe de 5 a 480 minutos.</p> : null}
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="appointment-capacity" className="flex items-center gap-1.5 text-[12px] font-semibold text-slate-200">
                      <Users className="h-3.5 w-3.5 text-[#1090D0]" />
                      Personas por horario
                    </label>
                    <div className="flex items-center gap-3">
                      <div className="flex items-center overflow-hidden rounded-[12px] border border-[#1a3a5a] bg-[#0f3151]">
                        <button
                          type="button"
                          aria-label="Una persona menos"
                          disabled={!canEdit || draft.capacity <= 1}
                          onClick={() => updateDraft((current) => ({ ...current, capacity: Math.max(1, (current.capacity || 1) - 1) }))}
                          className="flex h-8 w-8 items-center justify-center text-slate-200 transition hover:bg-[#173c66] disabled:opacity-40"
                        >
                          <Minus className="h-3.5 w-3.5" />
                        </button>
                        <input
                          id="appointment-capacity"
                          type="number"
                          min={1}
                          max={MAX_CAPACITY}
                          disabled={!canEdit}
                          value={Number.isNaN(draft.capacity) ? '' : draft.capacity}
                          onChange={(event) => updateDraft((current) => ({ ...current, capacity: event.target.valueAsNumber }))}
                          className="h-8 w-12 border-x border-[#1a3a5a] bg-transparent text-center text-[13px] font-bold text-white outline-none disabled:opacity-60"
                        />
                        <button
                          type="button"
                          aria-label="Una persona más"
                          disabled={!canEdit || draft.capacity >= MAX_CAPACITY}
                          onClick={() => updateDraft((current) => ({ ...current, capacity: Math.min(MAX_CAPACITY, (current.capacity || 0) + 1) }))}
                          className="flex h-8 w-8 items-center justify-center text-slate-200 transition hover:bg-[#173c66] disabled:opacity-40"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                      </div>
                      <p className="text-[11px] leading-snug text-slate-400">
                        {capacityValid
                          ? draft.capacity === 1
                            ? 'Una persona por horario.'
                            : `Hasta ${draft.capacity} personas en el mismo horario.`
                          : `Escribe de 1 a ${MAX_CAPACITY}.`}
                      </p>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="appointment-timezone" className="flex items-center gap-1.5 text-[12px] font-semibold text-slate-200">
                      <Globe2 className="h-3.5 w-3.5 text-[#1090D0]" />
                      Zona horaria
                    </label>
                    <select
                      id="appointment-timezone"
                      disabled={!canEdit}
                      value={timeZone}
                      onChange={(event) => updateDraft((current) => ({ ...current, timeZone: event.target.value }))}
                      className="w-full rounded-[12px] border border-[#1a3a5a] bg-[#0f3151] px-3 py-1.5 text-[12px] text-slate-100 outline-none focus:border-[#1090D0]/60 disabled:opacity-60"
                    >
                      {timeZoneOptions.map((zone) => (
                        <option key={zone.value} value={zone.value}>{zone.label}</option>
                      ))}
                    </select>
                  </div>
                </div>

                {/* What the bot needs to know to book */}
                <div className="space-y-3 rounded-[16px] border border-[#1e3e64]/70 bg-[#0b2641] p-3.5">
                  <div>
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Información para el bot</p>
                    <p className="mt-0.5 text-[11px] text-slate-500">El bot la usará para ofrecer y agendar citas.</p>
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="appointment-services" className="flex items-center gap-1.5 text-[12px] font-semibold text-slate-200">
                      <Briefcase className="h-3.5 w-3.5 text-[#1090D0]" />
                      Servicios con cita
                    </label>
                    <ServicePicker
                      inputId="appointment-services"
                      value={draft.serviceTypes}
                      disabled={!canEdit}
                      onChange={(serviceTypes) => updateDraft((current) => ({ ...current, serviceTypes }))}
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="appointment-address" className="flex items-center gap-1.5 text-[12px] font-semibold text-slate-200">
                      <MapPin className="h-3.5 w-3.5 text-[#1090D0]" />
                      Dirección del lugar
                    </label>
                    <textarea
                      id="appointment-address"
                      rows={2}
                      maxLength={MAX_ADDRESS_LENGTH}
                      disabled={!canEdit}
                      value={draft.address}
                      onChange={(event) => updateDraft((current) => ({ ...current, address: event.target.value }))}
                      placeholder="Calle, número, colonia y ciudad. Puedes agregar referencias para llegar."
                      className="tech-scrollbar w-full resize-none rounded-[12px] border border-[#1a3a5a] bg-[#0f3151] px-3 py-2 text-[12px] leading-relaxed text-slate-100 outline-none placeholder:text-slate-500 focus:border-[#1090D0]/60 disabled:opacity-60"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <label htmlFor="appointment-requirements" className="flex items-center gap-1.5 text-[12px] font-semibold text-slate-200">
                        <ClipboardList className="h-3.5 w-3.5 text-[#1090D0]" />
                        Datos para agendar
                      </label>
                      {canEdit && draft.bookingRequirements !== DEFAULT_BOOKING_REQUIREMENTS ? (
                        <button
                          type="button"
                          onClick={() => updateDraft((current) => ({ ...current, bookingRequirements: DEFAULT_BOOKING_REQUIREMENTS }))}
                          className="inline-flex items-center gap-1 text-[10px] font-semibold text-[#5bbfe5] transition hover:text-white"
                        >
                          <RotateCcw className="h-3 w-3" />
                          Usar texto sugerido
                        </button>
                      ) : null}
                    </div>
                    <textarea
                      id="appointment-requirements"
                      rows={6}
                      maxLength={MAX_REQUIREMENTS_LENGTH}
                      disabled={!canEdit}
                      value={draft.bookingRequirements}
                      onChange={(event) => updateDraft((current) => ({ ...current, bookingRequirements: event.target.value }))}
                      className="tech-scrollbar w-full resize-y rounded-[12px] border border-[#1a3a5a] bg-[#0f3151] px-3 py-2 text-[12px] leading-relaxed text-slate-100 outline-none placeholder:text-slate-500 focus:border-[#1090D0]/60 disabled:opacity-60"
                    />
                    {requirementsValid ? (
                      <p className="text-[11px] text-slate-500">Lo que el bot debe pedir y confirmar antes de agendar la cita.</p>
                    ) : (
                      <p className="text-[11px] text-rose-300">Escribe qué datos debe pedir el bot para agendar.</p>
                    )}
                  </div>
                </div>

                {/* Days and hours */}
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Días y horarios</p>
                    <div className="flex flex-wrap gap-1">
                      {WEEKDAY_PRESETS.map((preset) => (
                        <button
                          key={preset.label}
                          type="button"
                          disabled={!canEdit}
                          onClick={() => applyPreset(preset.days)}
                          className="rounded-[10px] border border-[#1e3e64]/70 bg-[#133558]/40 px-2 py-0.5 text-[10px] font-semibold text-slate-300 transition hover:border-[#1090D0]/50 hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {APPOINTMENT_WEEKDAYS.map((day) => {
                    const ranges = draft.weeklyHours[day]
                    const isOpen = ranges.length > 0
                    const error = dayErrors[day]
                    const slots = slotMinutesValid ? slotsInDay(ranges, draft.slotMinutes) : 0
                    return (
                      <div
                        key={day}
                        className={cn(
                          'rounded-[16px] border px-3 py-2.5 transition',
                          isOpen ? 'border-[#1090D0]/35 bg-[#133558]/50' : 'border-[#1e3e64]/50 bg-[#0b2641]/60',
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <button
                            type="button"
                            role="switch"
                            aria-checked={isOpen}
                            aria-label={`${DAY_NAMES[day]}: ${isOpen ? 'disponible' : 'cerrado'}`}
                            disabled={!canEdit}
                            onClick={() => toggleDay(day)}
                            className="flex items-center gap-2.5 disabled:cursor-not-allowed"
                          >
                            <span className={cn('relative h-4 w-7 shrink-0 rounded-full transition', isOpen ? 'bg-[#1090D0]' : 'bg-slate-600')}>
                              <span className={cn('absolute top-0.5 h-3 w-3 rounded-full bg-white transition-all', isOpen ? 'left-3.5' : 'left-0.5')} />
                            </span>
                            <span className={cn('text-[13px] font-semibold', isOpen ? 'text-white' : 'text-slate-400')}>{DAY_NAMES[day]}</span>
                          </button>
                          {isOpen ? (
                            <div className="flex items-center gap-1">
                              <span className="text-[10px] text-slate-400">{slots} {slots === 1 ? 'horario' : 'horarios'}</span>
                              {canEdit ? (
                                <button
                                  type="button"
                                  onClick={() => copyToOpenDays(day)}
                                  title="Copiar este horario a los demás días disponibles"
                                  aria-label={`Copiar el horario de ${DAY_NAMES[day]} a los demás días disponibles`}
                                  className="flex h-6 w-6 items-center justify-center rounded-lg text-slate-400 transition hover:bg-[#1090D0]/15 hover:text-white"
                                >
                                  <Copy className="h-3.5 w-3.5" />
                                </button>
                              ) : null}
                            </div>
                          ) : (
                            <span className="text-[11px] text-slate-500">Cerrado</span>
                          )}
                        </div>

                        {isOpen ? (
                          <div className="mt-2 space-y-1.5">
                            {ranges.map((range, index) => (
                              <div key={index} className="flex items-center gap-1.5">
                                <input
                                  type="time"
                                  step={300}
                                  aria-label={`${DAY_NAMES[day]}: desde`}
                                  disabled={!canEdit}
                                  value={range.start}
                                  onChange={(event) => updateRange(day, index, 'start', event.target.value)}
                                  className="min-w-0 flex-1 rounded-[10px] border border-[#1a3a5a] bg-[#0b2641] px-2 py-1 text-[12px] text-slate-100 outline-none [color-scheme:dark] focus:border-[#1090D0]/60 disabled:opacity-60"
                                />
                                <span className="text-[11px] text-slate-400">a</span>
                                <input
                                  type="time"
                                  step={300}
                                  aria-label={`${DAY_NAMES[day]}: hasta`}
                                  disabled={!canEdit}
                                  value={range.end}
                                  onChange={(event) => updateRange(day, index, 'end', event.target.value)}
                                  className="min-w-0 flex-1 rounded-[10px] border border-[#1a3a5a] bg-[#0b2641] px-2 py-1 text-[12px] text-slate-100 outline-none [color-scheme:dark] focus:border-[#1090D0]/60 disabled:opacity-60"
                                />
                                {canEdit ? (
                                  <button
                                    type="button"
                                    onClick={() => (ranges.length === 1 ? toggleDay(day) : removeRange(day, index))}
                                    aria-label={`Quitar este horario de ${DAY_NAMES[day]}`}
                                    title="Quitar horario"
                                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-slate-400 transition hover:bg-rose-400/15 hover:text-rose-200"
                                  >
                                    <Trash2 className="h-3.5 w-3.5" />
                                  </button>
                                ) : null}
                              </div>
                            ))}
                            {error ? <p className="text-[11px] text-rose-300">{error}</p> : null}
                            {canEdit && ranges.length < MAX_RANGES_PER_DAY ? (
                              <button
                                type="button"
                                onClick={() => addRange(day)}
                                className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#5bbfe5] transition hover:text-white"
                              >
                                <Plus className="h-3 w-3" />
                                Agregar otro horario (ej. después de comer)
                              </button>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    )
                  })}
                </div>

                {/* Summary */}
                <div className="rounded-[16px] border border-[#1e3e64]/70 bg-[#0b2641] p-3.5 text-[12px] leading-relaxed text-slate-300">
                  {openDays.length === 0 ? (
                    <p>No hay días disponibles: el bot no podrá ofrecer citas.</p>
                  ) : (
                    <p>
                      <b className="text-white">{weeklySlots}</b> horarios por semana de{' '}
                      <b className="text-white">{slotMinutesValid ? formatDuration(draft.slotMinutes) : '—'}</b>, con hasta{' '}
                      <b className="text-white">{capacityValid ? draft.capacity : '—'}</b>{' '}
                      {draft.capacity === 1 ? 'persona' : 'personas'} cada uno
                      {capacityValid && weeklySlots ? (
                        <> (<b className="text-white">{weeklySlots * draft.capacity}</b> citas por semana como máximo)</>
                      ) : null}
                      .
                      {openDays.length ? (
                        <span className="mt-1 block text-[11px] text-slate-400">
                          {openDays.map((day) => `${DAY_NAMES[day].slice(0, 3)} ${draft.weeklyHours[day].map((range) => `${formatHour(range.start)}–${formatHour(range.end)}`).join(', ')}`).join(' · ')}
                        </span>
                      ) : null}
                    </p>
                  )}
                </div>
              </div>

              {canEdit ? (
                <div className="mt-4 flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-[#1a3a5a] pt-3">
                  <p className={cn('min-w-0 flex-1 text-[11px]', saveError ? 'text-rose-200' : saveMessage ? 'text-emerald-200' : 'text-slate-400')}>
                    {saveError || saveMessage || (hasChanges ? 'Tienes cambios sin guardar.' : 'Sin cambios pendientes.')}
                  </p>
                  <button
                    type="button"
                    onClick={() => void handleSave()}
                    disabled={!canSave}
                    className="inline-flex items-center gap-2 rounded-xl bg-[#1090D0] px-4 py-2 text-[12px] font-bold text-white shadow transition hover:bg-[#0c79ae] disabled:opacity-50"
                  >
                    <Save className="h-3.5 w-3.5" />
                    {saving ? 'Guardando...' : 'Guardar disponibilidad'}
                  </button>
                </div>
              ) : null}
            </>
          )}
        </div>

        {/* Calendar */}
        <div className="flex min-h-[640px] flex-col overflow-hidden rounded-[20px] border border-[#1a3a5a] bg-[#0f3151] p-5 xl:min-h-0">
          <div className="mb-3 flex shrink-0 flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="font-display flex items-center gap-2 text-[18px] font-bold text-white">
                <CalendarDays className="h-5 w-5 text-[#1090D0]" />
                Calendario de citas
              </h2>
              <p className="text-[12px] text-slate-300">
                {calendarError
                  ? calendarError
                  : periodCount === null
                    ? 'Las citas que agende el bot aparecerán aquí.'
                    : periodCount === 0
                      ? 'No hay citas en estas fechas. Las que agende el bot aparecerán aquí.'
                      : `${periodCount} ${periodCount === 1 ? 'cita' : 'citas'} en estas fechas. Da clic en una para ver sus datos.`}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-300">
              {(Object.keys(SOURCE_INFO) as AppointmentSource[]).map((source) => (
                <span key={source} className="inline-flex items-center gap-1.5">
                  <span className={cn('h-2.5 w-2.5 rounded-full', SOURCE_INFO[source].dot)} />
                  {SOURCE_INFO[source].label}
                </span>
              ))}
            </div>
          </div>

          {bookingNotice ? (
            <div role="status" className="mb-3 flex shrink-0 items-start justify-between gap-2 rounded-[14px] border border-emerald-400/30 bg-emerald-400/10 px-3 py-2 text-[12px] text-emerald-100">
              <span className="flex items-center gap-2">
                <Check className="h-4 w-4 shrink-0" />
                {bookingNotice}
              </span>
              <button type="button" aria-label="Cerrar aviso" onClick={() => setBookingNotice('')} className="shrink-0 opacity-70 transition hover:opacity-100">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : null}

          <div className="sb-calendar min-h-0 flex-1">
            <FullCalendar
              ref={calendarRef}
              plugins={[dayGridPlugin, timeGridPlugin, listPlugin, interactionPlugin, luxonPlugin]}
              locale={esLocale}
              timeZone={timeZone}
              initialView="dayGridMonth"
              customButtons={{ addAppointment: { text: 'Agendar cita', hint: 'Registrar una cita a mano', click: openNewBooking } }}
              headerToolbar={{ left: 'prev,next today', center: 'title', right: 'addAppointment dayGridMonth,timeGridWeek,timeGridDay,listWeek' }}
              buttonText={{ today: 'Hoy', month: 'Mes', week: 'Semana', day: 'Día', list: 'Lista' }}
              validRange={todayStart ? { start: todayStart } : undefined}
              height="100%"
              events={fetchEvents}
              eventContent={renderEvent}
              eventClick={handleEventClick}
              dateClick={handleDateClick}
              businessHours={businessHours}
              slotDuration={slotMinutesValid && draft && draft.slotMinutes <= 60 ? { minutes: draft.slotMinutes } : { minutes: 30 }}
              slotMinTime={visibleHours.min}
              slotMaxTime={visibleHours.max}
              slotLabelFormat={{ hour: 'numeric', minute: '2-digit', meridiem: 'short' }}
              eventTimeFormat={{ hour: 'numeric', minute: '2-digit', meridiem: 'short' }}
              allDaySlot={false}
              nowIndicator
              dayMaxEvents={3}
              fixedWeekCount={false}
              expandRows
              noEventsText="No hay citas en estas fechas"
            />
          </div>
        </div>
      </div>

      {newBooking ? (
        <NewAppointmentModal
          initialDate={newBooking.date}
          initialStart={newBooking.start}
          minDate={todayStart || ''}
          timeZone={timeZone}
          offeredServices={saved?.serviceTypes || []}
          unsavedRules={hasChanges}
          onClose={() => setNewBooking(null)}
          onBooked={handleBooked}
        />
      ) : null}

      {confirmSwitch ? (
        <AgendaSwitchModal
          enable={confirmSwitch.enable}
          busy={switching}
          error={confirmSwitch.error}
          unsavedChanges={hasChanges}
          onConfirm={() => void applySwitch()}
          onClose={() => setConfirmSwitch(null)}
        />
      ) : null}

      {showPackModal ? (
        <AppointmentsPackModal
          access={access}
          canBuy={canBuy}
          busy={checkoutBusy}
          error={checkoutError}
          onBuy={() => void buyAppointmentsPack()}
          onViewPlans={onViewPlans}
          onClose={() => setShowPackModal(false)}
        />
      ) : null}

      {selected ? (
        <AppointmentModal
          appointment={selected}
          timeZone={timeZone}
          onClose={() => setSelected(null)}
          onOpenChat={onOpenChat}
        />
      ) : null}
    </section>
  )
}

const inputClass =
  'w-full rounded-[12px] border border-[#1a3a5a] bg-[#0b2641] px-3 py-2 text-[13px] text-slate-100 outline-none placeholder:text-slate-500 focus:border-[#1090D0]/60 disabled:opacity-60'

// Registers an appointment by hand, only in a free slot of the saved weekly rules
function NewAppointmentModal({
  initialDate,
  initialStart,
  minDate,
  timeZone,
  offeredServices,
  unsavedRules,
  onClose,
  onBooked,
}: {
  initialDate: string
  initialStart?: string
  minDate: string
  timeZone: string
  offeredServices: string[]
  unsavedRules: boolean
  onClose: () => void
  onBooked: (appointment: Appointment) => void
}) {
  const [form, setForm] = useState<NewAppointment>({
    date: initialDate,
    start: '',
    serviceType: offeredServices.length === 1 ? offeredServices[0] : '',
    customerName: '',
    customerPhone: '',
    customerEmail: '',
    partySize: 1,
    notes: '',
  })
  const [slots, setSlots] = useState<AppointmentSlot[]>([])
  const [capacity, setCapacity] = useState(1)
  const [loadingSlots, setLoadingSlots] = useState(false)
  const [slotsError, setSlotsError] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  // The hour clicked in the calendar is chosen once, if it is free
  const wantedStart = useRef(initialStart || '')

  const change = <K extends keyof NewAppointment>(field: K, value: NewAppointment[K]) => {
    setForm((current) => ({ ...current, [field]: value }))
    setError('')
  }

  useEffect(() => {
    if (!form.date) return
    let cancelled = false
    setLoadingSlots(true)
    setSlotsError('')
    setSlots([])
    setForm((current) => ({ ...current, start: '' }))
    getAppointmentSlots(form.date)
      .then((response) => {
        if (cancelled) return
        setSlots(response.slots)
        setCapacity(response.capacity)
        const wanted = response.slots.find((slot) => slot.start === wantedStart.current && slot.remaining > 0)
        if (wanted) setForm((current) => ({ ...current, start: wanted.start }))
        wantedStart.current = ''
      })
      .catch((reason: unknown) => {
        if (!cancelled) setSlotsError(reason instanceof Error ? reason.message : 'No se pudieron cargar los horarios.')
      })
      .finally(() => {
        if (!cancelled) setLoadingSlots(false)
      })
    return () => {
      cancelled = true
    }
  }, [form.date])

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape' && !saving) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [saving, onClose])

  const selectedSlot = slots.find((slot) => slot.start === form.start)
  const maxParty = selectedSlot ? Math.max(1, selectedSlot.remaining) : capacity
  const freeSlots = slots.filter((slot) => slot.remaining > 0).length
  const services = offeredServices.length ? offeredServices : APPOINTMENT_SERVICES
  const phoneDigits = form.customerPhone.replace(/\D/g, '').length
  const canSave =
    !saving &&
    Boolean(selectedSlot && selectedSlot.remaining >= form.partySize) &&
    Boolean(form.serviceType) &&
    form.customerName.trim().length >= 2 &&
    phoneDigits >= 7 &&
    phoneDigits <= 15
  const dayLabel = form.date
    ? DateTime.fromISO(form.date, { zone: timeZone }).setLocale('es').toFormat("cccc d 'de' LLLL")
    : ''

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    if (!canSave) return
    setSaving(true)
    setError('')
    try {
      const { appointment } = await createAppointment({ ...form, partySize: Math.min(form.partySize, maxParty) })
      onBooked(appointment)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'No se pudo agendar la cita.')
      setSaving(false)
      // The slot may have just filled up: show the current places
      void getAppointmentSlots(form.date).then((response) => setSlots(response.slots)).catch(() => {})
    }
  }

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[#041424]/75 p-4 backdrop-blur-sm"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose()
      }}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-appointment-title"
        onSubmit={(event) => void handleSubmit(event)}
        className="flex max-h-[92vh] w-full max-w-xl flex-col overflow-hidden rounded-[22px] border border-[#1a3a5a] bg-[#0f3151] shadow-[0_24px_60px_-20px_rgba(0,0,0,0.7)]"
      >
        <div className="flex items-start justify-between gap-3 border-b border-[#1a3a5a] px-5 py-4">
          <div>
            <h3 id="new-appointment-title" className="flex items-center gap-2 text-[17px] font-bold text-white">
              <CalendarPlus className="h-5 w-5 text-[#1090D0]" />
              Agendar cita
            </h3>
            <p className="mt-1 text-[12px] text-slate-400">Registra una cita a mano en uno de tus horarios disponibles.</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            aria-label="Cerrar"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-300 transition hover:bg-white/10 hover:text-white disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="tech-scrollbar flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <label className="block space-y-1.5">
            <span className="flex items-center gap-1.5 text-[12px] font-semibold text-slate-200">
              <Briefcase className="h-3.5 w-3.5 text-[#1090D0]" />
              Servicio
            </span>
            <select value={form.serviceType} onChange={(event) => change('serviceType', event.target.value)} className={inputClass} required>
              <option value="" disabled>Elige el servicio</option>
              {offeredServices.length
                ? services.map((service) => <option key={service} value={service}>{service}</option>)
                : APPOINTMENT_SERVICE_GROUPS.map((group) => (
                    <optgroup key={group.group} label={group.group}>
                      {group.services.map((service) => <option key={service} value={service}>{service}</option>)}
                    </optgroup>
                  ))}
            </select>
            {!offeredServices.length ? (
              <span className="block text-[11px] text-slate-500">Elige tus servicios en "Información para el bot" para ver solo los tuyos.</span>
            ) : null}
          </label>

          <div className="space-y-1.5">
            <label htmlFor="new-appointment-date" className="flex items-center gap-1.5 text-[12px] font-semibold text-slate-200">
              <CalendarDays className="h-3.5 w-3.5 text-[#1090D0]" />
              Fecha
            </label>
            <input
              id="new-appointment-date"
              type="date"
              min={minDate}
              value={form.date}
              onChange={(event) => change('date', event.target.value)}
              className={cn(inputClass, '[color-scheme:dark]')}
              required
            />
          </div>

          <div className="space-y-1.5">
            <p className="flex items-center gap-1.5 text-[12px] font-semibold text-slate-200">
              <Clock className="h-3.5 w-3.5 text-[#1090D0]" />
              Horario {dayLabel ? <span className="font-normal capitalize text-slate-400">· {dayLabel}</span> : null}
            </p>
            {loadingSlots ? (
              <p className="flex items-center gap-2 text-[12px] text-slate-400">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Buscando horarios disponibles...
              </p>
            ) : slotsError ? (
              <p className="text-[12px] text-rose-300">{slotsError}</p>
            ) : !form.date ? (
              <p className="text-[12px] text-slate-400">Elige una fecha.</p>
            ) : slots.length === 0 ? (
              <p className="rounded-[12px] border border-dashed border-[#25507c] px-3 py-2.5 text-[12px] text-slate-400">
                No hay horarios ese día: está cerrado o ya pasaron. Elige otra fecha.
              </p>
            ) : (
              <>
                <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-4" role="radiogroup" aria-label="Horario de la cita">
                  {slots.map((slot) => {
                    const full = slot.remaining === 0
                    const active = form.start === slot.start
                    return (
                      <button
                        key={slot.start}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        disabled={full}
                        onClick={() => {
                          change('start', slot.start)
                          if (form.partySize > slot.remaining) change('partySize', Math.max(1, slot.remaining))
                        }}
                        className={cn(
                          'flex flex-col items-center rounded-[12px] border px-2 py-1.5 text-[12px] font-semibold transition',
                          active
                            ? 'border-[#1090D0] bg-[#1090D0] text-white'
                            : full
                              ? 'cursor-not-allowed border-[#1e3e64]/40 bg-[#0b2641]/40 text-slate-500 line-through'
                              : 'border-[#1e3e64]/70 bg-[#133558]/40 text-slate-100 hover:border-[#1090D0]/60',
                        )}
                      >
                        {formatHour(slot.start)}
                        {capacity > 1 ? (
                          <span className={cn('text-[10px] font-normal', active ? 'text-sky-100' : 'text-slate-400')}>
                            {full ? 'Lleno' : `${slot.remaining} ${slot.remaining === 1 ? 'lugar' : 'lugares'}`}
                          </span>
                        ) : full ? (
                          <span className="text-[10px] font-normal">Ocupado</span>
                        ) : null}
                      </button>
                    )
                  })}
                </div>
                {freeSlots === 0 ? <p className="text-[12px] text-amber-200">Todos los horarios de ese día están llenos.</p> : null}
              </>
            )}
            {unsavedRules ? (
              <p className="text-[11px] text-amber-200">Se usan tus horarios guardados; guarda la disponibilidad para usar tus cambios.</p>
            ) : null}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block space-y-1.5 sm:col-span-2">
              <span className="text-[12px] font-semibold text-slate-200">Nombre completo</span>
              <input
                type="text"
                autoComplete="off"
                maxLength={120}
                value={form.customerName}
                onChange={(event) => change('customerName', event.target.value)}
                placeholder="Ana López Ruiz"
                className={inputClass}
                required
              />
            </label>
            <label className="block space-y-1.5">
              <span className="text-[12px] font-semibold text-slate-200">Teléfono</span>
              <input
                type="tel"
                autoComplete="off"
                maxLength={30}
                value={form.customerPhone}
                onChange={(event) => change('customerPhone', event.target.value)}
                placeholder="662 123 4567"
                className={inputClass}
                required
              />
            </label>
            <label className="block space-y-1.5">
              <span className="text-[12px] font-semibold text-slate-200">
                Correo <span className="font-normal text-slate-500">(opcional)</span>
              </span>
              <input
                type="email"
                autoComplete="off"
                value={form.customerEmail}
                onChange={(event) => change('customerEmail', event.target.value)}
                placeholder="ana@correo.com"
                className={inputClass}
              />
            </label>
            {capacity > 1 ? (
              <label className="block space-y-1.5">
                <span className="text-[12px] font-semibold text-slate-200">Personas</span>
                <input
                  type="number"
                  min={1}
                  max={maxParty}
                  value={form.partySize}
                  onChange={(event) => change('partySize', Math.max(1, Math.min(maxParty, event.target.valueAsNumber || 1)))}
                  className={inputClass}
                />
              </label>
            ) : null}
            <label className="block space-y-1.5 sm:col-span-2">
              <span className="text-[12px] font-semibold text-slate-200">
                Notas <span className="font-normal text-slate-500">(opcional)</span>
              </span>
              <textarea
                rows={2}
                maxLength={1000}
                value={form.notes}
                onChange={(event) => change('notes', event.target.value)}
                placeholder="Detalles que quieras recordar de la cita"
                className={cn(inputClass, 'tech-scrollbar resize-none')}
              />
            </label>
          </div>

          {error ? <p className="rounded-[12px] border border-rose-400/25 bg-rose-400/10 px-3 py-2 text-[12px] text-rose-100">{error}</p> : null}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[#1a3a5a] px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="rounded-xl border border-[#1e3e64]/70 bg-[#133558]/40 px-4 py-2 text-[12px] font-semibold text-slate-200 transition hover:border-[#2a5589] disabled:opacity-50"
          >
            Cancelar
          </button>
          <button
            type="submit"
            disabled={!canSave}
            className="inline-flex items-center gap-2 rounded-xl bg-[#1090D0] px-4 py-2 text-[12px] font-bold text-white transition hover:bg-[#0c79ae] disabled:opacity-50"
          >
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            {saving ? 'Guardando...' : 'Guardar cita'}
          </button>
        </div>
      </form>
    </div>
  )
}

// Autocomplete of the services with appointments: only the app's list (53), several at once
function ServicePicker({
  inputId,
  value,
  disabled,
  onChange,
}: {
  inputId: string
  value: string[]
  disabled: boolean
  onChange: (next: string[]) => void
}) {
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const [highlight, setHighlight] = useState(0)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)

  const normalized = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  const groups = useMemo(() => {
    const words = normalized(query).split(/\s+/).filter(Boolean)
    return APPOINTMENT_SERVICE_GROUPS.map((group) => ({
      group: group.group,
      services: group.services.filter((service) => {
        const text = normalized(`${service} ${group.group}`)
        return words.every((word) => text.includes(word))
      }),
    })).filter((group) => group.services.length > 0)
  }, [query])
  const options = useMemo(() => groups.flatMap((group) => group.services), [groups])

  useEffect(() => {
    if (!open) return
    function onDocClick(event: MouseEvent) {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [open])

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${highlight}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [highlight])

  function toggle(service: string) {
    const next = value.includes(service) ? value.filter((item) => item !== service) : [...value, service]
    // Kept in the list's order, as the server saves them
    onChange(APPOINTMENT_SERVICES.filter((item) => next.includes(item)))
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setOpen(true)
      setHighlight((current) => Math.min(options.length - 1, current + 1))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setHighlight((current) => Math.max(0, current - 1))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const service = options[highlight]
      if (open && service) toggle(service)
    } else if (event.key === 'Escape') {
      setOpen(false)
    } else if (event.key === 'Backspace' && !query && value.length) {
      onChange(value.slice(0, -1))
    }
  }

  let index = -1
  return (
    <div ref={containerRef} className="relative">
      {value.length ? (
        <div className="mb-1.5 flex flex-wrap gap-1.5">
          {value.map((service) => (
            <span
              key={service}
              className="inline-flex items-center gap-1 rounded-full border border-[#1090D0]/40 bg-[#1090D0]/15 py-0.5 pl-2.5 pr-1 text-[11px] font-semibold text-sky-100"
            >
              {service}
              {!disabled ? (
                <button
                  type="button"
                  onClick={() => toggle(service)}
                  aria-label={`Quitar ${service}`}
                  className="flex h-4 w-4 items-center justify-center rounded-full text-sky-200 transition hover:bg-white/15 hover:text-white"
                >
                  <X className="h-3 w-3" />
                </button>
              ) : null}
            </span>
          ))}
        </div>
      ) : null}

      <div className="relative">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
        <input
          id={inputId}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={`${inputId}-list`}
          aria-autocomplete="list"
          autoComplete="off"
          disabled={disabled}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            setHighlight(0)
            setOpen(true)
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          placeholder={value.length ? 'Agregar otro servicio...' : 'Busca: corte, masaje, bótox, casa...'}
          className="w-full rounded-[12px] border border-[#1a3a5a] bg-[#0f3151] py-1.5 pl-8 pr-3 text-[12px] text-slate-100 outline-none placeholder:text-slate-500 focus:border-[#1090D0]/60 disabled:opacity-60"
        />
      </div>

      {open && !disabled ? (
        <div
          id={`${inputId}-list`}
          ref={listRef}
          role="listbox"
          aria-multiselectable="true"
          className="tech-scrollbar absolute left-0 right-0 z-30 mt-1 max-h-64 overflow-y-auto rounded-[12px] border border-[#1a3a5a] bg-[#0d2a48] py-1 shadow-[0_18px_40px_-12px_rgba(0,0,0,0.7)]"
        >
          {groups.length === 0 ? (
            <p className="px-3 py-2.5 text-[12px] text-slate-400">No está en la lista. Prueba con otra palabra.</p>
          ) : (
            groups.map((group) => (
              <div key={group.group}>
                <p className="px-3 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wide text-slate-500">{group.group}</p>
                {group.services.map((service) => {
                  index += 1
                  const position = index
                  const selected = value.includes(service)
                  return (
                    <button
                      key={service}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      data-index={position}
                      onMouseEnter={() => setHighlight(position)}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => toggle(service)}
                      className={cn(
                        'flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-[12px] transition',
                        position === highlight ? 'bg-[#1090D0]/20 text-white' : 'text-slate-200',
                      )}
                    >
                      {service}
                      {selected ? <Check className="h-3.5 w-3.5 shrink-0 text-[#5bbfe5]" /> : null}
                    </button>
                  )
                })}
              </div>
            ))
          )}
        </div>
      ) : null}

      <p className="mt-1 text-[11px] text-slate-500">
        {value.length
          ? `${value.length} ${value.length === 1 ? 'servicio elegido' : 'servicios elegidos'}.`
          : 'Elige uno o varios de la lista.'}
      </p>
    </div>
  )
}

// Purchase window of the agenda (citas_1000). Closing it leaves the agenda paused.
// Asks before activating or pausing the agenda; shows the progress on its own
// button and closes when the change is saved
function AgendaSwitchModal({
  enable,
  busy,
  error,
  unsavedChanges,
  onConfirm,
  onClose,
}: {
  enable: boolean
  busy: boolean
  error: string
  unsavedChanges: boolean
  onConfirm: () => void
  onClose: () => void
}) {
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, onClose])

  const points = enable
    ? [
        'Tu bot ofrecerá citas a tus clientes únicamente en los días y horarios configurados en esta página.',
        'Pedirá los datos indicados en "Datos para agendar" y confirmará con el cliente antes de registrar la cita.',
        'Cada cita confirmada aparecerá automáticamente en tu calendario.',
      ]
    : [
        'Tu bot dejará de agendar citas por el momento.',
        'Si un cliente solicita una cita, el bot le indicará que se comunique con un asesor y le compartirá tu contacto.',
        'Las citas ya agendadas se conservan en tu calendario y puedes seguir registrando citas manualmente.',
      ]

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[#041424]/75 p-4 backdrop-blur-sm"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose()
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="agenda-switch-title"
        aria-describedby="agenda-switch-description"
        className="w-full max-w-md overflow-hidden rounded-[22px] border border-[#1a3a5a] bg-[#0f3151] shadow-2xl shadow-black/50"
      >
        <div className="flex items-start gap-3 border-b border-[#1a3a5a] px-5 py-4">
          <span
            className={cn(
              'flex h-10 w-10 shrink-0 items-center justify-center rounded-xl',
              enable ? 'bg-emerald-500/15 text-emerald-300' : 'bg-amber-400/15 text-amber-200',
            )}
          >
            <CalendarClock className="h-5 w-5" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-slate-400">Agenda de citas</p>
            <h3 id="agenda-switch-title" className="mt-1 text-[16px] font-bold text-slate-50">
              {enable ? '¿Activar la agenda de tu bot?' : '¿Pausar la agenda de tu bot?'}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            aria-label="Cerrar"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-slate-400 transition hover:bg-[#0b2641] hover:text-slate-100 disabled:opacity-50"
          >
            <X className="h-4.5 w-4.5" />
          </button>
        </div>

        <div id="agenda-switch-description" className="space-y-3 px-5 py-5">
          <ul className="space-y-2.5">
            {points.map((point) => (
              <li key={point} className="flex items-start gap-2.5 text-[12.5px] leading-relaxed text-slate-300">
                <Check className={cn('mt-0.5 h-3.5 w-3.5 shrink-0', enable ? 'text-emerald-300' : 'text-amber-200')} />
                {point}
              </li>
            ))}
          </ul>
          {enable && unsavedChanges ? (
            <p className="rounded-[14px] border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-[11.5px] leading-relaxed text-amber-100">
              Tienes cambios sin guardar en la disponibilidad. El bot usará los horarios guardados hasta que pulses "Guardar disponibilidad".
            </p>
          ) : null}
          {!enable ? (
            <p className="text-[11.5px] text-slate-400">Puedes volver a activarla cuando quieras mientras tu paquete esté vigente.</p>
          ) : null}
          {error ? (
            <p role="alert" className="rounded-[14px] border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-200">{error}</p>
          ) : null}
        </div>

        <div className="flex justify-end gap-2 border-t border-[#1a3a5a] px-5 py-4">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="rounded-[12px] border border-[#1a3a5a] px-4 py-2 text-[12.5px] font-semibold text-slate-300 transition hover:border-[#2a5589] hover:text-white disabled:opacity-50"
          >
            Cancelar
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            aria-busy={busy}
            className={cn(
              'flex min-w-[150px] items-center justify-center gap-2 rounded-[12px] px-4 py-2 text-[12.5px] font-bold text-white transition disabled:cursor-wait disabled:opacity-80',
              enable ? 'bg-[#1090D0] hover:bg-[#0c79ae]' : 'bg-amber-600 hover:bg-amber-700',
            )}
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            {busy ? (enable ? 'Activando...' : 'Pausando...') : enable ? 'Activar agenda' : 'Pausar agenda'}
          </button>
        </div>
      </div>
    </div>
  )
}

function AppointmentsPackModal({
  access,
  canBuy,
  busy,
  error,
  onBuy,
  onViewPlans,
  onClose,
}: {
  access: AppointmentsAccess | null
  canBuy: boolean
  busy: boolean
  error: string
  onBuy: () => void
  onViewPlans?: () => void
  onClose: () => void
}) {
  const needsPlan = access ? !access.planActive : false

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, onClose])

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="appointments-pack-title"
        className="flex max-h-[92vh] w-full max-w-xl flex-col overflow-hidden rounded-[22px] border border-[#1a3a5a] bg-[#0f3151] shadow-2xl shadow-black/50"
      >
        <div className="flex items-start justify-between gap-3 border-b border-[#1a3a5a] px-5 py-4">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-slate-400">Agenda de citas</p>
            <h3 id="appointments-pack-title" className="mt-1 text-[17px] font-bold text-slate-50">Activa la agenda de tu bot</h3>
            <p className="mt-1 text-[12px] text-slate-400">Para activar la agenda necesitas este paquete, aparte de tu paquete actual.</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            aria-label="Cerrar"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-slate-400 transition hover:bg-[#0b2641] hover:text-slate-100 disabled:opacity-50"
          >
            <X className="h-4.5 w-4.5" />
          </button>
        </div>

        <div className="tech-scrollbar overflow-y-auto px-5 py-6">
          {needsPlan ? (
            <div className="mb-5 rounded-[14px] border border-amber-400/30 bg-amber-400/10 px-4 py-3 text-[12px] leading-relaxed text-amber-100">
              La agenda se contrata sobre un paquete activo (Básico o Premium). Primero renueva o contrata tu paquete.
              {canBuy && onViewPlans ? (
                <button
                  type="button"
                  onClick={() => {
                    onClose()
                    onViewPlans()
                  }}
                  className="mt-2 block rounded-lg bg-[#1090D0] px-3 py-1.5 text-[12px] font-bold text-white transition hover:bg-[#0c79ae]"
                >
                  Ver paquetes
                </button>
              ) : null}
            </div>
          ) : null}

          {!canBuy ? (
            <p className="mb-5 rounded-[14px] border border-[#1e3e64]/70 bg-[#133558]/40 px-4 py-3 text-center text-[12px] text-slate-300">
              Solo el propietario de la cuenta puede contratar paquetes. Pídele que active la agenda.
            </p>
          ) : null}

          <div className="flex justify-center">
            <PlanCard
              plan={APPOINTMENTS_PACK}
              showTrial={false}
              buttonLabel={busy ? 'Abriendo pago seguro...' : 'Comprar'}
              busy={busy}
              disabled={!canBuy || needsPlan}
              onSelect={onBuy}
            />
          </div>

          {error ? (
            <div className="mt-5 rounded-[14px] border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-200">{error}</div>
          ) : null}
          <p className="mt-5 flex items-center justify-center gap-1.5 text-center text-[11.5px] text-slate-400">
            <Lock className="h-3.5 w-3.5" />
            Pago seguro procesado por Stripe. Smartbis no guarda los datos de tu tarjeta.
          </p>
        </div>
      </div>
    </div>
  )
}

function AppointmentModal({
  appointment,
  timeZone,
  onClose,
  onOpenChat,
}: {
  appointment: Appointment
  timeZone: string
  onClose: () => void
  onOpenChat?: (psid: string) => void
}) {
  const source = SOURCE_INFO[appointment.source] || SOURCE_INFO.manual
  const status = STATUS_INFO[appointment.status] || STATUS_INFO.confirmed
  const starts = DateTime.fromISO(appointment.startsAt).setZone(timeZone).setLocale('es')
  const ends = DateTime.fromISO(appointment.endsAt).setZone(timeZone).setLocale('es')
  const detailEntries = Object.entries(appointment.details || {})
  const SourceIcon = source.Icon

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[#041424]/75 p-4 backdrop-blur-sm"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="appointment-modal-title"
        className="tech-scrollbar max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-[22px] border border-[#1a3a5a] bg-[#0f3151] shadow-[0_24px_60px_-20px_rgba(0,0,0,0.7)]"
      >
        <div className="flex items-start justify-between gap-3 border-b border-[#1a3a5a] px-5 py-4">
          <div className="min-w-0">
            <div className="mb-1.5 flex flex-wrap items-center gap-2">
              <span className={cn('rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide', status.className)}>
                {status.label}
              </span>
              <span className="inline-flex items-center gap-1 text-[11px] text-slate-300">
                <span className={cn('h-2 w-2 rounded-full', source.dot)} />
                {source.label}
              </span>
            </div>
            <h3 id="appointment-modal-title" className="truncate text-[18px] font-bold text-white">{appointment.customerName}</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-300 transition hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 px-5 py-4">
          <div className="flex items-start gap-3 rounded-[16px] border border-[#1090D0]/30 bg-[#1090D0]/10 px-4 py-3">
            <CalendarClock className="mt-0.5 h-5 w-5 shrink-0 text-[#1090D0]" />
            <div>
              <p className="text-[14px] font-semibold capitalize text-white">{starts.toFormat("cccc d 'de' LLLL yyyy")}</p>
              <p className="text-[13px] text-slate-200">
                {starts.toFormat('h:mm a')} – {ends.toFormat('h:mm a')}
                {appointment.partySize > 1 ? ` · ${appointment.partySize} personas` : ''}
              </p>
            </div>
          </div>

          <dl className="grid gap-2.5 text-[13px]">
            {appointment.serviceType ? <InfoRow Icon={Briefcase} label="Servicio">{appointment.serviceType}</InfoRow> : null}
            <InfoRow Icon={Phone} label="Teléfono">
              {appointment.customerPhone ? (
                <a href={`tel:${appointment.customerPhone}`} className="text-[#5bbfe5] hover:underline">{appointment.customerPhone}</a>
              ) : '—'}
            </InfoRow>
            <InfoRow Icon={Mail} label="Correo">
              {appointment.customerEmail ? (
                <a href={`mailto:${appointment.customerEmail}`} className="break-all text-[#5bbfe5] hover:underline">{appointment.customerEmail}</a>
              ) : '—'}
            </InfoRow>
            <InfoRow Icon={SourceIcon} label="Origen">
              {appointment.source === 'ad' && appointment.adTitle ? `${source.label}: ${appointment.adTitle}` : source.label}
            </InfoRow>
            {appointment.adId ? <InfoRow Icon={Hash} label="ID del anuncio">{appointment.adId}</InfoRow> : null}
            {appointment.chatPsid ? <InfoRow Icon={Hash} label="ID del chat">{appointment.chatPsid}</InfoRow> : null}
            {appointment.notes ? <InfoRow Icon={NotebookText} label="Notas">{appointment.notes}</InfoRow> : null}
          </dl>

          {detailEntries.length ? (
            <div className="rounded-[16px] border border-[#1e3e64]/70 bg-[#0b2641] px-4 py-3">
              <p className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-slate-400">Datos que dio al bot</p>
              <dl className="grid gap-1.5 text-[12px]">
                {detailEntries.map(([key, value]) => (
                  <div key={key} className="grid grid-cols-[minmax(0,140px)_minmax(0,1fr)] gap-3">
                    <dt className="truncate text-slate-400">{detailLabel(key)}</dt>
                    <dd className="break-words text-slate-100">{detailValue(value)}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ) : null}

          <p className="text-[11px] text-slate-500">
            Agendada el {DateTime.fromISO(appointment.createdAt).setZone(timeZone).setLocale('es').toFormat("d 'de' LLLL yyyy, h:mm a")}
          </p>
        </div>

        {appointment.chatPsid && onOpenChat ? (
          <div className="flex justify-end border-t border-[#1a3a5a] px-5 py-3">
            <button
              type="button"
              onClick={() => onOpenChat(appointment.chatPsid as string)}
              className="inline-flex items-center gap-2 rounded-xl bg-[#1090D0] px-4 py-2 text-[12px] font-bold text-white transition hover:bg-[#0c79ae]"
            >
              <MessageCircle className="h-4 w-4" />
              Ver conversación
            </button>
          </div>
        ) : null}
      </div>
    </div>
  )
}

function InfoRow({ Icon, label, children }: { Icon: typeof Phone; label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[minmax(0,130px)_minmax(0,1fr)] items-start gap-3">
      <dt className="flex items-center gap-2 text-slate-400">
        <Icon className="h-3.5 w-3.5 shrink-0" />
        {label}
      </dt>
      <dd className="min-w-0 break-words text-slate-100">{children}</dd>
    </div>
  )
}
