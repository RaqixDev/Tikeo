const crypto = require('node:crypto');

function hashPin(pin) {
  const sal = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pin), sal, 32).toString('hex');
  return `${sal}:${hash}`;
}

function comprobarPin(pin, guardado) {
  const [sal, hash] = String(guardado).split(':');
  if (!sal || !hash) return false;
  const calc = crypto.scryptSync(String(pin), sal, 32);
  const esperado = Buffer.from(hash, 'hex');
  return esperado.length === calc.length && crypto.timingSafeEqual(calc, esperado);
}

function nuevoToken() {
  return crypto.randomBytes(24).toString('base64url');
}

class ErrorApi extends Error {
  constructor(estado, mensaje, codigo, detalles) {
    super(mensaje);
    this.estado = estado;
    this.codigo = codigo;
    if (detalles) this.detalles = detalles;
  }
}

const err = {
  peticion: (m) => new ErrorApi(400, m, 'peticion_invalida'),
  noAutorizado: (m = 'Sesión no válida') => new ErrorApi(401, m, 'no_autorizado'),
  prohibido: (m = 'No tienes permiso para esta acción') => new ErrorApi(403, m, 'prohibido'),
  noEncontrado: (m = 'No encontrado') => new ErrorApi(404, m, 'no_encontrado'),
  conflicto: (m, detalles) => new ErrorApi(409, m, 'conflicto', detalles),
  demasiadosIntentos: (m) => new ErrorApi(429, m, 'demasiados_intentos'),
};

// Validación mínima de los campos de entrada
function entero(v, nombre, { min = -Infinity, opcional = false } = {}) {
  if (v === undefined || v === null || v === '') {
    if (opcional) return null;
    throw err.peticion(`Falta ${nombre}`);
  }
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw err.peticion(`${nombre} no es válido`);
  return n;
}

function numero(v, nombre, { min = -Infinity, opcional = false } = {}) {
  if (v === undefined || v === null || v === '') {
    if (opcional) return null;
    throw err.peticion(`Falta ${nombre}`);
  }
  const n = Number(v);
  if (!Number.isFinite(n) || n < min) throw err.peticion(`${nombre} no es válido`);
  return n;
}

function texto(v, nombre, { opcional = false, max = 200 } = {}) {
  if (v === undefined || v === null || String(v).trim() === '') {
    if (opcional) return null;
    throw err.peticion(`Falta ${nombre}`);
  }
  return String(v).trim().slice(0, max);
}

function bool(v) {
  return v === true || v === 1 || v === '1' || v === 'true' ? 1 : 0;
}

// Tiempos de una comanda: 0 bebidas/barra inmediata, 1 primero, 2 segundo, 3 postre.
const NOMBRES_TIEMPO = ['Bebidas', 'Primero', 'Segundo', 'Postre'];
const ETIQUETAS_TIEMPO = ['Bebidas', '1º', '2º', 'Postre'];

function validarTiempo(v, nombre = 'tiempo') {
  if (typeof v === 'boolean' || v === undefined || v === null || v === '' || !Number.isInteger(Number(v)) || Number(v) < 0 || Number(v) > 3)
    throw err.peticion(`El ${nombre} debe ser 0 (bebidas), 1 (primero), 2 (segundo) o 3 (postre)`);
  return Number(v);
}

const ahora = () => fechaHora(Date.now());

// Milisegundos (o Date) -> 'YYYY-MM-DD HH:MM:SS' en hora local, el formato
// de fechas de toda la base de datos (comparable como texto).
function fechaHora(ms) {
  const d = ms instanceof Date ? ms : new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// Igual, con milisegundos: para vencimientos cortos (reintentos de impresión)
// truncar a segundos adelantaría el intento hasta un segundo. Sigue siendo
// comparable como texto contra el formato sin milisegundos.
function fechaHoraMs(ms) {
  const d = ms instanceof Date ? ms : new Date(ms);
  return `${fechaHora(d)}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

module.exports = { hashPin, comprobarPin, nuevoToken, ErrorApi, err, entero, numero, texto, bool, ahora, fechaHora, fechaHoraMs, validarTiempo, NOMBRES_TIEMPO, ETIQUETAS_TIEMPO };
