// ── Ronda de fin de semana — sábado noche, domingo mañana y domingo noche ───
// Pedido explícito del usuario (27-nov-2026): además de la ronda diaria de
// las 6AM y la de las 9PM (que preguntan por HOY/MAÑANA), el fin de semana se
// les pregunta a los mismos proveedores con planner asignado (mismo universo
// que difusionAsignados.js) por TODA la semana que entra de un solo
// mensaje: qué días tienen disponibilidad, cuántas unidades y qué rutas.
//
// 3 ventanas fijas en hora de Monterrey: sábado 21:00, domingo 09:00 y
// domingo 21:00 (SOFIA_DIFUSION_FINDE_SABADO_HORA/MINUTO,
// SOFIA_DIFUSION_FINDE_DOMINGO_AM_HORA/MINUTO,
// SOFIA_DIFUSION_FINDE_DOMINGO_PM_HORA/MINUTO). Cada ventana guarda su propia
// última fecha enviada, porque domingo tiene dos ventanas el mismo día
// calendario (mismo criterio que difusionAsignados.js/difusionAsignadosManana.js,
// pero aquí con 3 estados en vez de 1).
//
// Una sola plantilla de Meta para las 3 ventanas (KAPSO_TEMPLATE_FINDE) — el
// saludo ("Buenas noches"/"Buenos días") va como variable {{2}}, así no hace
// falta someter 3 plantillas casi idénticas a aprobación.
const contactos = require('./contactos');
const whatsappProactivo = require('./whatsappProactivo');
const agentPause = require('./agentPause');
const actividadBus = require('./actividadBus');
const notifier = require('./notifier');
const fs = require('fs');
const path = require('path');

const CHEQUEO_MS = 15 * 60 * 1000;
const HABILITADO = process.env.SOFIA_DIFUSION_FINDE !== 'false';

const VENTANAS = {
  sabado: {
    diaSemana: 6, // 0=domingo … 6=sábado (hora de Monterrey)
    hora: Number(process.env.SOFIA_DIFUSION_FINDE_SABADO_HORA || 21),
    minuto: Number(process.env.SOFIA_DIFUSION_FINDE_SABADO_MINUTO || 0),
    ventanaMin: Number(process.env.SOFIA_DIFUSION_FINDE_SABADO_VENTANA_MIN || 120),
    saludo: 'Buenas noches',
    etiqueta: 'Ronda fin de semana — sábado noche',
  },
  domingoAM: {
    diaSemana: 0,
    hora: Number(process.env.SOFIA_DIFUSION_FINDE_DOMINGO_AM_HORA || 9),
    minuto: Number(process.env.SOFIA_DIFUSION_FINDE_DOMINGO_AM_MINUTO || 0),
    ventanaMin: Number(process.env.SOFIA_DIFUSION_FINDE_DOMINGO_AM_VENTANA_MIN || 120),
    saludo: 'Buenos días',
    etiqueta: 'Ronda fin de semana — domingo mañana',
  },
  domingoPM: {
    diaSemana: 0,
    hora: Number(process.env.SOFIA_DIFUSION_FINDE_DOMINGO_PM_HORA || 21),
    minuto: Number(process.env.SOFIA_DIFUSION_FINDE_DOMINGO_PM_MINUTO || 0),
    ventanaMin: Number(process.env.SOFIA_DIFUSION_FINDE_DOMINGO_PM_VENTANA_MIN || 120),
    saludo: 'Buenas noches',
    etiqueta: 'Ronda fin de semana — domingo noche',
  },
};

// Pedido explícito del usuario (27-nov-2026): UNA sola plantilla aprobada
// por Meta para las 3 ventanas — el saludo va como variable {{2}}, no hace
// falta someter 3 plantillas casi idénticas. Para los proveedores que SÍ
// tienen un planner humano asignado (Gabriel/Yamilet/Claudia/Abigail) se usa
// una segunda plantilla donde SOFIA se presenta como su asistente — mismo
// criterio "con planner / sin planner" que ya usan difusionAsignados.js y
// difusionAsignadosManana.js.
const SID_FINDE_SIN_PLANNER = process.env.KAPSO_TEMPLATE_FINDE || 'disponibilidad_finde';
const SID_FINDE_CON_PLANNER = process.env.KAPSO_TEMPLATE_FINDE_PLANNER || 'disponibilidad_finde_planner';

