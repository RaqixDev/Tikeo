// Tests de integración de la API: arrancan un servidor con base de datos en memoria.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { crearServidor } = require('../server');

let srv, base, tokenAdmin, tokenCamarero;

async function api(metodo, ruta, cuerpo, token = tokenAdmin) {
  const r = await fetch(base + ruta, {
    method: metodo,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: cuerpo ? JSON.stringify(cuerpo) : undefined,
  });
  const datos = await r.json();
  return { estado: r.status, datos };
}

before(async () => {
  srv = await crearServidor({ ficheroDb: ':memory:', puerto: 0, host: '127.0.0.1', log: () => {} });
  base = `http://127.0.0.1:${srv.puerto}/api`;
  tokenAdmin = (await api('POST', '/auth/login', { pin: '1234', dispositivo_nombre: 'test', dispositivo_tipo: 'tpv' }, null)).datos.token;
  tokenCamarero = (await api('POST', '/auth/login', { pin: '1111' }, null)).datos.token;
});

after(() => srv.cerrar());

test('login incorrecto y rutas protegidas', async () => {
  assert.equal((await api('POST', '/auth/login', { pin: '9999' }, null)).estado, 401);
  assert.equal((await api('GET', '/sala', null, null)).estado, 401);
  assert.equal((await api('GET', '/info', null, null)).estado, 200);
});

test('catálogo y sala de demostración', async () => {
  const cat = (await api('GET', '/catalogo')).datos;
  assert.ok(cat.familias.length >= 5);
  assert.ok(cat.productos.length > 20);
  const sala = (await api('GET', '/sala')).datos;
  assert.equal(sala.zonas[0].nombre, 'Salón');
  assert.equal(sala.zonas[0].mesas.length, 15);
});

test('flujo completo: abrir mesa, pedir, enviar, cobrar', async () => {
  const cat = (await api('GET', '/catalogo')).datos;
  const cana = cat.productos.find((p) => p.nombre === 'Cerveza caña');
  const entrecot = cat.productos.find((p) => p.nombre === 'Entrecot');
  const alPunto = cat.modificadores.find((m) => m.nombre === 'Al punto');
  const queso = cat.modificadores.find((m) => m.nombre === 'Extra queso');
  const mesa = (await api('GET', '/sala')).datos.zonas[0].mesas[0];

  const p = (await api('POST', '/pedidos', { mesa_id: mesa.id, comensales: 2 }, tokenCamarero)).datos;
  // abrir de nuevo la misma mesa devuelve la misma cuenta
  assert.equal((await api('POST', '/pedidos', { mesa_id: mesa.id }, tokenCamarero)).datos.id, p.id);

  // modificador obligatorio
  const sinPunto = await api('POST', `/pedidos/${p.id}/lineas`, { lineas: [{ producto_id: entrecot.id }] }, tokenCamarero);
  assert.equal(sinPunto.estado, 400);

  let r = await api('POST', `/pedidos/${p.id}/lineas`, {
    lineas: [{ producto_id: cana.id, cantidad: 3 }, { producto_id: entrecot.id, modificadores: [alPunto.id, queso.id], notas: 'sin sal' }],
  }, tokenCamarero);
  assert.equal(r.estado, 200);
  assert.equal(r.datos.total, 3 * 220 + 2200 + 100);

  r = await api('POST', `/pedidos/${p.id}/enviar`, {}, tokenCamarero);
  assert.equal(r.datos.pedido.lineas.every((l) => l.estado === 'enviado'), true);

  // un camarero no puede anular líneas enviadas
  const linea = r.datos.pedido.lineas[0];
  assert.equal((await api('DELETE', `/pedidos/${p.id}/lineas/${linea.id}`, null, tokenCamarero)).estado, 403);

  // sin caja abierta no se cobra
  const efectivo = cat.metodos_pago.find((m) => m.tipo === 'efectivo');
  const tarjeta = cat.metodos_pago.find((m) => m.tipo === 'tarjeta');
  r = await api('POST', `/pedidos/${p.id}/cobrar`, { pagos: [{ metodo_pago_id: efectivo.id }] }, tokenCamarero);
  assert.equal(r.estado, 409);
  assert.equal(r.datos.codigo, 'turno_cerrado');

  await api('POST', '/caja/abrir', { fondo_inicial: 10000 });

  // dividir: cobrar 1 caña aparte con tarjeta
  r = await api('POST', `/pedidos/${p.id}/cobrar`, { lineas: [{ id: linea.id, cantidad: 1 }], pagos: [{ metodo_pago_id: tarjeta.id }] }, tokenCamarero);
  assert.equal(r.estado, 200);
  assert.equal(r.datos.cerrado, true);
  assert.equal(r.datos.pedido.total, 220);
  assert.equal(r.datos.pedido.numero, 1);

  const resto = (await api('GET', `/pedidos/${p.id}`)).datos;
  assert.equal(resto.total, 2 * 220 + 2300);

  // pago a cuenta + resto en efectivo con cambio
  r = await api('POST', `/pedidos/${p.id}/cobrar`, { pagos: [{ metodo_pago_id: tarjeta.id, importe: 1000 }] }, tokenCamarero);
  assert.equal(r.datos.cerrado, false);
  assert.equal(r.datos.pedido.pendiente, 2740 - 1000);
  r = await api('POST', `/pedidos/${p.id}/cobrar`, { pagos: [{ metodo_pago_id: efectivo.id, entregado: 2000 }] }, tokenCamarero);
  assert.equal(r.datos.cerrado, true);
  assert.equal(r.datos.pedido.numero, 2);
  assert.equal(r.datos.pedido.pagos[1].cambio, 260);
  assert.match(r.datos.texto_ticket, /FACTURA SIMPLIFICADA/);

  // la mesa queda libre
  const m = (await api('GET', '/sala')).datos.zonas[0].mesas[0];
  assert.equal(m.pedido_id, null);

  // informe de caja
  const caja = (await api('GET', '/caja')).datos;
  assert.equal(caja.informe.tickets, 2);
  assert.equal(caja.informe.ventas_total, 2960);
  assert.equal(caja.informe.efectivo_esperado, 10000 + 1740);

  // devolución
  r = await api('POST', `/pedidos/${p.id}/rectificar`, { motivo: 'prueba' });
  assert.equal(r.estado, 200);
  assert.equal(r.datos.pedido.total, -2740);
  assert.equal((await api('POST', `/pedidos/${p.id}/rectificar`, {})).estado, 409);

  r = await api('POST', '/caja/cerrar', { efectivo_contado: 10000 });
  assert.equal(r.estado, 200);
  assert.equal(r.datos.informe.ventas_total, 220);
});

