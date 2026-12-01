// ── FASE 4 — Route Coverage Intelligence (prioridad 1) ───────────────────────
// Pedido explícito del usuario (01-dic-2026): que SOFIA sepa dónde ABSTORAGES
// tiene fortaleza real y dónde necesita desarrollar proveedores, midiendo la
// cobertura con DOS perspectivas distintas (pedido explícito): cantidad de
// proveedores vs. unidades potencialmente disponibles — 20 proveedores
// registrados no es lo mismo que 20 proveedores que de verdad podrían
// responder hoy.
//
// Reutiliza, sin duplicar: contactos.js (perfil operativo direccional de
// Fase 1), supplierScore.evaluarRuta (clasificación de coincidencia de
// ruta de Fase 2), capacityCommitmentManager.capacidadRestante (capacidad
// real ya descontando compromisos, Fase 3) y colocaciones.js (historial
// operativo real). Nada de esto se recalcula desde cero aquí.
const contactos = require('./contactos');
const colocaciones = require('./colocaciones');
const supplierScore = require('./supplierScore');
const capacityCommitmentManager = require('./capacityCommitmentManager');
const supplierFollowUp = require('./supplierFollowUp'); // reusa RUTAS_PRIORITARIAS, no se redefine aquí

const DIAS_ACTIVO_RECIENTE = Number(process.env.SOFIA_COBERTURA_DIAS_ACTIVO || 30);
const DIAS_OPERACION_RECIENTE = Number(process.env.SOFIA_COBERTURA_DIAS_OPERACION || 60);
const CUMPLIMIENTO_MIN_EXITOSO = Number(process.env.SOFIA_COBERTURA_CUMPLIMIENTO_MIN || 0.7);

// Umbrales configurables — dos escalas independientes, una por cada
// perspectiva (nunca se mezclan en un solo número sin decir cuál es cuál).
const UMBRAL_PROVEEDORES = {
  buena: Number(process.env.SOFIA_COBERTURA_PROVEEDORES_BUENA || 4),
  media: Number(process.env.SOFIA_COBERTURA_PROVEEDORES_MEDIA || 2),
  limitada: Number(process.env.SOFIA_COBERTURA_PROVEEDORES_LIMITADA || 1),
};
const UMBRAL_CAPACIDAD = {
  buena: Number(process.env.SOFIA_COBERTURA_CAPACIDAD_BUENA || 6),
  media: Number(process.env.SOFIA_COBERTURA_CAPACIDAD_MEDIA || 3),
  limitada: Number(process.env.SOFIA_COBERTURA_CAPACIDAD_LIMITADA || 1),
};
const RANGO_CATEGORIA = { buena: 3, media: 2, limitada: 1, critica: 0 };

function clasificar(valor, umbrales) {
  if (valor >= umbrales.buena) return 'buena';
  if (valor >= umbrales.media) return 'media';
  if (valor >= umbrales.limitada) return 'limitada';
  return 'critica';
}

const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
function diasDesde(fechaIso) { if (!fechaIso) return Infinity; return Math.floor((Date.now() - new Date(fechaIso).getTime()) / 86400000); }

