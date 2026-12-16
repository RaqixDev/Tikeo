// Cliente de la API de Tikeo (mismo contrato que usarán los comanderos Android).
const CLAVE = 'tikeo.sesion';
const CLAVE_DISP = 'tikeo.dispositivo';

let sesion = JSON.parse(localStorage.getItem(CLAVE) || 'null');
let alCaducar = () => {};

export const getSesion = () => sesion;
export const onSesionCaducada = (fn) => (alCaducar = fn);

export class ErrorApi extends Error {
  constructor(estado, mensaje, codigo, datos) {
    super(mensaje);
    this.estado = estado;
    this.codigo = codigo;
    this.datos = datos || {};
  }
}

export async function api(metodo, ruta, cuerpo) {
  let r;
  try {
    r = await fetch(`/api${ruta}`, {
      method: metodo,
      headers: {
        'Content-Type': 'application/json',
        ...(sesion ? { Authorization: `Bearer ${sesion.token}` } : {}),
      },
      body: cuerpo !== undefined ? JSON.stringify(cuerpo) : undefined,
    });
  } catch {
    throw new ErrorApi(0, 'Sin conexión con el servidor', 'sin_conexion');
  }
  const datos = await r.json().catch(() => ({}));
  if (!r.ok) {
    if (r.status === 401 && sesion && ruta !== '/auth/login') {
      cerrarSesionLocal();
      alCaducar();
    }
    throw new ErrorApi(r.status, datos.error || `Error ${r.status}`, datos.codigo, datos);
  }
  return datos;
}

export const get = (ruta) => api('GET', ruta);
export const post = (ruta, cuerpo = {}) => api('POST', ruta, cuerpo);
export const put = (ruta, cuerpo) => api('PUT', ruta, cuerpo);
export const patch = (ruta, cuerpo) => api('PATCH', ruta, cuerpo);
export const del = (ruta) => api('DELETE', ruta);

// Descarga un fichero de la API (p. ej. el diagnóstico) con la sesión actual.
export async function descargar(ruta, nombre) {
  let r;
  try {
    r = await fetch(`/api${ruta}`, { headers: sesion ? { Authorization: `Bearer ${sesion.token}` } : {} });
  } catch {
    throw new ErrorApi(0, 'Sin conexión con el servidor', 'sin_conexion');
  }
  if (!r.ok) {
    const datos = await r.json().catch(() => ({}));
    throw new ErrorApi(r.status, datos.error || `Error ${r.status}`, datos.codigo, datos);
  }
  const url = URL.createObjectURL(await r.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = nombre;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function login(usuarioId, pin) {
  const disp = localStorage.getItem(CLAVE_DISP);
  const r = await post('/auth/login', {
    usuario_id: usuarioId,
    pin,
    dispositivo_id: disp ? Number(disp) : undefined,
    dispositivo_nombre: window.tikeo ? 'TPV principal' : `Navegador ${navigator.platform || ''}`.trim(),
    dispositivo_tipo: window.tikeo ? 'tpv' : 'otro',
  });
  localStorage.setItem(CLAVE_DISP, String(r.dispositivo_id));
  sesion = r;
  localStorage.setItem(CLAVE, JSON.stringify(r));
  return r;
}

function cerrarSesionLocal() {
  sesion = null;
  localStorage.removeItem(CLAVE);
}

export async function logout() {
  try { await post('/auth/logout'); } catch { /* da igual */ }
  cerrarSesionLocal();
}

// ---- Tiempo real ----
const oyentes = new Set();
let ws = null;
let reintento = null;
let estadoConexion = false;
const oyentesConexion = new Set();

export function suscribir(fn) {
  oyentes.add(fn);
  return () => oyentes.delete(fn);
}

export function onConexion(fn) {
  oyentesConexion.add(fn);
  fn(estadoConexion);
  return () => oyentesConexion.delete(fn);
}

function setConexion(v) {
  estadoConexion = v;
  for (const fn of oyentesConexion) fn(v);
}

export function conectarTiempoReal() {
  desconectarTiempoReal();
  if (!sesion) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(sesion.token)}`);
  ws.onopen = () => setConexion(true);
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    for (const fn of oyentes) fn(msg);
  };
  ws.onclose = (e) => {
    setConexion(false);
    ws = null;
    if (e.code === 4001 || !sesion) return;
    reintento = setTimeout(conectarTiempoReal, 2000);
  };
}

export function desconectarTiempoReal() {
  clearTimeout(reintento);
  if (ws) {
    ws.onclose = null;
    ws.close();
    ws = null;
  }
  setConexion(false);
}
