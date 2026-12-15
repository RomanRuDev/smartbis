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
