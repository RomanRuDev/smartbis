// Services a business can book appointments for (Agenda / Citas). The owner
// picks only from this list, so the bot later knows what each appointment is.
// Used by the server (validation) and by the agenda page (autocomplete): keep
// it free of imports. The general ones ('Tratamiento estético', 'Tratamiento facial',
// 'Tratamiento de verrugas') cover every treatment of that kind in the documents.

export const APPOINTMENT_SERVICE_GROUPS: ReadonlyArray<{ group: string; services: readonly string[] }> = [
  {
    group: 'Cabello y barbería',
    services: [
      'Corte de cabello',
      'Corte de barba',
      'Tinte de cabello',
      'Mechas o rayitos',
      'Tratamiento de cabello',
      'Alaciado o keratina',
      'Peinado para evento',
    ],
  },
  {
    group: 'Uñas, cejas y maquillaje',
    services: [
      'Manicure',
      'Pedicure',
      'Uñas acrílicas o de gel',
      'Extensiones de pestañas',
      'Diseño de cejas',
      'Maquillaje',
    ],
  },
  {
    group: 'Estética y medicina estética',
    services: [
      'Tratamiento estético',
      'Tratamiento facial',
      'Tratamiento de verrugas',
      'Limpieza facial',
      'Aplicación de bótox',
      'Rellenos con ácido hialurónico',
      'Peeling químico',
      'Eliminación de verrugas o lunares',
      'Depilación con cera',
      'Depilación láser',
      'Tratamiento reductivo',
    ],
  },
  {
    group: 'Masajes y bienestar',
    services: [
      'Masaje relajante',
      'Masaje terapéutico',
      'Fisioterapia',
      'Entrenamiento personal',
      'Consulta de nutrición',
    ],
  },
  {
    group: 'Salud',
    services: [
      'Consulta médica general',
      'Consulta dental',
      'Limpieza dental',
      'Consulta dermatológica',
      'Consulta psicológica',
      'Examen de la vista',
      'Estudios de laboratorio',
    ],
  },
  {
    group: 'Mascotas',
    services: [
      'Consulta veterinaria',
      'Vacunación de mascotas',
      'Baño y estética canina',
    ],
  },
  {
    group: 'Bienes raíces',
    services: [
      'Mostrar una casa o departamento',
      'Visita a terreno',
      'Asesoría inmobiliaria',
    ],
  },
  {
    group: 'Asesorías y consultas',
    services: [
      'Cita de asesoramiento',
      'Asesoría legal',
      'Asesoría contable o fiscal',
      'Asesoría de seguros o créditos',
      'Consultoría de negocio',
    ],
  },
  {
    group: 'Otros servicios',
    services: [
      'Clase o tutoría',
      'Clase muestra',
      'Sesión de fotos',
      'Tatuaje o perforación',
      'Visita técnica o cotización',
      'Servicio automotriz',
    ],
  },
]

export const APPOINTMENT_SERVICES: readonly string[] = APPOINTMENT_SERVICE_GROUPS.flatMap((group) => group.services)

// What the bot asks before booking, until the owner writes their own
export const DEFAULT_BOOKING_REQUIREMENTS = [
  'Para agendar la cita, pide al cliente:',
  '- Nombre completo',
  '- Teléfono',
  '- Correo electrónico',
  '',
  'Antes de agendar, confirma con el cliente el servicio, la fecha y el horario.',
].join('\n')

export const MAX_ADDRESS_LENGTH = 500
export const MAX_REQUIREMENTS_LENGTH = 2000
