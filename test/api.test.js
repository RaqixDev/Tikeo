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

test('producto agotado (86): no se puede pedir hasta reactivarlo', async () => {
  const creado = await api('POST', '/productos', { nombre: 'Lubina del día', precio: 2400, disponible: 0 });
  assert.equal(creado.estado, 201);
  assert.equal(creado.datos.disponible, 0);
  const producto = creado.datos;

  // sigue en el catálogo, marcado como no disponible, para que el TPV lo pinte agotado
  const cat = (await api('GET', '/catalogo')).datos;
  assert.equal(cat.productos.find((p) => p.id === producto.id)?.disponible, 0);

  // un camarero no puede cambiar la disponibilidad; hace falta encargado
  assert.equal((await api('PUT', `/productos/${producto.id}`, { disponible: 1 }, tokenCamarero)).estado, 403);

  const p = (await api('POST', '/pedidos', { nombre: 'Para llevar - prueba 86' }, tokenCamarero)).datos;
  let r = await api('POST', `/pedidos/${p.id}/lineas`, { lineas: [{ producto_id: producto.id }] }, tokenCamarero);
  assert.equal(r.estado, 409);
  assert.match(r.datos.error, /agotado/i);

  // al reactivarlo ya se puede pedir
  r = await api('PUT', `/productos/${producto.id}`, { disponible: 1 });
  assert.equal(r.estado, 200);
  assert.equal(r.datos.disponible, 1);
  r = await api('POST', `/pedidos/${p.id}/lineas`, { lineas: [{ producto_id: producto.id }] }, tokenCamarero);
  assert.equal(r.estado, 200);
  assert.equal(r.datos.total, 2400);
  const linea = r.datos.lineas[0];

  // si se agota después, tampoco se puede aumentar la cantidad de la línea
  await api('PUT', `/productos/${producto.id}`, { disponible: 0 });
  r = await api('PATCH', `/pedidos/${p.id}/lineas/${linea.id}`, { cantidad: 2 }, tokenCamarero);
  assert.equal(r.estado, 409);
  assert.match(r.datos.error, /agotado/i);

  await api('POST', `/pedidos/${p.id}/anular`, { motivo: 'test 86' });
  await api('DELETE', `/productos/${producto.id}`);
});

test('login: bloqueo tras 5 PIN incorrectos', async () => {
  const usuarios = (await api('GET', '/auth/usuarios', null, null)).datos;
  const carlos = usuarios.find((u) => u.nombre === 'Carlos');
  for (let i = 0; i < 4; i++)
    assert.equal((await api('POST', '/auth/login', { pin: '9999', usuario_id: carlos.id }, null)).estado, 401);
  const quinto = await api('POST', '/auth/login', { pin: '9999', usuario_id: carlos.id }, null);
  assert.equal(quinto.estado, 429);
  assert.equal(quinto.datos.codigo, 'demasiados_intentos');
  // ni siquiera con el PIN correcto se entra mientras dura el bloqueo
  assert.equal((await api('POST', '/auth/login', { pin: '2222', usuario_id: carlos.id }, null)).estado, 429);
});

