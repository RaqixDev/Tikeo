// Tikeo - app de escritorio para el TPV Windows.
// Arranca el servidor (API + WebSocket + interfaz) dentro del propio proceso y abre la ventana táctil.
const { app, BrowserWindow, ipcMain, dialog, globalShortcut, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { crearServidor } = require('../server');
const { crearActualizador } = require('./actualizaciones');

const DEV = process.argv.includes('--dev');
const RAIZ = path.join(__dirname, '..');
let ventana = null;
let servidor = null;
let actualizador = null;
// Estado de actualización compartido con Estado del sistema (servidor).
const refActualizacion = { estado: null };

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!ventana) return;
    if (ventana.isMinimized()) ventana.restore();
    ventana.focus();
  });
  app.whenReady().then(iniciar);
}

// Configuración local del puesto (no va en la base de datos): userData/tikeo.config.json
function leerConfigLocal() {
  const fichero = path.join(app.getPath('userData'), 'tikeo.config.json');
  const defecto = { puerto: 3001, pantallaCompleta: !DEV, carpetaDatos: app.getPath('userData'), copiasAConservar: 30 };
  try {
    return { ...defecto, ...JSON.parse(fs.readFileSync(fichero, 'utf8')) };
  } catch {
    fs.mkdirSync(path.dirname(fichero), { recursive: true });
    fs.writeFileSync(fichero, JSON.stringify(defecto, null, 2));
    return defecto;
  }
}

// Imprime texto plano en una impresora instalada en Windows (ventana oculta + impresión silenciosa).
async function imprimirWindows(texto, nombreImpresora, { soloCajon } = {}) {
  if (soloCajon) throw new Error('La apertura de cajón requiere una impresora ESC/POS en red');
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    @page { margin: 0; } body { margin: 0; padding: 2mm 3mm; }
    pre { font-family: 'Consolas', 'Courier New', monospace; font-size: 10pt; margin: 0; white-space: pre; }
  </style></head><body><pre>${texto.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</pre></body></html>`;
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  try {
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    await new Promise((resolve, reject) => {
      win.webContents.print(
        { silent: true, deviceName: nombreImpresora || '', printBackground: false, margins: { marginType: 'none' } },
        (ok, motivo) => (ok ? resolve() : reject(new Error(motivo || 'error de impresión')))
      );
    });
  } finally {
    win.destroy();
  }
}

function copiaDiaria(cfg) {
  try {
    const carpeta = path.join(cfg.carpetaDatos, 'backups');
    const hoy = new Date().toISOString().slice(0, 10);
    const destino = path.join(carpeta, `tikeo-auto-${hoy}.db`);
    if (fs.existsSync(destino)) return;
    servidor.db.backup(destino);
    const copias = fs.readdirSync(carpeta).filter((f) => f.startsWith('tikeo-auto-')).sort();
    for (const f of copias.slice(0, Math.max(0, copias.length - cfg.copiasAConservar))) fs.unlinkSync(path.join(carpeta, f));
  } catch (e) {
    console.error('Error en la copia de seguridad automática:', e);
  }
}

// Autoactualización: solo en la app instalada (empaquetada). Descarga en
// segundo plano y avisa dentro de Tikeo; instala solo si el usuario toca
// «Reiniciar e instalar», tras copia de seguridad de la base de datos.
function iniciarActualizaciones(cfg) {
  let autoUpdater = null;
  try {
    if (app.isPackaged && !DEV) ({ autoUpdater } = require('electron-updater'));
  } catch (e) {
    servidor.registro.error(`Actualizaciones: no se pudo cargar electron-updater (${e.message || e}).`);
  }
  actualizador = crearActualizador({
    autoUpdater,
    versionActual: app.getVersion(),
    empaquetada: app.isPackaged,
    dev: DEV,
    log: (m) => servidor.registro.info(m),
    alCambiar: (estado) => {
      refActualizacion.estado = estado;
      if (ventana && !ventana.isDestroyed())
        ventana.webContents.send('actualizacion', estado);
    },
    hacerCopia: async (versionNueva) => {
      const carpeta = path.join(cfg.carpetaDatos, 'backups');
      fs.mkdirSync(carpeta, { recursive: true });
      const fecha = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      const destino = path.join(carpeta,
        `tikeo-antes-de-actualizar-a-${versionNueva || 'nueva'}-${fecha}.db`);
      servidor.db.backup(destino);
      return destino;
    },
  });
  refActualizacion.estado = actualizador.estado();
  actualizador.iniciar();
}

async function iniciar() {
  Menu.setApplicationMenu(null);
  const cfg = leerConfigLocal();
  try {
    servidor = await crearServidor({
      ficheroDb: path.join(cfg.carpetaDatos, 'tikeo.db'),
      puerto: cfg.puerto,
      carpetaCliente: path.join(RAIZ, 'client', 'dist'),
      carpetaBackups: path.join(cfg.carpetaDatos, 'backups'),
      carpetaDatos: cfg.carpetaDatos,
      versionApp: app.getVersion(),
      actualizacion: () => refActualizacion.estado,
      imprimirWindows,
    });
  } catch (e) {
    dialog.showErrorBox('Tikeo no ha podido arrancar',
      e.code === 'EADDRINUSE'
        ? `El puerto ${cfg.puerto} ya está en uso. ¿Hay otra copia de Tikeo abierta?\n\nPuedes cambiar el puerto en:\n${path.join(app.getPath('userData'), 'tikeo.config.json')}`
        : String(e.stack || e));
    app.quit();
    return;
  }
  copiaDiaria(cfg);
  setInterval(() => copiaDiaria(cfg), 60 * 60 * 1000);

  ipcMain.handle('impresoras', () => ventana.webContents.getPrintersAsync());
  ipcMain.handle('info', () => ({ version: app.getVersion(), datos: cfg.carpetaDatos, puerto: servidor.puerto }));
  ipcMain.handle('actualizacion-estado', () => (actualizador ? actualizador.estado() : refActualizacion.estado));
  ipcMain.handle('actualizacion-instalar', () => actualizador.instalar());
  iniciarActualizaciones(cfg);

  ventana = new BrowserWindow({
    width: 1366,
    height: 768,
    minWidth: 1024,
    minHeight: 700,
    fullscreen: cfg.pantallaCompleta,
    backgroundColor: '#14161b',
    title: 'Tikeo TPV',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  ventana.loadURL(DEV ? 'http://localhost:5173' : `http://localhost:${servidor.puerto}`);
  if (DEV) ventana.webContents.openDevTools({ mode: 'detach' });

  // No permitir navegar fuera de la app ni abrir ventanas nuevas
  ventana.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  ventana.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('http://localhost')) e.preventDefault();
  });
  ventana.on('closed', () => (ventana = null));

  globalShortcut.register('F11', () => ventana && ventana.setFullScreen(!ventana.isFullScreen()));
  globalShortcut.register('CommandOrControl+Shift+I', () => ventana && ventana.webContents.toggleDevTools());
}

app.on('window-all-closed', async () => {
  globalShortcut.unregisterAll();
  if (servidor) await servidor.cerrar();
  app.quit();
});
