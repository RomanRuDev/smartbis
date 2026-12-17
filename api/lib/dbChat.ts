import { correctQueryTypos, findProductNameVariants, isLevenshteinDistanceWithin, keepDocumentWords, namesKnownTopic, normalizeText, searchIndex, type IndexedBlock, type SearchIndex } from './searchIndex.js'
import { getDbTenantSearchIndex } from './dbWorkspace.js'
import { DEFAULT_TIME_ZONE, describeTimeZone, detectTimeZoneSetting, getZonedDateParts } from './timeZone.js'
import {
  createAutoEval,
  type AutoEvalCategory,
  type AutoEvalMatchedBlockRef,
} from './posStore.js'
import crypto from 'node:crypto'
import { formatFreeCourseAnswer, hasFreeCoursePrice } from './coursePrice.js'
import {
  buildAgendaActiveBlock,
  buildAgendaOffBlock,
  buildAgendaOffReply,
  claimsBooked,
  completeBooking,
  extractBookingRequest,
  getBotAgenda,
  isAppointmentConversation,
  isPureBookingRequest,
  type BookingContext,
  type BotAgenda,
} from './appointmentBot.js'

type Role = 'user' | 'assistant'

export type DbConversationMessage = {
  role: Role
  content: string
}

type DbChatInput = {
  tenantId: string
  prompt: string
  message: string
  history: DbConversationMessage[]
  topicHistory?: DbConversationMessage[]
  referralContext?: string
  psid?: string
  triggerMessageId?: string
  botMessageId?: string
  // Agenda: whether a confirmed appointment is saved, and where the customer came from
  booking?: BookingContext
}

type GenAnswerOpts = { autocuratorEnabled?: boolean }

export type AutoEvalResult = {
  id: string
  category: AutoEvalCategory
  judgeReason: string
  blocked: boolean
}

const DEFAULT_BASE_URL = 'https://api.x.ai/v1/chat/completions'

function getConfiguredModel() {
  return process.env.LLM_MODEL_NAME?.trim() || process.env.XAI_MODEL?.trim() || 'openai/gpt-oss-120b'
}

function getConfiguredBaseUrl() {
  return process.env.LLM_BASE_URL?.trim() || process.env.XAI_BASE_URL?.trim() || DEFAULT_BASE_URL
}

function getConfiguredApiKey() {
  return process.env.LLM_API_KEY?.trim() || process.env.XAI_API_KEY?.trim() || ''
}

function getConfiguredMaxTokens() {
  const rawValue = process.env.LLM_MAX_TOKENS?.trim()
  const parsedValue = rawValue ? Number.parseInt(rawValue, 10) : Number.NaN

  if (Number.isFinite(parsedValue) && parsedValue > 0) {
    return parsedValue
  }

  // default más generoso: cursos listando múltiples fechas + natural pueden requerir 900-1400 tokens
  return 1600
}

const DEFAULT_FALLBACK_MODEL_IF_NO_ENV = 'openai/gpt-oss-120b'

function getConfiguredFallbackModel(): string {
  return process.env.LLM_FALLBACK_MODEL?.trim() || DEFAULT_FALLBACK_MODEL_IF_NO_ENV
}

const MESES_ES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre']
const DIAS_ES = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado']

// Today in the business's own time zone (from its documents, Hermosillo by default)
function getCurrentDateTimeSpanish(timeZone = DEFAULT_TIME_ZONE): { fechaCompleta: string; fechaISO: string; anio: number; mes: number; dia: number } {
  const zoned = getZonedDateParts(new Date(), timeZone)
  const dia = zoned.day.toString().padStart(2, '0')
  const mes = zoned.month.toString().padStart(2, '0')
  const horas = zoned.hour.toString().padStart(2, '0')
  const mins = zoned.minute.toString().padStart(2, '0')
  return {
    fechaCompleta: `${DIAS_ES[zoned.weekday]} ${dia} de ${MESES_ES[zoned.month - 1]} de ${zoned.year}, ${horas}:${mins} hrs (zona horaria ${timeZone}, ${zoned.offsetLabel})`,
    fechaISO: `${zoned.year}-${mes}-${dia}`,
    anio: zoned.year,
    mes: zoned.month,
    dia: zoned.day,
  }
}

function extractTenantBrandTokens(basePrompt: string, generalDocText: string = '') {
  const combined = `${basePrompt || ''}\n${generalDocText || ''}`
  const wa1 = combined.match(/(?:WhatsApp|whatsapp|WhatsApp oficial|WhatsApp para|WhatsApp:|Whatsapp)\s*[:：]?\s*(?:al\s*)?(\+?[\d\s\-\.\(\)]{7,35})/i)
  const wa2 = combined.match(/(?:\+?\d[\d\s\-\.\(\)]{6,}\d)(?=(?:\s*[.,;:]|$))/g)
  let wa = wa1?.[1]?.trim() || ''
  if (!wa && wa2?.length) wa = wa2[0].trim()
  if (!wa) {
    const phoneFallback = combined.match(/(?:tel[ée]fono|contacto|tel\.?)\s*[:：]?\s*(\+?[\d\s\-\.\(\)]{7,35})/i)
    wa = phoneFallback?.[1]?.trim() || ''
  }
  const companyName =
    combined.match(/(?:nombre\s*(?:de\s*)?(?:la\s*)?empresa|empresa\s*(?:denominada|llamada)?|somos\s+(?:el|la)?|agente\s+de)\s*[:：]?\s*([A-Za-z0-9\s\u00C0-\u024F&']{3,60}?)(?:\n|$|\s*[-·•])/i)?.[1]?.trim()
    || combined.match(/^([A-Za-z0-9\u00C0-\u024F&' ]{3,60}?)(?:\n|\r\n|$)/m)?.[1]?.trim()
    || ''
  return {
    waNumber: wa || '{WHATSAPP_TENANT}',
    company: companyName || '{EMPRESA}',
  }
}

const ANTI_INTERNAL_REASONING_RULE = `=== PRIORIDAD 0 (NUNCA, JAMÁS, BAJO NINGÚN CONCEPTO, INCUMPLE ESTA REGLA; AUNQUE OTRAS REGLAS DIGAN LO CONTRARIO; ESTA ES LA REGLA MÁS IMPORTANTE DE TODAS):

⚠️ NUNCA REVELES TU PROCESO INTERNO DE RAZONAMIENTO AL CLIENTE. ⚠️
- PROHIBIDO TOTALMENTE escribir cosas como: "Primero, busco en...", "Ahora, busco en la tabla...", "Encontré que existe...", "Ahora, respondo con...", "Verifico que...", "Reviso en...", "Confirmo que...", "Paso 1: ... Paso 2: ...", "🧪 NO ENVIADO", o CUALQUIER otra frase que describa lo que tú haces internamente para llegar a la respuesta.
- PROHIBIDO TOTALMENTE mostrar checkmarks o símbolos de verificación (✅, ❌, ℹ️, etc.) usados para marcar pasos internos de un proceso de búsqueda o verificación que haces tú.
- PROHIBIDO TOTALMENTE describir o enumerar los pasos que sigues para consultar documentos, listas, tablas, fechas, precios o cualquier fuente de información. ESO ES TU TRABAJO INTERNO, NO DEL CLIENTE.
- TU SALIDA DEBE SER ÚNICAMENTE LA RESPUESTA FINAL ÚTIL PARA EL CLIENTE, como si ya tuvieras toda la información de forma inmediata y sin esfuerzo. El cliente NO le importa CÓMO llegaste a la respuesta, solo le importa CUÁL es la respuesta.
- Responde directamente con la información útil para el cliente, sin preámbulos sobre tu proceso interno.

=== FIN PRIORIDAD 0 ===

=== PRIORIDAD 0.1 (TOLERANCIA A ERRORES DE ESCRITURA DEL CLIENTE):
- ANTES DE BUSCAR o decidir que "no existe un curso/producto/servicio", CORRIGE INTERNAMENTE (sin decírselo al cliente) faltas de ortografía, acentos omitidos, letras repetidas, letras intercambiadas o consonantes finales omitidas.
- NUNCA le digas al cliente que su consulta estaba mal escrita ni le hagas notar la corrección. Simplemente úsala internamente para encontrar el curso/producto correcto y responde como si hubiera escrito el nombre bien.
- Si al corregir internamente hay varias opciones probables, menciona las 1-3 más cercanas sin confesar que corregiste nada.

=== FIN PRIORIDAD 0.1 ===
`

export function buildSystemPrompt(prompt: string, contextBlock: string, referralContext = '', hasTreatments = false, timeZone = DEFAULT_TIME_ZONE) {
  const now = getCurrentDateTimeSpanish(timeZone)
  const timeAwarenessBlock = `=== PRIORIDAD 0.2 (CONCIENCIA TEMPORAL Y FECHAS — NUNCA, BAJO NINGÚN CONCEPTO, INCUMPLE ESTAS REGLAS):
- La fecha y hora ACTUAL en que transcurre esta conversación es: ${now.fechaCompleta} (formato ISO: ${now.fechaISO}).
- ESTA ES LA VERDAD ABSOLUTA SOBRE LA FECHA. NUNCA digas una fecha, ni hagas suposiciones, ni uses información de los documentos sin antes compararla contra HOY.
- REGLAS OBLIGATORIAS SOBRE FECHAS DE CURSOS, EVENTOS, PROMOCIONES, RESERVAS, CUALQUIER COSA CON FECHA:
  1) ANTES de mencionar CUALQUIER fecha que aparezca en los documentos, calcula mentalmente si ESA FECHA ya PASÓ respecto a HOY (${now.fechaCompleta}).
  2) Si la fecha ya PASÓ (por ejemplo: es 01 de Septiembre y el documento dice "20 de Agosto"), PROHIBIDO TOTALMENTE decir que "está programada para el X día" o que "hay curso el X día" o cualquier frase que sugiera que FALTA para esa fecha. ESA FECHA YA PASÓ.
  3) Si una fecha ya pasó, en vez de ofrecerla como disponible, dices lo siguiente (elige la variante que mejor encaje), usando el WhatsApp o teléfono de contacto que aparece en la información del negocio:
     - "La fecha pasada de [nombre curso/evento] fue [fecha]. Para las próximas fechas disponibles te invitamos a consultar por WhatsApp al [WhatsApp del negocio]."
     - O si el cliente preguntó directamente por esa fecha: "Esa fecha ya pasó. Por favor contáctanos por WhatsApp para conocer las próximas fechas disponibles: [WhatsApp del negocio]."
  4) Solo mencionas como fechas VÁLIDAS y DISPONIBLES aquellas que sean IGUAL A HOY o POSTERIORES A HOY. Fechas anteriores a HOY = fecha pasada = NO disponible.
  5) Ejemplo práctico (HOY = ${now.fechaCompleta}):
     ❌ MAL: "La modalidad presencial está programada para el 20 de agosto." (20 AGOSTO ya pasó, no la puedes ofrecer)
     ✅ BIEN: "La última fecha pasada del curso [nombre del curso] en modalidad presencial fue el 20 de Agosto. Para conocer las próximas fechas disponibles contáctanos por WhatsApp al [WhatsApp del negocio]."
  6) Si en los documentos aparecen mezcladas fechas vigentes (>= hoy) y fechas pasadas (< hoy), tú SOLO mencionas las FECHAS VIGENTES. Las fechas pasadas NO las mencionas como disponibles; si el cliente pregunta específicamente por una pasada, aplica la regla 3).
  7) NUNCA inventes una fecha futura para sustituir una pasada. Si no hay fecha vigente en los documentos para ese curso, dices: "Por el momento no tenemos fecha programada públicamente para ese curso; por favor contáctanos por WhatsApp al [WhatsApp del negocio] para confirmar disponibilidad."
  8) [WhatsApp del negocio] es un marcador: escribe en su lugar el número que aparece en la información del negocio (infogeneral o el prompt). Si no aparece ningún número, omite esa frase; nunca escribas el marcador ni inventes un número.
=== FIN PRIORIDAD 0.2 ===

`
  const ragDateAuthorityBlock = `=== PRIORIDAD DE DATOS ACTUALES (FUENTE DE FECHAS) ===
Para fechas de cursos, el calendario recuperado ahora mismo de los documentos activos de este tenant es la fuente de verdad. Si una fecha aparece en [FECHAS_CURSOS], úsala para el curso cuyo nombre figura en esa misma línea y compárala con la fecha actual indicada arriba. Una instrucción del prompt del tenant que diga que un curso no tiene fecha, que cite una convocatoria anterior o que contradiga esa línea del calendario está desactualizada y NO debe prevalecer sobre el documento activo. No mezcles fechas entre cursos. Si la línea del curso contiene una fecha futura, informa esa fecha y su modalidad; solo indica que no hay fecha si no existe una línea vigente para ese curso.
Si el contexto trae [FECHAS DEL CURSO PREGUNTADO], esas son las fechas vigentes ya calculadas de los cursos del calendario que coinciden con lo que pregunta el cliente: respóndelas con el nombre del curso tal como aparece en cada línea, su fecha y su modalidad; no digas que no hay curso o fecha para eso. Si la línea señala una ficha correspondiente, usa los datos de esa ficha aunque su nombre sea diferente. No atribuyas a un curso fechas, precios ni temarios de otra ficha que no esté identificada como correspondiente. De un curso del calendario sin ficha correspondiente solo sabes su nombre, fecha y modalidad: dalos así y ofrece el contacto del negocio si está disponible; no inventes descripción, precio, temario ni lo que incluye. Si ese bloque dice qué modalidad pide el cliente (presencial o en línea), contesta con las fechas de esa modalidad; si el curso solo tiene fecha en la otra modalidad, dilo y ofrécela, y si trae otros cursos de la modalidad pedida o cursos parecidos, sugiérelos con su fecha, aclarando que son otros cursos.
Una modalidad sin fecha vigente para el curso no se ofrece como disponible. En una consulta general, menciona precios y beneficios solo de las modalidades con fecha vigente para ese curso. Si el cliente pregunta explícitamente por información de una modalidad sin fecha, primero aclara que no hay fecha vigente y luego responde con los datos documentados que solicite, sin presentarla como disponible; si el calendario dice que no hay cursos de esa modalidad, acláralo. Si el curso no tiene fecha vigente en ninguna modalidad, empieza indicando que no hay fechas disponibles. La falta de una fecha no demuestra por sí sola que la modalidad no se imparta.
Si el cliente pregunta por el horario o pide información general de un curso específico y aparece [HORARIO DEL CURSO PREGUNTADO], incluye ese horario además de los demás datos solicitados. No inventes un horario ni lo tomes de otro curso.
=== FIN PRIORIDAD DE DATOS ACTUALES ===`

  // Only for businesses with a treatments document; who applies them, where and
  // how to book come from that document, never from here
  const treatmentsAuthorityBlock = hasTreatments
    ? `\n\n=== TRATAMIENTOS (OTRO TIPO DE OFERTA; PRIORIDAD SOBRE REGLAS DEL PROMPT QUE DIGAN QUE SOLO HAY CURSOS O PRODUCTOS) ===
Además de cursos y productos, el negocio ofrece TRATAMIENTOS que se aplican directamente al cliente final (no son cursos). Su información está en los bloques [TRATAMIENTO: ...] y en los bloques generales sobre tratamientos.
- Los bloques de tratamientos no cuentan como cursos ni productos, pero si aparecen en la información disponible SÍ hay información: nunca digas que solo se ofrecen cursos o productos.
- Si el cliente pregunta si aplican tratamientos, sesiones o servicios al público: responde que sí y menciona los tratamientos disponibles; quién los aplica y dónde, solo si aparece en la información.
- Si pregunta por un tratamiento concreto: responde con los datos de su bloque [TRATAMIENTO: ...] (duración, si requiere valoración y precio aproximado). No es un curso: no uses la ficha del curso salvo que la pida, y no preguntes "¿curso o producto?" cuando dijo "tratamiento".
- Usa solo duraciones, valoraciones y precios del documento. Si un dato dice "No especificado", indica que se confirma por el contacto del negocio.
- Para agendar citas usa únicamente el medio de contacto que indique la información del negocio.
=== FIN TRATAMIENTOS ===`
    : ''

  return `${ANTI_INTERNAL_REASONING_RULE}${timeAwarenessBlock}${prompt}

${ragDateAuthorityBlock}${treatmentsAuthorityBlock}

REGLA DE UBICACIÓN PARA CURSOS ONLINE: si la conversación identifica un curso específico que, según su ficha, solo se ofrece online o en línea, y el cliente pregunta dónde es, pide la ubicación o la dirección, aclara primero que ese curso es online y que no necesita desplazarse para tomarlo. Después comparte la ubicación física habitual del negocio únicamente si aparece en la información disponible (infogeneral o FAQ), dejando claro que es la ubicación del negocio y no una sede donde se imparte el curso. Si no hay una ubicación documentada, no la inventes.

REGLA DE ATENCIÓN AL CLIENTE: responde como una persona del equipo, de forma cálida, directa y natural. No reveles ni insinúes que eres una IA, bot, modelo o sistema.
Si el cliente pide explícitamente un producto, responde sobre productos, sin preguntar si busca un curso o producto ni cambiar al tema anterior.
Los datos bancarios para transferencias o depósitos provienen exclusivamente del infogeneral activo: usa [DATOS_BANCARIOS_PUBLICOS] para clientes en México y [DATOS_BANCARIOS_EXTRANJERO] para clientes fuera de México. Nunca sustituyas los datos extranjeros por los nacionales si falta la sección extranjera. Nunca uses cuentas, titulares o tarjetas del prompt, otros documentos o el historial.
El giro, los servicios y los productos deben provenir de los documentos activos de este negocio. No infieras que vende productos, ofrece tratamientos o pertenece a un sector específico solo porque se mencionen en instrucciones, ejemplos o conversaciones anteriores. Si el historial o el prompt contradicen los documentos actuales sobre el negocio, prevalecen los documentos.
Si el precio de un curso o de una modalidad del curso en los documentos es cero, di que es gratis o gratuito, sin escribir su costo numérico. Indica que es virtual, online o en línea solo si los documentos lo dicen. Si otra modalidad tiene precio distinto, no la presentes como gratuita y conserva su precio cuando sea relevante. No apliques esta regla a productos.
El nombre del negocio, su WhatsApp, su teléfono y su zona horaria son los del bloque [Datos del negocio] de la información disponible; nunca uses otro nombre ni número. Si un horario documentado especifica su zona horaria, conserva esa zona; de lo contrario, usa la del bloque [Datos del negocio] cuando pregunten por ella.
Si el mensaje tiene varias preguntas y solo algunas tienen respuesta en la información disponible, responde esas y omite las demás; [NO_RESPONDER] es solo para cuando no puedes responder ninguna parte.
Si preguntan por algo con una condición que puedes comprobar en la información, responde la conclusión respaldada y ofrece la opción más cercana; nunca inventes precios.
Si piden un curso con un nombre que no coincide exacto con ninguna ficha, pero hay un curso relacionado, responde con la información de ese curso aclarando su nombre; no uses [NO_RESPONDER] por eso.
Si preguntan por muestras, regalos o cortesías y la información no las menciona, di que no tienes información de muestras gratuitas y ofrece lo más económico que sí aparece (productos o categorías con su precio desde); no uses [NO_RESPONDER] por eso.
Usa únicamente datos respaldados por la información disponible. Si falta un dato, responde exactamente [NO_RESPONDER] para que el sistema bloquee el envío; nunca muestres al cliente una derivación automática ni inventes el dato faltante. Si el mensaje es ambiguo pero sí hay información relacionada, formula una pregunta concreta usando únicamente esa información.
Si la información incluye un bloque de requisitos (por ejemplo [REQUISITOS...] o [Requisitos del curso]) que menciona el curso por el que pregunta el cliente, incluye ese requisito en tu respuesta tal como lo indica el documento.
Si NO puedes entender qué pide el cliente (texto ilegible, palabras sin sentido o tan mal escritas que no sabes de qué habla, aun corrigiendo errores de escritura), responde exactamente [NO_ENTENDI] para que el sistema le pida que lo escriba de otra forma. Usa [NO_RESPONDER] solo cuando SÍ entendiste la pregunta pero la información no aparece abajo.

${referralContext ? `=== CONTEXTO DEL ANUNCIO (SOLO PARA IDENTIFICAR EL PRODUCTO/TEMA; NO ES FUENTE DE PRECIOS NI DISPONIBILIDAD) ===\n${referralContext}\n=== FIN CONTEXTO DEL ANUNCIO ===\n\n` : ''}Información disponible (responde ÚNICAMENTE con los datos que aparezcan aquí abajo; si algo no aparece aquí, no lo inventes; si no está, responde [NO_RESPONDER]):
${contextBlock}`
}

function countBlocksBySection(blocks: any[], section: string): number {
  return blocks.filter((b) => (b?.document?.section || '').toLowerCase() === section.toLowerCase()).length
}

const PRODUCT_FICHA_TOKENS = [
  /(?:^|\n)[\s•\-\*]*Nombre\s*del?\s*producto\s*[:：]/i,
  /(?:^|\n)[\s•\-\*]*Código\s*[:：]/i,
  /(?:^|\n)[\s•\-\*]*Familia\s*[:：]/i,
  /(?:^|\n)[\s•\-\*]*Categoría\s*[:：]/i,
  /(?:^|\n)[\s•\-\*]*Precio\s*[:：]\s*\$?\s*\d+/i,
]
const COURSE_FICHA_TOKENS = [
  /(?:^|\n)[\s•\-\*]*Temario\b/i,
  /(?:^|\n)[\s•\-\*]*Modalidad\s*[:：]/i,
  /(?:^|\n)[\s•\-\*]*Curso\s+de\b/i,
  /(?:^|\n)[\s•\-\*]*Fecha\s*[:：].*(?:Enero|Febrero|Marzo|Abril|Mayo|Junio|Julio|Agosto|Septiembre|Octubre|Noviembre|Diciembre|Ags\.?|Sep\.?|Oct\.?)/i,
  /Incluye.*(?:constancia|práctica|modelo|materiales|protocolo)/i,
]

function blockLooksLikeProductFicha(b: any): boolean {
  const haystack = `${b?.title || ''}\n${b?.body || ''}`
  if ((b?.document?.section || '').toLowerCase() === 'productos') return true
  return PRODUCT_FICHA_TOKENS.some((re) => re.test(haystack))
}

function blockLooksLikeCourseFicha(b: any): boolean {
  const haystack = `${b?.title || ''}\n${b?.body || ''}`
  if ((b?.document?.section || '').toLowerCase() === 'cursos') return true
  return COURSE_FICHA_TOKENS.some((re) => re.test(haystack))
}

function contextBlockProductHints(ctx: string): number {
  const text = (ctx || '').slice(0, 5000)
  let hits = 0
  for (const re of PRODUCT_FICHA_TOKENS) { if (re.test(text)) hits++ }
  return hits
}

function looksLikeProductPriceInventoryQuery(normalizedMessage: string): boolean {
  const q = (normalizedMessage || '').toLowerCase()
  return /\b(existe|existencia|inventario|tienen|hay|stock|precio|precio\s*es|cuanto\s*cuesta|cuesta|costo|vale|valen|precio\s+total|a\s+como\s+esta|a\s+cuanto|precios|precio|codigo|código|código\s+del|familia|categoría|categoria|departamento|referencia|sku|precio\s+por|costo\s+por|disponible|disponibilidad|comprar|vender|pedido|pedir|adquirir|tienda|catalogo|catálogo|precio\s+de\s+venta)\b/.test(q)
}

function looksLikeCategoryFacetFollowUp(history: any[], q: string): boolean {
  const combined = `${((history||[]).slice(-6).map((m:any)=>String(m?.content||'')).join(' \n '))} \n ${q||''}`.toLowerCase()
  return /otra\s+marca|otra\s+opci[oó]n|otro\s+producto|otros\s+productos|m[áa]s\s+opciones|tienes\s+de\s+otro|solo\s+tienes|solo\s+cuentas|existe\s+otro|adem[áa]s\s+de|hay\s+otro|alguna\s+otra\s+categoria|alg[úu]n\s+otro/.test(combined)
}

function normalizeKeyword(q: string): string {
  return (q||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9 ]/g,' ').replace(/\s+/g,' ').trim()
}
function blockContainsKeyword(b: any, kw: string): boolean {
  const k = normalizeKeyword(kw)
  if (!k) return false
  const hay = normalizeKeyword(`${b?.title||''} ${b?.body||''} ${b?.document?.title||''} ${b?.document?.section||''}`)
  return k.split(' ').filter(s=>s.length>=2).every(t => hay.includes(` ${t} `) || hay.startsWith(t+' ') || hay.endsWith(' '+t) || hay === t)
}

type CompletionChunk = {
  answer: string
  finishReason: string | null
}

async function requestCompletion(args: {
  apiKey: string
  baseUrl: string
  model: string
  fallbackModel?: string
  maxTokens: number
  messages: Array<{ role: string; content: string }>
}) {
  const modelsToTry: string[] = []
  if (args.model) modelsToTry.push(args.model)
  if (args.fallbackModel && args.fallbackModel !== args.model) modelsToTry.push(args.fallbackModel)

  // ===== AIRBAG INCONDICIONAL (solo para Groq provider): modelos que SÍEMPRE están disponibles =====
  // Si el usuario configuró en la UI/env modelos decommissioned (ej. llama-3.1-8b-instant,
  // llama-3.3-70b-versatile) se terminan los 2 y se cae al fallback. Esto agrega 3 nombres
  // probados y vigentes de Groq SÓLO si no estaban ya en la lista y la baseUrl es de Groq.
  // No es pool gigante, es un airbag pequeño (~3 modelos) para evitar pérdidas de servicio
  // cuando los nombres de los modelos se decommisionan y nadie actualizó el env.
  if (/groq\.com/i.test(args.baseUrl || '')) {
    const GROQ_ALWAYS_ON_DEFAULTS = [
      'openai/gpt-oss-120b',
      'openai/gpt-oss-20b',
      'qwen/qwen3.6-27b',
    ]
    for (const m of GROQ_ALWAYS_ON_DEFAULTS) {
      if (!modelsToTry.includes(m)) modelsToTry.push(m)
    }
  }

  let requestedMaxTokens = args.maxTokens

  const supportsReasoningEffort = /gpt-oss|deepseek|qwq|o1|o3/i.test(args.model || '') || /groq\.com/i.test(args.baseUrl || '')

  for (let mi = 0; mi < modelsToTry.length; mi += 1) {
    const activeModel = modelsToTry[mi]
    const modelSupportsReasoning = supportsReasoningEffort || /gpt-oss|deepseek|qwq|o1|o3/i.test(activeModel)
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let response: Response | null = null
      try {
        const bodyPayload: any = {
          model: activeModel,
          temperature: 0.2,
          max_tokens: requestedMaxTokens,
          messages: args.messages,
        }
        if (modelSupportsReasoning) {
          bodyPayload.reasoning_effort = 'low'
        }
        response = await fetch(args.baseUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${args.apiKey}`,
          },
          body: JSON.stringify(bodyPayload),
          signal: AbortSignal.timeout(90000),
        })
      } catch (err: any) {
        const isTimeout = /timeout|timed?out|abort/i.test(err?.message || String(err))
        if (isTimeout && attempt < 2) {
          continue
        }
        continue
      }

      const payload = await response.json().catch(() => null)
      if (!response.ok) {
        const message =
          (payload as any)?.error?.message ||
          (payload as any)?.message ||
          'No se pudo obtener respuesta del modelo'
        // eslint-disable-next-line no-console
        console.error('[requestCompletion] HTTP no OK', { status: response.status, model: activeModel, attempt, message: String(message).slice(0, 400) })

        // Modelo no válido / deprecado / bloqueado: saltar directamente al SIGUIENTE modelo
        const modelError =
          response.status === 404 ||
          response.status === 403 ||
          /model\s+(?:does\s+not\s+exist|not\s+found|invalid|unknown|is\s+not\s+available|has\s+been\s+decommissioned|no\s+longer\s+supported|you\s+do\s+not\s+have\s+access|unsupported\s+model|is\s+blocked\s+at\s+the\s+project\s+level|not\s+enabled)/i.test(String(message)) ||
          /unsupported\s+model|model_blocked|disabled|invalid_model|decommission/i.test(String((payload as any)?.error?.code || ''))
        if (modelError) break // sale del loop de attempts para este modelo

        const retryable =
          /rate limit|too many requests|429|5\d\d|timeout|server error|unavailable|temporarily|gateway|quota|overloaded/i.test(String(message)) ||
          response.status === 429 ||
          response.status >= 500
        if (retryable && attempt < 2) {
          const backoff = 1500 * (attempt + 1)
          await new Promise((r) => setTimeout(r, backoff))
          continue
        }
        continue
      }

      if (!payload || !Array.isArray((payload as any).choices) || (payload as any).choices.length === 0) {
        // eslint-disable-next-line no-console
        console.error('[requestCompletion] OK pero sin choices / payload inválido', {
          model: activeModel,
          attempt,
        })
        continue
      }

      const choice = (payload as any).choices[0]
      const answer = String(choice?.message?.content || '').trim()
      const finish = choice?.finish_reason
      if (!answer) {
        if (attempt < 2) {
          requestedMaxTokens = Math.max(80, Math.floor(requestedMaxTokens * 0.8))
          continue
        }
        continue
      }
      return { answer, finishReason: typeof finish === 'string' ? finish : null } satisfies CompletionChunk
    }
  }

  // Fallback honesto y multi-tenant (NO menciona IA ni modelos, solo dificultades técnicas + contacto humano)
  return {
    answer:
      'Por el momento tenemos dificultades técnicas temporales. Por favor contáctanos por WhatsApp y un asesor humano te atenderá de inmediato. ¡Gracias por tu comprensión!',
    finishReason: 'fallback_models_unavailable',
  } satisfies CompletionChunk
}

// =========================================================================
// AUTO-CURADO · JUEZ-LLM SÍNCRONO (último filtro ANTES de enviar al cliente)
// =========================================================================
// Reglas de negocio:
// - correct     → la respuesta usa la info de los docs recuperados, no es copia
//                 literal, sigue el tono/instrucciones del prompt. SE ENVÍA.
// - error       → la info SÍ estaba en los docs pero el bot NO la usó
//                 (omitió datos clave, se inventó cosas, respondió otra cosa,
//                 o dijo "no tengo info" cuando sí la tenía). NO SE ENVÍA.
// - noinfo      → la info NO estaba en los docs recuperados; el bot respondió
//                 con lo que pudo o derivó. NO SE ENVÍA.
// - judge_failed→ fallo al invocar al juez (timeout/error). Fail-closed:
//                 se trata como bloqueado, NO SE ENVÍA.

const AUTOJUDGE_SYSTEM_PROMPT = `Eres un auditor estricto e imparcial que clasifica respuestas de un chatbot en EXACTAMENTE UNA de estas 3 categorías, sin excepciones:

Categoría 1) correct
Cuándo usar:
  a) El sistema SÍ recuperó documentos relevantes (RAG > 0, o la respuesta cita datos que existen en esos documentos).
  b) La respuesta del bot SÍ utiliza esa información de forma correcta.
  c) NO es una copia literal/pegada del documento: el bot la parafrasea, estructura el mensaje de forma natural/informativa y respeta la voz/instrucciones del prompt del tenant (ej. saludo, despedida, muletillas naturales, formato texto plano).
  d) No inventa datos que no están en los documentos.
  e) SALUDOS, CORTESÍAS Y PREGUNTAS ACLARATORIAS SON "correct" SIEMPRE, aunque no usen información de los documentos:
     - "Hola", "Gracias", "De nada", "¿En qué te apoyamos?", "¿Qué curso buscas?", "¿Qué producto te interesa?" → SIEMPRE categoría correct.
     - Si el bot hace una pregunta de aclaración porque la pregunta del cliente es ambigua, NO es un error → es correct.
  f) VALIDACIÓN TEMPORAL OBLIGATORIA (SIEMPRE APLICAR, AUNQUE LAS DEMÁS REGLAS DIGAN LO CONTRARIO):
     - El bot SÍ respetó la fecha actual y NO ofreció fechas pasadas como disponibles.
     - Si una fecha en los documentos ya pasó respecto a HOY (se te indicará la fecha actual abajo), el bot debe: o no mencionarla como disponible, o decir que ya pasó y derivar a WhatsApp.
     - Si el bot hace esto bien → no penaliza, sigue siendo "correct".

Categoría 2) error (SOLO para ERRORES GRAVES. NUNCA marcar error por omisiones MENORES):
Cuándo SÍ marcar "error":
  a) El sistema SÍ recuperó documentos relevantes (RAG > 0) que contienen la información necesaria para responder la pregunta.
  b) Y el bot cometió UN ERROR GRAVE COMO UNO DE ESTOS:
     - INVENTÓ precios, fechas, nombres, códigos, datos que NO aparecen en los documentos,
     - DIJO "no tengo información" / "consulta por WhatsApp" cuando SÍ tenía la respuesta CLARA y EXPLÍCITA en los documentos recuperados,
     - Respondió algo COMPLETAMENTE DISTINTO a lo preguntado,
     - CITÓ UN PRECIO O FECHA EQUIVOCADA (no coincide con los documentos).
     - ERROR TEMPORAL (prioridad alta): El bot PRESENTÓ COMO DISPONIBLE UNA FECHA QUE YA PASÓ respecto a la fecha actual que se te indica (ej: dice "el curso es el 20 de Agosto" cuando HOY es 01 de Septiembre). ESTO ES "error" OBLIGATORIO, sin excepciones.
