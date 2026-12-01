// ── FASE 3 — Supplier Follow-up Intelligence & Autonomous Relationship Mgmt ──
// Pedido explícito del usuario (01-dic-2026): decidir a quién darle
// seguimiento comercial y por qué, sin mensajes genéricos repetitivos ni
// duplicados. Reutiliza contactos.js (última interacción, perfil operativo),
// supplierScore.js (Fase 2, valor real de la relación) y colocaciones.js —
// no duplica ninguno, solo los combina para priorizar.
//
// El envío real sigue pasando por la MISMA infraestructura de plantillas
// aprobadas (whatsappProactivo.js) — nunca una vía de mensajería paralela,
// así hereda automáticamente los candados de horario, pausa, tope diario y
// ban que ya protegen todo lo demás.
const contactos = require('./contactos');
const colocaciones = require('./colocaciones');
const supplierScore = require('./supplierScore');
const whatsappProactivo = require('./whatsappProactivo');
const agentPause = require('./agentPause');
const horario = require('./horarioContacto');
const actividadBus = require('./actividadBus');

const UMBRAL_MIN_DIAS_SIN_CONTACTO = Number(process.env.SOFIA_SEGUIMIENTO_RELACION_MIN_DIAS || 10); // no molestar a quien ya se contactó hace poco
const FRECUENCIA_MIN_DIAS = Number(process.env.SOFIA_SEGUIMIENTO_RELACION_FRECUENCIA_DIAS || 14);   // no repetir ESTE seguimiento antes de esto
const MAX_POR_TICK = Number(process.env.SOFIA_SEGUIMIENTO_RELACION_MAX_POR_TICK || 3);
const CHEQUEO_MS = Number(process.env.SOFIA_SEGUIMIENTO_RELACION_CHEQUEO_MS || 6 * 60 * 60 * 1000); // cada 6h por default
// Corrección (01-dic-2026, auditoría de cierre): SIN fallback a un nombre
// adivinado — mientras Meta no apruebe esta plantilla y la variable de
// entorno no esté seteada, SID queda null y NUNCA se intenta mandar nada
// (ver guardia explícita en enviarSeguimiento/tick). Antes el fallback era
// un nombre inventado ('seguimiento_relacion_proveedor'): habría intentado
// llamar a Kapso con un ContentSid que Meta nunca aprobó bajo ese nombre
// exacto, gastando cupo del tope diario en una llamada destinada a fallar
// (enviarPlantillaSinCandado no valida el SID contra plantillasAprobadas.js
// por sí sola — la validación es responsabilidad de quien llama).
const SID = process.env.KAPSO_TEMPLATE_SEGUIMIENTO_RELACION || null;
const PAUSA_ENTRE_ENVIOS_MS = Number(process.env.SOFIA_SEGUIMIENTO_RELACION_PAUSA_MS || 3000);

const feed = e => actividadBus.emitir({ agente: 'SOFIA', ...e });
const titulo = s => String(s || '').trim().split(/\s+/)[0].toLowerCase().replace(/^./, c => c.toUpperCase());
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

// Las 8 rutas prioritarias de ABSTORAGES (section 4 del pedido de Fase 2),
// direccionales — reutilizadas aquí tal cual para decidir prioridad de
// seguimiento, sin redefinir el concepto en otro lado.
const RUTAS_PRIORITARIAS = [
  ['Monterrey', 'Ciudad de México'], ['Ciudad de México', 'Monterrey'],
  ['Monterrey', 'Guadalajara'], ['Guadalajara', 'Monterrey'],
  ['Ciudad de México', 'Guadalajara'], ['Guadalajara', 'Ciudad de México'],
  ['Toluca', 'Monterrey'], ['Monterrey', 'Toluca'],
];
function esRutaPrioritaria(origen, destino) {
  return RUTAS_PRIORITARIAS.some(([o, d]) => norm(o) === norm(origen) && norm(d) === norm(destino));
}

function diasDesde(fechaIso) {
  if (!fechaIso) return Infinity;
  return Math.floor((Date.now() - new Date(fechaIso).getTime()) / 86400000);
}

