// ── FASE 2 — Supplier Score & Smart Matching ─────────────────────────────────
// Pedido explícito del usuario (01-dic-2026): calificar proveedores (0–100),
// analizar tarifas, evaluar disponibilidad y priorizar a quién contactar
// cuando llega una solicitud. Reutiliza colocaciones.js (estadísticas
// operativas reales, ya en producción), contactos.js (perfil operativo
// estructurado de Fase 1) y rutasProveedor.js (coincidencia de ruta) — no
// duplica ninguno de los tres, solo los combina.
//
// Determinístico: con los mismos datos guardados y la misma configuración de
// pesos, SIEMPRE da el mismo score y el mismo orden (ver scripts/test-supplier-score.js).
// Única dependencia del reloj real es `confianzaEfectiva()` de contactos.js
// (vencimiento de datos), que ya es así desde Fase 1.
const colocaciones = require('./colocaciones');
const contactos = require('./contactos');
const rutasProveedor = require('./rutasProveedor');
const capacityCommitmentManager = require('./capacityCommitmentManager'); // FASE 3

// ── Pesos configurables (section 1: "cada componente debe tener ponderación
// configurable") — por variable de entorno, en puntos de 0 a 100, deben
// sumar 100 entre los 5 del score BASE (sin ruta/tarifa, ver más abajo).
const PESOS_BASE = {
  cumplimiento:      Number(process.env.SUPPLIER_SCORE_PESO_CUMPLIMIENTO ?? 30),
  incidencias:       Number(process.env.SUPPLIER_SCORE_PESO_INCIDENCIAS ?? 20),
  tiempoRespuesta:   Number(process.env.SUPPLIER_SCORE_PESO_TIEMPO_RESPUESTA ?? 20),
  confirmaciones:    Number(process.env.SUPPLIER_SCORE_PESO_CONFIRMACIONES ?? 15),
  disponibilidad:    Number(process.env.SUPPLIER_SCORE_PESO_DISPONIBILIDAD ?? 15),
};
// Para el ranking POR RUTA (section 5) se vuelve a mezclar: score base +
// coincidencia de ruta + tarifa — estos 3 sí dependen del contexto de la
// solicitud, por eso están separados de PESOS_BASE.
const PESO_RUTA_EN_RANKING   = Number(process.env.SUPPLIER_SCORE_PESO_RUTA ?? 20);   // de 100, además del score base
const PESO_TARIFA_EN_RANKING = Number(process.env.SUPPLIER_SCORE_PESO_TARIFA ?? 20); // solo se aplica si SÍ hay con qué comparar

// Umbrales para "diferenciar proveedores nuevos de proveedores con historial
// insuficiente" (pedido explícito, section 1) — configurables también.
const MIN_COLOCADOS_HISTORIAL_SUFICIENTE = Number(process.env.SUPPLIER_SCORE_MIN_COLOCADOS || 3);

function clamp01(x) { return Math.max(0, Math.min(1, x)); }

// ── Nivel de confianza del historial — nunca se inventa un score "como si"
// hubiera historial cuando no lo hay; se marca explícitamente.
function nivelHistorial(st) {
  if (st.contactado === 0) return 'nuevo';
  if (st.colocado === 0) return 'historial_insuficiente'; // respondió, nunca se le colocó nada
  if (st.colocado < MIN_COLOCADOS_HISTORIAL_SUFICIENTE) return 'historial_parcial';
  return 'con_historial';
}

