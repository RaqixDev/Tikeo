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

// Zona «Barra» si existe y está activa: manda en los precios de los grupos
// de barra y en el informe por zona. Se busca por nombre sin distinguir
// mayúsculas; si hay varias, la primera por orden.
function zonaBarra(db) {
  return db.get(
    `SELECT * FROM zonas WHERE activa = 1 AND lower(trim(nombre)) = 'barra'
     ORDER BY orden, id LIMIT 1`
  ) || null;
}

// Zona actual de un pedido: la de su mesa si tiene mesa; si no, la foto
// guardada en el pedido (grupo de barra creado con zona Barra); y si es un
// grupo de barra sin zona guardada (la zona no existía al crearlo, o se
// creó después), la zona Barra actual si existe. Venta directa: sin zona.
function zonaDePedido(db, pedidoId) {
  const p = db.get(
    `SELECT p.mesa_id, p.zona_id, p.zona_nombre, p.barra_numero,
            m.zona_id AS mesa_zona_id, z.nombre AS mesa_zona_nombre
     FROM pedidos p
     LEFT JOIN mesas m ON m.id = p.mesa_id
     LEFT JOIN zonas z ON z.id = m.zona_id
     WHERE p.id = ?`,
    pedidoId
  );
  if (!p) return { zona_id: null, zona_nombre: null };
  if (p.mesa_id) return { zona_id: p.mesa_zona_id, zona_nombre: p.mesa_zona_nombre };
  if (p.zona_id) return { zona_id: p.zona_id, zona_nombre: p.zona_nombre };
  if (p.barra_numero != null) {
    const zb = zonaBarra(db);
    if (zb) return { zona_id: zb.id, zona_nombre: zb.nombre };
    return { zona_id: null, zona_nombre: p.zona_nombre || 'Barra' };
  }
  return { zona_id: null, zona_nombre: p.zona_nombre || null };
}
function preciosZonaDe(db, tabla, clave, id) {
  const filas = db.all(`SELECT zona_id, precio FROM ${tabla} WHERE ${clave} = ?`, id);
  return Object.fromEntries(filas.map((f) => [f.zona_id, f.precio]));
}
module.exports = { aplicarRecargo, precioProductoZona, precioMenuZona, zonaDePedido, zonaBarra, preciosZonaDe };