// ── Prioridad de UN proveedor — explicable, igual criterio que el ranking
// de Fase 2 (lista de razones, nunca un número sin explicación).
async function evaluarPrioridad(c) {
  const diasSinContacto = diasDesde(c.fecha_ultimo_contacto);
  if (diasSinContacto < UMBRAL_MIN_DIAS_SIN_CONTACTO) return null; // se le habló hace poco, nada que hacer

  const diasDesdeUltimoSeguimiento = diasDesde(c.ultimo_seguimiento_relacion_en);
  if (diasDesdeUltimoSeguimiento < FRECUENCIA_MIN_DIAS) return null; // evita seguimiento duplicado

  const [base, perfil] = await Promise.all([
    supplierScore.calcularScoreBase(c.telefono).catch(() => null),
    contactos.obtenerPerfilOperativo(c.telefono, 'sofia').catch(() => null),
  ]);

  const razones = [];
  if (base && base.nivel === 'con_historial' && base.score >= 60) {
    razones.push({ peso: 3, texto: `buen historial con nosotros (score ${base.score}/100) y lleva ${diasSinContacto} días sin que platiquemos`, motivoCorto: 'hace tiempo que no platicamos y queremos seguir trabajando contigo' });
  }
  const rutaPrio = (perfil?.rutas || []).find(r => esRutaPrioritaria(r.origen, r.destino) && contactos.confianzaEfectiva(r) !== 'vencido');
  if (rutaPrio) {
    razones.push({ peso: 2, texto: `cubre la ruta prioritaria ${rutaPrio.origen} → ${rutaPrio.destino}`, motivoCorto: `vimos que cubres la ruta ${rutaPrio.origen}-${rutaPrio.destino}` });
  }
  const capacidad = perfil && (perfil.capacidad_ofrecida || perfil.capacidad_semanal_potencial);
  if (capacidad && capacidad.valor > 0 && contactos.confianzaEfectiva(capacidad) !== 'vencido') {
    razones.push({ peso: 2, texto: `declaró capacidad disponible (${capacidad.valor} unidad(es)) que no se le ha vuelto a aprovechar`, motivoCorto: 'queremos aprovechar la capacidad que nos comentaste que tienes' });
  }
  if (!razones.length) return null; // sin ninguna señal real — no se inventa un motivo para escribirle

  const pesoTotal = razones.reduce((s, r) => s + r.peso, 0);
  const prioridad = pesoTotal >= 5 ? 'alta' : pesoTotal >= 2 ? 'media' : 'baja';
  razones.sort((a, b) => b.peso - a.peso);
  return { contacto: c, prioridad, pesoTotal, diasSinContacto, razones, motivoCorto: razones[0].motivoCorto };
}

// Lista completa de proveedores ordenada por prioridad — nunca envía nada,
// solo decide y explica (section 4: "debe priorizar qué relaciones merecen
// seguimiento y por qué").
async function calcularPrioridades({ limite } = {}) {
  const lista = await contactos.listarPorAgente('sofia', { tipo: 'proveedor' });
  const evaluados = [];
  for (const c of lista) {
    if (!c.telefono) continue;
    if (/Estatus en catálogo: (Baja|Suspendido)/i.test(c.notas || '')) continue;
    try {
      const r = await evaluarPrioridad(c);
      if (r) evaluados.push(r);
    } catch (e) { console.error(`[supplierFollowUp] Error evaluando a ${c.nombre_completo}:`, e.message); }
  }
  evaluados.sort((a, b) => b.pesoTotal - a.pesoTotal);
  return limite ? evaluados.slice(0, limite) : evaluados;
}