// ── Componente de disponibilidad (NUEVO en Fase 2 — no existía en
// colocaciones.estadisticas) — combina promesas puntuales (colocaciones.disponibilidades,
// Fase previa a Fase 1) y capacidad declarada (contactos.perfil_operativo,
// Fase 1). Nunca confunde "capacidad potencial" con "unidad confirmada": una
// promesa puntual vigente vale más que una capacidad declarada en general.
async function evaluarDisponibilidad(telefono) {
  const tel = colocaciones.tel10(telefono);
  const hoy = colocaciones.fechaMTY();
  const promesaVigente = colocaciones.disponibilidades().some(d => colocaciones.tel10(d.telefono) === tel && ['pendiente', 'recordada'].includes(d.estado) && (!d.fecha || d.fecha >= hoy));
  if (promesaVigente) return { valor: 1, explicacion: 'Tiene una promesa de disponibilidad vigente (fecha concreta, sin confirmar todavía como viaje cerrado)' };

  const libreHoy = colocaciones.flotaNegociada().some(f => colocaciones.tel10(f.telefono) === tel && (f.dias || []).includes(colocaciones.normalizarDia ? colocaciones.normalizarDia(new Intl.DateTimeFormat('es-MX', { weekday: 'long', timeZone: 'America/Monterrey' }).format(new Date())) : ''));
  if (libreHoy) return { valor: 0.85, explicacion: 'Negoció que hoy es uno de sus días con unidad libre (capacidad recurrente, no un viaje puntual confirmado)' };

  let perfil = null;
  try { perfil = await contactos.obtenerPerfilOperativo(telefono, 'sofia'); } catch { perfil = null; }
  const capacidad = perfil && (perfil.capacidad_ofrecida || perfil.capacidad_semanal_potencial);
  if (capacidad && capacidad.valor > 0 && contactos.confianzaEfectiva(capacidad) !== 'vencido') {
    // FASE 3: la capacidad declarada puede ya estar comprometida (parcial o
    // totalmente) con OTRO folio — se resta lo ya reservado/confirmado antes
    // de usarla como señal de disponibilidad, para no ofrecer dos veces la
    // misma unidad.
    let restante = capacidad.valor;
    // CORRECCIÓN (01-dic-2026, auditoría final): sin fecha explícita cae en
    // el bucket "sin-fecha" (solo para fechas de verdad irreconocibles) y
    // nunca ve compromisos con fecha real — "esta semana" es HOY, se pasa
    // explícito (ver mismo fix en routeCoverage.js).
    try { const r = await capacityCommitmentManager.capacidadRestante(telefono, colocaciones.fechaMTY()); if (r != null) restante = r; } catch (e) { console.error('[supplierScore] Error leyendo capacidad restante (Fase 3):', e.message); }
    if (restante <= 0) return { valor: 0.1, explicacion: `Declaró ${capacidad.valor} unidad(es), pero ya están comprometidas con otro(s) folio(s) esta semana` };
    return { valor: 0.5 * (restante / capacidad.valor), explicacion: `Declaró capacidad potencial (${capacidad.valor} unidad(es), ${restante} todavía sin comprometer esta semana), pero sin una fecha concreta confirmada` };
  }
  if (capacidad && contactos.confianzaEfectiva(capacidad) === 'vencido') {
    return { valor: 0.2, explicacion: 'La capacidad que había declarado ya está vencida (más de 90 días sin confirmarse) — hay que volver a preguntarle' };
  }
  return { valor: 0, explicacion: 'Sin ninguna señal de disponibilidad conocida' };
}

// Núcleo PURO de la ponderación (sin I/O) — separado a propósito para poder
// probarlo con datos sintéticos (ver scripts/test-supplier-score.js) sin
// tener que escribir viajes falsos en data/sofia-operacion.json (ese archivo
// alimenta KPIs reales — nunca se debe ensuciar con datos de prueba).
// `st` tiene la MISMA forma que colocaciones.estadisticas() regresa.
function combinarScoreBase(st, disponibilidad) {
  const nivel = nivelHistorial(st);
  // Incidencias: tasa de retraso sobre lo colocado — suavizado solo en el
  // denominador (no en el numerador: 0 retrasos reales es 0, no se infla).
  const tasaIncidencias = st.colocado > 0 ? st.retraso / (st.colocado + 2) : 0;

  const componentes = [
    { clave: 'cumplimiento', etiqueta: 'Cumplimiento de operaciones (llegó a cargar lo que se le colocó)', valor: st.cumpl, peso: PESOS_BASE.cumplimiento, explicacion: st.colocado === 0 ? 'Sin viajes colocados todavía — valor neutro (0.5), no es un dato real' : `${st.cumplido} de ${st.colocado} colocados sí llegaron a cargar` },
    { clave: 'incidencias', etiqueta: 'Ausencia de cancelaciones/retrasos', valor: clamp01(1 - tasaIncidencias), peso: PESOS_BASE.incidencias, explicacion: st.colocado === 0 ? 'Sin viajes colocados todavía — no hay con qué medir incidencias' : `${st.retraso} retraso(s) reportado(s) de ${st.colocado} viaje(s) colocado(s)` },
    { clave: 'tiempoRespuesta', etiqueta: 'Velocidad de respuesta', valor: st.rapidez, peso: PESOS_BASE.tiempoRespuesta, explicacion: st.medianaMin == null ? 'Sin respuestas registradas todavía — valor neutro (0.5)' : `Responde en una mediana de ${st.medianaMin} minutos` },
    { clave: 'confirmaciones', etiqueta: 'Tasa de confirmación tras responder', valor: st.tasaAcepta, peso: PESOS_BASE.confirmaciones, explicacion: st.respondio === 0 ? 'Nunca ha respondido todavía — valor neutro' : `Aceptó ${st.acepto} de ${st.respondio} veces que respondió` },
    { clave: 'disponibilidad', etiqueta: 'Disponibilidad conocida ahorita', valor: disponibilidad.valor, peso: PESOS_BASE.disponibilidad, explicacion: disponibilidad.explicacion },
  ];
  const sumaPesos = componentes.reduce((s, c) => s + c.peso, 0) || 1;
  const score = Math.round(componentes.reduce((s, c) => s + c.valor * c.peso, 0) / sumaPesos * 100);
  return { score, nivel, componentes, estadisticas: st };
}

