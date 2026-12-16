// Alérgenos (0.3b): los 14 de declaración obligatoria en la UE y las
// notas rápidas de servicio. Un producto puede no tenerlos declarados
// (alergenos_declarados = 0): eso se enseña como «sin declarar», nunca
// como «sin alérgenos», porque no afirmar lo que no se sabe es justo lo
// que evita el problema serio en servicio.
const { err } = require('./util');

const ALERGENOS = [
  { codigo: 'gluten', nombre: 'Gluten', corto: 'GLU' },
  { codigo: 'crustaceos', nombre: 'Crustáceos', corto: 'CRU' },
  { codigo: 'huevo', nombre: 'Huevo', corto: 'HUE' },
  { codigo: 'pescado', nombre: 'Pescado', corto: 'PES' },
  { codigo: 'cacahuete', nombre: 'Cacahuete', corto: 'CAC' },
  { codigo: 'soja', nombre: 'Soja', corto: 'SOJ' },
  { codigo: 'leche', nombre: 'Leche', corto: 'LEC' },
  { codigo: 'frutos_cascara', nombre: 'Frutos de cáscara', corto: 'FRU' },
  { codigo: 'apio', nombre: 'Apio', corto: 'API' },
  { codigo: 'mostaza', nombre: 'Mostaza', corto: 'MOS' },
  { codigo: 'sesamo', nombre: 'Sésamo', corto: 'SES' },
  { codigo: 'sulfitos', nombre: 'Sulfitos', corto: 'SUL' },
  { codigo: 'altramuz', nombre: 'Altramuz', corto: 'ALT' },
  { codigo: 'moluscos', nombre: 'Moluscos', corto: 'MOL' },
];
const CODIGOS_ALERGENOS = ALERGENOS.map((a) => a.codigo);
const NOMBRE_ALERGENO = Object.fromEntries(ALERGENOS.map((a) => [a.codigo, a.nombre]));

// Notas rápidas con un toque sobre la línea. `alergia` y `sin_gluten` son
// las que disparan el aviso si el plato declara ese alérgeno.
const NOTAS_RAPIDAS = [
  { codigo: 'sin_sal', nombre: 'Sin sal' },
  { codigo: 'poco_hecho', nombre: 'Poco hecho' },
  { codigo: 'muy_hecho', nombre: 'Muy hecho' },
  { codigo: 'sin_gluten', nombre: 'Sin gluten' },
  { codigo: 'alergia', nombre: 'Alergia' },
  { codigo: 'para_compartir', nombre: 'Para compartir' },
  { codigo: 'marchar_ya', nombre: 'Marchar ya' },
];
const CODIGOS_NOTAS = NOTAS_RAPIDAS.map((n) => n.codigo);
const NOMBRE_NOTA = Object.fromEntries(NOTAS_RAPIDAS.map((n) => [n.codigo, n.nombre]));

function validarLista(v, codigos, que) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw err.peticion(`${que} debe ser una lista`);
  const salida = [];
  for (const c of v) {
    if (!codigos.includes(c)) throw err.peticion(`${que} no válido: ${c}`);
    if (!salida.includes(c)) salida.push(c);
  }
  // Orden canónico, para que comparar y agrupar no dependa del orden tecleado.
  return codigos.filter((c) => salida.includes(c));
}

const validarAlergenos = (v) => validarLista(v, CODIGOS_ALERGENOS, 'Alérgeno');
const validarNotasRapidas = (v) => validarLista(v, CODIGOS_NOTAS, 'Nota rápida');

function parseLista(json) {
  if (!json) return [];
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch { return []; }
}

// Normaliza una fila de producto o de línea: añade `alergenos` (lista) y
// `notas_rapidas` (lista) y retira los *_json crudos.
function decorarAlergenos(fila) {
  if (!fila || typeof fila !== 'object') return fila;
  if ('alergenos_json' in fila || 'alergenos_declarados' in fila) {
    fila.alergenos = parseLista(fila.alergenos_json);
    fila.alergenos_declarados = fila.alergenos_declarados ? 1 : 0;
    delete fila.alergenos_json;
  }
  if ('notas_rapidas_json' in fila) {
    fila.notas_rapidas = parseLista(fila.notas_rapidas_json);
    delete fila.notas_rapidas_json;
  }
  return fila;
}

const sinAcentos = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

// ¿La línea pide cuidado con un alérgeno? Por nota rápida, por nota libre
// («sin gluten», «alergia…») o por modificador («Sin gluten» de la carta).
// Devuelve los códigos pedidos: 'gluten' concreto o '*' para alergia
// genérica (cualquier alérgeno declarado avisa).
function cuidadoPedido(linea) {
  const pedidos = new Set();
  const notas = linea.notas_rapidas || parseLista(linea.notas_rapidas_json);
  if (notas.includes('sin_gluten')) pedidos.add('gluten');
  if (notas.includes('alergia')) pedidos.add('*');
  const textoLibre = sinAcentos(linea.notas);
  if (/\bsin gluten\b/.test(textoLibre) || /\bceliac/.test(textoLibre)) pedidos.add('gluten');
  if (/\balerg/.test(textoLibre)) pedidos.add('*');
  const mods = linea.modificadores
    || (linea.modificadores_json ? parseListaMods(linea.modificadores_json) : []);
  for (const m of mods) {
    const n = sinAcentos(m.nombre);
    if (/\bsin gluten\b/.test(n)) pedidos.add('gluten');
    if (/\balerg/.test(n)) pedidos.add('*');
  }
  return pedidos;
}
function parseListaMods(json) {
  try { const v = JSON.parse(json); return Array.isArray(v) ? v : []; } catch { return []; }
}

// Conflicto entre lo pedido y lo que el plato declara, o null.
// Solo avisa si el plato DECLARA el alérgeno: sin declarar no se afirma
// nada, pero tampoco se bloquea (se enseña «sin declarar» en comandero).
function conflictoAlergia(linea) {
  const pedidos = cuidadoPedido(linea);
  if (!pedidos.size) return null;
  const declarados = linea.alergenos || parseLista(linea.alergenos_json);
  if (!declarados.length) return null;
  const chocan = pedidos.has('*')
    ? declarados
    : declarados.filter((c) => pedidos.has(c));
  if (!chocan.length) return null;
  return {
    linea_id: linea.id ?? null,
    nombre: linea.nombre,
    alergenos: chocan,
    alergenos_nombres: chocan.map((c) => NOMBRE_ALERGENO[c] || c),
    mensaje: `«${linea.nombre}» declara ${chocan.map((c) => (NOMBRE_ALERGENO[c] || c).toLowerCase()).join(', ')} y lleva nota de ${pedidos.has('gluten') && !pedidos.has('*') ? 'sin gluten' : 'alergia'}`,
  };
}

const esNotaAlergia = (linea) => cuidadoPedido(linea).size > 0;

module.exports = {
  ALERGENOS, CODIGOS_ALERGENOS, NOMBRE_ALERGENO,
  NOTAS_RAPIDAS, CODIGOS_NOTAS, NOMBRE_NOTA,
  validarAlergenos, validarNotasRapidas, parseLista, decorarAlergenos,
  cuidadoPedido, conflictoAlergia, esNotaAlergia,
};
