// ── FASE 4 — Supplier Concentration Analysis (prioridad 5) ───────────────────
// Pedido explícito del usuario (01-dic-2026): dependencia excesiva de ciertos
// proveedores — % de OPERACIONES reales por proveedor (distinto de la
// concentración de CAPACIDAD declarada que ya calcula routeCoverage.js; son
// dos métricas separadas a propósito, nunca se mezclan).
const colocaciones = require('./colocaciones');

const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
const UMBRAL_RIESGO_ALTO = Number(process.env.SOFIA_CONCENTRACION_RIESGO_ALTO || 0.5);
const UMBRAL_RIESGO_MEDIO = Number(process.env.SOFIA_CONCENTRACION_RIESGO_MEDIO || 0.3);

// Sin {origen, destino}: concentración GLOBAL de toda la red. Con ellos:
// concentración de ESA ruta direccional específica.
function analizarConcentracion({ origen, destino } = {}) {
  const historial = colocaciones.todas().filter(c => c.ganador && (!origen || (norm(c.origen) === norm(origen) && norm(c.destino) === norm(destino))));
  const total = historial.length;
  if (!total) return { total: 0, filas: [], proveedorMasConcentrado: null, riesgo: null, recomendacion: null };

  const porProveedor = {};
  for (const c of historial) {
    const k = colocaciones.tel10(c.ganador.tel);
    porProveedor[k] = porProveedor[k] || { nombre: c.ganador.nombre, operaciones: 0 };
    porProveedor[k].operaciones++;
  }
  const filas = Object.values(porProveedor).map(p => ({ nombre: p.nombre, operaciones: p.operaciones, porcentaje: +(p.operaciones / total).toFixed(2) })).sort((a, b) => b.operaciones - a.operaciones);
  const top = filas[0];
  const riesgo = top.porcentaje >= UMBRAL_RIESGO_ALTO ? 'alto' : top.porcentaje >= UMBRAL_RIESGO_MEDIO ? 'medio' : 'bajo';
  const recomendacion = riesgo === 'bajo' ? null :
    `${top.nombre} concentra el ${Math.round(top.porcentaje * 100)}% de las operaciones${origen ? ` de ${origen} → ${destino}` : ' de toda la red'} — riesgo ${riesgo} si deja de trabajar con ABSTORAGES. Conviene diversificar con ${filas.length < 3 ? 'más proveedores' : 'los proveedores ya registrados que aún no se usan tanto'}.`;

  return { total, filas, proveedorMasConcentrado: top, riesgo, recomendacion };
}

module.exports = { analizarConcentracion };
