import { useEffect, useRef, useState, useCallback } from 'react';
import { suscribir } from './api';

export const euros = (c) =>
  ((c ?? 0) / 100).toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';

export const eurosSin = (c) => ((c ?? 0) / 100).toFixed(2).replace('.', ',');

// "12,5" -> 1250
export function aCentimos(txt) {
  const n = Number(String(txt).replace(',', '.'));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

export function cantidad(n) {
  return Number.isInteger(n) ? String(n) : String(n).replace('.', ',');
}

export function minutosDesde(fecha) {
  if (!fecha) return 0;
  const t = new Date(fecha.replace(' ', 'T')).getTime();
  return Math.max(0, Math.floor((Date.now() - t) / 60000));
}

export function duracion(fecha) {
  const m = minutosDesde(fecha);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

// Ejecuta fn cuando llega un evento en tiempo real de alguno de los tipos indicados.
export function useEvento(tipos, fn) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => suscribir((msg) => {
    if (tipos.includes(msg.tipo)) ref.current(msg);
  }), [tipos.join(',')]);
}

// Carga datos de la API y los recarga cuando llegan eventos.
export function useDatos(cargar, deps = [], eventos = []) {
  const [datos, setDatos] = useState(null);
  const [error, setError] = useState(null);
  const recargar = useCallback(() => {
    return cargar().then((d) => { setDatos(d); setError(null); return d; }).catch((e) => setError(e));
  }, deps);
  useEffect(() => { recargar(); }, [recargar]);
  useEvento(eventos, () => recargar());
  return [datos, recargar, error, setDatos];
}

// Reloj que fuerza un render cada `ms` (para los tiempos de las mesas).
export function useReloj(ms = 30000) {
  const [, set] = useState(0);
  useEffect(() => {
    const t = setInterval(() => set((x) => x + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}

export const esEncargado = (u) => u && (u.rol === 'admin' || u.rol === 'encargado');
export const esAdmin = (u) => u && u.rol === 'admin';

// Precio final en una zona: precio propio si lo hay; si no, recargo de
// zona (% o céntimos); sin zona (venta directa), precio normal. Espejo
// de server/services/preciosZona.js: la ficha enseña lo que se cobra.
export function precioEnZona(item, zona) {
  if (!item || !zona) return item?.precio ?? 0;
  const propio = item.precios_zona?.[zona.id];
  if (propio !== undefined && propio !== null) return propio;
  if (!zona.recargo_tipo || zona.recargo_tipo === 'ninguno' || !zona.recargo_valor) return item.precio;
  const nuevo = zona.recargo_tipo === 'porcentaje'
    ? Math.round(item.precio * (1 + zona.recargo_valor / 100))
    : item.precio + Math.round(zona.recargo_valor);
  return Math.max(0, nuevo);
}
