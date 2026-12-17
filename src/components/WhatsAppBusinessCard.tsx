import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, CheckCircle2, Loader2, MessageCircle, Plug, PlugZap, RefreshCw, Smartphone, Sparkles, Unlink, XCircle } from 'lucide-react'
import { cn } from '@/lib/utils'
import {
  authorizeWhatsAppBusiness,
  completeWhatsAppEmbeddedSignup,
  connectWhatsAppBusinessNumber,
  disconnectWhatsAppBusiness,
  getWhatsAppBusinessStatus,
  getWhatsAppEmbeddedSignupSettings,
  loadFacebookSdk,
  setWhatsAppBusinessBotState,
  startWhatsAppEmbeddedSignup,
  type WhatsAppBusinessStatus,
  type WhatsAppEmbeddedSignupSettings,
  type WhatsAppSignupMode,
} from '@/lib/api'

const WHATSAPP_GREEN = '#25D366'

const OAUTH_ERRORS: Record<string, string> = {
  access_denied: 'Cancelaste la autorización en Facebook.',
  no_numbers: 'Facebook no devolvió ningún número de WhatsApp Business. Vuelve a intentarlo y, en la ventana de Facebook, elige tu cuenta de WhatsApp Business y tu número.',
  token_exchange: 'Facebook no completó la autorización. Vuelve a intentarlo.',
  connect_failed: 'No se pudo terminar la conexión con WhatsApp. Vuelve a intentarlo.',
  no_code: 'Facebook no completó la autorización. Vuelve a intentarlo.',
}

// Pasos del asistente de Meta, para decir dónde se quedó el negocio si lo cerró
const SIGNUP_STEPS: Record<string, string> = {
  BUSINESS_ACCOUNT_SELECTION: 'al elegir el portafolio comercial',
  WABA_SELECTION: 'al elegir la cuenta de WhatsApp Business',
  PHONE_NUMBER_SELECTION: 'al elegir el número',
  PHONE_NUMBER_ADDITION: 'al agregar el número',
  PHONE_NUMBER_VERIFICATION: 'al verificar el número con el código',
  PERMISSIONS: 'al aceptar los permisos',
}

const QUALITY: Record<string, { label: string; ok: boolean }> = {
  GREEN: { label: 'Alta', ok: true },
  YELLOW: { label: 'Media', ok: false },
  RED: { label: 'Baja', ok: false },
}