test('mover y juntar mesas', async () => {
  const cat = (await api('GET', '/catalogo')).datos;
  const cafe = cat.productos.find((p) => p.nombre === 'Café solo');
  const mesas = (await api('GET', '/sala')).datos.zonas[0].mesas;
  const a = (await api('POST', '/pedidos', { mesa_id: mesas[1].id })).datos;
  await api('POST', `/pedidos/${a.id}/lineas`, { lineas: [{ producto_id: cafe.id }] });
  const b = (await api('POST', '/pedidos', { mesa_id: mesas[2].id })).datos;
  await api('POST', `/pedidos/${b.id}/lineas`, { lineas: [{ producto_id: cafe.id, cantidad: 2 }] });

  let r = await api('POST', `/pedidos/${a.id}/mover`, { mesa_id: mesas[3].id });
  assert.equal(r.datos.id, a.id);
  assert.equal(r.datos.mesa_id, mesas[3].id);

  r = await api('POST', `/pedidos/${a.id}/mover`, { mesa_id: mesas[2].id });
  assert.equal(r.datos.id, b.id);
  assert.equal(r.datos.total, 3 * 140);
  assert.equal((await api('GET', `/pedidos/${a.id}`)).estado, 404);

  // anular cuenta sin enviar
  assert.equal((await api('POST', `/pedidos/${b.id}/anular`, { motivo: 'test' }, tokenCamarero)).estado, 200);
});

test('CRUD de catálogo con permisos', async () => {
  assert.equal((await api('POST', '/familias', { nombre: 'X' }, tokenCamarero)).estado, 403);
  const f = await api('POST', '/familias', { nombre: 'Tapas', color: '#123456', orden: 9 });
  assert.equal(f.estado, 201);
  const p = await api('POST', '/productos', { nombre: 'Tortilla', precio: 300, familia_id: f.datos.id, grupos_modificadores: [1] });
  assert.equal(p.estado, 201);
  assert.deepEqual(p.datos.grupos_modificadores, [1]);
  const u = await api('POST', '/usuarios', { nombre: 'Nuevo', rol: 'camarero', pin: '1111' });
  assert.equal(u.estado, 409); // PIN repetido
  assert.equal((await api('DELETE', `/productos/${p.datos.id}`)).estado, 200);
  const inc = (await api('GET', '/catalogo?desde=2000-01-01')).datos;
  assert.ok(inc.productos.some((x) => x.id === p.datos.id && x.activo === 0));
});