// ── Score BASE (0–100) — section 1, independiente de una ruta/solicitud en
// concreto. Reusa colocaciones.estadisticas() tal cual (no se recalculan
// cumplimiento/incidencias/tiempo/confirmaciones desde cero).
async function calcularScoreBase(telefono) {
  const st = colocaciones.estadisticas(telefono);
  const disponibilidad = await evaluarDisponibilidad(telefono);
  return combinarScoreBase(st, disponibilidad);
}

// ── Coincidencia de ruta (section 2) — exacta/direccional primero (datos de
// Fase 1, contactos.perfil_operativo.rutas), legado bidireccional como
// respaldo (rutasProveedor.js, el filtro que YA decide a quién se contacta
// en server-lite.js — esto nunca lo reemplaza, solo lo usa para explicar).
async function evaluarRuta(telefono, rutasTextoLegado, origen, destino) {
  let perfil = null;
  try { perfil = await contactos.obtenerPerfilOperativo(telefono, 'sofia'); } catch { perfil = null; }
  const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
  const exacta = (perfil?.rutas || []).find(r => norm(r.origen) === norm(origen) && norm(r.destino) === norm(destino));
  if (exacta) {
    const vencida = contactos.confianzaEfectiva(exacta) === 'vencido';
    return { valor: vencida ? 0.6 : 1, tipo: 'exacta_direccional', explicacion: `Confirmó manejar exactamente ${origen} → ${destino}${exacta.frecuencia ? ` (${exacta.frecuencia})` : ''}${vencida ? ' — dato con más de 90 días, conviene reconfirmar' : ''}` };
  }
  const inversa = (perfil?.rutas || []).find(r => norm(r.origen) === norm(destino) && norm(r.destino) === norm(origen));
  if (inversa) {
    return { valor: 0.4, tipo: 'solo_direccion_inversa', explicacion: `Solo confirmó el sentido contrario (${destino} → ${origen}) — no asumir que también hace ${origen} → ${destino}` };
  }
  if (rutasTextoLegado && rutasProveedor.cubreRuta(rutasTextoLegado, origen, destino).ok) {
    return { valor: 0.7, tipo: 'legado_bidireccional', explicacion: `Cubre la zona por su lista de rutas general, pero sin confirmar el sentido exacto (${origen} → ${destino})` };
  }
  return { valor: 0.5, tipo: 'sin_dato', explicacion: 'Sin información de ruta direccional confirmada — pasó el filtro inicial por otro motivo' };
}

// ── Tarifa / competitividad de precio (section 3) — SOLO se evalúa con
// referencia real, nunca se inventa. Dos fuentes, en orden de confianza:
//  1. Precio de un viaje YA COLOCADO con este proveedor en esta ruta exacta
//     (colocaciones.js — un trato real cerrado, no una cotización).
//  2. Tarifa histórica que el proveedor declaró (contactos.perfil_operativo,
//     Fase 1) para esa ruta exacta.
// Se compara contra la mediana de esas mismas fuentes entre TODOS los
// candidatos de este ranking (pasados en `referencias`), nunca contra un
// número fijo inventado.
function tarifaDeColocacionesCerradas(telefono, origen, destino) {
  const tel = colocaciones.tel10(telefono);
  const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
  const precios = colocaciones.todas()
    .filter(c => c.ganador && colocaciones.tel10(c.ganador.tel) === tel && c.ganador.precio && norm(c.origen) === norm(origen) && norm(c.destino) === norm(destino))
    .map(c => c.ganador.precio);
  return precios.length ? precios[precios.length - 1] : null; // el más reciente
}

async function tarifaDeclaradaProveedor(telefono, origen, destino) {
  let perfil = null;
  try { perfil = await contactos.obtenerPerfilOperativo(telefono, 'sofia'); } catch { perfil = null; }
  const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
  const t = (perfil?.tarifas || []).find(r => norm(r.origen) === norm(origen) && norm(r.destino) === norm(destino));
  if (!t || t.tarifa == null) return null;
  return { valor: t.tarifa, vencida: contactos.confianzaEfectiva(t) === 'vencido' };
}