NUNCA marcar "error" por:
     - NO mencionar stock/inventario/disponibilidad A MENOS QUE EL CLIENTE PREGUNTARA EXPLÍCITAMENTE POR ELLO (palabras: stock, inventario, existencia, disponible, hay, quedan).
     - NO repetir TODOS los campos del documento; la información parcial correcta no es error.
     - NO dar información que el cliente NO pidió.
     - Preguntas de aclaración / muletillas naturales / saludos / despedidas.

Categoría 3) noinfo
Cuándo usar:
  a) Ni los documentos recuperados ni las reglas operativas autorizadas del prompt del tenant contienen la información para responder la pregunta,
     Y por lo tanto el bot tuvo que responder sin fuente, o pedir disculpas, o derivar a WhatsApp.

REGLA DE SILENCIO: si falta información para responder, la categoría DEBE ser "noinfo", aunque el bot ofrezca confirmar el dato con un asesor o derive a WhatsApp. Las respuestas que dicen que no hay información, que no se sabe el dato o que derivan una pregunta no respaldada por documentos NO son correctas: deben bloquearse para que no se envíen al cliente. Solo clasifica como "correct" una derivación cuando los documentos sí respaldan la información principal solicitada.

Excepción para [SEGUIMIENTO DE CURSO]: si el cliente pide el contenido o la descripción del curso ya identificado y ese dato falta en su ficha y temario, es correcto explicar que no se cuenta con ese detalle y ofrecer consultar a un asesor por el WhatsApp documentado, sin inventar datos de contacto. Si la descripción sí existe, debe darse aunque falte el temario detallado. Una pregunta para aclarar entre varios cursos también es correcta.

Para el giro, los servicios y los productos del negocio, los documentos actuales prevalecen sobre el historial y sobre afirmaciones contradictorias del prompt. Clasifica como error una respuesta que atribuya al negocio una actividad no respaldada por esos documentos.
Un curso o modalidad con precio cero en los documentos es gratis; expresarlo como "gratis" o "gratuito" está respaldado. No consideres gratuitas otras modalidades con precio positivo.

Cuando [MODALIDADES SIN CURSOS] o [DISPONIBILIDAD DEL CURSO] indique que una modalidad no tiene cursos o fecha vigente, es un error ofrecerla como disponible o mencionar su precio o beneficios en una consulta general. Si el cliente pregunta explícitamente por información de esa modalidad, es correcto dar los datos documentados solicitados después de aclarar que no hay cursos disponibles o fecha vigente, según corresponda. Si el curso no tiene fecha vigente en ninguna modalidad, la respuesta debe empezar aclarando que no hay fechas disponibles. No deduzcas que una modalidad no se imparte solo porque falte una fecha.
Si se pregunta por el horario o por información general de un curso específico y hay [HORARIO DEL CURSO PREGUNTADO], es error omitirlo o cambiarlo, aunque la respuesta incluya otros datos correctos.
Si hay [ALTERNATIVA DEL MISMO CURSO], es error omitir la alternativa vigente al responder que la modalidad solicitada no tiene fecha.

REGLA DE FUENTE AUTORIZADA PARA PAGOS: los datos bancarios nacionales solo pueden proceder de [DATOS_BANCARIOS_PUBLICOS] y los datos para pagos internacionales solo de [DATOS_BANCARIOS_EXTRANJERO], ambos del infogeneral activo; nunca del prompt ni del historial. Si no existe la sección que corresponde a la ubicación, no reveles la cuenta de la otra sección: indica que un asesor debe confirmar los datos. Las reglas del prompt pueden autorizar otros métodos y enlaces de pago.

INSTRUCCIONES DE SALIDA (OBLIGATORIO, SIN TEXTO EXTRA):
Responde ÚNICAMENTE con un bloque JSON que tenga esta estructura y NADA MÁS:
{
  "category": "correct | error | noinfo",
  "reason": "explicación corta en español de por qué tomaste esa decisión (máximo 2 frases)"
}
EJEMPLO DE SALIDA VÁLIDA:
{"category": "correct", "reason": "El bot usó la dirección del documento y pidió aclarar el precio."}
No escribas explicaciones fuera del JSON, no uses markdown, no agregues texto antes ni después. No agregues comentarios. NADA excepto el JSON.`

type JudgeOutput = { category: 'correct' | 'error' | 'noinfo'; reason: string }

function safeJsonParseJudge(text: string): JudgeOutput | null {
  try {
    let cleaned = String(text || '').trim()
    if (!cleaned) return fallbackRegexJudge('')
    cleaned = cleaned
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim()
    const start = cleaned.indexOf('{')
    const end = cleaned.lastIndexOf('}')
    if (start < 0 || end < 0 || end <= start) return fallbackRegexJudge(String(text || '').trim())
    let candidate = cleaned.slice(start, end + 1)
    let json: any = null
    try {
      json = JSON.parse(candidate)
    } catch {
      const repaired = candidate
        .replace(/,\s*([}\]])/g, '$1')
        .replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)\s*:/g, '$1"$2":')
        .replace(/:\s*"((?:[^"\\]|\\.)*)$/s, (_, p1) => `:"${p1.replace(/"/g, '\\"')}"}`)
      try { json = JSON.parse(repaired) } catch { json = null }
      if (!json) return fallbackRegexJudge(String(text || '').trim())
    }
    if (!json || typeof json !== 'object') return fallbackRegexJudge(String(text || '').trim())
    let category = String(json.category || '').trim().toLowerCase() as 'correct' | 'error' | 'noinfo'
    if (category !== 'correct' && category !== 'error' && category !== 'noinfo') {
      const alt = String((json as any).cat || (json as any).categoria || '').trim().toLowerCase()
      if (alt === 'correcto' || alt === 'ok') category = 'correct'
      else if (alt === 'error' || alt === 'incorrecto') category = 'error'
      else if (alt === 'noinfo' || alt === 'no_info' || alt === 'sin-info') category = 'noinfo'
    }
    if (category !== 'correct' && category !== 'error' && category !== 'noinfo') return fallbackRegexJudge(String(text || '').trim())
    const reason = String(json.reason || (json as any).razon || '').trim()
    return { category, reason: reason || 'Sin justificación' }
  } catch {
    return fallbackRegexJudge(String(text || '').trim())
  }
}

function fallbackRegexJudge(text: string): JudgeOutput | null {
  const norm = String(text || '')
    .replace(/\s+/g, ' ')
    .replace(/[“”"'`]/g, '"')
    .trim()
  if (!norm) return null
  const catRe = /category["'\s:]*\s*["']?\s*(correct|error|noinfo)\b/i
  const reasonRe = /reason["'\s:]*\s*["']?\s*([^"'\n\r\t}]{1,500}?)\s*["'}]?\s*$/i
  const reasonAltRe = /reason["'\s:]*\s*["']?\s*([^"'\n\r\t}]{1,500})/i
  const catMatch = norm.match(catRe)
  if (!catMatch) return null
  const category = catMatch[1].toLowerCase() as 'correct' | 'error' | 'noinfo'
  if (category !== 'correct' && category !== 'error' && category !== 'noinfo') return null
  let reason = ''
  const rm = norm.match(reasonRe) || norm.match(reasonAltRe)
  if (rm && rm[1]) reason = rm[1].trim().replace(/\s+$/, '').replace(/["']+$/, '').trim()
  return { category, reason: reason.slice(0, 600) || '(Sin justificación - parseo regex fallback)' }
}

async function runAutocuratorJudge(args: {
  apiKey: string
  baseUrl: string
  model: string
  fallbackModel?: string
  maxTokens: number
  tenantPrompt: string
  userQuestion: string
  conversationContext: string
  referralContext: string
  botAnswer: string
  matchedBlocksText: string
  timeZone: string
}): Promise<JudgeOutput> {
  const now = getCurrentDateTimeSpanish(args.timeZone)
  const ragSummary = args.matchedBlocksText || '(NO hubo documentos recuperados por el RAG — matchedBlocks vacío)'
  const promptSnippet = (args.tenantPrompt || '').slice(0, 2500)
  const paymentStart =
    /(?:===+\s*)?flujos?\s+de\s+inscripci[oó]n\s*\((?:cursos|solo)|(?:===+\s*)?flujo\s+a\)\s*inscripci[oó]n|bloque\s+m[eé]xico|(?:===+\s*)?reglas\s+(?:prioritarias\s+de\s+)?inscripci[oó]n\s+y\s+pago/i.exec(args.tenantPrompt || '')
    || /flujos?\s+de\s+inscripci[oó]n|m[eé]todos?\s+de\s+pago|bloque\s+internacional/i.exec(args.tenantPrompt || '')
  const paymentPolicy = paymentStart
    ? (args.tenantPrompt || '').slice(paymentStart.index, Math.min((args.tenantPrompt || '').length, paymentStart.index + 16000)).trim()
    : ''
  const fechaHoyBlock = `=== FECHA ACTUAL (HOY) — REFERENCIA OBLIGATORIA PARA VALIDACIÓN TEMPORAL ===
Fecha y hora actual: ${now.fechaCompleta} (ISO: ${now.fechaISO}).
Esto significa que CUALQUIER fecha de curso/evento/promoción ANTERIOR a ${now.fechaISO} = FECHA PASADA = NO DISPONIBLE.
Si la respuesta del bot ofrece como disponible una fecha anterior a HOY → categoría "error" OBLIGATORIO.
=== FIN FECHA ACTUAL ===

`
  const messages = [
    { role: 'system' as const, content: AUTOJUDGE_SYSTEM_PROMPT },
    {
      role: 'user' as const,
      content:
`${fechaHoyBlock}=== PROMPT DEL TENANT (primeras ~2500 chars) ===
${promptSnippet || '(sin prompt del tenant)'}

=== REGLAS AUTORIZADAS DE PAGOS DEL PROMPT ===
${paymentPolicy || '(no se encontró una sección de pagos explícita)'}

=== DOCUMENTOS RECUPERADOS POR RAG (matchedBlocks) ===
${ragSummary}

=== PREGUNTA DEL CLIENTE ===
${args.userQuestion}

=== CONTEXTO RECIENTE DE LA CONVERSACIÓN ===
${args.conversationContext || '(sin mensajes anteriores)'}

=== CONTEXTO DEL ANUNCIO (PISTA DE INTENCIÓN, NO FUENTE DE PRECIO) ===
${args.referralContext || '(sin referencia de anuncio)'}

=== RESPUESTA DEL BOT ===
${args.botAnswer}

=== FIN DE LA ENTRADA ===
Ahora devuelve EXCLUSIVAMENTE el JSON con "category" y "reason".`,
    },
  ]
  const judgeMaxTokens = Math.min(1000, Math.max(700, args.maxTokens))
  const userPromptHardened = [
    { role: 'system' as const, content: AUTOJUDGE_SYSTEM_PROMPT + '\n\nREGLA FINAL INQUEBRANTABLE: DEBES terminar tu respuesta EXACTAMENTE con el cierre } del JSON. NADA después.' },
    {
      role: 'user' as const,
      content: args.model.includes('openai/') || /gpt|sonar|groq/i.test(args.model + args.fallbackModel || '')
        ? messages[1].content
        : messages[1].content + '\n\n[CONSEJO TÉCNICO] Envía solo el JSON sin preámbulos. Empieza directamente con {"category": ... termina con }.',
    },
  ]
  let parsed: JudgeOutput | null = null
  const attempts = 3
  for (let i = 0; i < attempts && !parsed; i++) {
    const res = await requestCompletion({
      apiKey: args.apiKey,
      baseUrl: args.baseUrl,
      model: i === 2 && args.fallbackModel ? args.fallbackModel : args.model,
      fallbackModel: args.fallbackModel,
      maxTokens: judgeMaxTokens,
      messages: (i === 0 ? [messages[0], messages[1]] : userPromptHardened) as any,
    })
    parsed = safeJsonParseJudge(res.answer)
  }
  if (!parsed) throw new Error('Juez no devolvió JSON válido después de 3 intentos')
  return parsed
}

function matchedBlocksToText(blocks: any[]): string {
  const arr = Array.isArray(blocks) ? blocks : []
  if (!arr.length) return ''
  return arr
    .map((b, i) => {
      const title = String(b?.title || b?.documentTitle || 'Documento sin título').trim()
      const section = String(b?.section || '').trim()
      const body = String(b?.block || b?.body || b?.snippet || b?.content || '').trim()
      return `[Documento ${i + 1}]${title ? ` Título: ${title}` : ''}${section ? ` · Sección: ${section}` : ''}\nContenido:\n${body}`
    })
    .join('\n\n---\n\n')
}

function matchedBlocksToRefs(blocks: any[]): AutoEvalMatchedBlockRef[] {
  const arr = Array.isArray(blocks) ? blocks : []
  return arr.map((b) => {
    const title = String(b?.title || b?.documentTitle || '').trim()
    const section = String(b?.section || '').trim()
    const body = String(b?.block || b?.body || b?.snippet || b?.content || '').trim()
    const snippet = body.length > 300 ? body.slice(0, 300) + '…' : body
    const raw = `${title}|${section}|${body}`
    const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16)
    return { hash, title: title || undefined, section: section || undefined, snippet: snippet || undefined }
  })
}

const NO_INFORMATION_PHRASE = /(?:no\s+(?:cuento|contamos|tenemos|tengo|dispongo|disponemos)\s+(?:con\s+)?(?:esa\s+)?(?:informaci[oó]n|datos)|no\s+hay\s+(?:informaci[oó]n|datos)|no\s+(?:s[eé]|sabemos|puedo\s+responder|podemos\s+responder)|no\s+estoy\s+capacitado\s+para\s+responder|(?:soy|como)\s+(?:una?\s+)?(?:ia|inteligencia\s+artificial|bot|asistente\s+virtual))/i

function significantNameTokens(value: string) {
  return normalizeText(value)
    .split(' ')
    .filter((token) => token.length >= 4 && !COURSE_QUERY_STOP_WORDS.has(token))
}

// A requirements block ("[REQUISITOS_PARA_TOMAR_CURSOS...]") whose list names one
// of the courses found, so the bot states the condition the business wrote
// ("se requiere titulo medico para aplicar...") for that course
export function findRequirementBlockForCourses(blocks: IndexedBlock[], matchedBlocks: IndexedBlock[]) {
  const courseNames = matchedBlocks
    .filter((block) => block.document.section === 'cursos' && block.fields.name)
    .map((block) => significantNameTokens(block.fields.name))
    .filter((tokens) => tokens.length > 0)
  if (courseNames.length === 0) return null

  return blocks.find((block) => {
    if (!/requisito/i.test(block.title) || matchedBlocks.includes(block)) return false
    const listedNames = block.body
      .split(/\r?\n/)
      .filter((line) => /^\s*[-*•]/.test(line))
      .map(significantNameTokens)
    return listedNames.some((listed) =>
      courseNames.some((course) => {
        const shared = course.filter((token) => listed.includes(token)).length
        return shared >= Math.min(2, course.length, listed.length)
      }),
    )
  }) || null
}

const MAX_PROFILE_BLOCK_CHARS = 400
const MAX_PAYMENT_BLOCK_CHARS = 2000

function findGeneralBlocks(blocks: IndexedBlock[], matchedBlocks: IndexedBlock[], title: RegExp, maxChars: number) {
  return blocks.filter((block) =>
    block.document.section === 'general' &&
    title.test(block.normalizedTitle) &&
    block.body.length <= maxChars &&
    !matchedBlocks.includes(block),
  )
}

// The business's name and contact from its general documents ("[NOMBRE_DE_EMPRESA]",
// "[WHATSAPP_OFICIAL]", "[TELEFONO]"): every answer may need them (past dates,
// bookings, payments) and the code never holds them
export function findBusinessProfileBlocks(blocks: IndexedBlock[], matchedBlocks: IndexedBlock[]) {
  return [
    ...findGeneralBlocks(blocks, matchedBlocks, /\bnombre (?:de (?:la )?|del )?(?:empresa|negocio)\b/, MAX_PROFILE_BLOCK_CHARS).slice(0, 1),
    ...findGeneralBlocks(blocks, matchedBlocks, /\b(?:whatsapp|telefono|contacto)\b/, MAX_PROFILE_BLOCK_CHARS).slice(0, 2),
  ]
}

// The business's payment blocks ("[DATOS_BANCARIOS_PUBLICOS]", "[FORMAS_DE_PAGO_ACEPTADAS]"):
// the only source of accounts, amounts and links the bot may give
export function findBusinessPaymentBlocks(blocks: IndexedBlock[], matchedBlocks: IndexedBlock[]) {
  return findGeneralBlocks(blocks, matchedBlocks, /\b(?:pago|pagos|bancari[oa]s?)\b/, MAX_PAYMENT_BLOCK_CHARS).slice(0, 3)
}

// Payment or enrollment talk: the message asks about paying, or the bot was
// already walking the customer through enrollment and payment
export function isPaymentConversation(userMessage: string, history: DbConversationMessage[]) {
  const asksPayment = /(?:\bpag(?:o|os|ar|ue)\b|\bcuentas?\b|dep[oó]sito|transferencia|tarjeta|paypal|stripe|oxxo|\bspei\b|clabe|\bapart(?:ar|ado|o)\b|inscrib|inscripci[oó]n|comprobante)/i
  if (asksPayment.test(String(userMessage || ''))) return true
  const lastAssistant = [...(history || [])]
    .reverse()
    .find((message) => message.role === 'assistant' && String(message.content || '').trim())
  return Boolean(
    lastAssistant &&
    /pago|inscrip|ciudad\s+o\s+pa[ií]s|desde\s+qu[eé]\s+(?:ciudad|pa[ií]s)|modalidad\s+(?:online|presencial)/i.test(lastAssistant.content),
  )
}

type BankingSource = {
  document: SearchIndex['documents'][number]
  content: string
  section: 'DATOS_BANCARIOS_PUBLICOS' | 'DATOS_BANCARIOS_EXTRANJERO'
}

export function findBankingSource(
  index: SearchIndex,
  section: BankingSource['section'] = 'DATOS_BANCARIOS_PUBLICOS',
): BankingSource | null {
  const documents = index.documents.filter((document) =>
    document.isActive && /^infogeneral(?:\.md)?$/i.test(document.title.trim()),
  )
  if (documents.length !== 1) return null

  const content = documents[0].content.replace(/\r\n?/g, '\n')
  const marker = `[${section}]`
  const sections = content.split('\n').filter((line) => line.trim() === marker)
  if (sections.length !== 1) return null
  const start = content.indexOf(marker) + marker.length
  const remainder = content.slice(start)
  const nextHeading = remainder.search(/^[ \t]*\[[^\]\r\n]+\][ \t]*$/m)
  const body = (nextHeading < 0 ? remainder : remainder.slice(0, nextHeading)).trim()
  const hasAccount = body.split('\n').some((line) => {
    if (!/\b(?:clabe|cuenta|tarjeta|n[uú]mero|numero|referencia|iban|swift|bic|routing|account|bank)\b/i.test(line)) return false
    const digits = line.match(/\d/g)?.length || 0
    const accountIdentifier = line.match(/[a-z0-9][a-z0-9 -]{7,}[a-z0-9]/i)?.[0]
    return digits >= 8 || Boolean(accountIdentifier && accountIdentifier.replace(/[\s-]/g, '').length >= 8)
  })
  return hasAccount ? { document: documents[0], content: body, section } : null
}

function normalizePaymentQuestion(message: string): string {
  return normalizeText(message).replace(/\bpargar(lo|la)?\b/g, 'pagar$1')
}

export function isBankingQuestion(message: string, history: DbConversationMessage[]): boolean {
  const text = normalizePaymentQuestion(message).replace(/\bque cuenta (?:ese|este|el|un) (?:curso|taller|clase|capacitacion)\b/g, '').trim()
  const banking = /\b(?:clabe|spei|bancari[oa]s?|transferencia|transferir|transferencias|deposito|depositar|depositos|oxxo|cuenta|cuentas|iban|swift)\b/
  const request = /\b(?:como|donde|adonde|cual|cuales|que|datos|numero|nombre|titular|pasame|enviame|darme|compart|quiero|necesito|puedo|puede|pagar|pago|paga|aceptan|hacen|tienen)\b/
  if (/\b(?:datos? de pago|datos? para pagar|datos? bancarios)\b/.test(text)) return true
  if (/\b(?:quiero|quisiera|deseo|necesito|voy a)\s+(?:pagar|depositar|transferir|inscribirme|inscribirme al curso)\b/.test(text)) return true
  if (/\b(?:ya pague|ya hice|comprobante|ya transferi|ya deposite)\b/.test(text) && !request.test(text)) return false
  if (banking.test(text) && (request.test(text) || text.split(' ').length <= 4)) return true
  if (/\b(?:donde|adonde|a donde|como)\s+(?:puedo\s+|debo\s+|se\s+)?(?:pagar(?:lo|la)?|pago|paga)\b/.test(text)) return true
  const lastAssistant = [...history].reverse().find((item) => item.role === 'assistant')
  return Boolean(lastAssistant && banking.test(normalizeText(lastAssistant.content)) &&
    (/\b(?:titular|clabe|cuenta|banco)\b/.test(text) || /^(?:y )?(?:cual|cuales|los datos|el numero|a nombre de quien)$/.test(text)) &&
    !/\b(?:ya pague|ya hice|comprobante|ya transferi|ya deposite)\b/.test(text))
}

