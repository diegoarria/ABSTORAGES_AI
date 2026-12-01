// ── FASE 4 — Supplier Availability Prediction (prioridad 7) ──────────────────
// Pedido explícito del usuario (01-dic-2026): patrones de disponibilidad
// histórica — SIEMPRE marcado como "predicción", nunca como disponibilidad
// declarada (contactos.js, Fase 1) ni confirmación real (capacityCommitmentManager.js,
// Fase 3). Reutiliza colocaciones.js (historial real de respuestas) — no
// duplica ningún motor existente.
const colocaciones = require('./colocaciones');

const MIN_MUESTRAS = Number(process.env.SOFIA_PREDICCION_MIN_MUESTRAS || 5);
const DIAS_SEMANA = ['domingo', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado'];

function diaSemanaMTY(fecha) {
  const txt = new Intl.DateTimeFormat('es-MX', { weekday: 'long', timeZone: 'America/Monterrey' }).format(fecha);
  return String(txt).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
}

// Predicción basada en cuándo ACEPTÓ de verdad (p.estado==='acepto'), no
// solo cuándo respondió — "disponibilidad" real, no solo que contestó algo.
function predecirDisponibilidad(telefono) {
  const k = colocaciones.tel10(telefono);
  const aceptos = [];
  for (const c of colocaciones.todas()) {
    const p = c.proveedores[k];
    if (p && p.estado === 'acepto' && p.respondioEn) aceptos.push(new Date(p.respondioEn));
  }
  if (aceptos.length < MIN_MUESTRAS) {
    return { tipo: 'prediccion', suficienteHistorial: false, muestras: aceptos.length, diasHabituales: null };
  }
  const porDia = {};
  for (const d of aceptos) { const dia = diaSemanaMTY(d); porDia[dia] = (porDia[dia] || 0) + 1; }
  const diasHabituales = Object.entries(porDia).sort((a, b) => b[1] - a[1]).map(([dia, n]) => ({ dia, veces: n }));
  return { tipo: 'prediccion', suficienteHistorial: true, muestras: aceptos.length, diasHabituales };
}

module.exports = { predecirDisponibilidad, DIAS_SEMANA };
