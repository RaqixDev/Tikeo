// Autoactualización del TPV contra GitHub Releases (electron-updater).
//
// Reglas de servicio, innegociables:
// - Solo en la app empaquetada instalada. En desarrollo (npm start, --dev)
//   no se comprueba nada ni se toca la red.
// - La descarga es en segundo plano y no interrumpe: Tikeo sigue vendiendo.
// - NUNCA se reinicia ni se instala solo (autoInstallOnAppQuit = false).
//   Instala únicamente cuando el usuario toca «Reiniciar e instalar»
//   en el aviso dentro de Tikeo, fuera de servicio.
// - Antes de instalar se hace copia de seguridad de la base de datos.
// - Si la comprobación falla (sin internet en el local, GitHub caído…),
//   no se molesta a nadie: queda en los logs y en Estado del sistema,
//   y se reintenta en la siguiente comprobación programada.

const INTERVALO_MS = 4 * 60 * 60 * 1000; // cada 4 horas
const ESPERA_ARRANQUE_MS = 15 * 1000; // no competir con el arranque

// estado: { fase, version_actual, version_nueva, progreso, error, comprobado_en }
// fase: 'desactivada' | 'sin_comprobar' | 'comprobando' | 'al_dia' |
//       'descargando' | 'descargada' | 'error' | 'instalando'
function crearActualizador({
  autoUpdater, // electron-updater (inyectable para tests)
  versionActual,
  empaquetada, // app.isPackaged
  dev = false,
  log = () => {},
  alCambiar = () => {}, // avisa a la interfaz con el estado nuevo
  hacerCopia = null, // async (versionNueva) => ruta de la copia; si falla, no se instala
  intervaloMs = INTERVALO_MS,
  esperaArranqueMs = ESPERA_ARRANQUE_MS,
  ahora = () => new Date().toISOString(),
} = {}) {
  const activa = Boolean(empaquetada && !dev && autoUpdater);
  let estado = {
    fase: activa ? 'sin_comprobar' : 'desactivada',
    version_actual: versionActual || null,
    version_nueva: null,
    progreso: null,
    error: null,
    comprobado_en: null,
  };
  let temporizadores = [];

  const poner = (cambios) => {
    estado = { ...estado, ...cambios };
    try { alCambiar({ ...estado }); } catch { /* la interfaz nunca debe tumbar esto */ }
    return { ...estado };
  };

  async function comprobar() {
    if (!activa) return { ...estado };
    if (estado.fase === 'descargando' || estado.fase === 'descargada' || estado.fase === 'instalando')
      return { ...estado };
    poner({ fase: 'comprobando', error: null });
    try {
      await autoUpdater.checkForUpdates();
      // Los eventos de abajo ponen el estado final; si no llega ninguno
      // (sin novedades), checkForUpdates resuelve y marcamos al día.
      if (estado.fase === 'comprobando')
        poner({ fase: 'al_dia', comprobado_en: ahora() });
    } catch (e) {
      // Sin internet o GitHub no responde: silencio en pantalla.
      log(`Actualizaciones: no se pudo comprobar (${e.message || e}). Se reintentará más tarde.`);
      poner({ fase: 'error', error: String(e.message || e), comprobado_en: ahora() });
    }
    return { ...estado };
  }

  // Solo lo llama el botón «Reiniciar e instalar» del aviso en Tikeo.
  async function instalar() {
    if (!activa || estado.fase !== 'descargada')
      return { ok: false, error: 'No hay ninguna actualización descargada esperando.' };
    poner({ fase: 'instalando', error: null });
    try {
      if (hacerCopia) {
        const copia = await hacerCopia(estado.version_nueva);
        log(`Actualizaciones: copia previa a instalar ${estado.version_nueva} guardada en ${copia}.`);
      }
    } catch (e) {
      // Sin copia no se instala: mejor seguir con la versión actual.
      log(`Actualizaciones: copia previa fallida, no se instala (${e.message || e}).`);
      poner({ fase: 'descargada', error: `No se pudo hacer la copia de seguridad previa: ${e.message || e}` });
      return { ok: false, error: estado.error };
    }
    log(`Actualizaciones: instalando ${estado.version_nueva} a petición del usuario.`);
    // isSilent=false: el instalador NSIS se ve; isForceRunAfter=true:
    // Tikeo vuelve a abrir solo tras actualizar.
    autoUpdater.quitAndInstall(false, true);
    return { ok: true };
  }

  function iniciar() {
    if (!activa) {
      log('Actualizaciones: desactivadas (desarrollo o app sin empaquetar).');
      return { ...estado };
    }
    autoUpdater.autoDownload = true; // descarga en segundo plano
    autoUpdater.autoInstallOnAppQuit = false; // nunca instalar solo
    autoUpdater.allowPrerelease = false;

    autoUpdater.on('update-available', (info) => {
      log(`Actualizaciones: nueva versión ${info.version} disponible, descargando en segundo plano.`);
      poner({ fase: 'descargando', version_nueva: info.version, progreso: 0, error: null, comprobado_en: ahora() });
    });
    autoUpdater.on('update-not-available', () => {
      poner({ fase: 'al_dia', version_nueva: null, progreso: null, error: null, comprobado_en: ahora() });
    });
    autoUpdater.on('download-progress', (p) => {
      if (estado.fase === 'descargando')
        poner({ progreso: Math.round(p.percent || 0) });
    });
    autoUpdater.on('update-downloaded', (info) => {
      log(`Actualizaciones: versión ${info.version} descargada, esperando a que el usuario toque «Reiniciar e instalar».`);
      poner({ fase: 'descargada', version_nueva: info.version, progreso: 100, error: null });
    });
    autoUpdater.on('error', (e) => {
      if (estado.fase === 'descargada' || estado.fase === 'instalando') return;
      log(`Actualizaciones: error (${e.message || e}). Se reintentará más tarde.`);
      poner({ fase: 'error', error: String(e.message || e), comprobado_en: ahora() });
    });

    temporizadores.push(setTimeout(() => { comprobar(); }, esperaArranqueMs));
    const intervalo = setInterval(() => { comprobar(); }, intervaloMs);
    if (intervalo.unref) intervalo.unref();
    temporizadores.push(intervalo);
    return { ...estado };
  }

  function detener() {
    for (const t of temporizadores) { clearTimeout(t); clearInterval(t); }
    temporizadores = [];
  }

  return { iniciar, detener, comprobar, instalar, estado: () => ({ ...estado }), activa };
}

module.exports = { crearActualizador, INTERVALO_MS };
