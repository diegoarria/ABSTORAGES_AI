// ── Plantillas de WhatsApp aprobadas por Meta — única fuente de verdad ───────
// Todo lo que el equipo puede pedirle a SARA/SOFIA/NOA que le mande a un
// cliente, proveedor u operador fuera de la ventana de 24h vive AQUÍ. Si un
// ContentSid no está en esta lista para ese agente, se rechaza el envío —
// tanto en el endpoint (/api/contactos/:id/plantilla) como en lo que cada
// agente tiene permitido ofrecerle al equipo. Nunca se manda texto libre
// inventado en el momento; por orden explícita del usuario (15-sep-2026).
const PLANTILLAS = {
  // TODO: nuevas plantillas de Kapso para María — el lead session las está agregando
  maria: [],
  // 'sara' — plantillas de Twilio heredadas (pre-rename SARA → MARÍA). Se dejan
  // como referencia histórica/deprecada; NO borrar (contactos viejos con
  // agente_asignado 'SARA' todavía las resuelven aquí).
  sara: [
    { sid: 'HXd4594e8561e81c02c8d8f59a635ffdf8', nombre: 'Seguimiento de lead', texto: "Hola {{1}}, soy Sara de ABSTORAGES Logistics. Sigo al pendiente de tu solicitud de flete {{2}}. Cualquier duda, aqui estoy para ayudarte.",
      campos: [{ key: '1', label: 'Nombre' }, { key: '2', label: 'Ruta (ej. Monterrey a Guadalajara)' }] },
    { sid: 'HXffc1ba05d5857ff12a3cf56aa9730adf', nombre: 'Cotización', texto: "Hola {{1}}, aqui tu cotizacion ABSTORAGES para la ruta {{2}}: {{3}}. Contactame para confirmar tu servicio.",
      campos: [{ key: '1', label: 'Nombre' }, { key: '2', label: 'Ruta' }, { key: '3', label: 'Precio (ej. $19,000 MXN)' }] },
    { sid: 'HXf43876d80588e3323741f01ec3f90f61', nombre: 'Venta cerrada', texto: "Hola {{1}}, tu servicio ABSTORAGES quedo confirmado. Folio {{2}}. En breve el equipo de operaciones te contacta con los detalles del viaje.",
      campos: [{ key: '1', label: 'Nombre' }, { key: '2', label: 'Folio' }] },
    { sid: 'HX18bea3252df319e388e9fe33bd568350', nombre: 'Estatus de folio', texto: "Hola {{1}}, este es un estatus de tu envío. Folio {{2}}: {{3}} — ABSTORAGES Logistics Solutions",
      campos: [{ key: '1', label: 'Nombre' }, { key: '2', label: 'Folio' }, { key: '3', label: 'Resumen del estatus' }] },
  ],
  sofia: [
    { sid: 'HXee19ff61023459698ee2fbff871d2eaa', nombre: 'Disponibilidad de unidad', texto: "Hola {{1}}, soy SOFIA de ABSTORAGES. Buscamos unidad {{2}} para la ruta {{3}} → {{4}}, salida {{5}}. ¿Tienes disponibilidad?",
      campos: [{ key: '1', label: 'Nombre' }, { key: '2', label: 'Tipo de unidad' }, { key: '3', label: 'Origen' }, { key: '4', label: 'Destino' }, { key: '5', label: 'Fecha de salida' }] },
    { sid: 'HX18bea3252df319e388e9fe33bd568350', nombre: 'Estatus de folio', texto: "Hola {{1}}, este es un estatus de tu envío. Folio {{2}}: {{3}} — ABSTORAGES Logistics Solutions",
      campos: [{ key: '1', label: 'Nombre' }, { key: '2', label: 'Folio' }, { key: '3', label: 'Resumen del estatus' }] },
    { sid: process.env.TWILIO_CONTENT_SID_DISPONIBILIDAD_GENERAL || 'PENDIENTE_APROBACION', nombre: 'Disponibilidad general (difusión diaria)', texto: "Hola {{1}}, buenos días. Soy SOFIA de ABSTORAGES. ¿Qué unidad tienes disponible hoy? Cuéntame la ruta y el tipo, para tenerte en cuenta en cuanto tengamos carga que te acomode.",
      campos: [{ key: '1', label: 'Nombre' }] },
    { sid: 'HX098ade5f03dfa87b2b294ba40b060a21', nombre: 'Presentación SOFIA a proveedores', texto: "¡Hola {{1}}! Soy SOFIA Novak, de ABSTORAGES Logistics Solutions. Te escribo para presentarme — a partir de ahora voy a ser quien coordine contigo las cargas y el seguimiento de cada viaje. Cualquier duda sobre disponibilidad, rutas o un servicio en curso, escríbeme directo por aquí.",
      campos: [{ key: '1', label: 'Nombre del proveedor' }] },
    // Ronda de fin de semana (sábado noche / domingo mañana / domingo noche) —
    // pedido explícito del usuario (27-nov-2026). UNA sola plantilla para
    // las 3 ventanas — el saludo ({{2}}) es la variable que cambia según el
    // horario — ver difusionFinDeSemana.js.
    { sid: process.env.KAPSO_TEMPLATE_FINDE || 'disponibilidad_finde', nombre: 'Disponibilidad fin de semana', texto: "{{2}} {{1}}, soy SOFIA de ABSTORAGES. Me gustaría saber: esta semana, ¿qué días cuentas con disponibilidad de unidades, cuántas unidades puedes ofrecerme y qué rutas serían? Así te puedo conectar con nuestros clientes.",
      campos: [{ key: '1', label: 'Nombre' }, { key: '2', label: 'Saludo (Buenas noches / Buenos días)' }] },
    // Misma plantilla de fin de semana, pero para los proveedores con un
    // planner humano asignado (Gabriel/Yamilet/Claudia/Abigail) — SOFIA se
    // presenta como su asistente, igual que ya hace en las rondas 6AM/9PM.
    // Rechazada por Meta (01-dic-2026) cuando empezaba con la variable del
    // saludo ("Variables can't be at the start or end of the template") —
    // ahora arranca con texto fijo "Hola", sin variable de saludo (mismo
    // criterio que las plantillas "con planner" de difusionAsignados.js).
    { sid: process.env.KAPSO_TEMPLATE_FINDE_PLANNER || 'disponibilidad_finde_planner', nombre: 'Disponibilidad fin de semana — con planner', texto: "Hola {{1}}, soy SOFIA, asistente de {{2}} en ABSTORAGES. Me gustaría saber: esta semana, ¿qué días cuentas con disponibilidad de unidades, cuántas unidades puedes ofrecerme y qué rutas serían? Así te puedo conectar con nuestros clientes.",
      campos: [{ key: '1', label: 'Nombre' }, { key: '2', label: 'Nombre del planner' }] },
    // FASE 3 — seguimiento de relación comercial (no ligado a un folio
    // puntual), ver supplierFollowUp.js. El motivo ({{2}}) lo arma el motor
    // de priorización según cada proveedor (ruta que cubre, capacidad libre,
    // buen historial inactivo) — así el mensaje es contextual sin salirse de
    // una plantilla aprobada por Meta.
    // Corrección (01-dic-2026, auditoría de cierre): sin fallback a un
    // nombre adivinado — mientras Meta no la apruebe y KAPSO_TEMPLATE_SEGUIMIENTO_RELACION
    // no esté seteada, el sid queda null (mismo criterio que SID_SIN_PLANNER
    // en difusionAsignadosManana.js) y supplierFollowUp.js no manda nada.
    { sid: process.env.KAPSO_TEMPLATE_SEGUIMIENTO_RELACION || null, nombre: 'Seguimiento de relación comercial', texto: "Hola {{1}}, soy SOFIA de ABSTORAGES. Te escribo para saludarte y ver cómo va tu operación — {{2}}. Cualquier disponibilidad que tengas, cuéntame para tomarte en cuenta.",
      campos: [{ key: '1', label: 'Nombre' }, { key: '2', label: 'Motivo del seguimiento (ej. "vimos que cubres Monterrey-Guadalajara")' }] },
  ],
  noa: [
    { sid: 'HXfdaff679cd6a4222201401f616bd7a05', nombre: 'Estatus de seguimiento', texto: "📦 Estatus de seguimiento. Folio {{1}}. Detalle: {{2}}. Reporte automatico de NOA, ABSTORAGES.",
      campos: [{ key: '1', label: 'Folio' }, { key: '2', label: 'Detalle' }] },
    { sid: 'HX7ab1abf9fcdf735c3bdeea00b13a4955', nombre: 'Alerta crítica', texto: "🚨 ALERTA CRITICA ABSTORAGES\nFolio: {{1}}\nMotivo: {{2}}\n\nAtiende de inmediato. NOA detecto esto en automatico.",
      campos: [{ key: '1', label: 'Folio' }, { key: '2', label: 'Motivo' }] },
    { sid: 'HX7564d868917b794d09150846c4a75ee6', nombre: 'Aviso al equipo', texto: "Aviso de {{1}}: {{2}} — ABSTORAGES Logistics Solutions",
      campos: [{ key: '1', label: 'Remitente' }, { key: '2', label: 'Mensaje' }] },
  ],
};

function listarPorAgente(agente) {
  return PLANTILLAS[(agente || '').toLowerCase()] || [];
}

function buscarPlantilla(agente, contentSid) {
  return listarPorAgente(agente).find(p => p.sid === contentSid) || null;
}

function esPlantillaValida(agente, contentSid) {
  return !!buscarPlantilla(agente, contentSid);
}

module.exports = { PLANTILLAS, listarPorAgente, buscarPlantilla, esPlantillaValida };