// WhatsApp Business del negocio: conexión del número (Cloud API de Meta) y bot
export default function WhatsAppBusinessCard() {
  const [status, setStatus] = useState<WhatsAppBusinessStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<'' | 'authorize' | 'connect' | 'state' | 'disconnect'>('')
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const [selectedNumber, setSelectedNumber] = useState('')
  const [confirmDisconnect, setConfirmDisconnect] = useState(false)
  // Asistente de Meta (Embedded Signup): listo cuando el SDK de Facebook ya cargó
  const [signup, setSignup] = useState<{ settings: WhatsAppEmbeddedSignupSettings; sdk: Awaited<ReturnType<typeof loadFacebookSdk>> } | null>(null)
  const [showOptions, setShowOptions] = useState(false)

  const load = useCallback(async () => {
    try {
      const next = await getWhatsAppBusinessStatus()
      setStatus(next)
      setSelectedNumber((current) => current || next.candidates[0]?.phoneNumberId || '')
      return next
    } catch (error) {
      setNotice({ ok: false, text: error instanceof Error ? error.message : 'No se pudo consultar WhatsApp.' })
      return null
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  // Sin configuración o si el SDK no carga, se usa la ventana de Facebook de siempre
  useEffect(() => {
    let cancelled = false
    getWhatsAppEmbeddedSignupSettings()
      .then(async (settings) => {
        if (!settings.enabled) return
        const sdk = await loadFacebookSdk(settings)
        if (!cancelled) setSignup({ settings, sdk })
      })
      .catch((error) => console.warn('[whatsapp] asistente de Meta no disponible', error))
    return () => { cancelled = true }
  }, [])

  function handleEmbeddedSignup(mode: WhatsAppSignupMode) {
    if (!signup) return
    setBusy('authorize')
    setNotice(null)
    setConfirmDisconnect(false)
    // Se abre en el mismo clic para que el navegador no bloquee la ventana
    const pending = startWhatsAppEmbeddedSignup(signup.sdk, signup.settings, mode)
    void (async () => {
      try {
        const outcome = await pending
        if (!outcome.code) {
          const step = outcome.currentStep ? SIGNUP_STEPS[outcome.currentStep] : ''
          setNotice({
            ok: false,
            text: outcome.errorMessage
              ? `Meta no completó el registro: ${outcome.errorMessage}`
              : `Cerraste el asistente de WhatsApp${step ? ` ${step}` : ''} sin terminar. Vuelve a intentarlo cuando quieras.`,
          })
          return
        }
        const result = await completeWhatsAppEmbeddedSignup({
          code: outcome.code,
          wabaId: outcome.wabaId,
          phoneNumberId: outcome.phoneNumberId,
          coexistence: mode === 'app',
        })
        setStatus(result.status)
        setShowOptions(false)
        if (result.status.linked && result.connected) {
          setNotice({ ok: true, text: `WhatsApp conectado: ${result.status.displayPhoneNumber || 'tu número'}. Tu bot ya responde los mensajes de WhatsApp.` })
        } else if (result.status.candidates.length) {
          setSelectedNumber(result.status.candidates[0].phoneNumberId)
          setNotice({ ok: true, text: `Meta devolvió ${result.status.candidates.length} números. Elige el que quieres conectar.` })
        } else {
          setNotice({ ok: false, text: OAUTH_ERRORS[result.error || ''] || `Meta no completó la conexión (${result.error || 'error'}).` })
        }
      } catch (error) {
        setNotice({ ok: false, text: error instanceof Error ? error.message : 'No se pudo completar la conexión con WhatsApp.' })
      } finally {
        setBusy('')
      }
    })()
  }

  async function handleAuthorize() {
    setBusy('authorize')
    setNotice(null)
    setConfirmDisconnect(false)
    try {
      const result = await authorizeWhatsAppBusiness()
      const next = await load()
      if (next?.linked && (result.connected || result.error === 'closed')) {
        setNotice({ ok: true, text: `WhatsApp conectado: ${next.displayPhoneNumber || 'tu número'}. Tu bot ya responde los mensajes de WhatsApp.` })
      } else if (next?.candidates.length) {
        setSelectedNumber(next.candidates[0].phoneNumberId)
        setNotice({ ok: true, text: `Facebook devolvió ${next.candidates.length} números. Elige el que quieres conectar.` })
      } else if (!result.ok && result.error !== 'closed') {
        setNotice({ ok: false, text: OAUTH_ERRORS[result.error || ''] || `Facebook no completó la conexión (${result.error || 'error'}).` })
      } else if (!next?.linked) {
        // The window closed without Smartbis receiving the WhatsApp authorization
        setNotice({
          ok: false,
          text: 'La ventana de Facebook se cerró sin completar la conexión de WhatsApp. Vuelve a intentarlo y, en la ventana, elige tu cuenta de WhatsApp Business y tu número. Si sigue pasando, el servidor no recibió la autorización.',
        })
      }
    } catch (error) {
      setNotice({ ok: false, text: error instanceof Error ? error.message : 'No se pudo abrir la ventana de Facebook.' })
    } finally {
      setBusy('')
    }
  }

  async function handleConnectNumber() {
    if (!selectedNumber) return
    setBusy('connect')
    setNotice(null)
    try {
      const next = await connectWhatsAppBusinessNumber(selectedNumber)
      setStatus(next)
      setNotice({ ok: true, text: `WhatsApp conectado: ${next.displayPhoneNumber || 'tu número'}. Tu bot ya responde los mensajes de WhatsApp.` })
    } catch (error) {
      setNotice({ ok: false, text: error instanceof Error ? error.message : 'No se pudo conectar el número.' })
    } finally {
      setBusy('')
    }
  }

  async function handleToggleBot() {
    if (!status) return
    setBusy('state')
    setNotice(null)
    try {
      setStatus(await setWhatsAppBusinessBotState(status.state === 'START' ? 'PAUSE' : 'START'))
    } catch (error) {
      setNotice({ ok: false, text: error instanceof Error ? error.message : 'No se pudo cambiar el bot.' })
    } finally {
      setBusy('')
    }
  }

  async function handleDisconnect() {
    setBusy('disconnect')
    setNotice(null)
    try {
      setStatus(await disconnectWhatsAppBusiness())
      setConfirmDisconnect(false)
      setNotice({ ok: true, text: 'WhatsApp desconectado. Tu bot ya no responde por WhatsApp.' })
    } catch (error) {
      setNotice({ ok: false, text: error instanceof Error ? error.message : 'No se pudo desconectar.' })
    } finally {
      setBusy('')
    }
  }

  const linked = Boolean(status?.linked)
  const botOn = linked && status?.state === 'START'
  const quality = status?.qualityRating ? QUALITY[status.qualityRating] : undefined
  const expiresAt = status?.tokenExpiresAt ? new Date(status.tokenExpiresAt) : null
  const daysLeft = expiresAt ? Math.ceil((expiresAt.getTime() - Date.now()) / 86_400_000) : null

  return (
    <div className="rounded-3xl border border-[#255078] bg-[#0f3151]/90 p-5 shadow-xl shadow-black/10 sm:p-7">
      <div className="mb-5 flex items-start justify-between gap-4">
        <div className="flex items-start gap-3">
          <div
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border"
            style={{ borderColor: `${WHATSAPP_GREEN}40`, backgroundColor: `${WHATSAPP_GREEN}1a`, color: WHATSAPP_GREEN }}
          >
            <MessageCircle className="h-5 w-5" />
          </div>
          <div>
            <h3 className="text-base font-semibold text-white">WhatsApp Business</h3>
            <p className="mt-1 text-[12px] text-slate-300">
              Tu bot responderá los mensajes de WhatsApp con la misma información y reglas que en Messenger.
            </p>
          </div>
        </div>
        <span className={cn(
          'shrink-0 rounded-full border px-3 py-1 text-[10px] font-semibold uppercase tracking-wide',
          linked ? 'border-emerald-400/30 bg-emerald-400/10 text-emerald-200' : 'border-amber-400/30 bg-amber-400/10 text-amber-200',
        )}>
          {linked ? 'Conectado' : 'Sin conectar'}
        </span>
      </div>

      {notice ? (
        <div
          role="status"
          className={cn(
            'mb-4 flex items-start gap-2 rounded-xl border px-3 py-2.5 text-[12px]',
            notice.ok ? 'border-emerald-400/20 bg-emerald-400/10 text-emerald-200' : 'border-rose-400/20 bg-rose-400/10 text-rose-200',
          )}
        >
          {notice.ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" /> : <XCircle className="mt-0.5 h-4 w-4 shrink-0" />}
          <span>{notice.text}</span>
        </div>
      ) : null}

      {loading ? (
        <div className="flex items-center gap-2 py-6 text-[12px] text-slate-300">
          <Loader2 className="h-4 w-4 animate-spin" /> Consultando WhatsApp…
        </div>
      ) : linked && status ? (
        <div className="space-y-4">
          <div className="grid gap-2 sm:grid-cols-2">
            <InfoRow label="Número" value={status.displayPhoneNumber || status.phoneNumberId || '—'} />
            <InfoRow label="Nombre verificado" value={status.verifiedName || '—'} />
            <InfoRow label="Cuenta de WhatsApp Business" value={status.wabaName || '—'} />
            <InfoRow label="Calidad del número" value={quality?.label || 'Sin calificar'} tone={quality ? (quality.ok ? 'ok' : 'warn') : undefined} />
            <InfoRow label="Recepción de mensajes" value={status.subscribed ? 'Activa' : 'Sin confirmar'} tone={status.subscribed ? 'ok' : 'warn'} />
            <InfoRow label="Bot en WhatsApp" value={botOn ? 'Activo' : 'Pausado'} tone={botOn ? 'ok' : 'warn'} />
          </div>
          {status.coexistence ? (
            <p className="text-[11.5px] text-slate-300">
              Este número sigue funcionando en la app WhatsApp Business de tu celular. Si contestas a un cliente desde la app, el bot deja
              de responderle por 2 horas para no contestar encima de ti.
            </p>
          ) : null}

          {status.registerError ? (
            <Warning>
              Meta no pudo activar el número en la API de WhatsApp, así que el bot todavía no recibe mensajes: {status.registerError}.{' '}
              {signup
                ? 'Vuelve a conectar con el asistente de Meta para verificar el número; si lo usas en la app WhatsApp Business del celular, elige "Ya uso WhatsApp Business en mi celular".'
                : 'Verifica el número en WhatsApp Manager y vuelve a conectar.'}
            </Warning>
          ) : null}
          {!status.subscribed ? (
            <Warning>
              No se confirmó que Meta envíe los mensajes de esta cuenta a Smartbis. Vuelve a conectar WhatsApp para reintentarlo.
            </Warning>
          ) : null}
          {daysLeft !== null && daysLeft <= 10 ? (
            <Warning>
              {daysLeft <= 0
                ? 'El acceso a WhatsApp venció: tu bot no puede responder. Vuelve a conectar WhatsApp.'
                : `El acceso a WhatsApp vence en ${daysLeft} ${daysLeft === 1 ? 'día' : 'días'}. Vuelve a conectar WhatsApp para renovarlo.`}
            </Warning>
          ) : null}

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void handleToggleBot()}
              disabled={Boolean(busy)}
              className={cn(
                'flex items-center gap-2 rounded-xl border px-4 py-2.5 text-[12px] font-semibold transition disabled:opacity-50',
                botOn
                  ? 'border-emerald-400/30 bg-emerald-400/10 text-emerald-100 hover:bg-emerald-400/15'
                  : 'border-rose-400/30 bg-rose-400/10 text-rose-100 hover:bg-rose-400/15',
              )}
            >
              {busy === 'state' ? <Loader2 className="h-4 w-4 animate-spin" /> : botOn ? <Plug className="h-4 w-4" /> : <PlugZap className="h-4 w-4" />}
              {botOn ? 'Pausar bot en WhatsApp' : 'Activar bot en WhatsApp'}
            </button>
            <button
              type="button"
              onClick={() => (signup ? setShowOptions((v) => !v) : void handleAuthorize())}
              disabled={Boolean(busy)}
              className="flex items-center gap-2 rounded-xl border border-[#1a3a5a] bg-[#11375a] px-4 py-2.5 text-[12px] font-semibold text-slate-200 transition hover:bg-[#143f67] disabled:opacity-50"
            >
              {busy === 'authorize' ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              Volver a conectar o cambiar número
            </button>
            {confirmDisconnect ? (
              <div className="flex flex-wrap items-center gap-2 rounded-xl border border-rose-400/25 bg-rose-400/10 px-3 py-2 text-[12px] text-rose-100">
                ¿Desconectar WhatsApp? El bot dejará de responder por WhatsApp.
                <button
                  type="button"
                  onClick={() => void handleDisconnect()}
                  disabled={Boolean(busy)}
                  className="flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 font-semibold text-white transition hover:bg-rose-700 disabled:opacity-50"
                >
                  {busy === 'disconnect' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                  Desconectar
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDisconnect(false)}
                  disabled={Boolean(busy)}
                  className="rounded-lg px-2 py-1.5 font-semibold text-rose-100/80 hover:text-white disabled:opacity-50"
                >
                  Cancelar
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmDisconnect(true)}
                disabled={Boolean(busy)}
                className="flex items-center gap-2 rounded-xl border border-rose-400/25 px-4 py-2.5 text-[12px] font-semibold text-rose-200 transition hover:bg-rose-400/10 disabled:opacity-50"
              >
                <Unlink className="h-4 w-4" />
                Desconectar
              </button>
            )}
          </div>
          {signup && showOptions ? (
            <SignupOptions busy={busy === 'authorize'} disabled={Boolean(busy)} onChoose={handleEmbeddedSignup} />
          ) : null}
        </div>
      ) : (
        <div className="space-y-4">
          {status?.candidates.length ? (
            <div className="rounded-2xl border border-[#255078] bg-[#0b2945]/60 p-4">
              <p className="mb-3 text-[11px] font-semibold text-slate-300">Selecciona el número que quieres conectar</p>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {status.candidates.map((option) => (
                  <button
                    type="button"
                    key={option.phoneNumberId}
                    aria-pressed={selectedNumber === option.phoneNumberId}
                    onClick={() => setSelectedNumber(option.phoneNumberId)}
                    disabled={Boolean(busy)}
                    className={cn(
                      'flex min-w-0 items-center gap-3 rounded-xl border px-3 py-2.5 text-left transition',
                      selectedNumber === option.phoneNumberId
                        ? 'border-[#25D366]/50 bg-[#25D366]/10 text-white'
                        : 'border-[#1a3a5a] bg-[#11375a] text-slate-200 hover:border-[#25D366]/40',
                    )}
                  >
                    <MessageCircle className="h-4 w-4 shrink-0" style={{ color: WHATSAPP_GREEN }} />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[13px] font-semibold">{option.displayPhoneNumber || option.phoneNumberId}</p>
                      <p className="truncate text-[10.5px] text-slate-400">{[option.verifiedName, option.wabaName].filter(Boolean).join(' · ') || 'WhatsApp Business'}</p>
                    </div>
                    {selectedNumber === option.phoneNumberId ? <CheckCircle2 className="h-4 w-4 shrink-0" style={{ color: WHATSAPP_GREEN }} /> : null}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => void handleConnectNumber()}
                disabled={Boolean(busy) || !selectedNumber}
                className="mt-3 flex w-full items-center justify-center gap-2 rounded-xl px-4 py-3 text-[13px] font-semibold text-white transition hover:brightness-95 disabled:opacity-50"
                style={{ backgroundColor: '#1DA851' }}
              >
                {busy === 'connect' ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                Conectar número seleccionado
              </button>
            </div>
          ) : signup ? (
            <SignupOptions busy={busy === 'authorize'} disabled={Boolean(busy)} onChoose={handleEmbeddedSignup} />
          ) : (
            <ul className="space-y-2 text-[12px] text-slate-300">
              <li className="flex gap-2"><CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" style={{ color: WHATSAPP_GREEN }} />Necesitas una cuenta de WhatsApp Business del negocio (no WhatsApp personal).</li>
              <li className="flex gap-2"><CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" style={{ color: WHATSAPP_GREEN }} />Inicia sesión con el perfil de Facebook que administra el portafolio comercial del negocio.</li>
              <li className="flex gap-2"><CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" style={{ color: WHATSAPP_GREEN }} />En la ventana de Facebook, elige tu cuenta de WhatsApp Business y el número que atenderá el bot.</li>
            </ul>
          )}

          {signup && status?.candidates.length ? (
            showOptions ? (
              <SignupOptions busy={busy === 'authorize'} disabled={Boolean(busy)} onChoose={handleEmbeddedSignup} />
            ) : (
              <button
                type="button"
                onClick={() => setShowOptions(true)}
                disabled={Boolean(busy)}
                className="flex w-full items-center justify-center gap-2 rounded-xl border border-[#1a3a5a] bg-[#11375a] px-4 py-3 text-[12px] font-semibold text-slate-200 transition hover:bg-[#143f67] disabled:opacity-50"
              >
                <RefreshCw className="h-4 w-4" />
                Volver a abrir el asistente de Meta
              </button>
            )
          ) : !signup ? (
            <button
              type="button"
              onClick={() => void handleAuthorize()}
              disabled={Boolean(busy)}
              className="flex w-full items-center justify-center gap-3 rounded-xl px-5 py-3.5 text-[13px] font-semibold text-white shadow-lg transition hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-50"
              style={{ backgroundColor: '#1DA851', boxShadow: '0 10px 25px -10px rgba(37,211,102,0.35)' }}
            >
              {busy === 'authorize' ? <Loader2 className="h-4 w-4 animate-spin" /> : <MessageCircle className="h-4 w-4" />}
              {busy === 'authorize' ? 'Esperando a Facebook…' : status?.candidates.length ? 'Volver a autorizar con Facebook' : 'Conectar WhatsApp Business'}
            </button>
          ) : null}
        </div>
      )}
    </div>
  )
}

// Las dos formas de conectar con el asistente de Meta
function SignupOptions({ busy, disabled, onChoose }: { busy: boolean; disabled: boolean; onChoose: (mode: WhatsAppSignupMode) => void }) {
  const options: Array<{ mode: WhatsAppSignupMode; icon: typeof Smartphone; title: string; detail: string }> = [
    {
      mode: 'app',
      icon: Smartphone,
      title: 'Ya uso WhatsApp Business en mi celular',
      detail: 'Conecta el mismo número escaneando un código QR desde la app WhatsApp Business. Sigues usando la app y tus chats como siempre.',
    },
    {
      mode: 'new',
      icon: Sparkles,
      title: 'Número nuevo o ya registrado en Meta',
      detail: 'El asistente de Meta crea tu cuenta de WhatsApp Business si no la tienes y verifica el número con un código por SMS o llamada. El número no debe estar en uso en la app de WhatsApp.',
    },
  ]
  return (
    <div className="space-y-2">
      <p className="text-[11px] font-semibold text-slate-300">¿Cómo quieres conectar tu WhatsApp?</p>
      {options.map(({ mode, icon: Icon, title, detail }) => (
        <button
          type="button"
          key={mode}
          onClick={() => onChoose(mode)}
          disabled={disabled}
          className="flex w-full items-start gap-3 rounded-2xl border border-[#1a3a5a] bg-[#11375a] px-4 py-3 text-left transition hover:border-[#25D366]/50 hover:bg-[#143f67] disabled:cursor-not-allowed disabled:opacity-50"
        >
          <span
            className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl"
            style={{ backgroundColor: `${WHATSAPP_GREEN}1a`, color: WHATSAPP_GREEN }}
          >
            <Icon className="h-4 w-4" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[13px] font-semibold text-white">{title}</span>
            <span className="mt-0.5 block text-[11.5px] leading-snug text-slate-300">{detail}</span>
          </span>
        </button>
      ))}
      {busy ? (
        <p className="flex items-center gap-2 text-[11.5px] text-slate-300">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Completa los pasos en la ventana de Meta…
        </p>
      ) : (
        <p className="text-[11px] text-slate-400">Inicia sesión con el perfil de Facebook que administra el negocio. Se abrirá una ventana de Meta.</p>
      )}
    </div>
  )
}

function InfoRow({ label, value, tone }: { label: string; value: string; tone?: 'ok' | 'warn' }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-xl border border-[#1a3a5a]/70 bg-[#0b2945]/50 px-3 py-2.5">
      <p className="text-[11px] font-medium text-slate-300">{label}</p>
      <p className={cn('truncate text-[11px] font-semibold', tone === 'ok' ? 'text-emerald-200' : tone === 'warn' ? 'text-amber-200' : 'text-slate-100')}>
        {value}
      </p>
    </div>
  )
}

function Warning({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-xl border border-amber-400/25 bg-amber-400/10 px-3 py-2.5 text-[12px] text-amber-100">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
      <span>{children}</span>
    </div>
  )
}