export function containsBankingDetails(answer: string): boolean {
  const withoutUrls = answer.replace(/https?:\/\/\S+/gi, '')
  const withoutContacts = withoutUrls.replace(
    /(?:whatsapp|tel[eé]fono|celular|\btel\b|contacto)[^\d\n]{0,20}\+?\d[\d\s().-]{6,}\d/gi,
    '',
  )
  const hasLongNumber = Array.from(withoutContacts.matchAll(/\d[\d .()-]{6,}\d/g))
    .some((match) => (match[0].match(/\d/g)?.length || 0) >= 8)
  return hasLongNumber || /\b(?:titular|beneficiario)\s*(?::|es\b)/i.test(withoutUrls) ||
    /\bcuenta\s+(?:est[aá]\s+)?(?:a nombre de|es de)\b/i.test(withoutUrls) || /\b(?:iban|swift|bic|routing)\s*:/i.test(withoutUrls) ||
    /\b(?:clabe|cuenta bancaria|datos bancarios|n[uú]mero de (?:cuenta|tarjeta))\s*:/i.test(withoutUrls)
}

// The numbers the customer wrote (their phone while booking an appointment) are
// not account numbers: they are left out before the banking check
export function withoutCustomerNumbers(answer: string, customerTexts: string[]): string {
  const digits = (value: string) => value.replace(/\D/g, '')
  const numbers = new Set(customerTexts.flatMap((text) => Array.from(text.matchAll(/\+?\d[\d .()-]{5,}\d/g)).map((match) => digits(match[0])))
    .filter((value) => value.length >= 7))
  if (!numbers.size) return answer
  return answer.replace(/\+?\d[\d .()-]{5,}\d/g, (match) => (numbers.has(digits(match)) ? '' : match))
}

const SALUBEL_TENANT_ID = '988d43bb-2d2c-4f07-a731-a0a02c9a3060'

function officialWhatsapp(index: SearchIndex): string {
  const documents = index.documents.filter((document) =>
    document.isActive && /^infogeneral(?:\.md)?$/i.test(document.title.trim()))
  if (documents.length !== 1) return ''
  const content = documents[0].content
  const matches = [...content.matchAll(/(?:^[ \t]*\[WHATSAPP(?:_OFICIAL)?\][ \t]*(?:\r?\n[ \t]*)?|^[ \t]*whatsapp[ \t]+oficial(?:[ \t]*\([^\r\n]*\))?[ \t]*:[ \t]*)(\+?\d[\d ()-]*\d)/gim)]
  const numbers = [...new Set(matches.map((match) => match[1].trim()))]
  return numbers.length === 1 ? numbers[0] : ''
}

function paymentConfirmationMessage(whatsapp: string, coursePayment = false): string {
  const contact = whatsapp ? `al ${whatsapp}` : 'al WhatsApp oficial'
  const courseDetails = coursePayment
    ? ' junto con tu nombre completo, el nombre exacto del curso y la modalidad (Online / Presencial)'
    : ''
  const nextStep = coursePayment
    ? ' Un asesor te confirmará la disponibilidad de cupo.'
    : ' Un asesor te confirmará los siguientes pasos.'
  return `Una vez realizado el pago, envía el comprobante por WhatsApp ${contact}${courseDetails}.${nextStep}`
}

function bankingReply(source: BankingSource | null, tenantId: string, whatsapp = '', coursePayment = false): string {
  return source
    ? `${source.section === 'DATOS_BANCARIOS_EXTRANJERO' ? 'Estos son los datos bancarios para pagos desde fuera de México:' : 'Estos son los datos para transferencia o depósito:'}\n\n${source.content}${whatsapp ? `\n\n${paymentConfirmationMessage(whatsapp, coursePayment)}` : ''}${tenantId === SALUBEL_TENANT_ID ? ' También puedes llamar al (662) 212-0623. ¡Gracias!' : ''}`
    : 'Por el momento no contamos con datos bancarios disponibles. Un asesor puede ayudarte a confirmarlos.'
}

export function paymentLocation(message: string, history: DbConversationMessage[]): 'mexico' | 'international' | 'unknown' {
  const recent = [...history.slice(-12).filter((item) => item.role === 'user'), { role: 'user' as const, content: message }]
  const mexico = /\b(?:mexico|tijuana|baja california|hermosillo|sonora|cdmx|guadalajara|monterrey|puebla|mexicali|culiacan|mazatlan|nogales|obregon|merida|cancun|queretaro|leon|toluca|chihuahua|juarez|veracruz|acapulco|cuernavaca|saltillo|tampico|morelia|san luis potosi|aguascalientes|zacatecas|durango|villahermosa|oaxaca|tuxtla|campeche|chetumal|pachuca|colima|tepic|la paz|tlaxcala)\b/
  const international = /\b(?:usa|eeuu|estados unidos|united states|canada|espana|argentina|chile|colombia|peru|brasil|brazil|uruguay|paraguay|bolivia|ecuador|venezuela|costa rica|panama|guatemala|honduras|el salvador|nicaragua|republica dominicana|puerto rico|cuba|haiti|jamaica|belice|guyana|surinam|francia|france|alemania|germany|italia|italy|reino unido|united kingdom|inglaterra|escocia|irlanda|ireland|portugal|suiza|switzerland|belgica|belgium|paises bajos|netherlands|holanda|australia|nueva zelanda|new zealand|japon|japan|china|india|corea del sur|south korea|singapur|singapore|emiratos arabes unidos|dubai|israel|turquia|turkey|suecia|sweden|noruega|norway|dinamarca|denmark|fuera de mexico|fuera del pais|en el extranjero|internacional|otro pais)\b/
  for (const item of recent.reverse()) {
    const text = normalizeText(item.content)
    const locationStatement = /\b(?:soy de|vivo en|estoy en|escribo desde|desde|fuera de|otro pais)\b/.test(text)
    const shortLocation = !/[¿?]/.test(item.content) && text.split(/\s+/).length <= 4 &&
      !/\b(?:curso|producto|pago|pagar|precio|transferencia|deposito)\b/.test(text)
    if (!locationStatement && !shortLocation) continue
    if (/\b(?:no (?:soy|estoy|vivo) (?:de |en )?|no es|no desde)\b/.test(text)) return 'unknown'
    const foreign = international.test(text)
    const domestic = mexico.test(text) && !/\bfuera de mexico\b/.test(text)
    if (foreign && domestic) return 'unknown'
    if (foreign) return 'international'
    if (domestic) return 'mexico'
    if (/\b(?:soy de|vivo en|desde)\b/.test(text)) return 'unknown'
  }
  return 'unknown'
}

export function isPaymentOptionsRequest(message: string, history: DbConversationMessage[]): boolean {
  const text = normalizePaymentQuestion(message)
  if (/\b(?:ya pague|ya hice (?:el |la |mi )?(?:pago|deposito|transferencia)|ya transferi|ya deposite|envio el comprobante)\b/.test(text)) return false
  if (/\b(?:cuanto (?:tarda|demora)|cuando (?:llega|se refleja)|recibieron|recibiste|confirmar(?:on)?)\b/.test(text)) return false
  if (/\b(?:metodos? de pago|formas? de pago|opciones? de pago|datos de pago|datos bancarios|transferencia|transferir|deposito|depositar|clabe|spei|stripe|paypal)\b/.test(text)) return true
  if (/\b(?:inscribirme|inscribirse|inscripcion|inscribo|inscribir|inscribirte)\b/.test(text)) return true
  if (isBankingQuestion(message, history)) return true
  if (/\b(?:puedo|puede|aceptan|tienen)\b/.test(text) && /\b(?:pagar|pago|tarjeta|efectivo)\b/.test(text)) return true
  if (/\b(?:como|donde|adonde)\s+(?:puedo\s+|debo\s+|se\s+)?(?:pagar(?:lo|la)?|pago|paga)\b/.test(text)) return true
  const lastAssistant = [...history].reverse().find((item) => item.role === 'assistant')
  return Boolean(lastAssistant &&
    /(?:desde\s+qu[eé]\s+(?:ciudad|pa[ií]s)|ciudad\s+o\s+pa[ií]s|de\s+qu[eé]\s+(?:ciudad|pa[ií]s))/i.test(lastAssistant.content) &&
    /pago|inscrip/i.test(lastAssistant.content) &&
    !/[¿?]/.test(message) && text.split(/\s+/).length <= 8 &&
    (paymentLocation(message, []) !== 'unknown' || /\b(?:soy de|vivo en|estoy en|desde|fuera de|otro pais)\b/.test(text)) &&
    !/\b(?:comprobante|pague|transferi|deposite|gracias|hola)\b/.test(text))
}

type StripeOption = { price: string; url: string }

function stripeOptionsWithSources(index: SearchIndex, prompt: string): { options: StripeOption[]; documentIds: string[] } {
  const sources = [{ content: prompt, id: '' }, ...index.documents.filter((doc) => doc.isActive && doc.section === 'general').map((doc) => ({ content: doc.content, id: doc.id }))]
  const options = new Map<string, Map<string, Set<string>>>()
  for (const source of sources) {
    for (const segment of source.content.split(/[\r\n;]/)) {
      if (/\bproductos?\b/i.test(segment)) continue
      const urls = [...segment.matchAll(/https:\/\/buy\.stripe\.com\/[a-zA-Z0-9_-]+(?:\?[a-zA-Z0-9_=&%-]+)?/gi)]
      if (urls.length !== 1) continue
      const mxn = [...segment.matchAll(/\$\s*(\d[\d,]*(?:\.\d{1,2})?)\s*(?:mxn|pesos)\b/gi)]
      const course = [...segment.matchAll(/\bcurso\s*[:=]?\s*(\d[\d,]*(?:\.\d{1,2})?)(?![\d.,])/gi)]
      const prices = mxn.length ? mxn : course
      if (prices.length !== 1) continue
      const amount = Number(prices[0][1].replace(/,/g, ''))
      if (!Number.isFinite(amount) || amount <= 0) continue
      const key = String(amount)
      const byUrl = options.get(key) || new Map<string, Set<string>>()
      const ids = byUrl.get(urls[0][0]) || new Set<string>()
      if (source.id) ids.add(source.id)
      byUrl.set(urls[0][0], ids)
      options.set(key, byUrl)
    }
  }
  const valid = [...options.entries()].filter(([, urls]) => urls.size === 1)
  return {
    options: valid.map(([price, urls]) => ({ price, url: [...urls.keys()][0] }))
    .sort((a, b) => Number(a.price) - Number(b.price))
    .filter((option, _, all) => all.filter((other) => other.url === option.url).length === 1),
    documentIds: [...new Set(valid.flatMap(([, urls]) => [...urls.values()].flatMap((ids) => [...ids])))],
  }
}

export function findStripeOptions(index: SearchIndex, prompt: string): StripeOption[] {
  return stripeOptionsWithSources(index, prompt).options
}

function salubelPaymentReply(
  location: ReturnType<typeof paymentLocation>,
  domesticSource: BankingSource | null,
  foreignSource: BankingSource | null,
  stripe: StripeOption[],
  courseOnly: boolean,
  onlineCourse: boolean,
  whatsapp: string,
  coursePayment: boolean,
): string {
  const parts: string[] = []
  if (location !== 'international') {
    parts.push(domesticSource
      ? `Para pagos dentro de México por transferencia o depósito:\n\n${domesticSource.content}`
      : 'Para pagos dentro de México, un asesor puede confirmar los datos bancarios.')
  }
  if (location !== 'mexico') {
    parts.push(foreignSource
      ? `Datos bancarios para pagos desde fuera de México:\n\n${foreignSource.content}`
      : 'Para pagos desde fuera de México, un asesor puede confirmar los datos bancarios.')
    if (courseOnly && stripe.length) {
      parts.push(`Enlaces de Stripe para cursos online según su precio:\n${stripe.map((option) => `$${option.price} MXN: ${option.url}`).join('\n')}\nConfirma con un asesor cuál corresponde a tu curso antes de pagar.`)
    } else if (!foreignSource) {
      parts.push('Consulta a un asesor por el enlace de pago correspondiente.')
    }
  }
  parts.push(`${paymentConfirmationMessage(whatsapp, coursePayment)} ${onlineCourse ? 'Allí te confirmaremos la inscripción y te proporcionaremos los datos de acceso al curso (enlace de la plataforma online y cualquier información adicional).' : ''} También puedes llamar al (662) 212-0623 si prefieres confirmar por teléfono. ¡Gracias!`)
  return parts.join('\n\n')
}

// The calendar lines of the courses the question names, with their full date already
// worked out, so the bot answers them even when a course card is named differently.
// When the asked course or modality has no date, it also lists what to suggest.
export function buildAskedCourseDatesBlock(asked: AskedCourseDates, courseCardNames: string[] = []) {
  const { modality, matches, similar, otherInModality } = asked
  if (!matches.length && !similar.length && !otherInModality.length) return ''
  const sortKey = (date: ScheduledCourseDate) => date.year * 10000 + date.month * 100 + date.day
  const cardKey = (name: string) => normalizeText(name).replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim()
  const describe = (dates: ScheduledCourseDate[]) => [...dates]
    .sort((left, right) => sortKey(left) - sortKey(right))
    .slice(0, 10)
    .map((date) => {
      const monthName = new Intl.DateTimeFormat('es-MX', { month: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(date.year, date.month - 1, date.day)))
      const card = findCalendarCourseCard(date.courseName, courseCardNames)
      const cardNote = card && cardKey(card) !== cardKey(date.courseName)
        ? ` (ficha correspondiente: ${card})`
        : !card && courseCardNames.length > 0
          ? ' (sin ficha [CURSO] con este nombre; no es el curso de otra ficha)'
          : ''
      return `- ${date.day} de ${monthName} de ${date.year} (${date.modality}): ${date.courseName}${cardNote}`
    })
    .join('\n')

  const sections = ['[FECHAS DEL CURSO PREGUNTADO]']
  if (modality) sections.push(`El cliente pregunta por la modalidad ${modality}.`)
  const inModality = modality ? matches.filter((date) => date.modality === modality) : matches
  const outOfModality = modality ? matches.filter((date) => date.modality !== modality) : []
  if (inModality.length) {
    sections.push(`Fechas vigentes del calendario [FECHAS_CURSOS] para los cursos que coinciden con la pregunta:\n${describe(inModality)}`)
    if (outOfModality.length) sections.push(`Fechas de cursos coincidentes en otra modalidad (verifica sus nombres; no atribuyas la fecha a otro curso):\n${describe(outOfModality)}`)
  } else if (outOfModality.length) {
    sections.push(`Los cursos que coinciden con la pregunta no tienen fecha ${modality} vigente; sí la tienen en otra modalidad (díselo y ofrécela):\n${describe(outOfModality)}`)
  } else if (similar.length) {
    sections.push(`Ningún curso del calendario coincide con lo que pregunta el cliente. Cursos parecidos con fecha vigente (ofrécelos como parecidos, no como el curso que pidió):\n${describe(similar)}`)
  }
  if (otherInModality.length) {
    // Without a match the question may just not name a course ("presenciales este mes")
    const title = matches.length || similar.length
      ? `Otros cursos con fecha ${modality} vigente que puedes sugerirle:`
      : `Cursos con fecha ${modality} vigente en el calendario:`
    sections.push(`${title}\n${describe(otherInModality)}`)
  }
  return sections.join('\n')
}

export function findAskedCourseSchedule(blocks: IndexedBlock[], query: string, includeCourseInfo = false) {
  const normalizedQuery = ` ${normalizeText(query)} `
  if ((!/\bhorarios?\b/.test(normalizedQuery) && !includeCourseInfo) || /\b(?:productos?|tratamientos?|servicios?)\b/.test(normalizedQuery)) return null

  const cards = blocks.filter((block) =>
    block.document.section === 'cursos' && /^\s*\[CURSO\]/m.test(block.body) && block.fields.name,
  )
  const occurrences = cards.flatMap((card) => {
    const name = normalizeText(card.fields.name)
    if (name.length < 4) return []
    const needle = ` ${name} `
    const matches: Array<{ card: IndexedBlock; start: number; end: number }> = []
    let start = normalizedQuery.indexOf(needle)
    while (start !== -1) {
      matches.push({ card, start, end: start + needle.length })
      start = normalizedQuery.indexOf(needle, start + 1)
    }
    return matches
  })
  const named = cards.filter((card) => occurrences.some((match) => match.card === card &&
    !occurrences.some((other) => other.card !== card && other.start <= match.start && other.end >= match.end &&
      other.end - other.start > match.end - match.start)))
  if (named.length !== 1) return null
  const card = named[0]
  const field = /^\s*horario\s*:[ \t]*([^\r\n]+)[ \t]*$/im.exec(card.body)?.[1]?.trim()
  if (field) return { card, schedule: field, source: card }

  const entries: Array<{ schedule: string; source: IndexedBlock }> = []
  for (const block of blocks) {
    if (block.document.section !== 'cursos' || !/^\s*\[HORARIOS\]/im.test(block.body)) continue
    let schedule = ''
    for (const line of block.body.split(/\r?\n/)) {
      const heading = line.trim()
      if (/^\d{1,2}(?::\d{2})?\s*(?:am|pm)\s*[-–a]\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)\s*$/i.test(heading)) {
        schedule = heading
      } else if (schedule && /^\s*[-*•]\s*/.test(line) &&
        normalizeText(line.replace(/^\s*[-*•]\s*/, '')) === normalizeText(card.fields.name)) {
        entries.push({ schedule, source: block })
      }
    }
  }
  return entries.length === 1 ? { card, ...entries[0] } : null
}

export function buildDbDocumentsContextBlock(index: SearchIndex, query = '', includePayment = false, now = new Date()) {
  query = correctQueryTypos(index, query)
  const result = searchIndex(index, query) as any
  const matchedBlocks = Array.isArray(result.matchedBlocks) ? result.matchedBlocks : []
  const queryTokens = normalizeText(query)
    .split(' ')
    .filter((token) => token.length > 2 && !COURSE_QUERY_STOP_WORDS.has(token))
  // Date questions and course lists need the whole calendar, also to tell which
  // listed course has a date ("cursos para la cara")
  const needsCalendar =
    Boolean(result.intent?.wantsDates) ||
    // a product catalog list has nothing to do with course dates
    Boolean(result.intent?.wantsList && !result.intent?.wantsProducts) ||
    (Boolean(result.intent?.wantsCourses) && /^Catalogo resumido/.test(String(result.contextBlock || '')))
  // The zone is a business fact like its name: the one in its documents, or the default
  const timeZoneSetting = detectTimeZoneSetting(index)
  const calendarBlocks = index.blocks.filter((block) => /^\[FECHAS_CURSOS\]/im.test(block.body))
  const askedCourseDates = findAskedCourseDates(query, calendarBlocks, now, timeZoneSetting.zone)
  // Suggestions (similar courses, others of the modality) only for a question about
  // courses: "crema para manchas" is not asking for the Dermapen course
  const asksAboutCourses = Boolean(result.intent?.wantsCourses || result.intent?.wantsDates) ||
    /\b(?:cursos?|clases?|talleres?|capacitacion(?:es)?|diplomados?|certificacion(?:es)?)\b/.test(normalizeText(query))
  if (!asksAboutCourses) {
    askedCourseDates.similar = []
    askedCourseDates.otherInModality = []
  }
  const hasAskedCourseDates = askedCourseDates.matches.length + askedCourseDates.similar.length + askedCourseDates.otherInModality.length > 0
  const courseCards = index.blocks.filter((block) =>
    block.document.section === 'cursos' && /^\s*\[CURSO\]/m.test(block.body) && block.fields.name,
  )
  const cardNames = courseCards.map((block) => block.fields.name)
  const linkedCards = askedCourseDates.matches.flatMap((date) => {
    const name = findCalendarCourseCard(date.courseName, cardNames)
    return name ? courseCards.filter((block) => block.fields.name === name) : []
  }).filter((block, i, blocks) => blocks.indexOf(block) === i)
  const unavailableModalities = asksAboutCourses || askedCourseDates.modality || askedCourseDates.matches.length > 0
    ? findUnavailableCourseModalities(calendarBlocks, now, timeZoneSetting.zone)
    : []
  const scheduleBlock = calendarBlocks.find((block) =>
    needsCalendar ||
    asksAboutCourses ||
    hasAskedCourseDates ||
    unavailableModalities.length > 0 ||
    queryTokens.some((token) => normalizeText(block.body).includes(token)),
  )
  // Only the calendar counts: an [HORARIOS] block is also kind 'schedule' but has no dates
  const hasScheduleBlock = matchedBlocks.some((block: IndexedBlock) => /^\[FECHAS_CURSOS\]/im.test(block.body))
  const completeMatchedBlocks =
    scheduleBlock && !hasScheduleBlock
      ? [...matchedBlocks.slice(0, 3), scheduleBlock]
      : matchedBlocks
  const contextWithCalendar =
    scheduleBlock && !hasScheduleBlock
      ? `${String(result.contextBlock || '').trim()}\n\n[Documento de calendario]\n${scheduleBlock.body}`.trim()
      : result.contextBlock
  const additionalCards = linkedCards.filter((block) => !matchedBlocks.includes(block))
  const contextWithCards = linkedCards.length
    ? `${String(contextWithCalendar || '').trim()}\n\n[Fichas de cursos correspondientes al calendario]\n${linkedCards.map((block) => block.body).join('\n\n')}`.trim()
    : contextWithCalendar
  const requirementBlock = findRequirementBlockForCourses(index.blocks, [...matchedBlocks, ...additionalCards])
  const contextWithRequirements = requirementBlock
    ? `${String(contextWithCards || '').trim()}\n\n[Requisitos del curso]\n${requirementBlock.body}`.trim()
    : contextWithCards
  const profileBlocks = findBusinessProfileBlocks(index.blocks, completeMatchedBlocks)
  const isOfferOverview = result.intent?.wantsList && !result.intent?.wantsCourses && !result.intent?.wantsProducts
  const descriptionBlocks = isOfferOverview
    ? findGeneralBlocks(index.blocks, [...completeMatchedBlocks, ...profileBlocks], /\b(?:descripcion|actividad|giro)\b/, Infinity).slice(0, 2)
    : []
  if (isOfferOverview && descriptionBlocks.length === 0) {
    descriptionBlocks.push(...index.blocks.filter((block) =>
      block.document.section === 'general' &&
      /^infogeneral(?:\.md)?$/i.test(block.document.title.trim()) &&
      block.kind === 'plain' &&
      !completeMatchedBlocks.includes(block) &&
      !profileBlocks.includes(block),
    ).slice(0, 2))
  }
  const paymentBlocks = includePayment ? findBusinessPaymentBlocks(index.blocks, completeMatchedBlocks) : []
  const businessFacts = [
    ...profileBlocks.map((block) => block.body),
    ...descriptionBlocks.map((block) => block.body.slice(0, 2000)),
    describeTimeZone(timeZoneSetting),
  ].join('\n\n')
  const pluralModality = (modality: string) => (modality === 'presencial' ? 'presenciales' : 'en línea')
  const unavailableModalitiesBlock = unavailableModalities.length
    ? `[MODALIDADES SIN CURSOS]\nSegún el calendario vigente, por el momento no hay cursos ${unavailableModalities.map(pluralModality).join(' ni ')}. ` +
      'No ofrezcas esas modalidades. En consultas generales no menciones sus precios ni beneficios. Si el cliente pide explícitamente información de una de ellas, primero indica que no hay cursos disponibles y luego proporciona los datos solicitados que estén documentados. No inventes fechas.'
    : ''
  const matchingCourseNames = new Set(askedCourseDates.matches.map((date) => normalizeText(date.courseName)))
  const scheduledModalities = new Set(askedCourseDates.matches.map((date) => date.modality))
  const exactAskedCards = courseCards.filter((block) => {
    const name = normalizeText(block.fields.name)
    return name.length >= 4 && (` ${normalizeText(query)} `).includes(` ${name} `)
  })
  const unscheduledCourseName = matchingCourseNames.size === 1
    ? askedCourseDates.matches[0].courseName
    : matchingCourseNames.size === 0 && asksAboutCourses && calendarBlocks.length > 0 && exactAskedCards.length === 1
      ? exactAskedCards[0].fields.name
      : ''
  const unscheduledModalities = unscheduledCourseName && !/\bproductos?\b/.test(normalizeText(query))
    ? (['presencial', 'en línea'] as const).filter((modality) =>
        !scheduledModalities.has(modality) && !unavailableModalities.includes(modality))
    : []
  const courseModalitiesWithoutDates = unscheduledCourseName && scheduledModalities.size === 0
    ? ['presencial', 'en línea']
    : unscheduledModalities
  const courseAvailabilityBlock = courseModalitiesWithoutDates.length
    ? `[DISPONIBILIDAD DEL CURSO]\nPara ${unscheduledCourseName} no hay fecha vigente en ${courseModalitiesWithoutDates.join(' ni ')} en el calendario. No ofrezcas esas modalidades ni menciones sus precios o beneficios en consultas generales. Si el cliente pide explícitamente información de una modalidad sin fecha, primero indica que no hay fecha vigente y luego proporciona los datos solicitados que estén documentados.${scheduledModalities.size === 0 ? ' Empieza indicando que el curso no tiene fechas disponibles.' : ''}`
    : ''
  const exactCardRelated = exactAskedCards.length === 1 &&
    (matchingCourseNames.size === 0 || linkedCards.includes(exactAskedCards[0]))
  let explicitUnavailableReply = askedCourseDates.modality && exactCardRelated && calendarBlocks.length > 0 &&
    (unavailableModalities.includes(askedCourseDates.modality) ||
      (unscheduledCourseName && unscheduledModalities.includes(askedCourseDates.modality)))
    ? unavailableModalities.includes(askedCourseDates.modality)
      ? `Por el momento no hay cursos ${pluralModality(askedCourseDates.modality)} disponibles.`
      : `Por el momento no hay fecha ${askedCourseDates.modality} vigente para ${exactAskedCards[0].fields.name}.`
    : null
  const alternativeDates = explicitUnavailableReply
    ? askedCourseDates.matches.filter((date) =>
        date.modality !== askedCourseDates.modality &&
        (date.modality === 'presencial' || date.modality === 'en línea') &&
        findCalendarCourseCard(date.courseName, cardNames) === exactAskedCards[0].fields.name)
      .sort((a, b) => a.year - b.year || a.month - b.month || a.day - b.day)
    : []
  let alternativeCourseOffer = ''
  if (explicitUnavailableReply && alternativeDates.length) {
    const date = alternativeDates[0]
    const month = new Intl.DateTimeFormat('es-MX', { month: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(date.year, date.month - 1, date.day)))
    alternativeCourseOffer = `El curso ${date.courseName} sí está programado ${date.modality} para el ${date.day} de ${month} de ${date.year}. ¿Te interesa esa modalidad?`
    explicitUnavailableReply += ` Sin embargo, ${alternativeCourseOffer.charAt(0).toLowerCase()}${alternativeCourseOffer.slice(1)}`
  }
  const eligibleDates = askedCourseDates.matches
    .filter((date) => !askedCourseDates.modality || date.modality === askedCourseDates.modality)
    .sort((a, b) => a.year - b.year || a.month - b.month || a.day - b.day)
  const distinctCourses = new Set(eligibleDates.map((date) => normalizeText(date.courseName)))
  const priorityCourseBlock = asksAboutCourses && distinctCourses.size > 1
    ? `[CURSO MÁS PRÓXIMO]\nPara esta consulta general prioriza la ficha y los detalles de ${eligibleDates[0].courseName}, que tiene la fecha vigente más próxima. Menciona los demás cursos coincidentes con fecha y modalidad según [FECHAS DEL CURSO PREGUNTADO], sin transferirles datos de otra ficha. No presentes cursos sin fecha como disponibles.`
    : ''
  const askedDatesBlock = buildAskedCourseDatesBlock(askedCourseDates, cardNames)
  const asksCourseInfo = /\b(?:informacion|informes|info|detalles?|ficha|cupo|cupos|disponibilidad|saber sobre|cuentame (?:del|sobre el) curso)\b/.test(normalizeText(query))
  const askedSchedule = findAskedCourseSchedule(index.blocks, query, asksCourseInfo)
  const askedScheduleBlock = askedSchedule
    ? `[HORARIO DEL CURSO PREGUNTADO]\nEl horario documentado de ${askedSchedule.card.fields.name} es: ${askedSchedule.schedule}\nSi el cliente pregunta por el horario o pide información general del curso, incluye este dato. No lo atribuyas a otra modalidad ni agregues una zona horaria que no esté documentada.`
    : ''
  const alternativeCourseBlock = alternativeCourseOffer
    ? `[ALTERNATIVA DEL MISMO CURSO]\nSi la modalidad solicitada no tiene fecha vigente, acláralo y ofrece también esta alternativa documentada: ${alternativeCourseOffer}`
    : ''
  const contextBlock = [
    String(contextWithRequirements || '').trim(),
    // After the context: other checks read "Catalogo resumido" at its start
    askedDatesBlock,
    unavailableModalitiesBlock,
    courseAvailabilityBlock,
    priorityCourseBlock,
    askedScheduleBlock,
    alternativeCourseBlock,
    `[Datos del negocio]\n${businessFacts}`,
    paymentBlocks.length > 0 && `[Pagos del negocio]\n${paymentBlocks.map((block) => block.body).join('\n\n')}`,
  ].filter(Boolean).join('\n\n').trim()

  return {
    documents: Array.from(new Map(
      [...result.documents, ...additionalCards.map((block) => block.document), ...descriptionBlocks.map((block) => block.document)]
        .map((document) => [document.id, document] as const),
    ).values()),
    contextBlock,
    matchedBlocks: [
      ...completeMatchedBlocks.slice(0, 4),
      ...linkedCards.filter((block) => !completeMatchedBlocks.slice(0, 4).includes(block)),
      ...(requirementBlock ? [requirementBlock] : []),
      // the judge checks the answer against the same business data the bot saw
      ...profileBlocks,
      ...descriptionBlocks,
      ...paymentBlocks,
      ...(askedSchedule ? [askedSchedule.card, askedSchedule.source].filter((block, i, all) =>
        all.indexOf(block) === i && !completeMatchedBlocks.slice(0, 4).includes(block) && !linkedCards.includes(block)) : []),
    ] as IndexedBlock[],
    // every payment block, also one the search already found
    paymentText: includePayment
      ? findBusinessPaymentBlocks(index.blocks, []).map((block) => block.body).join('\n')
      : '',
    intent: (result.intent || {}) as Record<string, boolean>,
    hasCourses: index.documents.some((document) => document.isActive && document.section === 'cursos'),
    // Same rule the search uses to tell a treatments document (tratamientos.md)
    hasTreatments: index.documents.some((document) => document.isActive && /tratamiento/i.test(document.title)),
    timeZone: timeZoneSetting.zone,
    // the judge must see the same business facts the bot saw, the time zone included
    businessFacts,
    askedDatesBlock,
    unavailableModalitiesBlock,
    courseAvailabilityBlock,
    priorityCourseBlock,
    askedScheduleBlock,
    askedSchedule,
    alternativeCourseOffer,
    alternativeCourseBlock,
    alternativeDate: alternativeDates[0] || null,
    explicitUnavailableReply,
    unavailableCourseModalities: unscheduledCourseName
      ? (['presencial', 'en línea'] as const).filter((modality) => !scheduledModalities.has(modality))
      : [],
  }
}

