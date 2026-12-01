// ── FASE 4 — Supplier Performance Evolution (prioridad 8) ────────────────────
// Pedido explícito del usuario (01-dic-2026): "reutilizar el motor
// estadístico existente, no duplicar Supplier Score". Esto NO recalcula
// nada — solo llama a colocaciones.estadisticas(tel, {desde,hasta}) dos
// veces (ventana reciente vs. anterior) y compara.
const colocaciones = require('./colocaciones');

const DIAS_VENTANA = Number(process.env.SOFIA_EVOLUCION_DIAS_VENTANA || 30);
const MIN_COLOCADOS_PARA_COMPARAR = Number(process.env.SOFIA_EVOLUCION_MIN_COLOCADOS || 2);

function evolucion(telefono) {
  const ahora = Date.now();
  const inicioReciente = new Date(ahora - DIAS_VENTANA * 86400000).toISOString();
  const inicioAnterior = new Date(ahora - 2 * DIAS_VENTANA * 86400000).toISOString();

  const reciente = colocaciones.estadisticas(telefono, { desde: inicioReciente });
  const anterior = colocaciones.estadisticas(telefono, { desde: inicioAnterior, hasta: inicioReciente });

  if (reciente.colocado < MIN_COLOCADOS_PARA_COMPARAR || anterior.colocado < MIN_COLOCADOS_PARA_COMPARAR) {
    return { suficienteHistorial: false, reciente, anterior, cambios: [] };
  }

  const cambios = [];
  const diffCumpl = reciente.cumpl - anterior.cumpl;
  if (Math.abs(diffCumpl) >= 0.1) cambios.push({ aspecto: 'cumplimiento', direccion: diffCumpl > 0 ? 'mejora' : 'deterioro', detalle: `cumplimiento pasó de ${(anterior.cumpl * 100).toFixed(0)}% a ${(reciente.cumpl * 100).toFixed(0)}%` });
  const diffRapidez = reciente.rapidez - anterior.rapidez;
  if (Math.abs(diffRapidez) >= 0.15) cambios.push({ aspecto: 'tiempo_respuesta', direccion: diffRapidez > 0 ? 'mejora' : 'deterioro', detalle: `velocidad de respuesta ${diffRapidez > 0 ? 'mejoró' : 'empeoró'} (mediana ${anterior.medianaMin ?? '—'} → ${reciente.medianaMin ?? '—'} min)` });
  if (reciente.retraso > anterior.retraso) cambios.push({ aspecto: 'retrasos', direccion: 'deterioro', detalle: `${reciente.retraso} retraso(s) recientes vs. ${anterior.retraso} antes — cancelaciones/retrasos recurrentes` });
  const diffFrecuencia = reciente.contactado - anterior.contactado;
  if (diffFrecuencia !== 0) cambios.push({ aspecto: 'frecuencia_operaciones', direccion: diffFrecuencia > 0 ? 'mejora' : 'deterioro', detalle: `${reciente.contactado} contacto(s) en los últimos ${DIAS_VENTANA} días vs. ${anterior.contactado} en los ${DIAS_VENTANA} anteriores` });

  return { suficienteHistorial: true, reciente, anterior, cambios };
}

module.exports = { evolucion };