// ── Ranking explicable por ruta/solicitud (section 5 — Smart Matching Engine) ─
// `candidatos` = lista de { id, nombre, telefono, rutas (texto legado) } —
// el MISMO formato que ya arma server-lite.js al filtrar por rutasProveedor.js
// (ver buscarUnidadParaOrden). No decide a quién contactar ni cuántos —
// eso lo sigue haciendo sofiaOperacion.js igual que hoy (ola, horario,
// candado): esto SOLO decide el ORDEN y explica por qué.
async function generarRanking({ origen, destino, tipoUnidad, folio } = {}, candidatos) {
  // 1. Score base + ruta de cada candidato
  const previos = [];
  for (const c of candidatos) {
    const [base, ruta] = await Promise.all([
      calcularScoreBase(c.telefono),
      evaluarRuta(c.telefono, c.rutas, origen, destino),
    ]);
    const tarifaCerrada = tarifaDeColocacionesCerradas(c.telefono, origen, destino);
    const tarifaDeclarada = tarifaCerrada == null ? await tarifaDeclaradaProveedor(c.telefono, origen, destino) : null;
    const tarifaValor = tarifaCerrada ?? (tarifaDeclarada && !tarifaDeclarada.vencida ? tarifaDeclarada.valor : null);
    previos.push({ ...c, base, ruta, tarifaValor, tarifaFuente: tarifaCerrada != null ? 'viaje_cerrado_real' : (tarifaValor != null ? 'declarada_por_proveedor' : null) });
  }

  // 2. Referencia de precio = mediana de las tarifas CONOCIDAS entre los
  //    candidatos de ESTA solicitud — nunca un número inventado, y si nadie
  //    tiene tarifa conocida, el componente simplemente no se aplica.
  const tarifasConocidas = previos.map(p => p.tarifaValor).filter(v => v != null).sort((a, b) => a - b);
  const mediana = tarifasConocidas.length ? tarifasConocidas[Math.floor(tarifasConocidas.length / 2)] : null;

  // 3. Score final por candidato
  const resultado = previos.map(p => {
    const explicacion = [...p.base.componentes.filter(c => c.peso > 0).map(c => c.explicacion), p.ruta.explicacion];
    let pesoTotal = 100 + PESO_RUTA_EN_RANKING;
    let puntos = p.base.score + p.ruta.valor * 100 * (PESO_RUTA_EN_RANKING / 100);
    let tarifaComponente = null;
    // CORRECCIÓN (01-dic-2026, auditoría de seguridad operativa): mediana=0
    // es real (un proveedor puede declarar/cerrar una tarifa de $0 — dato
    // erróneo o un caso legítimo) y producía división entre cero →
    // `relativo` daba NaN/Infinity, y ESE NaN se sumaba a `puntos`,
    // corrompiendo el score final de TODOS los candidatos del ranking (se
    // reprodujo con un caso real: 2 de 3 candidatos quedaban con
    // score:NaN). Una mediana de $0 no es una referencia de precio útil —
    // se trata igual que "sin tarifa conocida", nunca se inventa ni se
    // intenta forzar un número.
    if (mediana != null && mediana > 0 && p.tarifaValor != null) {
      // Más barato que la mediana = mejor (1.0); más caro = peor, acotado a [0,1].
      const relativo = clamp01(1 - (p.tarifaValor - mediana) / mediana);
      tarifaComponente = { valor: relativo, tarifa: p.tarifaValor, mediana, fuente: p.tarifaFuente };
      pesoTotal += PESO_TARIFA_EN_RANKING;
      puntos += relativo * 100 * (PESO_TARIFA_EN_RANKING / 100);
      explicacion.push(`Tarifa ${p.tarifaFuente === 'viaje_cerrado_real' ? 'de un viaje real ya cerrado' : 'que declaró'} ($${p.tarifaValor.toLocaleString('es-MX')}) vs. mediana de este grupo ($${mediana.toLocaleString('es-MX')})`);
    } else {
      explicacion.push('Sin tarifa de referencia comparable en este grupo — no se penaliza ni se premia por precio');
    }
    const scoreFinal = Math.round(puntos / pesoTotal * 100);
    return {
      id: p.id, nombre: p.nombre, telefono: p.telefono,
      score: scoreFinal, nivelHistorial: p.base.nivel, tipoMatchRuta: p.ruta.tipo,
      tarifa: tarifaComponente, explicacion,
    };
  });

  // 4. Orden determinista: por score desc; empate → quien tenga coincidencia
  //    de ruta más exacta; empate → por nombre (estable, nunca al azar).
  const RANGO_RUTA = { exacta_direccional: 3, legado_bidireccional: 2, solo_direccion_inversa: 1, sin_dato: 0 };
  resultado.sort((a, b) => b.score - a.score || RANGO_RUTA[b.tipoMatchRuta] - RANGO_RUTA[a.tipoMatchRuta] || String(a.nombre).localeCompare(String(b.nombre)));
  return resultado;
}

module.exports = { calcularScoreBase, combinarScoreBase, evaluarRuta, evaluarDisponibilidad, generarRanking, nivelHistorial, PESOS_BASE, PESO_RUTA_EN_RANKING, PESO_TARIFA_EN_RANKING };
