// ── Recordatorio recurrente a los 4 planners: flota propia negociada ────────
// Pedido explícito del usuario (27-nov-2026): cuando SOFIA negocia con un
// proveedor que libere una o varias de sus unidades propias ciertos días de
// la semana (ver colocaciones.registrarFlota / sofiaOperacion.procesarSenales
// señal LIBERACION_UNIDADES), además del aviso inmediato a los 4 planners en
// cuanto el proveedor confirma los días, cada vez que llega uno de esos días
// de la semana se les vuelve a avisar — para que no se les olvide que ESE
// día tienen una unidad disponible para ofrecer a sus clientes.
//
// Un aviso por proveedor por día (ultimoAvisoDia[dia] = fecha ya avisada),
// nunca más de uno aunque el chequeo corra varias veces el mismo día — mismo
// criterio que el resto de los recordatorios de SOFIA (ver sofiaOperacion.js).
const colocaciones = require('./colocaciones');
const avisoPlannerDisponibilidad = require('./avisoPlannerDisponibilidad');
const agentPause = require('./agentPause');
const actividadBus = require('./actividadBus');

const CHEQUEO_MS = 15 * 60 * 1000;
const HABILITADO = process.env.SOFIA_RECORDATORIO_FLOTA !== 'false';

const feed = e => actividadBus.emitir({ agente: 'SOFIA', ...e });

function diaMTY() {
  const txt = new Intl.DateTimeFormat('es-MX', { weekday: 'long', timeZone: 'America/Monterrey' }).format(new Date());
  return colocaciones.normalizarDia(txt);
}

async function tick() {
  if (!HABILITADO || agentPause.estaPausado('sofia')) return;
  const hoy = colocaciones.fechaMTY();
  const diaHoy = diaMTY();
  for (const f of colocaciones.flotaNegociada()) {
    if (!f.dias || !f.dias.includes(diaHoy)) continue;
    if ((f.ultimoAvisoDia || {})[diaHoy] === hoy) continue; // ya avisado hoy
    colocaciones.marcarAvisoFlotaDia(f.id, diaHoy); // se marca antes de mandar — nunca avisar dos veces si algo truena a medias
    try {
      await avisoPlannerDisponibilidad.avisarTodosLosPlanners(f, { dia: diaHoy });
      feed({ tipo: 'FLOTA_PROVEEDOR', mensaje: `Recordatorio del día: ${f.nombre || 'un proveedor'} tiene unidad(es) propias libres hoy (${diaHoy}) — se avisó a los 4 planners`, metadata: { id: f.id } });
    } catch (e) {
      console.error('[recordatorioFlotaNegociada] Error avisando a planners:', e.message);
    }
  }
}

function iniciar() {
  if (!HABILITADO) { console.log('[recordatorioFlotaNegociada] Desactivado (SOFIA_RECORDATORIO_FLOTA=false)'); return; }
  setInterval(() => tick().catch(e => console.error('[recordatorioFlotaNegociada]', e.message)), CHEQUEO_MS);
  tick().catch(() => {});
  console.log('[recordatorioFlotaNegociada] Activo — recordatorio diario a los 4 planners por cada proveedor con flota negociada');
}

module.exports = { iniciar, tick };
