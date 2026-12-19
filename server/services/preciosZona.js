// Precios por zona: manda el precio propio del producto/menú en esa zona;
// si no hay, el recargo de la zona (% o céntimos por artículo); si no, el
// precio normal. Sin zona (venta directa) siempre el precio normal.
function aplicarRecargo(precio, zona) {
  if (!zona || zona.recargo_tipo === 'ninguno' || !zona.recargo_valor) return precio;
  const nuevo = zona.recargo_tipo === 'porcentaje'
    ? Math.round(precio * (1 + zona.recargo_valor / 100))
    : precio + Math.round(zona.recargo_valor);
  return Math.max(0, nuevo);
}
function precioEnZona(db, tabla, id, precioNormal, zonaId) {
  if (!zonaId) return precioNormal;
  const propio = db.get(`SELECT precio FROM ${tabla} WHERE ${tabla === 'menu_precios_zona' ? 'menu_id' : 'producto_id'} = ? AND zona_id = ?`, id, zonaId);
  if (propio) return propio.precio;
  const zona = db.get('SELECT * FROM zonas WHERE id = ?', zonaId);
  return aplicarRecargo(precioNormal, zona);
}
const precioProductoZona = (db, producto, zonaId) =>
  precioEnZona(db, 'producto_precios_zona', producto.id, producto.precio, zonaId);
const precioMenuZona = (db, menu, zonaId) =>
  precioEnZona(db, 'menu_precios_zona', menu.id, menu.precio, zonaId);
// Zona actual de un pedido según su mesa (NULL en venta directa).
function zonaDePedido(db, pedidoId) {
  const r = db.get(`SELECT m.zona_id, z.nombre AS zona_nombre FROM pedidos p
    JOIN mesas m ON m.id = p.mesa_id JOIN zonas z ON z.id = m.zona_id WHERE p.id = ?`, pedidoId);
  return r || { zona_id: null, zona_nombre: null };
}
function preciosZonaDe(db, tabla, clave, id) {
  const filas = db.all(`SELECT zona_id, precio FROM ${tabla} WHERE ${clave} = ?`, id);
  return Object.fromEntries(filas.map((f) => [f.zona_id, f.precio]));
}
module.exports = { aplicarRecargo, precioProductoZona, precioMenuZona, zonaDePedido, preciosZonaDe };
