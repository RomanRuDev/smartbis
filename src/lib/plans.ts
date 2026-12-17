// The plans shown for sale, in the landing page and in the upgrade window of the
// profile. planId is the row of the Supabase table plans that is charged: the
// amount comes from there, these texts only describe it.
export type PricingPlan = {
  planId: string
  name: string
  tagline: string
  price: string
  currency: string
  period: string
  trial: string
  features: string[]
}

// Para agregar paquetes (3 o 4 cards) basta con sumar elementos aquí
export const PRICING_PLANS: PricingPlan[] = [
  {
    planId: 'base_449',
    name: 'Paquete Básico',
    tagline: 'Todo lo esencial para atender y vender en automático.',
    price: '$449.00',
    currency: 'MXN',
    period: 'mes',
    // Los mismos días y conversaciones del plan "trial" en Supabase
    trial: 'Prueba gratis de 30 días con hasta 200 conversaciones, sin pagar nada.',
    features: [
      'Incluye 200 chats a clientes por mes (contrata más si lo necesitas)',
      'Bot con IA para ventas y atención al cliente (Se conecta a tu Messenger, Instagram y WhatsApp)',
    ],
  },
    {
    planId: 'base_799',
    name: 'Paquete Intermedio',
    tagline: 'Más capacidad para atender y vender en automático.',
    price: '$849.00',
    currency: 'MXN',
    period: 'mes',
    // Los mismos días y conversaciones del plan "trial" en Supabase
    trial: 'Prueba gratis de 30 días con hasta 200 conversaciones, sin pagar nada.',
    features: [
      'Incluye 1000 chats a clientes por mes (contrata más si lo necesitas)',
      'Punto de venta (POS) con módulo de inventario',
      'Bot con IA para ventas y atención al cliente (Se conecta a tu Messenger, Instagram y WhatsApp)',
      'Módulo de agenda para gestionar citas a tus clientes',
    ],
  },
]

// Paquetes de conversaciones extra, para quien ya tiene un paquete activo. Igual
// que arriba, el precio que se cobra sale de la fila de plans (kind 'extra')
export const EXTRA_CONVERSATION_PACKS: PricingPlan[] = [
  {
    planId: 'extra_1000',
    name: '1000 conversaciones extra',
    tagline: 'Para cuando tu bot atiende a muchos clientes nuevos en el mes.',
    price: '$350.00',
    currency: 'MXN',
    period: 'pago único',
    trial: '',
    features: [
      'Agrega 1000 conversaciones a tu bot',
      'No vencen: las que no uses pasan al siguiente mes',
      'Se usan cuando se agotan las de tu paquete, mientras esté activo',
    ],
  },
  {
    planId: 'extra_200',
    name: '500 conversaciones extra',
    tagline: 'Un impulso para terminar el mes sin que tu bot deje de responder.',
    price: '$200.00',
    currency: 'MXN',
    period: 'pago único',
    trial: '',
    features: [
      'Agrega 500 conversaciones a tu bot',
      'No vencen: las que no uses pasan al siguiente mes',
      'Se usan cuando se agotan las de tu paquete, mientras esté activo',
    ],
  },
]

// Agenda de citas: se paga cada mes aparte del paquete y no incluye
// conversaciones. Igual que arriba, el precio sale de la fila de plans (kind 'addon')
export const APPOINTMENTS_PACK: PricingPlan = {
  planId: 'citas_1000',
  name: 'Agenda de citas',
  tagline: 'Tu bot agenda citas a tus clientes en los horarios que tú elijas.',
  price: '$200.00',
  currency: 'MXN',
  period: '30 días',
  trial: '',
  features: [
    'Activa o pausa la agenda cuando quieras durante 30 días',
    'Calendario con las citas de tus clientes y sus datos',
    'Se suma a tu paquete actual; no incluye conversaciones',
  ],
}
