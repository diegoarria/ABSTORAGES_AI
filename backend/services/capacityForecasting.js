// ── FASE 4 — Capacity Forecasting (prioridad 6) ──────────────────────────────
// Pedido explícito del usuario (01-dic-2026): estimar unidades necesarias por
// ruta/semana usando historial REAL — nunca confundir demanda estimada con
// solicitudes confirmadas. Reutiliza colocaciones.js (demanda histórica) y
// routeCoverage.js (capacidad real restante, Fase 4 prioridad 1) — no
// recalcula capacidad desde cero.
const colocaciones = require('./colocaciones');
const routeCoverage = require('./routeCoverage');

const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
const MIN_SEMANAS_HISTORIAL = Number(process.env.SOFIA_FORECAST_MIN_SEMANAS || 2);
const SEMANAS_A_REVISAR = Number(process.env.SOFIA_FORECAST_SEMANAS_VENTANA || 8);

function semanaISOdeFecha(d) {
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - dayNum + 3);
  const year = date.getUTCFullYear();
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const week = 1 + Math.round(((date - jan4) / 86400000 - 3 + ((jan4.getUTCDay() + 6) % 7)) / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

// Demanda histórica = folios creados para esta ruta, agrupados por semana
// ISO en la que se crearon (1 folio ≈ 1 unidad solicitada — es la unidad
// mínima que registra colocaciones.js hoy; una solicitud multi-unidad de
// Fase 4 se contaría como varios folios o varias filas de compromisos_capacidad,
// no como un solo folio con cantidad — ver limitación en el informe).
function demandaHistoricaPorSemana(origen, destino) {
  const limite = Date.now() - SEMANAS_A_REVISAR * 7 * 86400000;
  const historial = colocaciones.todas().filter(c => norm(c.origen) === norm(origen) && norm(c.destino) === norm(destino) && new Date(c.creada).getTime() >= limite);
  const porSemana = {};
  for (const c of historial) porSemana[semanaISOdeFecha(new Date(c.creada))] = (porSemana[semanaISOdeFecha(new Date(c.creada))] || 0) + 1;
  return porSemana;
}

// Pedido explícito del usuario (Fase 4.5, punto 5): mantener SIEMPRE visible
// —no solo en un comentario de código— que esto cuenta folios, no
// cantidades reales de unidades por folio (el modelo de datos de hoy no
// registra "cuántas unidades traía" cada folio histórico). Va en cada
// resultado para que cualquier consumidor (chat, panel, lo que sea) lo vea.
const ADVERTENCIA_UNIDAD_POR_FOLIO = 'La demanda histórica cuenta FOLIOS, no unidades reales por folio — una solicitud multi-unidad pasada se habría registrado como un folio por unidad asignada, o quedaría subestimada si no. No confundir este número con unidades confirmadas.';

async function pronosticar(origen, destino) {
  const porSemana = demandaHistoricaPorSemana(origen, destino);
  const semanas = Object.keys(porSemana);
  if (semanas.length < MIN_SEMANAS_HISTORIAL) {
    return { origen, destino, suficienteHistorial: false, semanasConDatos: semanas.length, promedioSemanal: null, recomendacion: null, advertencia: ADVERTENCIA_UNIDAD_POR_FOLIO };
  }
  const totalFolios = Object.values(porSemana).reduce((s, n) => s + n, 0);
  const promedioSemanal = +(totalFolios / semanas.length).toFixed(1);
  const cobertura = await routeCoverage.analizarCobertura(origen, destino);
  const deficit = Math.max(0, +(promedioSemanal - cobertura.capacidadRestanteTotal).toFixed(1));
  return {
    origen, destino, suficienteHistorial: true, semanasConDatos: semanas.length,
    promedioSemanal, capacidadRestanteActual: cobertura.capacidadRestanteTotal,
    deficit, advertencia: ADVERTENCIA_UNIDAD_POR_FOLIO,
    // "estimada", nunca "confirmada" — el campo lo deja explícito en el nombre.
    recomendacion: deficit > 0 ? `Demanda ESTIMADA (no confirmada) de ~${promedioSemanal} folio(s)/semana en ${origen} → ${destino}, pero la capacidad real restante conocida es de ${cobertura.capacidadRestanteTotal} unidad(es). Déficit estimado: ~${deficit}/semana — conviene desarrollar esa capacidad adicional comercialmente.` : null,
  };
}

module.exports = { demandaHistoricaPorSemana, pronosticar };