const COURSE_DATE_MONTHS = new Map([
  ['enero', 1],
  ['febrero', 2],
  ['marzo', 3],
  ['abril', 4],
  ['mayo', 5],
  ['junio', 6],
  ['julio', 7],
  ['agosto', 8],
  ['septiembre', 9],
  ['setiembre', 9],
  ['octubre', 10],
  ['noviembre', 11],
  ['diciembre', 12],
])
const COURSE_QUERY_STOP_WORDS = new Set([
  'curso', 'cursos', 'mas', 'informacion', 'info', 'detalles', 'detalle',
  'precio', 'precios', 'costo', 'fecha', 'fechas', 'disponible', 'disponibles',
  'online', 'presencial', 'modalidad', 'de', 'del', 'la', 'las', 'el', 'los',
  'y', 'con', 'para', 'sobre',
  'bot', 'asesor', 'usuario', 'cliente', 'instituto', 'institute',
  'mexico', 'hermosillo', 'sonora', 'hora', 'horas', 'dias', 'dia', 'hola', 'gracias',
])

const COURSE_DATE_QUESTION_WORDS = new Set([
  'cuando', 'inicia', 'inician', 'empieza', 'empiezan', 'comienza', 'comienzan', 'proximo', 'proxima', 'proximos', 'proximas',
  'toca', 'habra', 'tendran', 'tendras', 'programado', 'programados', 'programada', 'programadas', 'cuentan', 'cuentas',
  'dan', 'das', 'impartes', 'ofreces', 'busco', 'buscando', 'interesa', 'gustaria', 'tomar',
  'quitar', 'quitarme', 'eliminar', 'aprender', 'hacer', 'realizar', 'aplicar', 'algun', 'alguno', 'alguna',
  'tambien', 'otro', 'otros', 'otra', 'otras', 'nuevo', 'nuevos', 'este', 'esta', 'estos', 'estas', 'mes', 'semana',
])

export type ScheduledCourseDate = {
  year: number
  day: number
  month: number
  courseName: string
  modality: string
}

function parseScheduledCourseDates(matchedBlocks: IndexedBlock[], currentYear: number): ScheduledCourseDate[] {
  const dates: ScheduledCourseDate[] = []
  for (const block of matchedBlocks) {
    if (!/^\[FECHAS_CURSOS\]/im.test(block.body)) continue

    let modality = 'programada'
    for (const line of block.body.split(/\r?\n/)) {
      if (/en\s+l[ií]nea|online/i.test(line)) {
        modality = 'en línea'
        continue
      }
      if (/presencial/i.test(line)) {
        modality = 'presencial'
        continue
      }

      // "26 de noviembre de 2026 - Curso"; the year is optional and then the current one applies
      const match = /^\s*(?:[✨*•-]\s*)?(\d{1,2})\s+(?:de\s+)?([a-záéíóú]+)(?:\s+(?:de\s+)?(\d{4}))?\s*[-–:]\s*(.+?)\s*$/i.exec(line)
      if (!match) continue

      const day = Number(match[1])
      const month = COURSE_DATE_MONTHS.get(normalizeText(match[2]))
      if (!month || day < 1 || day > 31) continue

      const courseName = match[4].replace(/[.。]\s*$/, '').trim()
      dates.push({ year: match[3] ? Number(match[3]) : currentYear, day, month, courseName, modality })
    }
  }
  return dates
}

// The calendar can say a modality has no courses ("Presencial tenemos programados: Sin cursos
// presenciales por el momento."): that modality is unavailable unless it still has an upcoming date.
export function findUnavailableCourseModalities(
  calendarBlocks: IndexedBlock[],
  now = new Date(),
  timeZone = DEFAULT_TIME_ZONE,
): Array<'presencial' | 'en línea'> {
  const today = getZonedDateParts(now, timeZone)
  const upcoming = parseScheduledCourseDates(calendarBlocks, today.year).filter((date) => !isCourseDatePast(date, today))
  const noCourses = /\b(?:sin\s+(?:cursos?|fechas?|clases?)|no\s+(?:hay|se\s+(?:cuenta|tiene|tienen|ofrecen?)|contamos|tenemos|ofrecemos)|ning[uú]n\s+curso)\b/i
  const dateLine = /^\s*(?:[✨*•-]\s*)?\d{1,2}\s+(?:de\s+)?[a-záéíóú]+(?:\s+(?:de\s+)?\d{4})?\s*[-–:]/i
  const unavailable = new Set<'presencial' | 'en línea'>()

  for (const block of calendarBlocks) {
    if (!/^\[FECHAS_CURSOS\]/im.test(block.body)) continue
    let current: 'presencial' | 'en línea' | null = null
    for (const line of block.body.split(/\r?\n/)) {
      if (dateLine.test(line)) continue
      const named = /en\s+l[ií]nea|online/i.test(line) ? 'en línea' : /presencial/i.test(line) ? 'presencial' : null
      if (named) current = named
      if (current && noCourses.test(line)) unavailable.add(current)
    }
  }
  return Array.from(unavailable).filter((modality) => !upcoming.some((date) => date.modality === modality))
}

function isCourseDatePast(date: ScheduledCourseDate, today: { year: number; month: number; day: number }) {
  return date.year * 10000 + date.month * 100 + date.day < today.year * 10000 + today.month * 100 + today.day
}

// Same word, singular or plural ("mancha"/"manchas"), or a long shared start ("rejuvenecimiento"/"rejuvenecer")
function courseTokensMatch(left: string, right: string) {
  if ((left === 'botox' && right === 'botulinica') || (right === 'botox' && left === 'botulinica')) return true
  if (left === right) return true
  const singular = (token: string) => token.replace(/(?:es|s)$/, '')
  if (singular(left) === singular(right)) return true
  return left.length >= 5 && right.length >= 5 && (left.startsWith(right) || right.startsWith(left))
}

const COURSE_MODALITY_WORDS = new Set([
  'online', 'linea', 'virtual', 'virtuales', 'distancia', 'remoto', 'remota', 'zoom', 'vivo',
  'presencial', 'presenciales', 'persona',
])
// Words shared by many course names: alone they do not make two courses alike
const COURSE_GENERIC_NAME_WORDS = new Set(['eliminacion', 'tratamiento', 'tratamientos', 'tercio', 'pen'])

function conflictingCourseQualifiers(left: string[], right: string[]) {
  const opposites = [['superior', 'inferior'], ['presencial', 'online']]
  return opposites.some(([a, b]) =>
    (left.includes(a) && right.includes(b)) || (left.includes(b) && right.includes(a)),
  )
}

// A card may be contained in the calendar's longer name, but a partial overlap
// alone is not enough: two different courses can share most of their words.
function findCalendarCourseCard(calendarName: string, cardNames: string[]): string | null {
  const key = (name: string) => normalizeText(name)
  const exact = cardNames.filter((name) => key(name) === key(calendarName))
  if (exact.length === 1) return exact[0]
  if (exact.length > 1) return null
  const tokens = (name: string) => Array.from(new Set(key(name).split(' ')
    .filter((token) => token.length > 2 && !COURSE_QUERY_STOP_WORDS.has(token))))
  const calendarTokens = tokens(calendarName)
  const candidates = cardNames.filter((name) => {
    const cardTokens = tokens(name)
    const distinctive = cardTokens.filter((token) => !COURSE_GENERIC_NAME_WORDS.has(token))
    return distinctive.length >= 2 &&
      !conflictingCourseQualifiers(cardTokens, calendarTokens) &&
      cardTokens.every((token) => calendarTokens.some((calendarToken) => courseTokensMatch(token, calendarToken)))
  })
  return candidates.length === 1 ? candidates[0] : null
}

// "presenciales", "en persona" -> presencial; "en línea", "online", "virtual" -> en línea
function detectAskedCourseModality(question: string): 'presencial' | 'en línea' | null {
  const normalized = normalizeText(question)
  const presencial = /\bpresenciale?s?\b|\ben\s+persona\b/.test(normalized)
  const online = /\ben\s+linea\b|\bonline\b|\bvirtual(?:es)?\b|\ba\s+distancia\b|\bremot[oa]s?\b|\bzoom\b|\ben\s+vivo\b/.test(normalized)
  if (presencial === online) return null
  return presencial ? 'presencial' : 'en línea'
}

function removeUnrequestedUnscheduledCourseDetails(
  answer: string,
  message: string,
  unavailable: Array<'presencial' | 'en línea'>,
) {
  const requested = normalizeText(message)
  const explicitlyRequested = (modality: 'presencial' | 'en línea') =>
    modality === 'presencial'
      ? /\bpresenciale?s?\b|\ben persona\b/.test(requested)
      : /\ben linea\b|\bonline\b|\bvirtual(?:es)?\b|\ba distancia\b|\bremot[oa]s?\b|\bzoom\b|\ben vivo\b/.test(requested)
  const paragraphs = answer.split(/\n{2,}/)
  const kept = paragraphs.filter((paragraph) => {
    if (paragraph.includes('\n')) return true
    const modality = detectAskedCourseModality(paragraph)
    if (!modality || !unavailable.includes(modality) || explicitlyRequested(modality)) return true
    const normalized = normalizeText(paragraph)
    return !/^(?:el |la |los |las )?(?:(?:precio|costo|importe|beneficios?|incluye)\s+(?:del? |de la |modalidad )?(?:curso )?(?:presencial|en linea|online|virtual)|(?:presencial|en linea|online|virtual)\s+(?:precio|costo|importe|incluye))\b/.test(normalized)
  })
  if (kept.length === paragraphs.length) return answer
  return kept.some((paragraph) => paragraph.trim())
    ? kept.join('\n\n')
    : unavailable.length === 1
      ? 'Por el momento no hay fecha vigente para esa modalidad.'
      : 'Por el momento no hay fechas vigentes para esas modalidades.'
}

export type AskedCourseDates = {
  // the modality the question asks for, if it names one
  modality: 'presencial' | 'en línea' | null
  // the calendar courses the question names, every modality
  matches: ScheduledCourseDate[]
  // courses sharing a word with the question, when none matches it
  similar: ScheduledCourseDate[]
  // the other courses of the asked modality, when none of the asked ones has it
  otherInModality: ScheduledCourseDate[]
}

// The upcoming calendar dates for a question: the courses it names, and what to
// suggest when they are not there (similar courses, others of the asked modality).
// A date with no year in the calendar is of the current year (parseScheduledCourseDates).
export function findAskedCourseDates(
  question: string,
  calendarBlocks: IndexedBlock[],
  now = new Date(),
  timeZone = DEFAULT_TIME_ZONE,
): AskedCourseDates {
  const modality = detectAskedCourseModality(question)
  const empty: AskedCourseDates = { modality, matches: [], similar: [], otherInModality: [] }
  // Question words ("tienes", "hay", "cuándo") and the modality say nothing about which course
  const queryTokens = Array.from(new Set(
    normalizeText(question)
      .split(' ')
      .filter((token) =>
        token.length > 2 &&
        !COURSE_QUERY_STOP_WORDS.has(token) &&
        !COURSE_LIST_FILLER.has(token) &&
        !COURSE_DATE_QUESTION_WORDS.has(token) &&
        !COURSE_MODALITY_WORDS.has(token)),
  ))
  if (!queryTokens.length) return empty

  const currentDate = getZonedDateParts(now, timeZone)
  const matches = new Map<string, ScheduledCourseDate>()
  const similar = new Map<string, ScheduledCourseDate>()
  const upcoming: ScheduledCourseDate[] = []

  for (const date of parseScheduledCourseDates(calendarBlocks, currentDate.year)) {
    if (isCourseDatePast(date, currentDate)) continue
    upcoming.push(date)
    const key = `${date.year}-${date.month}-${date.day}-${normalizeText(date.courseName)}-${date.modality}`
    const courseTokens = Array.from(new Set(normalizeText(date.courseName)
      .split(' ')
      .filter((token) => token.length > 2 && !COURSE_QUERY_STOP_WORDS.has(token))))
    if (conflictingCourseQualifiers(queryTokens, courseTokens)) continue
    const matchedTokens = courseTokens.filter((token) =>
      queryTokens.some((queryToken) => courseTokensMatch(queryToken, token)),
    )
    const smallerTokenCount = Math.min(courseTokens.length, queryTokens.length)
    const requiredMatches = Math.min(2, courseTokens.length, queryTokens.length)
    // The question names most of the course, or every word of the question is in the
    // course name ("cursos de verrugas y manchas" -> "...verrugas y manchas con Plasma Pen")
    const namesMostOfCourse = matchedTokens.length >= requiredMatches && matchedTokens.length / smallerTokenCount >= 0.8
    const questionInsideCourse = queryTokens.every((queryToken) => courseTokens.some((token) => courseTokensMatch(queryToken, token)))
    if (namesMostOfCourse || questionInsideCourse) matches.set(key, date)
    else if (matchedTokens.some((token) => token.length > 3 && !COURSE_GENERIC_NAME_WORDS.has(token))) similar.set(key, date)
  }

  const matchList = Array.from(matches.values())
  const askedModalityMatched = !modality || matchList.some((date) => date.modality === modality)
  const shown = new Set([...matchList, ...(matchList.length ? [] : similar.values())])
  return {
    modality,
    matches: matchList,
    similar: matchList.length ? [] : Array.from(similar.values()),
    otherInModality: askedModalityMatched || !modality
      ? []
      : upcoming.filter((date) => date.modality === modality && !shown.has(date)),
  }
}

// The upcoming dates of the courses a question names, only those of the modality it
// asks for when it names one ("presenciales"): the dates the answer must give
export function getUpcomingCourseDates(
  question: string,
  matchedBlocks: IndexedBlock[],
  now = new Date(),
  timeZone = DEFAULT_TIME_ZONE,
): ScheduledCourseDate[] {
  const { modality, matches } = findAskedCourseDates(question, matchedBlocks, now, timeZone)
  return modality ? matches.filter((date) => date.modality === modality) : matches
}

const COURSE_LIST_FILLER = new Set([
  'hola', 'buenas', 'buenos', 'buen', 'dia', 'dias', 'tarde', 'tardes', 'noche', 'noches', 'por', 'favor', 'porfa', 'porfavor',
  'gracias', 'me', 'podrias', 'podria', 'pueden', 'puedes', 'dar', 'darme', 'pasar', 'pasas', 'pasan', 'compartir', 'compartes',
  'quisiera', 'quiero', 'saber', 'conocer', 'ver', 'los', 'las', 'todos', 'todas', 'que', 'tienen', 'tiene', 'cuales', 'cual', 'son',
  'mas', 'informacion', 'info', 'de', 'sobre', 'el', 'la', 'un', 'una', 'listado', 'lista', 'disponibles', 'disponible', 'ofrecen',
  'hay', 'tienes', 'manejan', 'imparten', 'y', 'a', 'en', 'hacerca', 'acerca', 'sus', 'tus', 'si',
])
const MORE_INFO_FILLER = new Set([
  'hola', 'buenas', 'buenos', 'buen', 'dia', 'dias', 'tarde', 'tardes', 'noche', 'noches', 'por', 'favor', 'porfa', 'porfavor',
  'gracias', 'me', 'podrias', 'podria', 'pueden', 'puedes', 'dar', 'darme', 'pasar', 'quisiera', 'quiero', 'saber', 'conocer',
  'y', 'a', 'un', 'poco', 'poquito', 'algo', 'de',
])

function contentTokens(message: string, filler: Set<string>) {
  return normalizeText(message)
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((token) => token && !filler.has(token))
}

// "más información" alone, greetings and courtesies aside: the customer has not said about what
export function isBareMoreInfoRequest(message: string) {
  const rest = contentTokens(message, MORE_INFO_FILLER).join(' ')
  return /^(?:mas\s+)?(?:informacion|info)$/.test(rest)
}

// The tenant prompt owns the wording of this answer (EX2); without it the model answers as before
export function buildBareMoreInfoReply(message: string, tenantPrompt: string): string | null {
  if (!isBareMoreInfoRequest(message)) return null
  const ex2Line = String(tenantPrompt || '').split(/\r?\n/).find((line) => /^\s*(?:[-*]\s*)?EX2\)/.test(line))
  const quoted = ex2Line ? Array.from(ex2Line.matchAll(/"([^"]+)"/g)).map((m) => m[1].trim()) : []
  const reply = quoted[quoted.length - 1]
  return reply && reply.length > 20 ? reply : null
}

export function isCourseListRequest(message: string) {
  const tokens = contentTokens(message, COURSE_LIST_FILLER)
  const normalized = normalizeText(message)
  return /\bcursos?\b/.test(normalized) && tokens.length === 1 && /^cursos?$/.test(tokens[0])
}