// ── Envío — misma plantilla aprobada para todos, pero el motivo ({{2}})
// cambia según la razón de mayor peso de CADA proveedor (contextual, no un
// genérico repetido). Se marca el seguimiento ANTES de intentar el envío
// (mismo criterio anti-duplicado que avisoPlannerDisponibilidad.js): si
// Kapso falla a medias, nunca se reintenta a ciegas en el siguiente tick.
async function enviarSeguimiento(candidato) {
  // Guardia explícita (auditoría de cierre, 01-dic-2026): sin plantilla
  // aprobada, NUNCA se intenta nada — ni siquiera se marca el intento (eso
  // quemaría la ventana anti-duplicado para nada, bloqueando el seguimiento
  // real una vez que la plantilla sí quede aprobada).
  if (!SID) return { enviado: false, motivo: 'plantilla_no_aprobada' };
  const { contacto, motivoCorto } = candidato;
  // Atómico (auditoría de cierre, 01-dic-2026): si otra ejecución simultánea
  // (otro tick(), un disparo manual que coincide) ya marcó a este MISMO
  // proveedor en lo que iba de este ciclo, aquí se detiene — nunca se manda
  // el mismo seguimiento dos veces por una carrera.
  const marcado = await contactos.marcarSeguimientoRelacionSiCorresponde(contacto.id, FRECUENCIA_MIN_DIAS);
  if (!marcado) return { enviado: false, motivo: 'ya_marcado_por_ejecucion_simultanea' };
  const variables = { '1': titulo(contacto.nombre_completo), '2': motivoCorto };
  try {
    const r = await whatsappProactivo.enviarPlantillaSinCandado('sofia', contacto.telefono, SID, variables);
    const enviado = !!r && !['ya_contactado_hoy', 'rate_limited', 'paused', 'baneado'].includes(r.status);
    if (enviado) {
      whatsappProactivo.registrarEnMemoria?.('sofia', contacto.telefono, `Hola ${titulo(contacto.nombre_completo)}, soy SOFIA de ABSTORAGES. Te escribo para saludarte y ver cómo va tu operación — ${motivoCorto}. Cualquier disponibilidad que tengas, cuéntame para tomarte en cuenta.`);
      feed({ tipo: 'SEGUIMIENTO_RELACION', mensaje: `Seguimiento de relación (prioridad ${candidato.prioridad}) a ${contacto.nombre_completo}: ${candidato.razones.map(r => r.texto).join('; ')}` });
    }
    return { enviado, status: r?.status || null };
  } catch (e) {
    // Fallo de comunicación con Kapso — no se revierte la marca de "ya se
    // intentó": mejor no reintentar a ciegas (mismo criterio documentado en
    // sofiaOperacion.js para el seguimiento de disponibilidad) que arriesgar
    // un reenvío en bucle si el mensaje sí salió pero la confirmación falló.
    console.error(`[supplierFollowUp] Error de comunicación mandando seguimiento a ${contacto.nombre_completo}:`, e.message);
    return { enviado: false, error: e.message };
  }
}

async function tick() {
  if (!SID) return; // plantilla todavía no aprobada por Meta — no hay nada que mandar
  if (agentPause.estaPausado('sofia')) return;
  if (!horario.permitido(false)) return;
  let prioritarios;
  try { prioritarios = await calcularPrioridades({ limite: MAX_POR_TICK }); }
  catch (e) { console.error('[supplierFollowUp] Error calculando prioridades:', e.message); return; }
  if (!prioritarios.length) return;
  for (const candidato of prioritarios) {
    await enviarSeguimiento(candidato);
    await new Promise(r => setTimeout(r, PAUSA_ENTRE_ENVIOS_MS));
  }
}

function iniciar() {
  setInterval(() => tick().catch(e => console.error('[supplierFollowUp]', e.message)), CHEQUEO_MS);
  console.log(`[supplierFollowUp] Activo — hasta ${MAX_POR_TICK} seguimientos de relación cada ${Math.round(CHEQUEO_MS / 3600000)}h${SID ? '' : ' (SIN EFECTO todavía: KAPSO_TEMPLATE_SEGUIMIENTO_RELACION no está configurada — Meta no ha aprobado la plantilla, no se manda nada)'}`);
}

module.exports = { calcularPrioridades, evaluarPrioridad, enviarSeguimiento, tick, iniciar, esRutaPrioritaria, RUTAS_PRIORITARIAS };
