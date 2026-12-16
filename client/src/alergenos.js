// Alérgenos UE y notas rápidas (0.3b), espejo de server/alergenos.js.
// Un producto sin declarar se enseña «sin declarar», nunca «sin alérgenos».
export const ALERGENOS = [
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
export const NOMBRE_ALERGENO = Object.fromEntries(ALERGENOS.map((a) => [a.codigo, a.nombre]));

export const NOTAS_RAPIDAS = [
  { codigo: 'sin_sal', nombre: 'Sin sal' },
  { codigo: 'poco_hecho', nombre: 'Poco hecho' },
  { codigo: 'muy_hecho', nombre: 'Muy hecho' },
  { codigo: 'sin_gluten', nombre: 'Sin gluten' },
  { codigo: 'alergia', nombre: 'Alergia' },
  { codigo: 'para_compartir', nombre: 'Para compartir' },
  { codigo: 'marchar_ya', nombre: 'Marchar ya' },
];
export const NOMBRE_NOTA = Object.fromEntries(NOTAS_RAPIDAS.map((n) => [n.codigo, n.nombre]));

export const nombresAlergenos = (lista) => (lista || []).map((c) => NOMBRE_ALERGENO[c] || c);

// Texto corto para la ficha del plato: «Gluten · Leche», «Sin alérgenos
// declarados» solo si el encargado lo declaró expresamente, y «Alérgenos
// sin declarar» cuando nadie lo ha revisado.
export function textoAlergenos(p) {
  if (!p) return '';
  if (p.alergenos?.length) return nombresAlergenos(p.alergenos).join(' · ');
  return p.alergenos_declarados ? 'Sin alérgenos declarados' : 'Alérgenos sin declarar';
}

const sinAcentos = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

// Espejo del servidor: aviso si la nota pide sin gluten/alergia y el plato
// declara ese alérgeno. El servidor vuelve a comprobar al enviar.
export function conflictoAlergia(linea) {
  const pedidos = new Set();
  const notas = linea.notas_rapidas || [];
  if (notas.includes('sin_gluten')) pedidos.add('gluten');
  if (notas.includes('alergia')) pedidos.add('*');
  const libre = sinAcentos(linea.notas);
  if (/\bsin gluten\b/.test(libre) || /\bceliac/.test(libre)) pedidos.add('gluten');
  if (/\balerg/.test(libre)) pedidos.add('*');
  for (const m of linea.modificadores || []) {
    const n = sinAcentos(m.nombre);
    if (/\bsin gluten\b/.test(n)) pedidos.add('gluten');
    if (/\balerg/.test(n)) pedidos.add('*');
  }
  if (!pedidos.size || !linea.alergenos?.length) return null;
  const chocan = pedidos.has('*') ? linea.alergenos : linea.alergenos.filter((c) => pedidos.has(c));
  if (!chocan.length) return null;
  return {
    alergenos: chocan,
    mensaje: `«${linea.nombre}» declara ${nombresAlergenos(chocan).join(', ').toLowerCase()} y lleva nota de ${pedidos.has('gluten') && !pedidos.has('*') ? 'sin gluten' : 'alergia'}`,
  };
}

export const esNotaAlergia = (linea) =>
  (linea.notas_rapidas || []).some((c) => c === 'alergia' || c === 'sin_gluten')
  || /\balerg|\bsin gluten\b|\bceliac/.test(sinAcentos(linea.notas));