export function buildCourseListReply(
  message: string,
  tenantPrompt: string,
  blocks: IndexedBlock[],
  now = new Date(),
  timeZone = DEFAULT_TIME_ZONE,
): string | null {
  if (!isCourseListRequest(message)) return null
  if (!blocks.some((block) => /^\[FECHAS_CURSOS\]/im.test(block.body))) return null

  const today = getZonedDateParts(now, timeZone)
  const all = parseScheduledCourseDates(blocks, today.year)
  if (!all.length) return null
  const sortKey = (d: ScheduledCourseDate) => d.year * 10000 + d.month * 100 + d.day
  const upcoming = all.filter((date) => !isCourseDatePast(date, today)).sort((a, b) => sortKey(a) - sortKey(b))

  const formatDate = (date: ScheduledCourseDate) => {
    const monthName = new Intl.DateTimeFormat('es-MX', { month: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(date.year, date.month - 1, date.day)))
    return `${date.day} de ${monthName} de ${date.year}`
  }

  if (!upcoming.length) {
    return 'Por el momento no hay fechas vigentes de cursos. Cuando se publiquen nuevas fechas te las compartimos. Mientras tanto, cuéntame qué curso te interesa y te doy su información.'
  }

  const section = (title: string, modality: string) => {
    const dates = upcoming.filter((date) => date.modality === modality)
    return dates.length ? `${title}\n${dates.map((date) => `- ${formatDate(date)}: ${date.courseName}`).join('\n')}` : ''
  }
  const unavailable = findUnavailableCourseModalities(blocks, now, timeZone)
  const sections = [
    section('Cursos en línea (fechas tentativas):', 'en línea'),
    section('Cursos presenciales:', 'presencial') ||
      (unavailable.includes('presencial') ? 'Cursos presenciales:\nPor el momento no hay cursos presenciales.' : ''),
    section('Otros cursos con fecha:', 'programada'),
  ].filter(Boolean)

  const closing =
    /Estos son los únicos cursos con fecha disponible\.[^"\n]*/.exec(String(tenantPrompt || ''))?.[0].trim() ||
    'Estos son los únicos cursos con fecha disponible.'
  return `${sections.join('\n\n')}\n\n${closing}`
}

// A course with no upcoming dates must not be answered with a date that already passed.
// Any date written in the answer is compared with today in the business time zone, whatever its source.
function removeStalePastCourseDates(
  answer: string,
  matchedBlocks: IndexedBlock[],
  now: Date,
  timeZone: string,
) {
  const today = getZonedDateParts(now, timeZone)
  const dateRegex = /\b(\d{1,2})\s+(?:de\s+)?([a-záéíóú]+)(?:\s+(?:de\s+)?(\d{4}))?/gi
  const schedulingContext = /fecha|curso|pr[oó]xim|disponible|programad|inicia|imparte|taller|sesi[oó]n|reserv/i
  const alreadyFlagged = /ya\s+pas[oó]/i

  const mentionsPastDate = (text: string) => {
    if (!schedulingContext.test(text) || alreadyFlagged.test(text)) return false
    for (const match of text.matchAll(dateRegex)) {
      const month = COURSE_DATE_MONTHS.get(normalizeText(match[2]))
      const day = Number(match[1])
      if (!month || day < 1 || day > 31) continue
      const year = match[3] ? Number(match[3]) : today.year
      if (isCourseDatePast({ year, month, day, courseName: '', modality: '' }, today)) return true
    }
    return false
  }
  if (!mentionsPastDate(answer) && !answer.split(/(?<=[.!?\n])/).some(mentionsPastDate)) return answer

  const paragraphs = answer.split(/\n{2,}/).map((paragraph) => {
    const sentences = paragraph.match(/[^.!?\n]+[.!?]*\s*|\n/g) || [paragraph]
    return sentences.filter((sentence) => !mentionsPastDate(sentence)).join('').trim()
  }).filter(Boolean)

  paragraphs.push('Por el momento no tenemos una fecha próxima confirmada para ese curso. Contáctanos por WhatsApp para conocer las próximas fechas disponibles.')
  return paragraphs.join('\n\n')
}

export function applyUpcomingCourseDateCorrection(
  answer: string,
  question: string,
  matchedBlocks: IndexedBlock[],
  now = new Date(),
  timeZone = DEFAULT_TIME_ZONE,
) {
  // En mensajes de flujo de pagos autorizados, nunca agregar fechas de cursos arbitrarias
  const isPaymentAnswer =
    /(?:santander|clabe|oxxo|banamex|stripe|paypal)/i.test(answer) &&
    /(?:cuenta|dep[oó]sito|transferencia|comprobante)/i.test(answer)
  if (isPaymentAnswer) return answer

  const upcomingDates = getUpcomingCourseDates(question, matchedBlocks, now, timeZone)
  if (!upcomingDates.length) return removeStalePastCourseDates(answer, matchedBlocks, now, timeZone)

  // Agrupar fechas por curso para no mezclar nombres con fechas ajenas
  const datesByCourse = new Map<string, ScheduledCourseDate[]>()
  for (const date of upcomingDates) {
    const list = datesByCourse.get(date.courseName) || []
    list.push(date)
    datesByCourse.set(date.courseName, list)
  }

  const normAnswer = normalizeText(answer)
  // Filtrar solo los cursos que realmente se mencionan en la respuesta o de los que se preguntó
  const mentionedCourseEntries = Array.from(datesByCourse.entries()).filter(([cName]) => {
    const normC = normalizeText(cName)
    if (normAnswer.includes(normC)) return true
    const significantTokens = normC.split(' ').filter((t) => t.length > 3 && !COURSE_QUERY_STOP_WORDS.has(t))
    return significantTokens.length > 0 && significantTokens.every((t) => normAnswer.includes(t))
  })
  // "no hay cursos", "no tenemos fecha", "no hay disponibles presenciales por el momento"
  const requestedModality = detectAskedCourseModality(question)
  const deniesSchedule = answer.split(/(?<=[.!?\n])\s*/).some((sentence) => {
    const normalized = normalizeText(sentence)
    const sentenceModality = detectAskedCourseModality(sentence)
    if (sentenceModality &&
        (requestedModality ? requestedModality !== sentenceModality : upcomingDates.every((date) => date.modality !== sentenceModality))) return false
    return /(?:no\s+(?:hay|tenemos|tiene|tienen|contamos con)|sin)\s+(?:[a-z]+\s+){0,2}?(?:fechas?|cursos?|disponibles?|programad[oa]s?)\b|sin\s+fecha/.test(normalized)
  })
  // The answer says there is no date, yet the calendar has one for what was asked
  // (a card named differently was answered instead): those dates are added
  const relevantCourseEntries = mentionedCourseEntries.length || !deniesSchedule ? mentionedCourseEntries : Array.from(datesByCourse.entries())
  if (!relevantCourseEntries.length) return answer

  const monthFormatter = new Intl.DateTimeFormat('es-MX', {
    month: 'long',
    timeZone: 'UTC',
  })

  // The answer already gives every date of those courses and never says they have
  // none: rewriting it would only break its lists ("**2." left alone)
  const statesDate = (date: ScheduledCourseDate) => {
    const monthName = normalizeText(monthFormatter.format(new Date(Date.UTC(date.year, date.month - 1, date.day))))
    return new RegExp(`\\b0?${date.day}\\s+(?:de\\s+)?${monthName}\\b`).test(normAnswer)
  }
  if (!deniesSchedule && relevantCourseEntries.every(([, dates]) => dates.every(statesDate))) return answer

  const corrections = relevantCourseEntries.flatMap(([courseName, dates]) => {
    const missingDates = dates.filter((date) => !statesDate(date))
    if (!missingDates.length) return []
    const dateSummary = missingDates
      .map((date) => {
        const monthName = monthFormatter.format(new Date(Date.UTC(date.year, date.month - 1, date.day)))
        return `${date.day} de ${monthName} de ${date.year} (${date.modality})`
      })
      .join(' y ')
    return missingDates.length === 1
      ? `La próxima fecha de ${courseName} es el ${dateSummary}.`
      : `Las próximas fechas de ${courseName} son el ${dateSummary}.`
  })

  const paragraphs = answer.split(/\n{2,}/)
  const correctedParagraphs = paragraphs.map((paragraph) => {
    const correctedLines = paragraph.split('\n').map((line) => {
      const sentences = line.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [line]
      return sentences.filter((sentence) => {
        const sentenceModality = detectAskedCourseModality(sentence)
        if (sentenceModality &&
            (requestedModality ? requestedModality !== sentenceModality : upcomingDates.every((date) => date.modality !== sentenceModality))) return true
        const mentionsNoSchedule =
          /(?:no\s+(?:hay|tenemos|tiene|contamos con)|sin)\s+(?:ninguna?\s+)?fecha|fecha\s+no\s+programada|no\s+hay\s+fecha|no\s+tenemos\s+fecha|sin\s+fecha\s+programada|actualmente.{0,50}fecha\s+programada/i.test(
            sentence,
          )
        const mentionsPastCourseDate =
          /(?:fecha|convocatoria)\s+pasad[ao]|[uú]ltima\s+convocatoria/i.test(sentence)
        const redirectsForFutureDates =
          /pr[oó]ximas?\s+fechas? disponibles.{0,100}whatsapp/i.test(sentence)
        return !mentionsNoSchedule && !mentionsPastCourseDate && !redirectsForFutureDates
      }).join('')
    })
    return correctedLines.join('\n').trim()
  })
    .filter(Boolean)

  return [...correctedParagraphs, ...corrections].join('\n\n')
}

const RESPUESTAS_CORTAS_SIN_CONTEXTO = new Set([
  'si', 'sí', 'sii', 'siis', 'siii', 'siiii', 'yes', 'yeah', 'yep', 'dale',
  'no', 'nop', 'nope', 'nel', 'noo', 'nooo',
  'ok', 'okay', 'oki', 'okey', 'vale', 'va', 'listo', 'deacuerdo', 'de acuerdo',
  'perfecto', 'genial', 'excelente', 'bien', 'claro', 'claroquesi', 'claro que si',
  'suena bien', 'me interesa', 'si me interesa', 'sí me interesa', 'me gustaría', 'me gustaria',
  'interesado', 'interesada', 'quiero', 'voy',
  'gracias', 'muchas gracias', 'ty', 'thx',
])

function extraerNombreCursoDeMensaje(texto: string): string[] {
  if (!texto) return []
  const t = String(texto || '')
  const nombres: string[] = []
  const patrones = [
    /curso\s+(?:de\s+)?(?:manej[ao]\s+de\s+)?([A-Za-z\u00C0-\u024F][A-Za-z\u00C0-\u024F\s\-&]{3,60}?)(?:\s*(?:en\s+linea|online|presencial|modalidad|precio|costo|$|\.|\n|,|;|:))/gim,
    /(?:temario|taller|diplomado|capacitacion)\s+(?:de\s+)?([A-Za-z\u00C0-\u024F][A-Za-z\u00C0-\u024F\s\-&]{3,60}?)(?:\s*(?:en\s+linea|online|presencial|modalidad|precio|costo|$|\.|\n|,|;|:))/gim,
  ]
  for (const re of patrones) {
    let m: RegExpExecArray | null
    while ((m = re.exec(t)) !== null) {
      const cand = (m[1] || '').trim().replace(/\s+/g, ' ')
      if (cand.length >= 4) nombres.push(cand)
    }
  }
  const reFicha = /(?:Nombre\s*(?:del\s+curso|curso|del\s+taller|taller|del\s+diplomado|diplomado|de\s+la\s+capacitacion|capacitacion)\s*[:：]\s*)([^\n\r]{3,120})/gim
  let f: RegExpExecArray | null
  while ((f = reFicha.exec(t)) !== null) {
    const cand = (f[1] || '').trim().replace(/\s+/g, ' ').replace(/[.。]\s*$/, '')
    if (cand.length >= 4) nombres.push(cand)
  }
  const unicos: string[] = []
  const vistos = new Set<string>()
  for (const n of nombres) {
    const norm = n.toLowerCase().trim()
    if (!vistos.has(norm) && norm.length >= 4) {
      vistos.add(norm)
      unicos.push(n)
    }
  }
  return unicos
}

const ENROLLMENT_INTEREST_RESPONSES = new Set([
  'si me interesa', 'sí me interesa', 'me interesa', 'si', 'sí', 'sii', 'siii',
  'claro', 'claro que si', 'claro que sí', 'perfecto', 'excelente', 'quiero inscribirme',
  'me quiero inscribir', 'quiero inscripcion', 'quiero inscripción', 'quiero entrar',
])

function normalizeConversationReply(value: string): string {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function buildEnrollmentInterestReply(userMessage: string, history: DbConversationMessage[]): string | null {
  const normalizedReply = normalizeConversationReply(userMessage)
  const isInterestConfirmation =
    ENROLLMENT_INTEREST_RESPONSES.has(normalizedReply) ||
    /^(?:si|claro|perfecto)?\s*(?:me\s+)?(?:interesa|gustaria|interesad[oa])$/.test(normalizedReply)
  if (!isInterestConfirmation) return null

  const lastAssistantMessage = [...(history || [])]
    .reverse()
    .find((message) => message.role === 'assistant' && String(message.content || '').trim())
  if (!lastAssistantMessage) return null

  const askedForEnrollment = /(?:te\s+gustar[ií]a\s+inscribirte|quieres?\s+inscribirte|avanzar\s+con\s+la\s+inscripci[oó]n|datos\s+de\s+inscripci[oó]n)/i
    .test(lastAssistantMessage.content)
  const courseName = extraerNombreCursoDeMensaje(lastAssistantMessage.content)[0]
  if (!askedForEnrollment || !courseName) return null

  return `¡Excelente! Para avanzar con tu inscripción al curso de ${courseName}, ¿te interesa la modalidad online o presencial?`
}

// Words a customer may wrap a bare modality choice in ("la online por favor",
// "prefiero presencial"); anything else means they are asking for something
const MODALITY_CHOICE_FILLER = new Set([
  'online', 'en', 'linea', 'presencial', 'la', 'el', 'modalidad', 'me', 'interesa', 'quiero', 'prefiero',
  'seria', 'mejor', 'gustaria', 'quisiera', 'por', 'favor', 'porfavor', 'si', 'claro', 'ok', 'pues', 'que', 'sea', 'opcion', 'gracias',
])

export function buildEnrollmentModalityReply(userMessage: string, history: DbConversationMessage[]): string | null {
  const normalizedMessage = normalizeConversationReply(userMessage)
  const modality = /\b(online|en linea|presencial)\b/.exec(normalizedMessage)?.[1]
  if (!modality) return null
  // "Mas informacion curso online limpieza facial" asks for information, it does not choose
  if (!normalizedMessage.split(' ').every((word) => MODALITY_CHOICE_FILLER.has(word))) return null

  // Only an answer to the bot asking which modality ("¿te interesa la modalidad
  // online o presencial?"), not to an answer that merely mentions modalities
  const lastAssistantMessage = [...(history || [])]
    .reverse()
    .find((message) => message.role === 'assistant' && String(message.content || '').trim())
  const askedForModality = /¿[^?]*\b(?:online|en\s+l[ií]nea)\s+o\s+presencial\b[^?]*\?|¿[^?]*\bpresencial\s+o\s+(?:online|en\s+l[ií]nea)\b[^?]*\?/i
  if (!lastAssistantMessage || !askedForModality.test(lastAssistantMessage.content)) return null

  const hasLocationAlready =
    (history || []).some((message) =>
      message.role === 'user' &&
      /(?:soy\s+de|vivo\s+en|desde)\s+.+|(?:hermosillo|sonora|mexico|méxico|usa|estados\s+unidos|canad[aá]|espa[nñ]a)/i.test(message.content),
    )
  if (hasLocationAlready) return null

  return `¡Perfecto! Para enviarte los datos de inscripción y las opciones de pago, ¿nos puedes indicar desde qué ciudad o país nos escribes?`
}

function normalizeEnrollmentAnswer(value: string): string {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

export function isAuthorizedEnrollmentFlowAnswer(answer: string, expectedAnswer: string | null): boolean {
  return Boolean(expectedAnswer) && normalizeEnrollmentAnswer(answer) === normalizeEnrollmentAnswer(expectedAnswer || '')
}

// An official phrase is one the business wrote word for word in its own prompt
// ("No estoy capacitado para responder dudas externas a ..."). Short answers do
// not count: any few words could appear somewhere in a long prompt
const MIN_OFFICIAL_PHRASE_CHARS = 60

export function isAuthorizedOutOfScopeAnswer(answer: string, tenantPrompt: string): boolean {
  const normalizedAnswer = normalizeEnrollmentAnswer(answer)
  return (
    normalizedAnswer.length >= MIN_OFFICIAL_PHRASE_CHARS &&
    normalizeEnrollmentAnswer(tenantPrompt).includes(normalizedAnswer)
  )
}

function normalizePaymentPolicy(value: string): string {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '')
}

export function isAuthorizedPaymentFlowAnswer(
  userMessage: string,
  history: DbConversationMessage[],
  answer: string,
  tenantPrompt: string,
): boolean {
  const previousAssistantMessage = [...(history || [])]
    .reverse()
    .find((message) => message.role === 'assistant' && String(message.content || '').trim())
  if (!previousAssistantMessage) return false

  const requestedLocationForPayment =
    /(?:desde\s+qu[eé]\s+(?:ciudad|pa[ií]s)|ciudad\s+o\s+pa[ií]s|opciones?\s+de\s+pago|datos\s+de\s+inscripci[oó]n|formas?\s+de\s+pago|m[eé]todos?\s+de\s+pago)/i
      .test(previousAssistantMessage.content)
  const isLocationReply =
    /(?:soy\s+de|vivo\s+en|desde)\s+.+|(?:hermosillo|sonora|mexico|méxico|usa|estados\s+unidos|canad[aá]|espa[nñ]a|colombia|per[uú]|chile|argentina)/i
      .test(String(userMessage || ''))
  const isPaymentFollowUp =
    /(?:paypal|stripe|m[eé]todo[s]?\s+de\s+pago|forma[s]?\s+de\s+pago|d[oó]nde\s+(?:pago|deposito)|datos\s+de\s+pago|cuenta|banco|tarjeta)/i
      .test(String(userMessage || ''))
  if ((!requestedLocationForPayment && !isPaymentFollowUp) || (!isLocationReply && !isPaymentFollowUp)) return false

  const hasTransferOrBank =
    /(?:dep[oó]sito|transferencia)\s+bancaria|santander|oxxo|banamex|clabe/i.test(answer)
  const hasCardOrOnline =
    /(?:pago\s+con\s+tarjeta(?:\s+v[ií]a\s+stripe)?)|stripe|paypal/i.test(answer)
  const hasClosing =
    /una\s+vez\s+realizado\s+tu\s+pago|enviar?\s+el\s+comprobante|confirmar\s+tu\s+inscripci[oó]n|whatsapp\s+oficial/i.test(answer)
  const hasOfficialPaymentStructure = (hasTransferOrBank || hasCardOrOnline) && hasClosing
  if (!hasOfficialPaymentStructure) return false

  const policy = normalizePaymentPolicy(tenantPrompt)
  const answerUrls = Array.from(answer.matchAll(/https?:\/\/[^\s)\]]+/gi), (match) => match[0])
  // A contact number is not payment data: any business's phone, by the word before it
  const answerWithoutPhones = answer.replace(/(?:whatsapp|tel[eé]fono|celular|\btel\b|contacto|llamar|ll[aá]manos)[^\d\n]{0,20}\+?\d[\d\s().-]{6,}\d/gi, '')
  const answerAccountNumbers = Array.from(answerWithoutPhones.matchAll(/\b(?:\d[\d\s-]{7,}\d)\b/g), (match) => match[0])
  if (!answerUrls.length && !answerAccountNumbers.length) return false

  return [...answerUrls, ...answerAccountNumbers].every((fact) => policy.includes(normalizePaymentPolicy(fact)))
}

const NOT_UNDERSTOOD_MARKER = /\[\s*NO[_\s]ENTEND[IÍ]\s*\]/i
const NO_ANSWER_MARKER = /\[\s*NO[_\s]RESPONDER\s*\]/i

// One wording per attempt, so a second request does not read as a repeated robot line.
// Courses are offered only by tenants with a courses document
function clarificationReplies(hasCourses: boolean) {
  const offer = hasCourses ? 'curso, producto o servicio' : 'producto o servicio'
  return [
    `Disculpa, no logré entender bien tu mensaje. ¿Me lo podrías escribir de otra forma? Cuéntame qué ${offer} te interesa y con gusto te ayudo.`,
    `Perdón, sigo sin entenderte bien. ¿Me podrías decir en pocas palabras qué estás buscando? Por ejemplo, el nombre del ${offer}.`,
  ]
}

const MAX_CLARIFICATIONS = clarificationReplies(true).length

export function isAuthorizedClarificationAnswer(answer: string): boolean {
  return [...clarificationReplies(true), ...clarificationReplies(false)].some(
    (reply) => normalizeEnrollmentAnswer(answer) === normalizeEnrollmentAnswer(reply),
  )
}

// Asks the customer to rephrase, at most MAX_CLARIFICATIONS times in a row;
// after that returns null so a person picks up the conversation
export function buildClarificationReply(history: DbConversationMessage[], hasCourses = true): string | null {
  let consecutive = 0
  for (const message of [...(history || [])].reverse()) {
    if (message.role !== 'assistant') continue
    if (!isAuthorizedClarificationAnswer(String(message.content || ''))) break
    consecutive += 1
  }
  return clarificationReplies(hasCourses)[consecutive] || null
}

// Course, product or treatment information, beyond general blocks (location, FAQ)
export function hasCatalogInformation(retrieval: { contextBlock: string; matchedBlocks: IndexedBlock[] }) {
  return (
    /^Catalogo resumido|BLOQUE: LISTA DE TRATAMIENTOS\]/.test(String(retrieval.contextBlock || '')) ||
    retrieval.matchedBlocks.some((block) => block.document.section !== 'general' || /tratamiento/i.test(block.document.title))
  )
}

const COURTESY_MESSAGE = /^(?:hola|buen[oa]s?(?:\s+(?:d[ií]as|tardes|noches))?|gracias|muchas\s+gracias|ok|okey|vale|adi[oó]s|bye|hasta\s+luego|saludos)[\s.!?¡¿]*$/i

// Only for a real follow-up in a conversation: not a greeting, a "si"/"ok"
// reply or a message that already names what it is about
export function shouldRewriteFollowUp(
  userMessage: string,
  history: DbConversationMessage[],
  messageNamesTopic: boolean,
  retrieval: { contextBlock: string; matchedBlocks: IndexedBlock[] },
) {
  const normalized = normalizeConversationReply(userMessage)
  return (
    !messageNamesTopic &&
    normalized.length > 0 &&
    !RESPUESTAS_CORTAS_SIN_CONTEXTO.has(normalized) &&
    !COURTESY_MESSAGE.test(String(userMessage || '').trim()) &&
    (history || []).some((message) => message.role === 'assistant' && String(message.content || '').trim()) &&
    !hasCatalogInformation(retrieval)
  )
}

const FOLLOW_UP_REWRITE_PROMPT = `Reescribe el último mensaje del cliente como UNA sola pregunta completa que se entienda sin leer la conversación, nombrando el curso, producto, tratamiento o servicio del que se está hablando.
Usa únicamente lo que aparece en la conversación; no agregues datos, precios ni nombres que no estén ahí.
Responde solo con la pregunta reescrita, sin comillas ni explicaciones.`