test('login: el bloqueo caduca y un acierto limpia el contador', async () => {
  let ahoraFalsa = 1_000_000;
  const srv2 = await crearServidor({
    ficheroDb: ':memory:', puerto: 0, host: '127.0.0.1', log: () => {},
    limiteLogin: { maxIntentos: 2, ventanaMs: 10 * 60 * 1000, bloqueoMs: 5 * 60 * 1000, ahora: () => ahoraFalsa },
  });
  const login = async (pin) => {
    const r = await fetch(`http://127.0.0.1:${srv2.puerto}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin }),
    });
    return r.status;
  };
  try {
    assert.equal(await login('9999'), 401);
    assert.equal(await login('1234'), 200); // acierto: limpia el contador
    assert.equal(await login('9999'), 401); // un fallo suelto no bloquea
    assert.equal(await login('9999'), 429); // segundo fallo seguido: bloqueo
    assert.equal(await login('1234'), 429);
    ahoraFalsa += 5 * 60 * 1000 + 1; // pasa el bloqueo sin esperar de verdad
    assert.equal(await login('1234'), 200);
  } finally {
    await srv2.cerrar();
  }
});

test('marchas y tiempos: heredar, enviar por tiempos y marchar', async () => {
  const cat = (await api('GET', '/catalogo')).datos;
  // La carta de demostración ya trae el tiempo por defecto de cada familia
  const tiempoFam = (nombre) => cat.familias.find((f) => f.nombre === nombre)?.tiempo_defecto;
  assert.equal(tiempoFam('Bebidas'), 0);
  assert.equal(tiempoFam('Entrantes'), 1);
  assert.equal(tiempoFam('Principales'), 2);
  assert.equal(tiempoFam('Postres'), 3);

  const prod = (nombre) => cat.productos.find((p) => p.nombre === nombre);
  const mesa = (await api('GET', '/sala')).datos.zonas[0].mesas[4];
  const pendientesEnSala = async () =>
    (await api('GET', '/sala')).datos.zonas[0].mesas.find((m) => m.id === mesa.id).pendientes;
  const p = (await api('POST', '/pedidos', { mesa_id: mesa.id, comensales: 2 }, tokenCamarero)).datos;
  let r = await api('POST', `/pedidos/${p.id}/lineas`, {
    lineas: [
      { producto_id: prod('Cerveza caña').id, cantidad: 2 },
      { producto_id: prod('Patatas bravas').id },
      { producto_id: prod('Lubina a la plancha').id },
      { producto_id: prod('Tarta de queso').id },
    ],
  }, tokenCamarero);
  assert.equal(r.estado, 200);
  const porNombre = (pedido, nombre) => pedido.lineas.find((l) => l.nombre === nombre);
  assert.equal(porNombre(r.datos, 'Cerveza caña').tiempo, 0);
  assert.equal(porNombre(r.datos, 'Patatas bravas').tiempo, 1);
  assert.equal(porNombre(r.datos, 'Lubina a la plancha').tiempo, 2);
  assert.equal(porNombre(r.datos, 'Tarta de queso').tiempo, 3);

  // Enviar solo bebidas y primeros: segundos y postre quedan pendientes
  r = await api('POST', `/pedidos/${p.id}/enviar`, { tiempos: [0, 1] }, tokenCamarero);
  assert.equal(r.estado, 200);
  assert.equal(r.datos.enviadas, 2);
  assert.equal(porNombre(r.datos.pedido, 'Cerveza caña').estado, 'enviado');
  assert.ok(porNombre(r.datos.pedido, 'Cerveza caña').marchado_en);
  assert.equal(porNombre(r.datos.pedido, 'Lubina a la plancha').estado, 'pendiente');
  assert.equal(porNombre(r.datos.pedido, 'Tarta de queso').estado, 'pendiente');
  const textos = r.datos.comandas.map((c) => c.texto).join('\n');
  assert.match(textos, /\*\*\* BEBIDAS \*\*\*/);
  assert.match(textos, /\*\*\* 1º \*\*\*/);
  assert.doesNotMatch(textos, /Lubina/);
  assert.equal(await pendientesEnSala(), 2); // segundo y postre siguen sin enviar en sala

  // Una línea ya enviada no puede cambiar de tiempo
  const cana = porNombre(r.datos.pedido, 'Cerveza caña');
  assert.equal((await api('PATCH', `/pedidos/${p.id}/lineas/${cana.id}`, { tiempo: 2 }, tokenCamarero)).estado, 409);

  // Marchar los segundos
  r = await api('POST', `/pedidos/${p.id}/marchar`, { tiempo: 2 }, tokenCamarero);
  assert.equal(r.estado, 200);
  assert.equal(r.datos.marchadas, 1);
  assert.equal(r.datos.tiempo, 2);
  const lubina = porNombre(r.datos.pedido, 'Lubina a la plancha');
  assert.equal(lubina.estado, 'enviado');
  assert.ok(lubina.enviado_en && lubina.marchado_en);
  assert.equal(porNombre(r.datos.pedido, 'Tarta de queso').estado, 'pendiente');
  assert.match(r.datos.comandas.map((c) => c.texto).join('\n'), /\*\*\* MARCHA 2º \*\*\*/);
  assert.equal(await pendientesEnSala(), 1); // solo queda el postre

  // Marchar otra vez el mismo tiempo: nada pendiente, sin comanda vacía
  r = await api('POST', `/pedidos/${p.id}/marchar`, { tiempo: 2 }, tokenCamarero);
  assert.equal(r.estado, 200);
  assert.equal(r.datos.marchadas, 0);
  assert.deepEqual(r.datos.comandas, []);
  assert.match(r.datos.mensaje, /No hay nada pendiente de marchar/);

  // Enviar sin parámetros sigue enviando todo lo pendiente (compatibilidad)
  r = await api('POST', `/pedidos/${p.id}/enviar`, {}, tokenCamarero);
  assert.equal(r.datos.enviadas, 1);
  assert.equal(porNombre(r.datos.pedido, 'Tarta de queso').estado, 'enviado');

  await api('POST', `/pedidos/${p.id}/anular`, { motivo: 'test marchas' });
});

test('marchas: tiempo explícito, cambio en pendiente y valores inválidos', async () => {
  const fam = await api('POST', '/familias', { nombre: 'Guisos', color: '#123456', orden: 20, tiempo_defecto: 2 });
  assert.equal(fam.estado, 201);
  assert.equal(fam.datos.tiempo_defecto, 2);
  assert.equal((await api('POST', '/familias', { nombre: 'Mala', tiempo_defecto: 9 })).estado, 400);

  const creado = await api('POST', '/productos', { nombre: 'Cocido', precio: 1600, familia_id: fam.datos.id });
  assert.equal(creado.estado, 201);
  const producto = creado.datos;

  const p = (await api('POST', '/pedidos', { nombre: 'Prueba tiempos' }, tokenCamarero)).datos;
  // hereda el 2 de su familia
  let r = await api('POST', `/pedidos/${p.id}/lineas`, { lineas: [{ producto_id: producto.id }] }, tokenCamarero);
  assert.equal(r.datos.lineas[0].tiempo, 2);
  const linea = r.datos.lineas[0];

  // cambiar el tiempo de la familia no altera la línea ya creada (es una copia)
  await api('PUT', `/familias/${fam.datos.id}`, { tiempo_defecto: 1 });
  r = await api('GET', `/pedidos/${p.id}`, null, tokenCamarero);
  assert.equal(r.datos.lineas[0].tiempo, 2);

  // en pendiente sí se puede mover de tiempo
  r = await api('PATCH', `/pedidos/${p.id}/lineas/${linea.id}`, { tiempo: 3 }, tokenCamarero);
  assert.equal(r.estado, 200);
  assert.equal(r.datos.lineas[0].tiempo, 3);

  // tiempo explícito al añadir manda sobre el de la familia
  r = await api('POST', `/pedidos/${p.id}/lineas`, { lineas: [{ producto_id: producto.id, tiempo: 0 }] }, tokenCamarero);
  assert.equal(r.datos.lineas.find((l) => l.id !== linea.id).tiempo, 0);

  // valores inválidos, en líneas, enviar y marchar
  assert.equal((await api('POST', `/pedidos/${p.id}/lineas`, { lineas: [{ producto_id: producto.id, tiempo: 4 }] }, tokenCamarero)).estado, 400);
  assert.equal((await api('PATCH', `/pedidos/${p.id}/lineas/${linea.id}`, { tiempo: -1 }, tokenCamarero)).estado, 400);
  assert.equal((await api('POST', `/pedidos/${p.id}/marchar`, { tiempo: 7 }, tokenCamarero)).estado, 400);
  assert.equal((await api('POST', `/pedidos/${p.id}/marchar`, {}, tokenCamarero)).estado, 400);
  assert.equal((await api('POST', `/pedidos/${p.id}/enviar`, { tiempos: [] }, tokenCamarero)).estado, 400);
  assert.equal((await api('POST', `/pedidos/${p.id}/enviar`, { tiempos: [1, 'x'] }, tokenCamarero)).estado, 400);

  await api('POST', `/pedidos/${p.id}/anular`, { motivo: 'test tiempos' });
  await api('DELETE', `/productos/${producto.id}`);
  await api('DELETE', `/familias/${fam.datos.id}`);
});

test('migración v3 sobre una base v2', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { DatabaseSync } = require('node:sqlite');
  const { MIGRACIONES } = require('../server/db/schema');
  const { abrirBaseDatos } = require('../server/db');

  const carpeta = fs.mkdtempSync(path.join(os.tmpdir(), 'tikeo-v2-'));
  const fichero = path.join(carpeta, 'tikeo.db');
  try {
    // Base tal como quedaba con la 0.2a: migraciones 1 y 2 aplicadas, con datos
    const vieja = new DatabaseSync(fichero);
    vieja.exec('CREATE TABLE migraciones (version INTEGER PRIMARY KEY, nombre TEXT, aplicada_en TEXT)');
    for (const m of MIGRACIONES.filter((x) => x.version <= 2)) {
      vieja.exec(m.sql);
      vieja.prepare('INSERT INTO migraciones (version, nombre) VALUES (?, ?)').run(m.version, m.nombre);
    }
    vieja.prepare("INSERT INTO usuarios (nombre, pin_hash, rol) VALUES ('Admin', 'x', 'admin')").run();
    vieja.prepare("INSERT INTO familias (nombre) VALUES ('Principales')").run();
    vieja.prepare("INSERT INTO productos (familia_id, nombre, precio, disponible) VALUES (1, 'Entrecot', 2200, 0)").run();
    vieja.prepare("INSERT INTO pedidos (nombre) VALUES ('Mesa antigua')").run();
    vieja.prepare("INSERT INTO lineas_pedido (pedido_id, producto_id, nombre, precio_unitario) VALUES (1, 1, 'Entrecot', 2200)").run();
    vieja.close();

    const db = abrirBaseDatos(fichero);
    try {
      assert.deepEqual(db.all('SELECT version FROM migraciones ORDER BY version').map((r) => r.version), [1, 2, 3]);
      assert.equal(db.get('SELECT tiempo_defecto FROM familias WHERE id = 1').tiempo_defecto, 1);
      const linea = db.get('SELECT tiempo, marchado_en FROM lineas_pedido WHERE id = 1');
      assert.equal(linea.tiempo, 1);
      assert.equal(linea.marchado_en, null);
      // y lo de la 0.2a sigue intacto
      assert.equal(db.get('SELECT disponible FROM productos WHERE id = 1').disponible, 0);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(carpeta, { recursive: true, force: true });
  }
});