const PAUSA_ENTRE_ENVIOS_MS = Number(process.env.SOFIA_DIFUSION_FINDE_PAUSA_MS || 3000);

const ESTADO_FILE = path.join(__dirname, '../../data/difusion-finde-estado.json');
function leerEstado() {
  try { return JSON.parse(fs.readFileSync(ESTADO_FILE, 'utf8')); } catch { return {}; }
}
function guardarEstado(estado) {
  try { fs.mkdirSync(path.dirname(ESTADO_FILE), { recursive: true }); fs.writeFileSync(ESTADO_FILE, JSON.stringify(estado)); }
  catch (e) { console.error('[difusionFinDeSemana] no se pudo guardar el estado:', e.message); }
}
let estado = leerEstado();

function horaYFechaMTY() {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Monterrey', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short' });
  const p = Object.fromEntries(fmt.formatToParts(new Date()).map(x => [x.type, x.value]));
  const DIA_INDICE = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { fecha: `${p.year}-${p.month}-${p.day}`, minutosDelDia: Number(p.hour) * 60 + Number(p.minute), diaSemana: DIA_INDICE[p.weekday] };
}

const titulo = s => String(s || '').trim().split(/\s+/)[0].toLowerCase().replace(/^./, c => c.toUpperCase());
const feed = e => actividadBus.emitir({ agente: 'SOFIA', ...e });

// Mismo universo que difusionAsignados.js (ronda diaria) — proveedores con
// planner asignado (humano o "SOFIA"), activos en catálogo.
async function proveedoresAsignados() {
  const bd = await contactos.listarPorAgente('SOFIA', { tipo: 'proveedor' });
  return bd
    .filter(c => c.telefono && c.planner_asignado && !/Estatus en catálogo: (Baja|Suspendido)/i.test(c.notas || ''))
    .map(c => ({ id: c.id, nombre: c.nombre_completo, empresa: c.empresa, telefono: c.telefono, planner: c.planner_asignado }));
}