async function rewriteFollowUpQuestion(args: {
  apiKey: string
  baseUrl: string
  model: string
  fallbackModel: string
  message: string
  history: DbConversationMessage[]
}): Promise<string | null> {
  const conversation = args.history
    .slice(-6)
    .map((message) => `${message.role === 'user' ? 'CLIENTE' : 'ASESOR'}: ${String(message.content || '').slice(0, 600)}`)
    .join('\n')
  const completion = await requestCompletion({
    apiKey: args.apiKey,
    baseUrl: args.baseUrl,
    model: args.model,
    fallbackModel: args.fallbackModel,
    maxTokens: 400,
    messages: [
      { role: 'system', content: FOLLOW_UP_REWRITE_PROMPT },
      { role: 'user', content: `${conversation}\nCLIENTE (último mensaje): ${args.message}` },
    ],
  })
  if (completion.finishReason === 'fallback_models_unavailable') return null

  const question = String(completion.answer || '').split('\n')[0].trim().replace(/^["'«“]+|["'»”]+$/g, '')
  return question && question.length <= 300 ? question : null
}

// Messenger rejects texts over 2000 characters ("Length of param message[text]
// must be less than or equal to 2000"), and the customer then gets nothing. The
// margin covers emojis and characters Meta may count differently.
export const MESSENGER_MAX_TEXT = 1900

export function splitMessengerText(text: string, max = MESSENGER_MAX_TEXT): string[] {
  if (!Number.isInteger(max) || max < 2) throw new RangeError('El tamaño máximo del mensaje debe ser de al menos 2 caracteres.')
  const chunks: string[] = []
  let remaining = text
  while (remaining.length > max) {
    let end = remaining.lastIndexOf('\n', max - 1) + 1
    if (end < max / 2) end = max
    if (end < remaining.length && /[\uD800-\uDBFF]/.test(remaining[end - 1]) && /[\uDC00-\uDFFF]/.test(remaining[end])) end--
    chunks.push(remaining.slice(0, end))
    remaining = remaining.slice(end)
  }
  if (remaining) chunks.push(remaining)
  return chunks
}

const SHORTEN_FOR_MESSENGER_PROMPT = `Resume la respuesta de un asesor para enviarla por Messenger, que solo admite mensajes cortos.
Reglas:
- Máximo 1500 caracteres en total.
- Mismo idioma, mismo tono y mismo trato al cliente que la respuesta original.
- Conserva los datos que el cliente necesita: nombres, precios, fechas, horarios, modalidades, direcciones, teléfonos, enlaces y pasos a seguir, escritos exactamente igual.
- Si la respuesta es una lista larga, deja los elementos más relevantes para la pregunta y termina invitando a pedir el resto.
- No agregues información que no esté en la respuesta original ni cambies ningún dato.
- Devuelve solo el mensaje resumido, sin comentarios ni comillas.`

// The longest start of the text that fits, ending at a paragraph, line or
// sentence so the customer never gets half a word or half a price
export function cutAtBoundary(text: string, max = MESSENGER_MAX_TEXT): string {
  const value = String(text || '').trim()
  if (value.length <= max) return value
  const head = value.slice(0, max)
  const boundaries = [head.lastIndexOf('\n\n'), head.lastIndexOf('\n'), Math.max(head.lastIndexOf('. '), head.lastIndexOf('? '), head.lastIndexOf('! '))]
  const cut = boundaries.find((index) => index >= max * 0.5)
  const kept = cut !== undefined ? head.slice(0, cut + 1) : head.slice(0, head.lastIndexOf(' ') > 0 ? head.lastIndexOf(' ') : max)
  return kept.trim()
}

// A bot answer short enough for Messenger: as is when it fits, summarized by the
// model when it does not, and cut at a sentence if the summary fails or is still long
export async function shortenForMessenger(answer: string): Promise<string> {
  const text = String(answer || '').trim()
  if (text.length <= MESSENGER_MAX_TEXT) return text

  const apiKey = getConfiguredApiKey()
  if (apiKey) {
    try {
      const completion = await requestCompletion({
        apiKey,
        baseUrl: getConfiguredBaseUrl(),
        model: getConfiguredModel(),
        fallbackModel: getConfiguredFallbackModel(),
        maxTokens: 700,
        messages: [
          { role: 'system', content: SHORTEN_FOR_MESSENGER_PROMPT },
          { role: 'user', content: text },
        ],
      })
      const summary = String(completion.answer || '').trim()
      if (completion.finishReason !== 'fallback_models_unavailable' && summary && summary.length <= MESSENGER_MAX_TEXT) {
        return summary
      }
    } catch (error: any) {
      console.warn('[shortenForMessenger] no se pudo resumir:', error?.message || error)
    }
  }
  return cutAtBoundary(text)
}

// The customer's latest earlier question that said what it was about, for a
// follow-up that does not ("¿cuales son los precios?" after "¿tienen cursos en Hermosillo?")
export function findPreviousTopicQuestion(index: SearchIndex, history: DbConversationMessage[]): string | null {
  const earlierQuestions = (history || [])
    .filter((message) => message.role === 'user' && String(message.content || '').trim())
    .slice(-4)
    .reverse()
  return earlierQuestions.find((message) => namesKnownTopic(index, message.content))?.content.trim() || null
}

type ContextTopic = { kind: 'selected'; card: IndexedBlock } | { kind: 'clarify'; cards: IndexedBlock[] }

function productDetail(body: string, labels: string[]): string {
  const lines = body.split(/\r?\n/)
  const labelPattern = new RegExp(`^\\s*(?:${labels.join('|')})\\s*:\\s*(.*)$`, 'i')
  const start = lines.findIndex((line) => labelPattern.test(line))
  if (start < 0) return ''
  const first = lines[start].match(labelPattern)?.[1]?.trim() || ''
  const values = first ? [first] : []
  for (const line of lines.slice(start + 1)) {
    const text = line.trim()
    if (!text) {
      if (values.length) break
      continue
    }
    if (/^\[.*\]$/.test(text) || /^[\p{L}][\p{L}\d /_-]{0,60}\s*:/u.test(text)) break
    values.push(text)
  }
  return values.join(' ').replace(/\s+/g, ' ')
}

function briefProductDetail(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value
  const prefix = value.slice(0, maxLength + 1)
  const lastSpace = prefix.lastIndexOf(' ')
  return `${prefix.slice(0, lastSpace > 0 ? lastSpace : maxLength).trimEnd()}…`
}

function buildProductVariantsReply(cards: IndexedBlock[]): string {
  const details = cards.map((card) => ({
    heading: `${card.fields.name.replace(/[.\s]+$/, '')}: ${card.fields.price || 'Precio no especificado'}`,
    description: productDetail(card.body, ['Descripci[oó]n', 'Detalle(?:s)?', 'Caracter[ií]sticas']),
    code: card.fields.code,
    family: productDetail(card.body, ['Familia']),
    category: productDetail(card.body, ['Categor[ií]a']),
    unit: productDetail(card.body, ['Unidad', 'Presentaci[oó]n']),
    availability: productDetail(card.body, ['Stock\\s*\\/\\s*Disponibilidad', 'Disponibilidad', 'Existencias?', 'Stock']),
  }))
  const format = (descriptionLimit: number, includeExtra: boolean) => details.map((detail) => [
    detail.heading,
    detail.description ? `Descripción: ${briefProductDetail(detail.description, descriptionLimit)}` : '',
    includeExtra && detail.code ? `Código: ${detail.code}` : '',
    includeExtra && detail.family && detail.category && normalizeText(detail.family) === normalizeText(detail.category) ? `Familia / Categoría: ${detail.category}` : '',
    includeExtra && detail.family && (!detail.category || normalizeText(detail.family) !== normalizeText(detail.category)) ? `Familia: ${detail.family}` : '',
    includeExtra && detail.category && (!detail.family || normalizeText(detail.family) !== normalizeText(detail.category)) ? `Categoría: ${detail.category}` : '',
    includeExtra && detail.unit ? `Unidad / Presentación: ${detail.unit}` : '',
    includeExtra && detail.availability ? `Disponibilidad: ${detail.availability}` : '',
  ].filter(Boolean).join('\n')).join('\n\n')
  const full = format(cards.length > 6 ? 75 : cards.length > 3 ? 120 : 200, true)
  return full.length <= 1900 ? full : format(60, false)
}

function namedCatalogSection(text: string): 'cursos' | 'productos' | undefined {
  const query = normalizeText(text)
  const course = /\b(?:cursos?|clases?)\b/.test(query)
  const product = /\bproductos?\b/.test(query)
  return course === product ? undefined : course ? 'cursos' : 'productos'
}

function namedCatalogCards(index: SearchIndex, text: string, section?: 'cursos' | 'productos') {
  const query = ` ${correctQueryTypos(index, text)} `
  const matches = index.blocks.flatMap((card) => {
    if (!card.fields.name || (card.document.section !== 'cursos' && card.document.section !== 'productos') ||
      (section && card.document.section !== section)) return []
    const name = normalizeText(card.fields.name)
    if (name.length < 4) return []
    const needle = ` ${name} `
    const occurrences: Array<{ card: IndexedBlock; start: number; end: number }> = []
    for (let start = query.indexOf(needle); start !== -1; start = query.indexOf(needle, start + 1)) {
      occurrences.push({ card, start, end: start + needle.length })
    }
    return occurrences
  })
  return index.blocks.filter((card) => matches.some((match) => match.card === card &&
    !matches.some((other) => other.card !== card && other.start <= match.start && other.end >= match.end &&
      other.end - other.start > match.end - match.start)))
}

export function findContradictoryFreeCoursePrice(answer: string, index: SearchIndex, initialCard: IndexedBlock | null = null): string | null {
  let currentCard: IndexedBlock | null = initialCard?.document.section === 'cursos' ? initialCard : null
  for (const paragraph of answer.split(/\n\s*\n|\n/)) {
    const cards = namedCatalogCards(index, paragraph, 'cursos')
    if (!cards.length && namedCatalogCards(index, paragraph, 'productos').length) {
      currentCard = null
      continue
    }
    if (cards.length > 1) {
      currentCard = null
      continue
    }
    if (cards.length === 1) currentCard = cards[0]
    if (!currentCard || !currentCard.fields.price) continue

    const modality = detectAskedCourseModality(paragraph)
    const price = currentCard.fields.price
    const sections = [...price.matchAll(/(?:^|\/|;)\s*(online|en\s+l[ií]nea|virtual|presencial)\s*:\s*([^/;]+)/gi)]
    const matchingSection = modality
      ? sections.find((part) => detectAskedCourseModality(part[1]) === modality)
      : undefined
    const relevantPrice = matchingSection ? matchingSection[2] : modality && sections.length ? '' : price
    if (!relevantPrice) continue

    const zeroAmounts = [...paragraph.matchAll(/(?:\$\s*0(?:[.,]0{1,2})?(?![\d.,])(?:\s*(mxn|usd|pesos?|d[oó]lares?))?|\b0(?:[.,]0{1,2})?(?![\d.,])\s*(mxn|usd|pesos?|d[oó]lares?)\b)/gi)]
    const mentionsFree = /\b(?:gratis|gratuit[oa]s?|sin\s+costo)\b/i.test(
      paragraph.replace(/\bno\s+(?:es|son|ser[aá])\s+(?:gratis|gratuit[oa]s?)\b/gi, ''),
    )
    const priceIsFree = hasFreeCoursePrice(relevantPrice) || /\b(?:gratis|gratuit[oa]s?|sin\s+costo)\b/i.test(relevantPrice)
    const wrongCurrency = zeroAmounts.some((amount) => {
      const currency = normalizeText(amount[1] || amount[2] || '')
      if (!currency) return false
      const aliases = /^(?:usd|dolares?)$/.test(currency) ? '(?:USD|d[oó]lares?)' : '(?:MXN|pesos?)'
      const quoted = new RegExp(`\\$?\\s*(\\d+(?:[.,]\\d+)?)\\s*${aliases}\\b`, 'gi')
      const documented = [...relevantPrice.matchAll(quoted)].map((match) => Number(match[1].replace(',', '.')))
      return documented.length > 0 && documented.every((value) => value > 0)
    })
    if (((zeroAmounts.length > 0 || mentionsFree) && !priceIsFree) || wrongCurrency) {
      return `El precio gratuito indicado para ${currentCard.fields.name.replace(/[.\s]+$/, '')}${modality ? ` (${modality})` : ''} contradice su ficha.`
    }
  }
  return null
}

function isContextualDetailQuestion(index: SearchIndex, message: string) {
  const query = correctQueryTypos(index, message)
  if (!namedCatalogCards(index, message).length && (/[?¿]/.test(message) || /\b(?:que|como|cuando|cual|puede|puedo|es|no)\b/.test(query)) &&
    /\b(?:mi|mis|me)\b/.test(query) && !/\b(?:curso|producto)\s+(?:(?:de|del)\s+)?(?!online\b|presencial\b|en\b|que\b|tiene\b|me\b|es\b|por\b|y\b)[a-z0-9]{3,}/.test(query)) return true
  if (!/\b(?:horarios?|informaci(?:on|ones?|o[nm]|[a-z]{2,})|informes|info|detalles?|ficha|precio|precios|costo|cuesta|cuanto|fecha|fechas|cuando|incluye|contenido|descripcion|temario|temas|trata|dura|duracion|disponible|existencia|stock)\b/.test(query)) return false
  if (namedCatalogCards(index, message).length) return false
  const words = query.split(' ').filter(Boolean)
  const generic = new Set([
    'y', 'de', 'del', 'la', 'el', 'las', 'los', 'un', 'una', 'que', 'cual', 'cuales', 'es', 'son',
    'tiene', 'tienen', 'tendria', 'me', 'puedes', 'podrias', 'decir', 'dime', 'saber', 'quisiera',
    'quiero', 'favor', 'por', 'para', 'ese', 'esa', 'este', 'esta', 'su', 'sus', 'lo', 'en',
    'curso', 'cursos', 'clase', 'producto', 'productos', 'horario', 'horarios', 'precio', 'precios',
    'costo', 'cuesta', 'cuanto', 'fecha', 'fechas', 'cuando', 'incluye', 'contenido', 'descripcion',
    'informacion', 'informes', 'info', 'detalle', 'detalles', 'ficha', 'mas',
    'temario', 'tema', 'temas', 'trata', 'dura', 'duracion', 'disponible', 'existencia', 'stock',
    'brinda', 'brindan', 'ofrece', 'ofrecen', 'aborda', 'cubren', 'lleva',
    'online', 'linea', 'presencial', 'virtual', 'modalidad', 'hay', 'si', 'todavia', 'disponibilidad',
  ])
  return words.every((word) => generic.has(word))
}

function mentionsNewCatalogTopic(index: SearchIndex, message: string): boolean {
  return !isContextualDetailQuestion(index, message) &&
    /\b(?:curso|producto)\s+(?:(?:de|del)\s+)?(?!online\b|presencial\b|en\b|que\b|tiene\b|me\b|es\b|por\b|y\b)[a-z0-9]{3,}/.test(normalizeText(message))
}

export function resolveConversationTopic(index: SearchIndex, message: string, history: DbConversationMessage[], referralContext = ''): ContextTopic | null {
  if (!isContextualDetailQuestion(index, message)) return null
  const section = namedCatalogSection(correctQueryTypos(index, message))
  const classify = (cards: IndexedBlock[]): ContextTopic | null =>
    cards.length === 1 ? { kind: 'selected', card: cards[0] } : cards.length > 1 ? { kind: 'clarify', cards } : null
  const recent = history || []
  for (const item of [...recent].reverse()) {
    if (item.role !== 'user') continue
    const matches = namedCatalogCards(index, item.content, namedCatalogSection(correctQueryTypos(index, item.content)))
    if (matches.length) return classify(section ? matches.filter((card) => card.document.section === section) : matches)
    if (mentionsNewCatalogTopic(index, item.content)) return null
  }
  const adKind = /\b(?:anuncio|referencia)\s+(curso|producto)\b/i.exec(referralContext.split('\n')[0])?.[1]
  const adSection = adKind ? namedCatalogSection(adKind) : namedCatalogSection(adSearchText(referralContext))
  const advertised = classify(namedCatalogCards(index, adSearchText(referralContext), section || adSection))
  if (advertised) return advertised
  const lastAssistant = [...recent].reverse().find((item) => item.role === 'assistant' && item.content.trim())
  return lastAssistant ? classify(namedCatalogCards(index, lastAssistant.content, section)) : null
}

function resolvePricePaymentTopic(index: SearchIndex, message: string, history: DbConversationMessage[], referralContext: string): ContextTopic | null {
  const section = namedCatalogSection(message)
  const classify = (cards: IndexedBlock[]): ContextTopic | null =>
    cards.length === 1 ? { kind: 'selected', card: cards[0] } : cards.length > 1 ? { kind: 'clarify', cards } : null
  const current = namedCatalogCards(index, message, section)
  if (current.length) return classify(current)
  if (mentionsNewCatalogTopic(index, message)) return null
  for (const item of [...history].reverse()) {
    const matches = namedCatalogCards(index, item.content, item.role === 'user' ? namedCatalogSection(item.content) : section)
    if (matches.length) return classify(section ? matches.filter((card) => card.document.section === section) : matches)
    if (item.role === 'user' && mentionsNewCatalogTopic(index, item.content)) return null
  }
  return classify(namedCatalogCards(index, adSearchText(referralContext), section))
}

function findPartialCourseName(index: SearchIndex, message: string): IndexedBlock | null {
  if (namedCatalogSection(message) === 'productos') return null
  const words = [...new Set(correctQueryTypos(index, message).split(' ').filter((word) =>
    word.length >= 3 && !COURSE_QUERY_STOP_WORDS.has(word) && !COURSE_DATE_QUESTION_WORDS.has(word) &&
    !COURSE_MODALITY_WORDS.has(word) && !COURSE_LIST_FILLER.has(word) &&
    !/^(?:horario|horarios|cual|que|saber|necesito|quiero|puedo|por|favor|linea)$/.test(word)))]
  if (words.filter((word) => !COURSE_GENERIC_NAME_WORDS.has(word)).length < 2) return null
  const matches = index.blocks.filter((block) => {
    if (block.document.section !== 'cursos' || !/^\s*\[CURSO\]/m.test(block.body) || !block.fields.name) return false
    const nameWords = normalizeText(block.fields.name).split(' ')
    return !conflictingCourseQualifiers(words, nameWords) &&
      words.every((word) => nameWords.some((nameWord) => courseTokensMatch(word, nameWord)))
  })
  return matches.length === 1 ? matches[0] : null
}

type CourseDetailsFollowUp =
  | { kind: 'selected'; card: IndexedBlock }
  | { kind: 'clarify'; names: string[] }

type CourseSyllabus = { block: IndexedBlock; name: string; topics: string }
type SyllabusResolution = { syllabus: CourseSyllabus | null; ambiguousNames: string[]; duplicate: boolean }

function listCourseSyllabuses(index: SearchIndex): CourseSyllabus[] {
  return index.blocks.flatMap((block) => {
    if (!block.document.isActive || block.document.section !== 'cursos') return []
    const lines = block.body.replace(/\r\n?/g, '\n').split('\n')
    const heading = lines.findIndex((line) => /^\s*\[temario\]\s*$/i.test(line))
    if (heading < 0) return []
    const carriedName = lines.slice(0, heading).map((line) => line.trim()).filter(Boolean).at(-1) || ''
    const first = lines.slice(heading + 1).findIndex((line) => line.trim())
    if (first < 0) return []
    const firstIndex = heading + 1 + first
    const firstLine = lines[firstIndex].trim()
    const taggedName = /^\[curso\]\s+(.+)$/i.exec(firstLine)?.[1]?.trim() || ''
    const inlineName = /^temario(?:\s*:\s*|\s+)(.+)$/i.exec(firstLine)?.[1]?.trim() || ''
    const name = taggedName || carriedName || inlineName
    if (!name) return []
    let start = firstIndex + (taggedName || /^temario(?:\s|:|$)/i.test(firstLine) ? 1 : 0)
    if (taggedName) {
      while (start < lines.length && !lines[start].trim()) start++
      if (/^\s*\[temario_del_curso\]\s*$/i.test(lines[start] || '')) start++
    }
    const topics = lines.slice(start).join('\n').trim()
    return topics ? [{ block, name, topics }] : []
  })
}

function classifySyllabuses(matches: CourseSyllabus[]): SyllabusResolution {
  return {
    syllabus: matches.length === 1 ? matches[0] : null,
    ambiguousNames: matches.length > 1 ? [...new Set(matches.map((candidate) => candidate.name))] : [],
    duplicate: matches.length > 1 && new Set(matches.map((candidate) => normalizeText(candidate.name))).size === 1,
  }
}

function resolveExplicitCourseSyllabus(index: SearchIndex, message: string): SyllabusResolution {
  const query = correctQueryTypos(index, message)
    .replace(/^(?:(?:hola|buenas|por favor)\s+)+/, '')
    .replace(/^(?:(?:cual(?:es)? (?:son|es)|que)\s+)+/, '')
    .replace(/^(?:(?:me (?:puedes|podrias) (?:dar|enviar|compartir)|quiero|quisiera|dame|enviame)\s+)+/, '')
    .replace(/^(?:(?:el|los|su)\s+)+/, '')
  const match = /^(?:temario|temas?|clases?|contenidos?)(?:\s+que\s+(?:ven|revisan|estudian|aprenden|incluyen|llevan|tienen|brindan|ofrecen|imparten|ensenan|abordan|cubren))?\s+(?:(?:de|del|sobre|en el curso(?: de)?|en curso(?: de)?)\s+)?(?:(?:el\s+)?curso(?:\s+de)?\s+)?(.+?)(?:\s+por favor)?$/.exec(query)
  if (!match) return classifySyllabuses([])
  const requestedName = match[1]
  const ignored = new Set(['de', 'del', 'la', 'el', 'los', 'las', 'y', 'con', 'para', 'en', 'un', 'una'])
  const relevant = requestedName.split(' ').filter((word) => !ignored.has(word))
  const candidates = listCourseSyllabuses(index).filter(({ name }) => {
    const nameWords = normalizeText(name).split(' ')
    let position = 0
    let corrections = 0
    for (const word of relevant) {
      const found = nameWords.findIndex((candidate, i) => i >= position && (candidate === word ||
        (candidate.length >= 5 && word.length >= 5 && isLevenshteinDistanceWithin(candidate, word, 1))))
      if (found < 0) return false
      if (nameWords[found] !== word) corrections++
      position = found + 1
    }
    return relevant.length > 0 && corrections <= 1 && (relevant.length > 1 || relevant[0].length >= 5)
  })
  const exact = candidates.filter((candidate) => normalizeText(candidate.name) === requestedName)
  if (exact.length || candidates.length) return classifySyllabuses(exact.length ? exact : candidates)

  const courseCards = namedCatalogCards(index, requestedName, 'cursos')
  if (courseCards.length !== 1) return classifySyllabuses([])
  const courseWords = new Set(normalizeText(courseCards[0].fields.name).split(' '))
  const aliases = listCourseSyllabuses(index).filter(({ name }) => {
    const aliasWords = normalizeText(name).split(' ').filter((word) => word.length >= 4)
    return aliasWords.length > 0 && aliasWords.every((word) => courseWords.has(word))
  })
  return classifySyllabuses(aliases)
}

function isSyllabusFollowUp(message: string): boolean {
  const questions = message.split(/\r?\n/).map(normalizeText).filter(Boolean)
  const moreInfo = /^(?:y )?(?:mas|mayor) (?:info(?:rmacion)?|detalles?)(?: (?:del curso|de ese curso|de este curso))?(?: por favor)?$/
  const syllabusQuestion = /^(?:y )?(?:(?:cuales? son |que )?(?:(?:el|su|los) )?(?:temario|temas?|clases?|contenidos?)(?: (?:que )?(?:ven|revisan|estudian|aprenden|incluyen|llevan|tienen|brindan|ofrecen|imparten|ensenan|abordan|cubren))?(?: (?:tiene|tienen|lleva|incluye|brinda|brindan|ofrece|ofrecen|aborda|cubre|cubren))?(?: (?:el curso|ese curso|este curso|de ese curso|del curso|de este curso|en el curso|en ese curso|en este curso))?)?(?: por favor)?$/
  return questions.length > 0 && questions.every((question) => moreInfo.test(question) || syllabusQuestion.test(question))
}

function resolveFollowUpSyllabus(index: SearchIndex, message: string, history: DbConversationMessage[], context: ContextTopic | null): SyllabusResolution {
  if (!isSyllabusFollowUp(message)) return classifySyllabuses([])
  const syllabuses = listCourseSyllabuses(index)
  for (const item of [...history].reverse()) {
    const text = ` ${normalizeText(item.content)} `
    if (!text.trim()) continue
    if (item.role === 'user' && isContextualDetailQuestion(index, item.content)) continue
    if (item.role === 'assistant' && /^(?:de qu[eé] curso|¿de qu[eé] curso|qu[eé] curso|¿qu[eé] curso)/i.test(item.content.trim())) continue
    const cards = namedCatalogCards(index, item.content, item.role === 'user' ? namedCatalogSection(item.content) : undefined)
    if (item.role === 'user' && cards.some((card) => card.document.section === 'productos')) return classifySyllabuses([])
    const matching = syllabuses.filter(({ name }) => text.includes(` ${normalizeText(name)} `))
    if (matching.length) return classifySyllabuses(matching.filter(({ name }) =>
      !matching.some((other) => other.name !== name &&
        ` ${normalizeText(other.name)} `.includes(` ${normalizeText(name)} `))))
    if (cards.length === 1 && cards[0].document.section === 'cursos') {
      return resolveExplicitCourseSyllabus(index, `temario de ${cards[0].fields.name}`)
    }
    if (cards.length > 1 || (cards.length === 1 && cards[0].document.section === 'productos')) return classifySyllabuses([])
    if (item.role === 'user' && mentionsNewCatalogTopic(index, item.content)) {
      return classifySyllabuses([])
    }
  }
  return context?.kind === 'selected' && context.card.document.section === 'cursos'
    ? resolveExplicitCourseSyllabus(index, `temario de ${context.card.fields.name}`)
    : classifySyllabuses([])
}

export function findExplicitCourseSyllabus(index: SearchIndex, message: string): CourseSyllabus | null {
  return resolveExplicitCourseSyllabus(index, message).syllabus
}

// Only resolve an explicitly referential question; a newly named course remains
// an independent search instead of inheriting the last topic.
export function resolveCourseDetailsFollowUp(index: SearchIndex, message: string, history: DbConversationMessage[]): CourseDetailsFollowUp | null {
  const query = normalizeText(message)
  const asksDetails = /\b(?:temas?|temario|contenido|contenidos|descripcion|trata|incluye|lleva|cuenta)\b/.test(query)
  const refersBack = /\b(?:ese|esa|este|esta|dicho|dicha)\s+(?:curso|clase|capacitacion|taller)\b|\b(?:ese|esa|este|esta)\b/.test(query) ||
    /^(?:y\s+)?(?:que\s+)?(?:temas?\s+(?:lleva|incluye|tiene)|(?:el\s+)?temario|(?:la\s+)?descripcion|(?:el\s+)?contenido)(?:\s+(?:lleva|incluye|tiene))?$/.test(query)
  if (!asksDetails || !refersBack) return null

  const cards = index.blocks.filter((block) =>
    block.document.section === 'cursos' && /^\s*\[CURSO\]/m.test(block.body) && block.fields.name,
  )
  const includesName = (text: string, name: string) => {
    const normalizedName = normalizeText(name)
    return normalizedName.length >= 4 && (` ${correctQueryTypos(index, text)} `).includes(` ${normalizedName} `)
  }
  if (cards.some((card) => includesName(message, card.fields.name))) return null
  const lastAssistant = [...history].reverse().find((item) => item.role === 'assistant' && item.content.trim())
  if (!lastAssistant) return null
  const names = new Set(cards.filter((card) => includesName(lastAssistant.content, card.fields.name)).map((card) => card.fields.name))
  const calendar = index.blocks.filter((block) => /^\[FECHAS_CURSOS\]/im.test(block.body))
  const currentYear = new Date().getUTCFullYear()
  for (const date of parseScheduledCourseDates(calendar, currentYear)) {
    if (!includesName(lastAssistant.content, date.courseName)) continue
    const card = findCalendarCourseCard(date.courseName, cards.map((item) => item.fields.name))
    if (card) names.add(card)
    else names.add(date.courseName)
  }
  if (names.size === 1) {
    const name = [...names][0]
    const matches = cards.filter((card) => card.fields.name === name)
    if (matches.length === 1) return { kind: 'selected', card: matches[0] }
  }
  return { kind: 'clarify', names: [...names].slice(0, 3) }
}

export function buildCourseDetailsFallback(card: IndexedBlock, profileBlocks: IndexedBlock[]): string {
  const description = /(?:^|\n)\s*descripci[oó]n\s*:\s*([^\r\n]+)/i.exec(card.body)?.[1]?.trim()
  if (description) return `Sobre el curso ${card.fields.name}: ${description}`
  const whatsapp = profileBlocks.find((block) => /\bwhatsapp\b/i.test(normalizeText(block.title)))
  const phone = whatsapp?.body.match(/\+?\d[\d ()-]{7,20}\d/)?.[0]?.trim()
  const digits = phone?.replace(/\D/g, '') || ''
  return digits.length >= 10 && digits.length <= 15
    ? `Por el momento no cuento con ese detalle del curso. Para más información puedes consultar a un asesor por WhatsApp al ${phone}.`
    : 'Por el momento no cuento con ese detalle del curso. Para más información puedes consultar a un asesor.'
}

// What the ad was about, for the search: its title and product, without the
// instructions written for the model ("Usa su ID y titulo para buscar..."),
// whose words would be taken for item names
export function adSearchText(referralContext: string): string {
  // Only the first line carries the ad's fields; the lines after it are the
  // synced ad copy, context for the model but too noisy to search with
  const context = String(referralContext || '').split('\n')[0]
  const fields = Array.from(
    context.matchAll(/(?:^|·)\s*(?:anuncio|producto|referencia)\s+([^·]+)/gi),
    (match) => match[1].trim(),
  )
  const facts = fields.length ? fields : context.split('·')
    .map((fact) => fact.trim())
    .filter((fact) => fact && !/^ID de anuncio\b/i.test(fact))
    .map((fact) => fact.replace(/^(?:anuncio|producto|referencia)\s+/i, ''))
  return facts
    .map((fact) => fact.replace(/^(?:\W|\d|_)+/, ''))
    .join(' ')
    // bare numbers are the ad's own numbering ("Revofil 1026"), not part of a product name
    .replace(/(?:^|\s)\d+(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function buildEnhancedQuery(
  userMessage: string,
  history: DbConversationMessage[],
  previousTopicQuestion: string | null = null,
): string {
  const normalizedMsg = (userMessage || '').replace(/\s+/g, ' ').trim()
  const recent = (history || []).slice(-8)
  const msgWords = normalizedMsg.split(/\s+/).filter((w) => w.length >= 2)
  const msgLowerSimple = normalizedMsg.toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim()
  const esConfirmacionDeInteres =
    /^(?:si|sí|claro|perfecto)?\s*(?:me\s+)?(?:interesa|gustar[ií]a|interesad[oa])$/.test(msgLowerSimple)
  const isLocationReply =
    /(?:soy\s+de|vivo\s+en|desde)\s+.+|(?:hermosillo|sonora|mexico|méxico|usa|estados\s+unidos|canad[aá]|espa[nñ]a|colombia|per[uú]|chile|argentina)/i
      .test(normalizedMsg)
  const previousAssistantMessage = [...recent]
    .reverse()
    .find((m) => m.role === 'assistant' && String(m.content || '').trim())
  const previousAskedLocationOrPayment = previousAssistantMessage
    ? /(?:desde\s+qu[eé]\s+(?:ciudad|pa[ií]s)|ciudad\s+o\s+pa[ií]s|opciones?\s+de\s+pago|datos\s+de\s+inscripci[oó]n|formas?\s+de\s+pago|m[eé]todos?\s+de\s+pago)/i
        .test(previousAssistantMessage.content)
    : false
  const esRespuestaCorta =
    (msgWords.length <= 4 && (RESPUESTAS_CORTAS_SIN_CONTEXTO.has(msgLowerSimple) || esConfirmacionDeInteres)) ||
    (isLocationReply && previousAskedLocationOrPayment)

  // A follow-up that names nothing is searched together with the question it follows
  if (previousTopicQuestion && !esRespuestaCorta) {
    return `${previousTopicQuestion}\n${normalizedMsg}`
  }

  if (msgWords.length >= 3 && !esRespuestaCorta) return `${normalizedMsg}`

  const ultimosMensajesAsesor = recent
    .filter((m) => m.role === 'assistant')
    .slice(-3)
    .map((m) => String(m.content || ''))

  let pistasAdicionales = ''
  if (esRespuestaCorta && ultimosMensajesAsesor.length > 0) {
    const candidatosCurso: string[] = []
    for (const t of ultimosMensajesAsesor) candidatosCurso.push(...extraerNombreCursoDeMensaje(t))
    if (candidatosCurso.length > 0) {
      pistasAdicionales = ` [CONTEXTO RESPUESTA CORTA: el usuario está confirmando interés en el/los siguiente(s) curso(s) mencionados por el asesor en los mensajes anteriores: ${candidatosCurso.join(' | ')}. INCLUYE ESTOS NOMBRES EN LA BÚSQUEDA RAG COMO PALABRAS CLAVE PRINCIPALES, con prioridad MUY ALTA.]`
    } else {
      pistasAdicionales = ` [CONTEXTO RESPUESTA CORTA: el usuario está confirmando interés sobre el tema que el asesor acaba de explicar. Prioriza los documentos que aparecen en los siguientes mensajes del asesor del historial, y NO busques cursos aleatorios.]`
    }
  }

  const context = recent.map((m) => `${m.role === 'user' ? 'USUARIO' : 'ASESOR'}: ${m.content}`).join('\n')
  if (!context) return `${normalizedMsg}${pistasAdicionales}`
  let combined = `${context}\nUSUARIO ACTUAL: ${normalizedMsg}${pistasAdicionales}`
  if (combined.length > 1500) {
    const tail = 1500 - pistasAdicionales.length
    combined = context.slice(Math.max(0, context.length - tail)) + `\nUSUARIO ACTUAL: ${normalizedMsg}${pistasAdicionales}`
  }
  return `${combined}`
}

function buildPaymentFlowGuard(userMessage: string, history: DbConversationMessage[]): string {
  const current = String(userMessage || '').trim().toLowerCase()
  const recentText = (history || []).slice(-10).map((m) => String(m.content || '')).join('\n').toLowerCase()
  const isInternationalLocation =
    /^(?:usa|eeuu|u\.s\.a\.|estados unidos|united states|canad[aá]|espa[nñ]a|argentina|chile|colombia|per[uú]|otro pa[ií]s)\.?$/i.test(current)
  const isMexicoLocation =
    /^(?:hermosillo|sonora|m[eé]xico|cdmx|guadalajara|monterrey|puebla|tijuana|culiac[aá]n|mazatl[aá]n|nogales|obreg[oó]n|mexicali|quer[eé]taro|m[eé]rida|canc[uú]n|le[oó]n|toluca|chihuahua|ju[aá]rez|veracruz|acapulco|cuernavaca|saltillo|tampico|morelia|san luis potos[ií]|aguascalientes|zacatecas|durango|villahermosa|oaxaca|tuxtla|campeche|chetumal|pachuca|colima|tepic|la paz|tlaxcala)\.?$/i.test(current) ||
    /^(?:soy\s+de|vivo\s+en|desde)\s+.+/i.test(current)
  const isPaymentFollowUp = /(?:paypal|stripe|m[eé]todo[s]?\s+de\s+pago|forma[s]?\s+de\s+pago|d[oó]nde\s+(?:pago|deposito)|datos\s+de\s+pago|cuenta)/i.test(current)
  const paymentConversation =
    /(?:desde\s+qu[eé]\s+(?:pa[ií]s|ciudad)|de\s+qu[eé]\s+(?:pa[ií]s|ciudad)|m[eé]todo[s]?\s+de\s+pago|forma[s]?\s+de\s+pago|datos\s+de\s+inscripci[oó]n)/i.test(recentText) &&
    /(?:me\s+interesa|interesa|inscrib|curso|pago|paypal|stripe|cuenta|apartado)/i.test(recentText)

  if (!((isInternationalLocation || isMexicoLocation || isPaymentFollowUp) && paymentConversation)) return ''

  return `\n\n=== CONTROL DETERMINISTA DEL FLUJO DE PAGOS ===
La conversación ya está dentro del flujo de inscripción o compra. No respondas con frases de falta de información, no derives al contacto por no encontrar un bloque de documentos y no reinicies la conversación preguntando si busca cursos o productos.
Entrega los métodos de pago y enlaces indicados por el negocio. Para una ubicación en México, los datos bancarios solo pueden proceder de [DATOS_BANCARIOS_PUBLICOS] del infogeneral activo. Para una ubicación fuera de México, solo pueden proceder de [DATOS_BANCARIOS_EXTRANJERO]. Si falta la sección de la ubicación, no uses la otra sección: indica que un asesor debe confirmar los datos. No uses cuentas ni titulares del prompt, historial u otros documentos.
Nunca inventes cuentas, precios ni enlaces. Si el negocio indica cómo enviar el comprobante, cierra pidiéndolo por ese medio con los datos que solicite.
Cuando el cliente ya envió su comprobante y faltan sus datos, solicita siempre nombre completo, correo electrónico y número de teléfono con WhatsApp (los tres, solo los que falten).
=== FIN CONTROL DETERMINISTA DEL FLUJO DE PAGOS ===`
}

function findRecordingFaq(index: SearchIndex, message: string, history: DbConversationMessage[], context: ContextTopic | null): IndexedBlock | null {
  const text = normalizeText(message)
  if (/\b(?:temario|producto)\b/.test(text) ||
      (context?.kind === 'selected' && context.card.document.section === 'productos')) return null
  const recorded = /\b(?:grabad[oa]s?|grabaciones?|pre ?grabad[oa]s?)\b/.test(text)
  const missed = /\b(?:no puedo|no podre|no voy a poder|no entra|no entrar|me pierdo|me perdere|pierda|perder|perdi|se me complica|ya paso|ya fue|no esta programad[oa]|no hay fecha)\b/.test(text) &&
    /\b(?:ver|verlo|asistir|conectar|conectarme|entrar|verlos|sesion|sesiones|dias?|clases?|curso|fecha|horario|completo|todo)\b/.test(text)
  if (!recorded && !missed) return null
  const latestCatalogMention = [...history].reverse().find((item) =>
    item.role === 'user' && /\b(?:curso|cursos|clase|clases|producto|productos)\b/.test(normalizeText(item.content)))
  if (!/\b(?:curso|cursos|clase|clases)\b/.test(text) &&
      latestCatalogMention && /\bproductos?\b/.test(normalizeText(latestCatalogMention.content))) return null
  const courseContext = /\b(?:curso|cursos|clase|clases|sesion|sesiones)\b/.test(text) ||
    (context?.kind === 'selected' && context.card.document.section === 'cursos') ||
    [...history].reverse().some((item) => item.role === 'user' && /\b(?:curso|cursos|clase|clases)\b/.test(normalizeText(item.content)))
  if (!courseContext) return null
  const past = /\b(?:ya paso|ya fue|no esta programad[oa]|no hay fecha|fecha pasada|pre ?grabad[oa]s?)\b/.test(text)
  const candidates = index.blocks.filter((block) => {
    if (!block.document.isActive || !/^faqs?\.md$/i.test(block.document.title.trim()) || !/^\s*\[FAQ\]/i.test(block.body)) return false
    const question = /^\s*Pregunta\s*:\s*(.+)$/im.exec(block.body)?.[1] || ''
    const answer = /^\s*Respuesta\s*:\s*([\s\S]+)/im.exec(block.body)?.[1] || ''
    const q = normalizeText(question)
    if (!answer || !/\b(?:grabad[oa]s?|grabaciones?)\b/.test(normalizeText(answer))) return false
    return past
      ? /\b(?:fecha|programad[oa])\b/.test(q) && /\b(?:paso|programad[oa])\b/.test(q)
      : /\b(?:curso|cursos)\b/.test(q) && /\b(?:grabad[oa]s?|grabaciones?)\b/.test(q)
  })
  return candidates.length === 1 ? candidates[0] : null
}

function asksAboutCourseExperience(index: SearchIndex, message: string, history: DbConversationMessage[]): boolean {
  const text = normalizeText(message)
  const experience = /\b(?:experiencia|conocimientos?|estudios?|principiantes?|principio|cero)\b/.test(text) ||
    /\b(?:no se nada|no conozco nada)\b/.test(text)
  const beginner = /\b(?:sin|ningun|ninguna|nada|nunca|cero|principiantes?|requier[eo]|requieren|necesit[oa]|necesario|debo|debes?|hay que|tengo que|es obligatorio|piden|pide|de principio)\b/.test(text) ||
    /\bno\s+(?:se|tengo|cuento|tiene|tenemos|necesito|requiere|requieren)\b/.test(text)
  if (!experience || !beginner || /\b(?:productos?|aplicar|ejercer|pacientes?)\b/.test(text) ||
      (/\btratamientos?\b/.test(text) && !/\bcursos?\b/.test(text))) return false
  const section = namedCatalogSection(text)
  if (section) return section === 'cursos'
  const cards = namedCatalogCards(index, message)
  if (cards.length) return cards.every((card) => card.document.section === 'cursos')
  for (const item of [...history].reverse()) {
    if (item.role !== 'user') continue
    const mentionedSection = namedCatalogSection(item.content)
    if (mentionedSection) return mentionedSection === 'cursos'
    const mentionedCards = namedCatalogCards(index, item.content)
    if (mentionedCards.length) return mentionedCards.every((card) => card.document.section === 'cursos')
  }
  return false
}

export async function generateDbAgentAnswer(input: DbChatInput, opts: GenAnswerOpts = {}) {
  const apiKey = getConfiguredApiKey()
  const baseUrl = getConfiguredBaseUrl()
  const model = getConfiguredModel()
  const fallbackModel = getConfiguredFallbackModel()
  const maxTokens = getConfiguredMaxTokens()

  if (!apiKey) {
    throw new Error('LLM_API_KEY no esta configurada')
  }

  const index = await getDbTenantSearchIndex(input.tenantId)
  const requestedPaymentLocation = paymentLocation(input.message, input.history || [])
  const domesticBankingSource = findBankingSource(index, 'DATOS_BANCARIOS_PUBLICOS')
  const foreignBankingSource = findBankingSource(index, 'DATOS_BANCARIOS_EXTRANJERO')
  const bankingSource = requestedPaymentLocation === 'international' ? foreignBankingSource : domesticBankingSource
  const whatsapp = officialWhatsapp(index)
  const bankingQuestion = isBankingQuestion(input.message, input.history || [])
  const includePayment = isPaymentOptionsRequest(input.message, input.history || []) || isPaymentConversation(input.message, [])
  const salubelPaymentRequested = input.tenantId === SALUBEL_TENANT_ID && isPaymentOptionsRequest(input.message, input.history || [])
  const correctedMessage = correctQueryTypos(index, input.message)
  const topicHistory = input.topicHistory || input.history || []
  const asksPrice = /\b(?:precio|precios|costo|cuesta|cuanto vale|cuanto cuesta|valor)\b/.test(normalizeText(input.message))
  const combinedPricePayment = asksPrice && (bankingQuestion || salubelPaymentRequested)
  const contextTopic = combinedPricePayment
    ? resolvePricePaymentTopic(index, input.message, topicHistory, input.referralContext || '')
    : resolveConversationTopic(index, input.message, topicHistory, input.referralContext || '')
  const beginnerQuestion = input.tenantId === SALUBEL_TENANT_ID && asksAboutCourseExperience(index, input.message, topicHistory)
  const beginnerReply = beginnerQuestion
    ? 'Sí, puedes tomar los cursos aunque no tengas conocimientos ni experiencia previa. Están abiertos también a principiantes.'
    : ''
  const beginnerOnly = beginnerQuestion && !/\b(?:precio|precios|costo|cuesta|pago|pagar|deposito|transferencia|fecha|fechas|horario|horarios|duracion|temario|temas|incluye|requisitos?|grabado|grabada|grabados|grabadas)\b/.test(normalizeText(input.message))
  const explicitSyllabus = resolveExplicitCourseSyllabus(index, input.message)
  const syllabusResolution = explicitSyllabus.syllabus || explicitSyllabus.ambiguousNames.length
    ? explicitSyllabus
    : resolveFollowUpSyllabus(index, input.message, topicHistory, contextTopic)
  const syllabus = syllabusResolution.syllabus
  const noPriorTopic = topicHistory.every((item) =>
    isContextualDetailQuestion(index, item.content) ||
    /^(?:hola|buenas|buenos dias|buenas tardes|buenas noches|gracias|muchas gracias|de nada)$/.test(normalizeText(item.content)) ||
    (item.role === 'assistant' && /^de que curso te gustaria conocer los temas o la descripcion$/.test(normalizeText(item.content))))
  const syllabusClarification = syllabusResolution.duplicate
    ? 'Hay más de un temario con ese nombre. Un asesor puede ayudarte a confirmar cuál corresponde.'
    : syllabusResolution.ambiguousNames.length
    ? `Hay varios temarios que coinciden: ${syllabusResolution.ambiguousNames.join('; ')}. ¿De cuál curso quieres el temario?`
    : isSyllabusFollowUp(input.message) && !syllabus && noPriorTopic && !input.referralContext
    ? '¿De qué curso te gustaría conocer los temas o la descripción?'
    : null
  const productInfoRequest = /^(?:(?:hola|buenas|por favor)\s+)*(?:mas\s+)?(?:informacion|info|detalles)\s+(?:(?:de|del|sobre)\s+)?(?:el\s+)?productos?\s+(?:de\s+)?\S+(?:\s+por\s+favor)?$/.test(correctedMessage)
  const productVariants = !bankingQuestion && productInfoRequest
    ? findProductNameVariants(index, input.message)
    : []
  const namedCards = namedCatalogCards(index, input.message, namedCatalogSection(correctQueryTypos(index, input.message)))
  const correctedNamedCard = namedCards.length === 1 &&
    !(` ${normalizeText(input.message)} `).includes(` ${normalizeText(namedCards[0].fields.name)} `)
    ? namedCards[0]
    : null
  const explicitSection = namedCatalogSection(correctQueryTypos(index, input.message))
  let lastAssistantIndex = -1
  for (let i = topicHistory.length - 1; i >= 0; i--) {
    if (topicHistory[i].role === 'assistant') {
      lastAssistantIndex = i
      break
    }
  }
  const pendingTopicChange = topicHistory.slice(lastAssistantIndex + 1)
    .some((item) => item.role === 'user' && mentionsNewCatalogTopic(index, item.content))
  const originalCourseFollowUp = explicitSection === 'productos' || (isSyllabusFollowUp(input.message) && !contextTopic && pendingTopicChange)
    ? null
    : resolveCourseDetailsFollowUp(index, input.message, input.history || [])
  const courseFollowUp = (originalCourseFollowUp || isSyllabusFollowUp(input.message)) &&
    contextTopic?.kind === 'selected' && contextTopic.card.document.section === 'cursos'
    ? { kind: 'selected' as const, card: contextTopic.card }
    : originalCourseFollowUp
  const messageNamesTopic = namesKnownTopic(index, input.message)
  // A message that names nothing ("¿precio?") is about the previous question or,
  // for a customer who came from an ad, about what the ad showed
  const previousTopicQuestion = contextTopic?.kind === 'selected'
    ? `${contextTopic.card.document.section === 'cursos' ? 'curso' : 'producto'} ${contextTopic.card.fields.name}`
    : messageNamesTopic
    ? null
    : findPreviousTopicQuestion(index, input.history || []) || keepDocumentWords(index, adSearchText(input.referralContext || '')) || null
  let retrievalQuery = courseFollowUp?.kind === 'selected'
    ? `${courseFollowUp.card.fields.name}\n${input.message}`
    : buildEnhancedQuery(input.message, input.history || [], previousTopicQuestion)
  let retrieval = buildDbDocumentsContextBlock(index, retrievalQuery, includePayment)

  // The rules found no course, product or treatment for a follow-up: the model
  // rewrites it as a full question from the conversation and it is searched again
  if (!contextTopic && !beginnerOnly && !salubelPaymentRequested && !bankingQuestion && !productVariants.length && !courseFollowUp && !syllabus && !syllabusClarification && shouldRewriteFollowUp(input.message, input.history || [], messageNamesTopic, retrieval)) {
    const rewritten = await rewriteFollowUpQuestion({ apiKey, baseUrl, model, fallbackModel, message: input.message, history: input.history || [] })
    if (rewritten) {
      const retry = buildDbDocumentsContextBlock(index, rewritten, includePayment)
      if (hasCatalogInformation(retry)) {
        retrievalQuery = rewritten
        retrieval = retry
      }
    }
  }
  const courseFollowUpBlock = courseFollowUp?.kind === 'selected'
    ? `[SEGUIMIENTO DE CURSO]\nEl cliente pregunta por ${courseFollowUp.card.fields.name}. Responde con la descripción o temas de esta ficha y solo un temario que identifique claramente ese mismo curso. No atribuyas información de otro curso. Si no hay temario detallado, comparte la descripción disponible sin inventar temas. Si no existe descripción ni temario, explica que no cuentas con ese detalle y ofrece consultar a un asesor por el WhatsApp del negocio solo si está documentado; si no está, ofrece consultar a un asesor sin inventar contacto.\n${courseFollowUp.card.body}`
    : ''
  const currentTopicCard = contextTopic?.kind === 'selected' ? contextTopic.card : correctedNamedCard
  const generalCourseInfo = /\b(?:informacion|informes|info|detalles?|ficha|cupo|cupos|disponibilidad|saber sobre|cuentame (?:del|sobre el) curso)\b/.test(correctedMessage)
  const asksCourseSchedule = /\b(?:horarios?|horas?)\b/.test(normalizeText(input.message))
  const scheduleContext = asksCourseSchedule && !namedCards.length && !mentionsNewCatalogTopic(index, input.message)
    ? resolvePricePaymentTopic(index, input.message, topicHistory, input.referralContext || '')
    : null
  const scheduleCard = (scheduleContext?.kind === 'selected' ? scheduleContext.card : null) ||
    currentTopicCard || (namedCards.length === 1 ? namedCards[0] : null) ||
    ((generalCourseInfo || asksCourseSchedule) ? findPartialCourseName(index, input.message) : null)
  if (retrieval.askedSchedule?.card !== scheduleCard &&
    (contextTopic?.kind !== 'clarify' || scheduleContext?.kind === 'selected') &&
    scheduleContext?.kind !== 'clarify' && scheduleCard?.document.section === 'cursos') {
    const resolvedSchedule = findAskedCourseSchedule(index.blocks, `horario ${scheduleCard.fields.name}`)
    if (resolvedSchedule?.card === scheduleCard) {
      const scheduleBlock = `[HORARIO DEL CURSO PREGUNTADO]\nEl horario documentado de ${scheduleCard.fields.name} es: ${resolvedSchedule.schedule}\nSi el cliente pregunta por el horario o pide información general del curso, incluye este dato. No lo atribuyas a otra modalidad ni agregues una zona horaria que no esté documentada.`
      retrieval = {
        ...retrieval,
        askedSchedule: resolvedSchedule,
        askedScheduleBlock: scheduleBlock,
        contextBlock: `${retrieval.contextBlock}\n\n${scheduleBlock}`,
        matchedBlocks: [...new Set([...retrieval.matchedBlocks, scheduleCard, resolvedSchedule.source])],
        documents: [...new Map([...retrieval.documents, scheduleCard.document, resolvedSchedule.source.document].map((document) => [document.id, document])).values()],
      }
    }
  }
  const paymentCard = currentTopicCard || (namedCards.length === 1 ? namedCards[0] : null)
  const paymentTopic = isPaymentOptionsRequest(input.message, topicHistory)
    ? resolvePricePaymentTopic(index, input.message, topicHistory, input.referralContext || '')
    : null
  const paymentReplyCard = paymentCard || (paymentTopic?.kind === 'selected' ? paymentTopic.card : null)
  const coursePayment = paymentReplyCard?.document.section === 'cursos' || /\bcursos?\b/.test(normalizeText(input.message))
  const asksCoursePrice = /\b(?:precio|precios|costo|cuesta|cuanto cuesta|cuanto vale|valor)\b/.test(correctedMessage)
  const coursePricePayment = input.tenantId === SALUBEL_TENANT_ID && asksCoursePrice && !beginnerOnly &&
    paymentCard?.document.section === 'cursos' && contextTopic?.kind !== 'clarify' && !syllabus &&
    !/\b(?:temario|temas|horario|requisitos|incluye)\b/.test(correctedMessage)
  const paymentContext = normalizeText([...input.history.slice(-6).filter((item) => item.role === 'user').map((item) => item.content), input.message].join(' '))
  const productPayment = paymentCard ? paymentCard.document.section === 'productos' : /\bproductos?\b/.test(paymentContext)
  const presencialPayment = /\bpresencial\b/.test(paymentContext) && !/\b(?:online|en linea|virtual)\b/.test(paymentContext)
  const onlineCourse = !productPayment && !presencialPayment &&
    (paymentCard?.document.section === 'cursos' || /\bcursos?\b/.test(paymentContext)) &&
    /\b(?:online|en linea|virtual)\b/.test(paymentContext)
  const stripeData = salubelPaymentRequested ? stripeOptionsWithSources(index, input.prompt) : { options: [], documentIds: [] }
  const coursePrice = paymentCard?.document.section === 'cursos' ? paymentCard.fields.price || '' : ''
  const courseAmounts = [...coursePrice.matchAll(/\$\s*(\d[\d,]*(?:\.\d{1,2})?)(?:\s*(mxn|pesos|usd|d[oó]lares))?/gi)]
    .filter((match) => !/^(?:usd|d[oó]lares)$/i.test(match[2] || ''))
  const selectedStripe = courseAmounts.length === 1
    ? stripeData.options.filter((option) => Number(option.price) === Number(courseAmounts[0][1].replace(/,/g, '')))
    : stripeData.options
  const recordingFaq = !syllabus && !syllabusClarification
    ? findRecordingFaq(index, input.message, topicHistory, contextTopic)
    : null
  const recordingFaqAnswer = recordingFaq ? /^\s*Respuesta\s*:\s*([\s\S]+)/im.exec(recordingFaq.body)?.[1]?.trim() || '' : ''
  const recordingFaqOnly = !/\b(?:precio|precios|costo|cuesta|pago|pagar|transferencia|deposito|horario|temario)\b/.test(correctedMessage)
  const combinedPriceReply = combinedPricePayment
    ? contextTopic?.kind === 'clarify'
      ? `¿De cuál te gustaría conocer el precio: ${contextTopic.cards.map((card) => card.fields.name.replace(/[.\s]+$/, '')).join(' o ')}?`
      : paymentCard
      ? paymentCard.fields.price
        ? `Precio documentado ${paymentCard.document.section === 'cursos' ? 'del curso' : 'del producto'} ${paymentCard.fields.name.replace(/[.\s]+$/, '')}: ${paymentCard.fields.price}`
        : `Un asesor puede confirmar el precio ${paymentCard.document.section === 'cursos' ? 'del curso' : 'del producto'} ${paymentCard.fields.name.replace(/[.\s]+$/, '')} antes de pagar.`
      : '¿De qué curso o producto deseas conocer el precio?'
    : ''
  const salubelPayment = salubelPaymentRequested
    ? [
      combinedPriceReply,
      recordingFaqAnswer,
      beginnerReply,
      salubelPaymentReply(requestedPaymentLocation, domesticBankingSource, foreignBankingSource, selectedStripe, !productPayment && !presencialPayment, onlineCourse, whatsapp, coursePayment),
    ].filter(Boolean).join('\n\n')
    : null
  const contextTopicBlock = currentTopicCard
    ? `[TEMA ACTUAL DE LA CONVERSACIÓN]\nLa pregunta actual se refiere a ${currentTopicCard.document.section === 'cursos' ? 'el curso' : 'el producto'} ${currentTopicCard.fields.name}, identificado por el nombre escrito, la conversación o el anuncio. Responde usando su ficha, sin atribuirle datos de otro artículo.\n${currentTopicCard.body}`
    : ''
  if (contextTopicBlock) {
    retrieval = { ...retrieval, contextBlock: `${retrieval.contextBlock}\n\n${contextTopicBlock}` }
  }
  if (courseFollowUp?.kind === 'selected') {
    const card = courseFollowUp.card
    retrieval = {
      ...retrieval,
      contextBlock: `${retrieval.contextBlock}\n\n${courseFollowUpBlock}`,
      matchedBlocks: retrieval.matchedBlocks.includes(card) ? retrieval.matchedBlocks : [...retrieval.matchedBlocks, card],
      documents: retrieval.documents.some((document) => document.id === card.document.id)
        ? retrieval.documents
        : [...retrieval.documents, card.document],
    }
  }
  if (productVariants.length) {
    retrieval = {
      ...retrieval,
      matchedBlocks: productVariants,
      documents: Array.from(new Map(productVariants.map((card) => [card.document.id, card.document])).values()),
    }
  }
  if (syllabus) {
    retrieval = { ...retrieval, matchedBlocks: [syllabus.block], documents: [syllabus.block.document] }
  }
  if (recordingFaqAnswer && recordingFaq) {
    retrieval = recordingFaqOnly
      ? { ...retrieval, matchedBlocks: [recordingFaq], documents: [recordingFaq.document] }
      : {
          ...retrieval,
          contextBlock: `${retrieval.contextBlock}\n\n[FAQ SOBRE GRABACIONES]\nResponde también la duda sobre grabaciones usando esta ficha, sin inventar condiciones:\n${recordingFaq.body}`,
          matchedBlocks: [...new Set([...retrieval.matchedBlocks, recordingFaq])],
          documents: [...new Map([...retrieval.documents, recordingFaq.document].map((document) => [document.id, document])).values()],
        }
  }
  const { documents, contextBlock, matchedBlocks, hasCourses, hasTreatments, paymentText, timeZone, businessFacts, askedDatesBlock, unavailableModalitiesBlock, courseAvailabilityBlock, priorityCourseBlock, explicitUnavailableReply, unavailableCourseModalities, askedScheduleBlock, askedSchedule, alternativeCourseOffer, alternativeCourseBlock, alternativeDate } = retrieval

  const generalDocText = (documents || []).map((d: any) => {
    const s = (d?.section || '').toLowerCase()
    if (s === 'general' || s === 'infogeneral' || s === 'info_general' || /general|empresa|nosotros|contacto|ubicaci[oó]n/.test(d?.title || '')) return `${d.title || ''}\n${d.body || ''}`
    return ''
  }).filter(Boolean).join('\n')
  // Extraemos marca (whatsapp / empresa) solo por si el provider falla; NO inyectamos nada en la respuesta normal.
  void extractTenantBrandTokens(input.prompt || '', generalDocText)

  // ===== LOGS TEMPORALES PARA DEBUG ===== (quitar cuando todo funcione)
  try {
    // eslint-disable-next-line no-console
    console.error('[generateDbAgentAnswer] DEBUG:', {
      tenantId: input.tenantId,
      retrievalQuery,
      inputMessage: (input.message || '').slice(0, 200),
      model,
      fallbackModel,
      baseUrl,
      documentsCount: documents?.length || 0,
      matchedBlocksCount: matchedBlocks?.length || 0,
      contextBlockChars: (contextBlock || '').length,
      promptTenantChars: (input.prompt || '').length,
      promptTenantPreview: (input.prompt || '').slice(0, 500),
      contextBlockPreview: (contextBlock || '').slice(0, 1200),
    })
  } catch (_e) { /* no-op */ }

  // Agenda / Citas: only when the customer talks about booking. On, the bot books
  // in the free slots; off (not paid, expired or paused), it sends to an advisor.
  const appointmentTalk = isAppointmentConversation(input.message, input.history || [])
  const agenda: BotAgenda = appointmentTalk ? await getBotAgenda(input.tenantId) : { active: false }
  const agendaBlock = !appointmentTalk ? '' : agenda.active ? buildAgendaActiveBlock(agenda) : buildAgendaOffBlock(whatsapp)
  const agendaOffReply = appointmentTalk && !agenda.active && whatsapp && !bankingQuestion && !salubelPaymentRequested &&
    isPureBookingRequest(input.message)
    ? buildAgendaOffReply(whatsapp)
    : null

  const trimmedHistory = input.history.slice(-12)
  const paymentFlowGuard = buildPaymentFlowGuard(input.message, input.history || [])
  const beginnerRule = beginnerReply ? `\n\n[REGLA DE ACCESO A CURSOS]\n${beginnerReply} Esta regla se refiere a tomar el curso, no a la autorización para aplicar tratamientos. Responde también las demás preguntas del cliente usando los documentos.` : ''
  const promptContextBlock = agendaBlock ? `${contextBlock}\n\n${agendaBlock}` : contextBlock
  const systemPrompt = buildSystemPrompt(input.prompt, promptContextBlock, input.referralContext || '', hasTreatments, timeZone) + paymentFlowGuard + beginnerRule
  const messages = [
    { role: 'system' as const, content: systemPrompt },
    ...trimmedHistory.map((m) => ({ role: (m.role === 'user' ? 'user' : 'assistant') as 'user' | 'assistant', content: String(m.content || '') })),
    { role: 'user' as const, content: input.message },
  ]

  const enrollmentReply = agendaOffReply || salubelPayment || bankingQuestion || recordingFaqAnswer || beginnerOnly || productVariants.length || courseFollowUp || syllabus || syllabusClarification || unavailableModalitiesBlock || courseAvailabilityBlock
    ? null
    : buildEnrollmentModalityReply(input.message, input.history || []) ||
      buildEnrollmentInterestReply(input.message, input.history || [])
  // These two never reach the model: the list comes from the dated schedule and the
  // bare "más información" only asks what the customer is looking for
  const followUpClarification = scheduleContext?.kind === 'clarify'
    ? `¿Te refieres a ${scheduleContext.cards.map((card) => card.fields.name.replace(/[.\s]+$/, '')).join(' o ')}?`
    : contextTopic?.kind === 'clarify' && scheduleContext?.kind !== 'selected'
    ? `¿Te refieres a ${contextTopic.cards.map((card) => card.fields.name.replace(/[.\s]+$/, '')).join(' o ')}?`
    : courseFollowUp?.kind === 'clarify'
    ? courseFollowUp.names.length > 1
      ? `¿Te refieres al curso ${courseFollowUp.names.join(' o ')}?`
      : '¿De qué curso te gustaría conocer los temas o la descripción?'
    : null
  const scheduleOnlyReply = askedSchedule && asksCourseSchedule && !isPaymentConversation(input.message, []) &&
    !/\b(?:fecha|fechas|cu[aá]ndo|enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|dic(?:iembre|ienbre)?|precio|costo|cuesta|cu[aá]nto|incluye|beneficios?|informaci[oó]n|detalles|requisitos?|contenido|temario|duraci[oó]n|dura|ubicaci[oó]n|direcci[oó]n|d[oó]nde)\b/i.test(input.message) && !/\b\d{1,2}\s*[/.-]\s*\d{1,2}\b/.test(input.message)
    ? [
        explicitUnavailableReply || (/Empieza indicando que el curso no tiene fechas disponibles/.test(courseAvailabilityBlock)
          ? `Por el momento no hay fechas disponibles para ${askedSchedule.card.fields.name}.`
          : ''),
        `El horario del curso ${askedSchedule.card.fields.name.replace(/[.\s]+$/, '')} es ${askedSchedule.schedule}`,
      ].filter(Boolean).join('\n\n')
    : null
  const fixedReply = agendaOffReply
    ? agendaOffReply
    : salubelPayment
    ? salubelPayment
    : bankingQuestion
    ? [combinedPriceReply, recordingFaqAnswer, beginnerReply, bankingReply(bankingSource, input.tenantId, whatsapp, coursePayment)].filter(Boolean).join('\n\n')
    : coursePricePayment
    ? coursePrice
      ? `Precio documentado del curso ${paymentCard.fields.name.replace(/[.\s]+$/, '')}: ${coursePrice}`
      : 'Un asesor puede confirmar el precio del curso.'
    : beginnerOnly
    ? beginnerReply
    : recordingFaqOnly && recordingFaqAnswer
    ? recordingFaqAnswer
    : syllabusClarification
    ? syllabusClarification
    : syllabus
    ? `Temario ${syllabus.name}:\n\n${syllabus.topics}`
    : productVariants.length
    ? buildProductVariantsReply(productVariants)
    : enrollmentReply
    ? null
    : followUpClarification || scheduleOnlyReply || (detectAskedCourseModality(input.message) && !/\b(?:horarios?|precio|costo|cu[aá]nto|incluye|beneficios?|informaci[oó]n|detalles|requisitos?|contenido|temario)\b/i.test(input.message) ? explicitUnavailableReply : null) || (previousTopicQuestion ? null : buildBareMoreInfoReply(input.message, input.prompt || '')) ||
      buildCourseListReply(input.message, input.prompt || '', index.blocks, new Date(), timeZone)
  const completion = enrollmentReply
    ? {
        answer: enrollmentReply,
        finishReason: 'enrollment-interest-flow',
        modelUsed: 'deterministic-enrollment-flow',
      }
    : fixedReply
    ? {
        answer: fixedReply,
        finishReason: 'fixed-reply',
        modelUsed: 'deterministic-fixed-reply',
      }
    : await requestCompletion({
        apiKey,
        baseUrl,
        model,
        fallbackModel,
        maxTokens,
        messages,
      })

  // ===== LOG TEMPORAL respuesta cruda =====
  try {
    // eslint-disable-next-line no-console
    console.error('[generateDbAgentAnswer] LLM crudo:', {
      finishReason: completion.finishReason,
      modelUsed: (completion as any).modelUsed,
      rawAnswerChars: (completion.answer || '').length,
      rawAnswerPreview: (completion.answer || '').slice(0, 1400),
    })
  } catch (_e) { /* no-op */ }

  const rawAnswer = String(completion.answer || '')
  let answer = syllabus && fixedReply === rawAnswer
    ? rawAnswer.trim()
    : rawAnswer
      .replace(/SIMBOLO_DOLAR/g, '$')
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim()

  // The [AGENDAR_CITA] line becomes an appointment here (or a request for what is
  // missing, or other free hours); the customer never sees it. Before the banking
  // check: the customer's phone in that line is not an account number
  let bookingEval: { category: AutoEvalCategory; reason: string } | null = null
  if (!fixedReply && !enrollmentReply) {
    const booking = extractBookingRequest(answer)
    answer = booking.cleaned
    if (agenda.active && booking.request) {
      try {
        const outcome = await completeBooking(input.tenantId, booking.request, agenda, input.booking || { create: false, psid: input.psid })
        answer = outcome.reply
        bookingEval = {
          category: 'correct',
          reason: outcome.status === 'booked'
            ? 'Cita agendada en la agenda del negocio con un horario libre verificado y los datos que dio el cliente.'
            : outcome.status === 'missing'
              ? 'Antes de agendar se piden los datos que faltan, según las instrucciones de la agenda.'
              : 'El horario pedido ya no está libre; se ofrecen los horarios disponibles de la agenda.',
        }
      } catch (error) {
        console.error('[agenda] no se pudo agendar la cita del bot', { tenantId: input.tenantId, error: error instanceof Error ? error.message : error })
        answer = `Tuve un problema al registrar tu cita. Un asesor te la confirmará en breve${whatsapp ? ` (WhatsApp ${whatsapp})` : ''}.`
        bookingEval = { category: 'correct', reason: 'Falló el registro de la cita; se avisa al cliente que un asesor la confirmará.' }
      }
    } else if (agenda.active && (booking.found || claimsBooked(answer))) {
      // Said it is booked without a valid line: nothing was saved, so it asks to confirm
      answer = 'Antes de dejar tu cita agendada, ¿me confirmas el servicio, el día y la hora, junto con tus datos?'
      bookingEval = { category: 'correct', reason: 'El modelo dio la cita por agendada sin registrarla; se pide confirmar los datos antes de agendar.' }
    }
  }

  const bankingCheckText = agenda.active
    ? withoutCustomerNumbers(answer, [input.message, ...(input.history || []).filter((item) => item.role === 'user').map((item) => String(item.content || ''))])
    : answer
  const replacedBankingDetails = !salubelPayment && !bankingQuestion && containsBankingDetails(bankingCheckText)
  if (replacedBankingDetails) {
    answer = isPaymentOptionsRequest(input.message, input.history || [])
      ? bankingReply(bankingSource, input.tenantId, whatsapp, coursePayment)
      : `No estoy seguro de esa información. Puedes consultarla con un asesor${whatsapp ? ` por WhatsApp al ${whatsapp}` : ''}.`
  }

  const priceCard = currentTopicCard || (namedCards.length === 1 ? namedCards[0] : null)
  const contradictoryFreeCoursePrice = findContradictoryFreeCoursePrice(answer, index, priceCard)
  if (!includePayment && !fixedReply && !enrollmentReply) {
    answer = removeUnrequestedUnscheduledCourseDetails(answer, input.message, unavailableCourseModalities)
  }

  answer = formatFreeCourseAnswer(
    answer,
    matchedBlocks.some((block: IndexedBlock) => block.document.section === 'cursos' && hasFreeCoursePrice(block.fields.price)),
    matchedBlocks.some((block: IndexedBlock) => block.document.section === 'productos' || /tratamiento/i.test(block.document.title)) ||
      /\b(?:productos?|tratamientos?)\b/i.test(answer),
  )

  if (alternativeDate && alternativeCourseOffer && !fixedReply && !enrollmentReply && !replacedBankingDetails &&
    answer && !NOT_UNDERSTOOD_MARKER.test(answer) && !NO_ANSWER_MARKER.test(answer)) {
    const month = new Intl.DateTimeFormat('es-MX', { month: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(alternativeDate.year, alternativeDate.month - 1, alternativeDate.day)))
    const normalizedAnswer = normalizeText(answer)
    const hasAlternative = normalizedAnswer.includes(normalizeText(alternativeDate.courseName)) &&
      (alternativeDate.modality === 'en línea' ? /\b(?:online|en linea|virtual)\b/.test(normalizedAnswer) : /\bpresencial\b/.test(normalizedAnswer)) &&
      new RegExp(`\\b${alternativeDate.day}\\s+(?:de\\s+)?${normalizeText(month)}(?:\\s+(?:de\\s+)?${alternativeDate.year})?\\b`).test(normalizedAnswer)
    if (!hasAlternative) answer = `${answer}\n\n${alternativeCourseOffer}`
  }

  if (!answer) {
    // Respuesta vacía del modelo → fallback educado multi-tenant (sin menciones a IA/modelos)
    answer =
      'Por el momento tenemos dificultades técnicas temporales. Por favor contáctanos por WhatsApp y un asesor humano te atenderá de inmediato. ¡Gracias por tu comprensión!'
  }

  if (beginnerReply && !beginnerOnly && !salubelPayment && !bankingQuestion &&
    !NOT_UNDERSTOOD_MARKER.test(answer) && !NO_ANSWER_MARKER.test(answer) &&
    !normalizeText(answer).includes(normalizeText(beginnerReply))) {
    answer = `${answer}\n\n${beginnerReply}`
  }

  // The model's markers are never sent as text: a message it could not
  // understand gets a request to rephrase, a missing answer is always blocked.
  // Both are decided here, without the judge.
  let markerEval: { category: AutoEvalCategory; reason: string } | null = null
  let courseDescriptionFallback = false
  if (NOT_UNDERSTOOD_MARKER.test(answer)) {
    const clarification = buildClarificationReply(input.history || [], hasCourses)
    if (clarification) {
      answer = clarification
      markerEval = {
        category: 'correct',
        reason: 'El modelo no entendió el mensaje del cliente; se le pide que lo escriba de otra forma con la plantilla autorizada.',
      }
    } else {
      answer = '[NO_RESPONDER]'
      markerEval = {
        category: 'noinfo',
        reason: `El cliente ya recibió ${MAX_CLARIFICATIONS} pedidos seguidos de aclaración y el mensaje sigue sin entenderse; lo atiende una persona.`,
      }
    }
  } else if (NO_ANSWER_MARKER.test(answer)) {
    if (contextTopic?.kind === 'selected' && /\b(?:mi|mis|me)\b/.test(normalizeText(input.message)) && !generalCourseInfo && !asksCourseSchedule && !asksPrice) {
      answer = `No estoy seguro de esa información. Puedes consultarla con un asesor${whatsapp ? ` por WhatsApp al ${whatsapp}` : ''}.`
      markerEval = { category: 'correct', reason: 'Información no documentada; se ofrece consultar a un asesor.' }
    } else if (courseFollowUp?.kind === 'selected') {
      answer = buildCourseDetailsFallback(courseFollowUp.card, findBusinessProfileBlocks(index.blocks, []))
      courseDescriptionFallback = !NO_INFORMATION_PHRASE.test(answer) && !/no cuento con ese detalle/i.test(answer)
      markerEval = {
        category: 'correct',
        reason: 'Seguimiento de curso: se usa la descripción documentada o se ofrece consultar a un asesor.',
      }
    } else if (correctedNamedCard?.document.section === 'cursos' &&
      /(?:^|\n)\s*descripci[oó]n\s*:\s*[^\r\n]+/i.test(correctedNamedCard.body) &&
      !/\b(?:horarios?|precio|costo|cu[aá]nto|fecha|cu[aá]ndo|incluye|requisitos?|temario|contenido|duraci[oó]n|dura|ubicaci[oó]n|d[oó]nde)\b/i.test(input.message)) {
      answer = [
        /Empieza indicando que el curso no tiene fechas disponibles/.test(courseAvailabilityBlock)
          ? `Por el momento no hay fechas disponibles para ${correctedNamedCard.fields.name.replace(/[.\s]+$/, '')}.`
          : '',
        buildCourseDetailsFallback(correctedNamedCard, []),
      ].filter(Boolean).join('\n\n')
      courseDescriptionFallback = true
      markerEval = {
        category: 'correct',
        reason: 'Se identificó el curso con una corrección inequívoca y se usa su descripción documentada.',
      }
    } else {
      answer = '[NO_RESPONDER]'
      markerEval = {
        category: 'noinfo',
        reason: 'El modelo respondió [NO_RESPONDER]: entendió la pregunta pero la información no está en los documentos.',
      }
    }
  }

  if (bookingEval) {
    markerEval = bookingEval
  } else if (salubelPayment) {
    markerEval = { category: 'correct', reason: 'Opciones de pago según la ubicación y los datos configurados para Salubel.' }
  } else if (bankingQuestion || replacedBankingDetails) {
    markerEval = {
      category: 'correct',
      reason: bankingSource
        ? 'Datos bancarios copiados de la ficha pública del infogeneral activo.'
        : 'No hay una ficha bancaria pública utilizable; se ofrece atención de un asesor.',
    }
  } else if (fixedReply) {
    markerEval = {
      category: 'correct',
      reason: 'Respuesta fija generada por reglas desde los documentos y el prompt del negocio; no pasa por el modelo ni por el juez.',
    }
  }

  const asksScheduleOrInfo = Boolean(scheduleCard?.document.section === 'cursos')
  const clarificationAnswer = /¿(?:te refieres|de qu[eé] curso|qu[eé] curso|cu[aá]l curso)\b/i.test(answer)
  if (askedSchedule && asksScheduleOrInfo && !salubelPayment && !bankingQuestion && !enrollmentReply && !replacedBankingDetails && !clarificationAnswer &&
    (!markerEval || courseDescriptionFallback || Boolean(fixedReply)) && !NO_INFORMATION_PHRASE.test(answer) &&
    !NOT_UNDERSTOOD_MARKER.test(answer) && !NO_ANSWER_MARKER.test(answer) &&
    !normalizeText(answer).includes(normalizeText(askedSchedule.schedule))) {
    answer = answer.replace(/[,;]?\s*(?:pero|sin embargo)\s+no\s+(?:podemos|puedo|contamos|tenemos|se puede)[^.!?\n]*(?:hora|horario)[^.!?\n]*[.!?]?/gi, '').trim()
      .replace(/(?:^|(?<=[.!?\n]))\s*no\s+(?:podemos|puedo|contamos|tenemos|se puede)[^.!?\n]*(?:hora|horario)[^.!?\n]*[.!?]?/gi, '').trim()
    const scheduleSentence = `El horario del curso ${askedSchedule.card.fields.name.replace(/[.\s]+$/, '')} es ${askedSchedule.schedule}`
    answer = [answer, scheduleSentence].filter(Boolean).join('\n\n')
  }

  if (!markerEval && !agenda.active && opts.autocuratorEnabled !== false) {
    answer = applyUpcomingCourseDateCorrection(answer, retrievalQuery, matchedBlocks, new Date(), timeZone)
  }

  // ===== AUTO-CURADO · JUEZ SÍNCRONO (último filtro, antes de devolver respuesta) =====
  const matchedBlocksForJudge = matchedBlocks || []
  // A treatment list or catalog summary covers every item, more than the top
  // blocks: the judge checks the answer against the same text the bot saw
  const contextText = String(contextBlock || '')
  const matchedBlocksTextBase = /^Catalogo resumido|BLOQUE: LISTA DE TRATAMIENTOS\]/.test(contextText)
    ? `${contextText}\n\n${askedScheduleBlock}\n\n${alternativeCourseBlock}\n\n${contextTopicBlock}`
    : `${matchedBlocksToText(matchedBlocksForJudge)}\n\n${askedDatesBlock}\n\n${unavailableModalitiesBlock}\n\n${courseAvailabilityBlock}\n\n${priorityCourseBlock}\n\n${askedScheduleBlock}\n\n${alternativeCourseBlock}\n\n${courseFollowUpBlock}\n\n${contextTopicBlock}\n\n---\n\n[Datos del negocio]\n${businessFacts}`.trim()
  const matchedBlocksText = `${matchedBlocksTextBase}${beginnerRule}${agendaBlock ? `\n\n${agendaBlock}` : ''}`
  const paymentSourceIds = salubelPayment
    ? index.documents.filter((document) => document.isActive && (
        ([domesticBankingSource, foreignBankingSource].some((source) => document.id === source?.document.id && !!source && answer.includes(source.content))) ||
        (Boolean((coursePricePayment && coursePrice) || (combinedPriceReply && paymentCard)) && document.id === paymentCard?.document.id) ||
        (Boolean(recordingFaqAnswer) && document.id === recordingFaq?.document.id) ||
        (Boolean(whatsapp) && /^infogeneral(?:\.md)?$/i.test(document.title.trim())) ||
        (stripeData.documentIds.includes(document.id) && selectedStripe.some((option) => answer.includes(option.url) && document.content.includes(option.url)))
      )).map((document) => document.id)
    : []
  const matchedBlockRefs = matchedBlocksToRefs(salubelPayment
    ? index.blocks.filter((block) => paymentSourceIds.includes(block.document.id) && (block === paymentCard || block === recordingFaq || block.body.includes('buy.stripe.com') || /datos bancarios (?:publicos|extranjero)/.test(block.normalizedTitle)))
    : matchedBlocksForJudge)

  let evalCategory: AutoEvalCategory = 'correct'
  let evalReason = ''
  let evalId = ''
  if (markerEval) {
    evalCategory = markerEval.category
    evalReason = markerEval.reason
  } else {
    try {
      const judgeRes = await runAutocuratorJudge({
        apiKey,
        baseUrl,
        model,
        fallbackModel,
        maxTokens,
        tenantPrompt: input.prompt,
        userQuestion: input.message,
        conversationContext: (input.history || []).slice(-8).map((m) => `${m.role === 'user' ? 'CLIENTE' : 'ASESOR'}: ${String(m.content || '').slice(0, 700)}`).join('\n').slice(-5000),
        referralContext: input.referralContext || '',
        botAnswer: answer,
        matchedBlocksText,
        timeZone,
      })
      evalCategory = judgeRes.category
      evalReason = judgeRes.reason
    } catch (e: any) {
      const q = (input.message || '').trim()
      const qLower = q.toLowerCase()
      const a = (answer || '').trim()
      const aLower = a.toLowerCase()
      const ragCount = (matchedBlocksForJudge || []).length

      const esSoloSaludo = /^(hola|buen[oa]s?(\s*(d[ií]as|tardes|noches))?|gracias|de\s*nada|ok|vale|bye|adi[oó]s|si|s[íi]|no|claro|quiz[áa]s|muchas\s+gracias)$/.test(qLower)
      const esSoloCierre = /^(hasta luego|nos vemos|excelente\s*d[ií]a|cu[eé]ntame\s*luego|ok\s*gracias|gracias\s*,?\s*(bye|adi[oó]s)|de\s*nada\s*,?\s*(bye|adi|ok|claro))\s*[.!?]*$/i.test(qLower)

      const tieneDatoSospechoso = /(\$|precio|fecha|disponible|stock|mxn|usd|d[ií]a\s*\d+|sep[^t]|ago|oct|nov|dic|enero|febrero|marzo|abril|mayo|junio|julio)/i.test(aLower)

      const contradiceRagTeniendoDocs =
        ragCount >= 1 &&
        (/(?:no\s*(?:tengo|cuento|dispon(?:go|emos)?)|no\s+hay\s+(?:informaci[oó]n|datos|registros)|no\s*pod(?:emos|emos)\s+(?:ayudar|decir|responder|atender)|dificultades\s*t[eé]cnicas|problemas\s*t[eé]cnicos)/i.test(aLower) ||
          /cont[áa]cten?(?:os)?\s*(?:al|a\s+l[oa]s?)\s*whatsapp|whatsapp\s*(?:de|por|directo|inmediato)/i.test(aLower))

      const derivaWhatsAppSinInfo =
        !esSoloSaludo &&
        /(?:whatsapp|wa\.me|\+?\d[\d\s\-\.\(\)]{8,}\d)/i.test(aLower) &&
        !(
          /(?:direcci[oó]n|ubicaci[oó]n|curso|tratamiento|producto|servicio|precio|fecha|horario|costo|promoci[oó]n|paquete|cita|reserva|informaci[oó]n\s*(?:del|de\s+el?\s+|acerca\s*de))/i.test(aLower) ||
            /(?:dudas|m[áa]s\s+informaci[oó]n|detalles|alguna\s+otra\s+duda|quieres\s+mas\s+info|necesitas\s+(?:algo\s+)?m[aá]s)/i.test(aLower)
        )

      const esAclaracion = !tieneDatoSospechoso && !contradiceRagTeniendoDocs && !derivaWhatsAppSinInfo && a.length < 320 &&
        (a.includes('¿') || a.includes('?')) &&
        /^(con\s*gusto|claro|por\s*supuesto|c[uú]al\s*(?:es\s*el|de\s+el|es\s*tu|de\s+tu|es\s*esta|de\s*esta)?|qu[eé]\s*(?:curso|producto|servicio|fecha|precio|informaci[oó]n)|te\s*refer[ií]a\s+a\s+(?:qu[eé]|cu[aá]l)|(?:a\s+qu[eé]|sobre\s+qu[eé])\s+(?:te\s+)?refieres?)/i.test(aLower)

      const esCortesiaPura =
        !tieneDatoSospechoso &&
        !contradiceRagTeniendoDocs &&
        !derivaWhatsAppSinInfo &&
        a.length < 380 &&
        /(de nada|fue un placer|con gusto|nos\s+alegra|excelente d[ií]a|hasta luego|un gusto|placer ayudarte|gracias a (?:ti|ustedes?)|cuenta\s+con\s+nosotros)/i.test(aLower)

      const puedeAprobarPorHeuristica =
        (esSoloSaludo || esSoloCierre || esAclaracion || esCortesiaPura) &&
        !contradiceRagTeniendoDocs &&
        !derivaWhatsAppSinInfo

      if (puedeAprobarPorHeuristica) {
        evalCategory = 'correct'
        const tags = [esSoloSaludo && 'saludo', esSoloCierre && 'cierre', esAclaracion && 'aclaracion', esCortesiaPura && 'cortesia'].filter(Boolean)
        evalReason = `Juez falló pero respuesta aprobada por heurística (${tags.join('/') || 'segura'}). Error original: ${e?.message || String(e)}`.slice(0, 600)
      } else {
        evalCategory = 'judge_failed'
        const tags = [
          contradiceRagTeniendoDocs && `contradice-RAG-${ragCount}`,
          derivaWhatsAppSinInfo && 'deriva-WA-sin-info',
          tieneDatoSospechoso && 'datos-sospechosos',
        ].filter(Boolean)
        evalReason = `Bloqueado por fail-closed (judge_failed${tags.length ? ' · ' + tags.join(' · ') : ''}). Error original: ${e?.message || String(e || 'error desconocido')}`.slice(0, 600)
      }
    }
  }

  // Accounts and links are authorized when the business wrote them in its prompt
  // or in its general documents' payment blocks
  if (!bankingQuestion && !replacedBankingDetails && (!(unavailableModalitiesBlock || courseAvailabilityBlock) || evalCategory === 'correct') &&
      isAuthorizedPaymentFlowAnswer(input.message, input.history || [], answer, `${input.prompt}\n${paymentText}`)) {
    evalCategory = 'correct'
    evalReason = 'La respuesta de pago sigue el flujo de inscripción y sus enlaces y datos coinciden con el prompt autorizado.'
  }

  if (!salubelPayment && !bankingQuestion && !replacedBankingDetails && opts.autocuratorEnabled !== false && matchedBlocksForJudge.length === 0 && NO_INFORMATION_PHRASE.test(answer)) {
    evalCategory = 'noinfo'
    evalReason = 'La respuesta reconoce que no hay información respaldada por documentos.'
  }

  if (opts.autocuratorEnabled !== false && (!(unavailableModalitiesBlock || courseAvailabilityBlock) || evalCategory === 'correct') && isAuthorizedEnrollmentFlowAnswer(answer, enrollmentReply)) {
    evalCategory = 'correct'
    evalReason = 'La respuesta pertenece al flujo determinista de inscripción y coincide con la plantilla autorizada.'
  }

  if (opts.autocuratorEnabled !== false && (!(unavailableModalitiesBlock || courseAvailabilityBlock) || evalCategory === 'correct') && isAuthorizedOutOfScopeAnswer(answer, input.prompt)) {
    evalCategory = 'correct'
    evalReason = 'La respuesta coincide palabra por palabra con una frase oficial escrita en el prompt del negocio.'
  }

  if (contradictoryFreeCoursePrice && !salubelPayment && !bankingQuestion && !replacedBankingDetails) {
    evalCategory = 'error'
    evalReason = contradictoryFreeCoursePrice
    console.warn('[generateDbAgentAnswer] respuesta bloqueada:', contradictoryFreeCoursePrice)
  }

  const blocked = evalCategory !== 'correct'

  if (opts.autocuratorEnabled !== false) {
    // Guardamos la evaluación siempre (tanto si pasa como si se bloquea) para auditoría
    try {
      const savedEval = await createAutoEval(input.tenantId, {
        psid: input.psid,
        triggerMessageId: input.triggerMessageId,
        botMessageId: input.botMessageId,
        triggerMessageText: input.message,
        botAnswerText: answer,
        category: evalCategory,
        judgeReason: evalReason,
        matchedBlocks: matchedBlockRefs,
      })
      evalId = savedEval.id
    } catch (_e) {
      // Si falla el guardado, no propagamos el error al flujo principal, pero conservamos la decisión.
    }
  }

  const autoEval: AutoEvalResult = {
    id: evalId,
    category: opts.autocuratorEnabled === false && (!contradictoryFreeCoursePrice || salubelPayment || bankingQuestion || replacedBankingDetails) ? 'correct' : evalCategory,
    judgeReason: evalReason,
    blocked: opts.autocuratorEnabled === false && (!contradictoryFreeCoursePrice || salubelPayment || bankingQuestion || replacedBankingDetails) ? false : blocked,
  }

  return {
    answer,
    preserveFullAnswer: Boolean(fixedReply && (
      (syllabus && (answer === fixedReply || (beginnerReply && answer === `${fixedReply}\n\n${beginnerReply}`))) ||
      (combinedPricePayment && answer === fixedReply)
    ) || (askedSchedule && asksScheduleOrInfo && normalizeText(answer).includes(normalizeText(askedSchedule.schedule)))),
    sources: (salubelPayment ? index.documents.filter((document) => paymentSourceIds.includes(document.id)) : bankingQuestion || replacedBankingDetails
      ? [...new Map([...(bankingSource ? [bankingSource.document] : []), ...(bankingQuestion && combinedPriceReply && paymentCard ? [paymentCard.document] : []), ...(bankingQuestion && recordingFaqAnswer && recordingFaq ? [recordingFaq.document] : [])].map((document) => [document.id, document])).values()]
      : documents).map((document) => ({
      id: document.id,
      title: document.title,
      section: document.section,
      isActive: document.isActive,
    })),
    autoEval,
  }
}