// ── Cobertura real de UNA ruta direccional ──────────────────────────────────
// Nunca cuenta como "cubre la ruta" a quien solo la mencionó en el sentido
// CONTRARIO (ver supplierScore.evaluarRuta: 'solo_direccion_inversa' queda
// fuera) ni a quien no tiene ningún dato de ruta.
async function analizarCobertura(origen, destino) {
  const proveedores = await contactos.listarPorAgente('sofia', { tipo: 'proveedor' });
  const cubren = [];
  for (const c of proveedores) {
    if (!c.telefono || /Estatus en catálogo: (Baja|Suspendido)/i.test(c.notas || '')) continue;
    const ev = await supplierScore.evaluarRuta(c.telefono, c.rutas, origen, destino);
    if (ev.tipo === 'exacta_direccional' || ev.tipo === 'legado_bidireccional') cubren.push({ contacto: c, evalRuta: ev });
  }

  const registrados = cubren.length;
  let activosRecientemente = 0, conCapacidadPotencial = 0, capacidadSemanalDeclarada = 0, capacidadRestanteTotal = 0;
  let conOperacionesExitosas = 0, sinOperacionesRecientes = 0;
  const restantesPorProveedor = [];

  const historialRuta = colocaciones.todas().filter(x => x.ganador && norm(x.origen) === norm(origen) && norm(x.destino) === norm(destino));

  for (const { contacto: c } of cubren) {
    if (diasDesde(c.fecha_ultimo_contacto) <= DIAS_ACTIVO_RECIENTE) activosRecientemente++;

    const perfil = await contactos.obtenerPerfilOperativo(c.telefono, 'sofia').catch(() => null);
    const capacidad = perfil && (perfil.capacidad_ofrecida || perfil.capacidad_semanal_potencial);
    if (capacidad && capacidad.valor > 0 && contactos.confianzaEfectiva(capacidad) !== 'vencido') {
      conCapacidadPotencial++;
      capacidadSemanalDeclarada += capacidad.valor;
      // CORRECCIÓN (01-dic-2026, auditoría final de seguridad operativa):
      // sin fecha explícita, capacidadRestante() cae en el bucket genérico
      // "sin-fecha" (reservado para fechas realmente irreconocibles — ver
      // capacityCommitmentManager.js) y NUNCA ve compromisos reservados con
      // una fecha real (el caso normal). "Cobertura de la ruta" es
      // semánticamente "capacidad de ESTA semana" — se pasa explícito HOY
      // (hora Monterrey) para consultar la semana correcta.
      const restante = await capacityCommitmentManager.capacidadRestante(c.telefono, colocaciones.fechaMTY()).catch(() => null);
      const restanteReal = restante == null ? capacidad.valor : restante;
      capacidadRestanteTotal += restanteReal;
      restantesPorProveedor.push({ nombre: c.nombre_completo, restante: restanteReal });
    }

    const viajesDeEsteProveedorEnRuta = historialRuta.filter(x => colocaciones.tel10(x.ganador.tel) === colocaciones.tel10(c.telefono));
    if (viajesDeEsteProveedorEnRuta.length) {
      const st = colocaciones.estadisticas(c.telefono);
      if (st.colocado > 0 && st.cumpl >= CUMPLIMIENTO_MIN_EXITOSO) conOperacionesExitosas++;
      const masReciente = viajesDeEsteProveedorEnRuta.map(x => x.colocadoEn).filter(Boolean).sort().pop();
      if (diasDesde(masReciente) > DIAS_OPERACION_RECIENTE) sinOperacionesRecientes++;
    }
  }

  const capacidadComprometida = Math.max(0, capacidadSemanalDeclarada - capacidadRestanteTotal);
  const concentracionCapacidad = capacidadRestanteTotal > 0 ? Math.max(...restantesPorProveedor.map(p => p.restante)) / capacidadRestanteTotal : 0;

  const categoriaPorProveedores = clasificar(activosRecientemente, UMBRAL_PROVEEDORES);
  const categoriaPorCapacidad = clasificar(capacidadRestanteTotal, UMBRAL_CAPACIDAD);
  // La categoría final es la PEOR de las dos — nunca se dice "cobertura
  // buena" solo porque hay muchos proveedores registrados si en los hechos
  // casi ninguno tiene unidades reales disponibles (o viceversa).
  const categoria = RANGO_CATEGORIA[categoriaPorProveedores] <= RANGO_CATEGORIA[categoriaPorCapacidad] ? categoriaPorProveedores : categoriaPorCapacidad;

  const resultado = {
    origen, destino,
    proveedoresRegistrados: registrados,
    proveedoresActivosRecientemente: activosRecientemente,
    proveedoresConCapacidadPotencial: conCapacidadPotencial,
    proveedoresConOperacionesExitosas: conOperacionesExitosas,
    proveedoresSinOperacionesRecientes: sinOperacionesRecientes,
    capacidadSemanalDeclarada,
    capacidadComprometida,
    capacidadRestanteTotal,
    concentracionCapacidad: +concentracionCapacidad.toFixed(2),
    categoriaPorProveedores, categoriaPorCapacidad, categoria,
    esRutaPrioritaria: supplierFollowUp.esRutaPrioritaria(origen, destino),
  };
  resultado.recomendacion = generarRecomendacion(resultado);
  return resultado;
}

function generarRecomendacion(r) {
  if (r.categoria === 'buena') return null; // nada que recomendar — no se inventa una alerta donde no la hay
  const prioridad = r.esRutaPrioritaria ? ' (ruta prioritaria de ABSTORAGES)' : '';
  if (r.proveedoresRegistrados === 0) {
    return `No tenemos NINGÚN proveedor registrado para ${r.origen} → ${r.destino}${prioridad}. Recomiendo desarrollar la red desde cero en esta ruta.`;
  }
  const partes = [];
  if (r.categoriaPorProveedores === 'critica' || r.categoriaPorProveedores === 'limitada') {
    partes.push(`solo ${r.proveedoresActivosRecientemente} de ${r.proveedoresRegistrados} proveedor(es) registrados han estado activos en los últimos ${DIAS_ACTIVO_RECIENTE} días`);
  }
  if (r.categoriaPorCapacidad === 'critica' || r.categoriaPorCapacidad === 'limitada') {
    partes.push(`la capacidad restante declarada es de solo ${r.capacidadRestanteTotal} unidad(es) esta semana`);
  }
  if (r.proveedoresSinOperacionesRecientes > 0) {
    partes.push(`${r.proveedoresSinOperacionesRecientes} proveedor(es) ya trabajaron esta ruta antes pero no tienen operación reciente — candidatos a reactivar`);
  }
  return `Cobertura ${r.categoria} para ${r.origen} → ${r.destino}${prioridad}: ${partes.join('; ')}. Recomiendo desarrollar o reactivar proveedores en esta ruta.`;
}

async function coberturaRutasPrioritarias() {
  const salida = [];
  for (const [origen, destino] of supplierFollowUp.RUTAS_PRIORITARIAS) salida.push(await analizarCobertura(origen, destino));
  return salida;
}

// Rutas (prioritarias + cualquier otra con historial real reciente) que hoy
// califican como 'limitada' o 'critica' — para priorizar desarrollo comercial.
async function rutasQueNecesitanDesarrollo() {
  const prioritarias = await coberturaRutasPrioritarias();
  const otras = [];
  const vistas = new Set(prioritarias.map(r => `${norm(r.origen)}|${norm(r.destino)}`));
  for (const c of colocaciones.todas()) {
    if (!c.origen || !c.destino) continue;
    const k = `${norm(c.origen)}|${norm(c.destino)}`;
    if (vistas.has(k)) continue;
    vistas.add(k);
    otras.push(await analizarCobertura(c.origen, c.destino));
  }
  return [...prioritarias, ...otras].filter(r => r.categoria === 'limitada' || r.categoria === 'critica').sort((a, b) => RANGO_CATEGORIA[a.categoria] - RANGO_CATEGORIA[b.categoria] || (b.esRutaPrioritaria - a.esRutaPrioritaria));
}

module.exports = { analizarCobertura, coberturaRutasPrioritarias, rutasQueNecesitanDesarrollo };