async function ejecutarRonda(clave) {
  const v = VENTANAS[clave];
  if (agentPause.estaPausado('sofia')) return { ok: false, motivo: 'pausado' };
  if (!SID_FINDE_SIN_PLANNER && !SID_FINDE_CON_PLANNER) { console.warn('[difusionFinDeSemana] Ninguna plantilla configurada (KAPSO_TEMPLATE_FINDE / KAPSO_TEMPLATE_FINDE_PLANNER) — se omite'); return { ok: false, motivo: 'plantilla_no_configurada' }; }
  let lista;
  try { lista = await proveedoresAsignados(); } catch (e) { console.error('[difusionFinDeSemana] Error armando la lista:', e.message); return { ok: false, motivo: 'error_lista' }; }
  if (!lista.length) { feed({ tipo: 'DIFUSION_FINDE', mensaje: `${v.etiqueta}: nadie tiene planner asignado todavía` }); return { ok: true, enviados: 0, total: 0 }; }

  feed({ tipo: 'DIFUSION_FINDE', mensaje: `${v.etiqueta} — empezando con ${lista.length} proveedores, uno tras otro` });

  let enviados = 0, sinCredito = 0, fallidos = 0, sinPlantilla = 0;
  for (const p of lista) {
    try {
      const esSofia = p.planner === 'SOFIA';
      if (esSofia && !SID_FINDE_SIN_PLANNER) { sinPlantilla++; continue; }
      if (!esSofia && !SID_FINDE_CON_PLANNER) { sinPlantilla++; continue; }
      const nombre = titulo(p.nombre);
      let contentSid, variables, textoEnviado;
      if (esSofia) {
        contentSid = SID_FINDE_SIN_PLANNER;
        variables = { '1': nombre, '2': v.saludo };
        textoEnviado = `${v.saludo} ${nombre}, soy SOFIA de ABSTORAGES. Me gustaría saber: esta semana, ¿qué días cuentas con disponibilidad de unidades, cuántas unidades puedes ofrecerme y qué rutas serían? Así te puedo conectar con nuestros clientes.`;
      } else {
        // Sin variable de saludo aquí — Meta rechazó la plantilla cuando
        // empezaba con una variable (01-dic-2026), así que esta arranca
        // siempre con "Hola" fijo, sin importar la ventana (sábado/domingo).
        contentSid = SID_FINDE_CON_PLANNER;
        variables = { '1': nombre, '2': p.planner };
        textoEnviado = `Hola ${nombre}, soy SOFIA, asistente de ${p.planner} en ABSTORAGES. Me gustaría saber: esta semana, ¿qué días cuentas con disponibilidad de unidades, cuántas unidades puedes ofrecerme y qué rutas serían? Así te puedo conectar con nuestros clientes.`;
      }
      const r = await whatsappProactivo.enviarPlantillaSinCandado('sofia', p.telefono, contentSid, variables, { ignorarCapDiario: true });
      if (r?.status === 'rate_limited') { sinCredito = lista.length - enviados - fallidos; break; }
      if (r?.status === 'paused') break;
      if (r?.status === 'ya_contactado_hoy' || r?.status === 'baneado') continue;
      enviados++;
      whatsappProactivo.registrarEnMemoria?.('sofia', p.telefono, textoEnviado);
      contactos.upsertContacto({ agente: 'sofia', telefono: p.telefono, resumen_interaccion: v.etiqueta, canal: 'whatsapp-plantilla' }).catch(() => {});
    } catch (e) { fallidos++; console.error(`[difusionFinDeSemana] Error mandando a ${p.nombre}:`, e.message); }
    await new Promise(res => setTimeout(res, PAUSA_ENTRE_ENVIOS_MS));
  }

  const resumen = `${v.etiqueta}: ${enviados} enviados de ${lista.length}${sinPlantilla ? ` · ${sinPlantilla} omitidos por falta de plantilla` : ''}${sinCredito ? ` · ${sinCredito} sin enviar por tope diario` : ''}${fallidos ? ` · ${fallidos} con error` : ''}.`;
  feed({ tipo: 'DIFUSION_FINDE', mensaje: resumen });
  notifier.notificarAlerta({ title: `SOFIA — ${v.etiqueta}`, body: resumen, tipo: 'DIFUSION_FINDE' }).catch(() => {});
  console.log(`[difusionFinDeSemana] ${resumen}`);
  return { ok: true, enviados, total: lista.length, sinCredito, fallidos, resumen };
}

async function correrSiToca() {
  if (!HABILITADO) return;
  const { fecha, minutosDelDia, diaSemana } = horaYFechaMTY();
  for (const clave of Object.keys(VENTANAS)) {
    const v = VENTANAS[clave];
    if (diaSemana !== v.diaSemana) continue;
    const inicioMin = v.hora * 60 + v.minuto;
    if (minutosDelDia < inicioMin || minutosDelDia > inicioMin + v.ventanaMin) continue;
    if (estado[clave] === fecha) continue;
    estado[clave] = fecha; // se marca antes de correr — un fallo a medias no la reintenta en bucle
    guardarEstado(estado);
    await ejecutarRonda(clave);
  }
}

async function dispararManual(clave) {
  if (!VENTANAS[clave]) throw new Error(`Ventana desconocida: ${clave} (usa sabado, domingoAM o domingoPM)`);
  const { fecha } = horaYFechaMTY();
  estado[clave] = fecha;
  guardarEstado(estado);
  return ejecutarRonda(clave);
}

function iniciar() {
  if (!HABILITADO) { console.log('[difusionFinDeSemana] Desactivado (SOFIA_DIFUSION_FINDE=false)'); return; }
  setInterval(() => correrSiToca().catch(e => console.error('[difusionFinDeSemana]', e.message)), CHEQUEO_MS);
  correrSiToca().catch(() => {});
  console.log('[difusionFinDeSemana] Activo — sábado 21:00, domingo 09:00 y domingo 21:00 (Monterrey)');
}

module.exports = { iniciar, correrSiToca, dispararManual, proveedoresAsignados, ejecutarRonda };
