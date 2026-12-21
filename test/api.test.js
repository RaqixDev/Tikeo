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
      assert.deepEqual(db.all('SELECT version FROM migraciones ORDER BY version').map((r) => r.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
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

test('cocina KDS: tarjetas, filtro por estación, estados y servido', async () => {
  const cat = (await api('GET', '/catalogo')).datos;
  const prod = (nombre) => cat.productos.find((p) => p.nombre === nombre);
  const impresoras = (await api('GET', '/impresoras')).datos;
  const cocina = impresoras.find((i) => i.nombre === 'Cocina');
  const barra = impresoras.find((i) => i.nombre === 'Barra');
  assert.ok(cocina && barra);

  const mesa = (await api('GET', '/sala')).datos.zonas[0].mesas[5];
  const p = (await api('POST', '/pedidos', { mesa_id: mesa.id, comensales: 3 }, tokenCamarero)).datos;
  let r = await api('POST', `/pedidos/${p.id}/lineas`, {
    lineas: [
      { producto_id: prod('Patatas bravas').id, cantidad: 2, notas: 'poco picantes' },
      { producto_id: prod('Cerveza caña').id, cantidad: 3 },
    ],
  }, tokenCamarero);
  assert.equal(r.estado, 200);
  const bravas = r.datos.lineas.find((l) => l.nombre === 'Patatas bravas');
  const cana = r.datos.lineas.find((l) => l.nombre === 'Cerveza caña');

  // Sin enviar todavía no hay tarjeta en cocina
  let kds = (await api('GET', '/cocina', null, tokenCamarero)).datos;
  assert.equal(kds.comandas.some((t) => t.pedido_id === p.id), false);
  assert.ok(kds.estaciones.some((e) => e.id === cocina.id));

  r = await api('POST', `/pedidos/${p.id}/enviar`, { tiempos: [0, 1] }, tokenCamarero);
  assert.equal(r.datos.enviadas, 2);

  // UNA sola tarjeta por mesa, con bebidas y primero en secciones
  kds = (await api('GET', '/cocina', null, tokenCamarero)).datos;
  const tarjetas = kds.comandas.filter((t) => t.pedido_id === p.id);
  assert.equal(tarjetas.length, 1);
  const tarjeta = tarjetas[0];
  assert.equal(tarjeta.mesa_nombre, mesa.nombre);
  assert.equal(tarjeta.comensales, 3);
  assert.ok(tarjeta.usuario_nombre);
  assert.ok(tarjeta.enviado_en && tarjeta.minutos >= 0);
  assert.equal(tarjeta.estado_cocina, 'pendiente');
  assert.deepEqual(tarjeta.progreso, { listas: 0, total: 5 }, '2 bravas + 3 cañas son 5 platos');
  assert.deepEqual(tarjeta.secciones.map((sec) => sec.tiempo), [0, 1]);
  assert.deepEqual(tarjeta.secciones[0].lineas.map((l) => l.nombre), ['Cerveza caña']);
  assert.deepEqual(tarjeta.secciones[1].lineas.map((l) => l.nombre), ['Patatas bravas']);
  const lineaBravas = tarjeta.lineas.find((l) => l.nombre === 'Patatas bravas');
  assert.equal(lineaBravas.cantidad, 2);
  assert.equal(lineaBravas.notas, 'poco picantes');
  assert.equal(lineaBravas.estado_cocina, 'pendiente');
  assert.equal(lineaBravas.impresora_id, cocina.id);

  // Filtro por estación: sigue una tarjeta por mesa, solo con sus líneas
  kds = (await api('GET', `/cocina?impresora_id=${cocina.id}`)).datos;
  const soloCocina = kds.comandas.filter((t) => t.pedido_id === p.id);
  assert.equal(soloCocina.length, 1);
  assert.deepEqual(soloCocina[0].lineas.map((l) => l.nombre), ['Patatas bravas']);
  assert.deepEqual(soloCocina[0].secciones.map((sec) => sec.tiempo), [1]);
  kds = (await api('GET', `/cocina?impresora_id=${barra.id}`)).datos;
  const soloBarra = kds.comandas.filter((t) => t.pedido_id === p.id);
  assert.equal(soloBarra.length, 1);
  assert.deepEqual(soloBarra[0].lineas.map((l) => l.nombre), ['Cerveza caña']);
  assert.deepEqual(soloBarra[0].secciones.map((sec) => sec.tiempo), [0]);

  // Transiciones inválidas: saltar pasos o estado desconocido
  assert.equal((await api('POST', `/cocina/lineas/${bravas.id}/estado`, { estado_cocina: 'listo' }, tokenCamarero)).estado, 409);
  assert.equal((await api('POST', `/cocina/lineas/${bravas.id}/estado`, { estado_cocina: 'volando' }, tokenCamarero)).estado, 400);
  assert.equal((await api('POST', '/cocina/lineas/999999/estado', { estado_cocina: 'listo' }, tokenCamarero)).estado, 404);

  // Avance paso a paso por un camarero, con marcas de tiempo, y vuelta atrás
  r = await api('POST', `/cocina/lineas/${bravas.id}/estado`, { estado_cocina: 'en_preparacion' }, tokenCamarero);
  assert.equal(r.estado, 200);
  assert.equal(r.datos.linea.estado_cocina, 'en_preparacion');
  assert.ok(r.datos.linea.preparando_en);
  r = await api('POST', `/cocina/lineas/${bravas.id}/estado`, { estado_cocina: 'listo' }, tokenCamarero);
  assert.ok(r.datos.linea.listo_en);
  assert.equal((await api('POST', `/cocina/lineas/${bravas.id}/estado`, { estado_cocina: 'pendiente' }, tokenCamarero)).estado, 409);
  r = await api('POST', `/cocina/lineas/${bravas.id}/estado`, { estado_cocina: 'en_preparacion' }, tokenCamarero);
  assert.equal(r.estado, 200);
  assert.equal(r.datos.linea.listo_en, null);

  // Sección completa (compatibilidad tiempo+estación): 1º listo de golpe,
  // pero la tarjeta de la mesa sigue ahí con las bebidas pendientes
  r = await api('POST', '/cocina/tarjeta/estado', {
    pedido_id: p.id, tiempo: 1, impresora_id: cocina.id, estado_cocina: 'listo',
  }, tokenCamarero);
  assert.equal(r.estado, 200);
  assert.equal(r.datos.actualizadas, 1);
  kds = (await api('GET', '/cocina')).datos;
  const trasSeccion = kds.comandas.find((t) => t.pedido_id === p.id);
  assert.equal(trasSeccion.estado_cocina, 'pendiente');
  assert.deepEqual(trasSeccion.progreso, { listas: 2, total: 5 }, 'las 2 bravas listas cuentan como 2');

  r = await api('POST', `/cocina/lineas/${bravas.id}/estado`, { estado_cocina: 'servido' }, tokenCamarero);
  assert.ok(r.datos.linea.servido_en);
  kds = (await api('GET', '/cocina')).datos;
  const quedanBebidas = kds.comandas.filter((t) => t.pedido_id === p.id);
  assert.equal(quedanBebidas.length, 1);
  // El plato servido se queda visible en la tarjeta mientras la mesa sigue
  // en cocina, para poder retrocederlo si se tocó por error.
  assert.deepEqual(quedanBebidas[0].lineas.map((l) => [l.nombre, l.estado_cocina]),
    [['Cerveza caña', 'pendiente'], ['Patatas bravas', 'servido']]);

  // Mesa completa de golpe, sin tiempo ni estación: al servirse desaparece
  r = await api('POST', '/cocina/tarjeta/estado', {
    pedido_id: p.id, estado_cocina: 'servido',
  }, tokenCamarero);
  assert.equal(r.datos.actualizadas, 1);
  kds = (await api('GET', '/cocina')).datos;
  assert.equal(kds.comandas.some((t) => t.pedido_id === p.id), false);
  assert.ok(cana.id);

  await api('POST', `/pedidos/${p.id}/anular`, { motivo: 'test KDS' });
});

test('cocina KDS: entrantes de 1º y 4 paellas de 2º en UNA sola tarjeta de mesa', async () => {
  const cat = (await api('GET', '/catalogo')).datos;
  const prod = (nombre) => cat.productos.find((p) => p.nombre === nombre);
  const mesa = (await api('GET', '/sala')).datos.zonas[0].mesas[6];
  const p = (await api('POST', '/pedidos', { mesa_id: mesa.id, comensales: 4 }, tokenCamarero)).datos;
  let r = await api('POST', `/pedidos/${p.id}/lineas`, {
    lineas: [
      { producto_id: prod('Patatas bravas').id, cantidad: 1 },
      { producto_id: prod('Paella (ración)').id, cantidad: 4 },
    ],
  }, tokenCamarero);
  assert.equal(r.estado, 200);
  r = await api('POST', `/pedidos/${p.id}/enviar`, {}, tokenCamarero);
  assert.equal(r.datos.enviadas, 2);

  const tarjetas = (await api('GET', '/cocina', null, tokenCamarero)).datos.comandas
    .filter((t) => t.pedido_id === p.id);
  assert.equal(tarjetas.length, 1, 'una sola tarjeta por mesa');
  const tarjeta = tarjetas[0];
  assert.deepEqual(tarjeta.secciones.map((sec) => sec.tiempo), [1, 2]);
  assert.deepEqual(tarjeta.secciones[0].lineas.map((l) => l.nombre), ['Patatas bravas']);
  assert.deepEqual(
    tarjeta.secciones[1].lineas.map((l) => [l.nombre, l.cantidad]),
    [['Paella (ración)', 4]],
    'las 4 paellas se ven en la misma tarjeta, bajo el encabezado 2º'
  );
  assert.deepEqual(tarjeta.progreso, { listas: 0, total: 5 }, '1 bravas + 4 paellas son 5 platos');

  // Botón por sección: solo el 1º listo, la paella sigue pendiente
  r = await api('POST', '/cocina/tarjeta/estado', {
    pedido_id: p.id, tiempo: 1, estado_cocina: 'listo',
  }, tokenCamarero);
  assert.equal(r.estado, 200);
  assert.equal(r.datos.actualizadas, 1);
  let kds = (await api('GET', '/cocina', null, tokenCamarero)).datos;
  let actual = kds.comandas.find((t) => t.pedido_id === p.id);
  assert.deepEqual(actual.progreso, { listas: 1, total: 5 });
  assert.equal(actual.secciones[1].lineas[0].estado_cocina, 'pendiente');

  // Mesa completa: todo listo y luego servido; la tarjeta desaparece
  r = await api('POST', '/cocina/tarjeta/estado', {
    pedido_id: p.id, estado_cocina: 'listo',
  }, tokenCamarero);
  assert.equal(r.datos.actualizadas, 1);
  kds = (await api('GET', '/cocina', null, tokenCamarero)).datos;
  actual = kds.comandas.find((t) => t.pedido_id === p.id);
  assert.equal(actual.estado_cocina, 'listo');
  assert.deepEqual(actual.progreso, { listas: 5, total: 5 });
  r = await api('POST', '/cocina/tarjeta/estado', {
    pedido_id: p.id, estado_cocina: 'servido',
  }, tokenCamarero);
  assert.equal(r.datos.actualizadas, 2);
  kds = (await api('GET', '/cocina', null, tokenCamarero)).datos;
  assert.equal(kds.comandas.some((t) => t.pedido_id === p.id), false);

  await api('POST', `/pedidos/${p.id}/anular`, { motivo: 'test KDS paella' });
});

test('cocina KDS: mesas terminadas consultables y reapertura tras un error', async () => {
  const cat = (await api('GET', '/catalogo')).datos;
  const prod = (nombre) => cat.productos.find((p) => p.nombre === nombre);
  const impresoras = (await api('GET', '/impresoras')).datos;
  const cocina = impresoras.find((i) => i.nombre === 'Cocina');
  const barra = impresoras.find((i) => i.nombre === 'Barra');
  const mesa = (await api('GET', '/sala')).datos.zonas[0].mesas[7];
  const p = (await api('POST', '/pedidos', { mesa_id: mesa.id, comensales: 2 }, tokenCamarero)).datos;
  let r = await api('POST', `/pedidos/${p.id}/lineas`, {
    lineas: [
      { producto_id: prod('Cerveza caña').id, cantidad: 2 },
      { producto_id: prod('Patatas bravas').id, cantidad: 1 },
      { producto_id: prod('Paella (ración)').id, cantidad: 2 },
    ],
  }, tokenCamarero);
  assert.equal(r.estado, 200);
  const paella = r.datos.lineas.find((l) => l.nombre === 'Paella (ración)');
  await api('POST', `/pedidos/${p.id}/enviar`, {}, tokenCamarero);

  const enCocina = async (extra = '') =>
    (await api('GET', `/cocina${extra}`, null, tokenCamarero)).datos;
  const terminadas = async (extra = '') =>
    (await api('GET', `/cocina?vista=terminadas${extra}`, null, tokenCamarero)).datos;
  assert.equal((await api('GET', '/cocina?vista=volando')).estado, 400);

  // Solo cocina servida: la mesa sigue en cocina por la barra, pero en el
  // filtro Cocina ya consta terminada y en Barra todavía no.
  r = await api('POST', '/cocina/tarjeta/estado', {
    pedido_id: p.id, impresora_id: cocina.id, estado_cocina: 'servido',
  }, tokenCamarero);
  assert.equal(r.datos.actualizadas, 2);
  assert.ok((await enCocina()).comandas.some((t) => t.pedido_id === p.id));
  assert.equal((await terminadas()).comandas.some((t) => t.pedido_id === p.id), false,
    'con una línea sin servir no es una mesa terminada');
  const termCocina = (await terminadas(`&impresora_id=${cocina.id}`)).comandas
    .filter((t) => t.pedido_id === p.id);
  assert.equal(termCocina.length, 1);
  assert.deepEqual(termCocina[0].lineas.map((l) => l.nombre), ['Patatas bravas', 'Paella (ración)']);
  assert.ok(termCocina[0].terminado_en);
  assert.equal((await terminadas(`&impresora_id=${barra.id}`)).comandas
    .some((t) => t.pedido_id === p.id), false);

  // Mesa completa servida: desaparece de En cocina y aparece en Terminadas
  r = await api('POST', '/cocina/tarjeta/estado', {
    pedido_id: p.id, estado_cocina: 'servido',
  }, tokenCamarero);
  assert.equal(r.datos.actualizadas, 1);
  let kds = await enCocina();
  assert.equal(kds.comandas.some((t) => t.pedido_id === p.id), false);
  assert.ok(kds.contadores.terminadas >= 1 && kds.contadores.en_cocina >= 0);
  let term = await terminadas();
  let tarjeta = term.comandas.find((t) => t.pedido_id === p.id);
  assert.ok(tarjeta, 'la mesa servida se puede consultar en Terminadas');
  assert.equal(tarjeta.terminada, true);
  assert.ok(tarjeta.terminado_en && tarjeta.usuario_nombre && tarjeta.comensales === 2);
  assert.deepEqual(tarjeta.secciones.map((sec) => sec.tiempo), [0, 1, 2]);
  assert.deepEqual(tarjeta.progreso, { listas: 5, total: 5 }, '2 cañas + 1 bravas + 2 paellas');

  // Otra mesa terminada después sale antes: recientes primero
  const mesa2 = (await api('GET', '/sala')).datos.zonas[0].mesas[8];
  const p2 = (await api('POST', '/pedidos', { mesa_id: mesa2.id }, tokenCamarero)).datos;
  await api('POST', `/pedidos/${p2.id}/lineas`, {
    lineas: [{ producto_id: prod('Cerveza caña').id }],
  }, tokenCamarero);
  await api('POST', `/pedidos/${p2.id}/enviar`, {}, tokenCamarero);
  await api('POST', '/cocina/tarjeta/estado', { pedido_id: p2.id, estado_cocina: 'servido' }, tokenCamarero);
  term = await terminadas();
  const orden = term.comandas.map((t) => t.pedido_id).filter((id) => id === p.id || id === p2.id);
  assert.deepEqual(orden, [p2.id, p.id], 'terminadas más recientes primero');

  // Error al tocar un plato: retroceder la paella reabre la mesa, con el
  // resto servido visible en la misma tarjeta
  r = await api('POST', `/cocina/lineas/${paella.id}/estado`, { estado_cocina: 'listo' }, tokenCamarero);
  assert.equal(r.estado, 200);
  kds = await enCocina();
  tarjeta = kds.comandas.find((t) => t.pedido_id === p.id);
  assert.ok(tarjeta, 'al retroceder un plato la mesa vuelve a En cocina');
  assert.deepEqual(
    tarjeta.lineas.map((l) => [l.nombre, l.estado_cocina]),
    [['Cerveza caña', 'servido'], ['Patatas bravas', 'servido'], ['Paella (ración)', 'listo']]
  );
  assert.equal((await terminadas()).comandas.some((t) => t.pedido_id === p.id), false);

  // Servir de nuevo y reabrir la mesa entera a listo
  await api('POST', `/cocina/lineas/${paella.id}/estado`, { estado_cocina: 'servido' }, tokenCamarero);
  assert.ok((await terminadas()).comandas.some((t) => t.pedido_id === p.id));
  r = await api('POST', '/cocina/tarjeta/estado', {
    pedido_id: p.id, estado_cocina: 'listo',
  }, tokenCamarero);
  assert.equal(r.datos.actualizadas, 3);
  assert.equal(r.datos.reapertura, true);
  kds = await enCocina();
  tarjeta = kds.comandas.find((t) => t.pedido_id === p.id);
  assert.equal(tarjeta.estado_cocina, 'listo');
  assert.equal((await terminadas()).comandas.some((t) => t.pedido_id === p.id), false);

  // Reabrir solo una sección servida con reabrir explícito
  await api('POST', '/cocina/tarjeta/estado', { pedido_id: p.id, estado_cocina: 'servido' }, tokenCamarero);
  r = await api('POST', '/cocina/tarjeta/estado', {
    pedido_id: p.id, tiempo: 2, estado_cocina: 'listo', reabrir: true,
  }, tokenCamarero);
  assert.equal(r.datos.actualizadas, 1);
  assert.equal(r.datos.reapertura, true);
  tarjeta = (await enCocina()).comandas.find((t) => t.pedido_id === p.id);
  assert.deepEqual(
    tarjeta.lineas.map((l) => [l.nombre, l.estado_cocina]),
    [['Cerveza caña', 'servido'], ['Patatas bravas', 'servido'], ['Paella (ración)', 'listo']]
  );

  // Con un postre aún sin enviar la mesa no consta terminada
  await api('POST', `/cocina/lineas/${paella.id}/estado`, { estado_cocina: 'servido' }, tokenCamarero);
  await api('POST', `/pedidos/${p.id}/lineas`, {
    lineas: [{ producto_id: prod('Flan casero').id }],
  }, tokenCamarero);
  tarjeta = (await enCocina()).comandas.find((t) => t.pedido_id === p.id);
  assert.ok(tarjeta && tarjeta.pendientes_envio === 1);
  assert.equal((await terminadas()).comandas.some((t) => t.pedido_id === p.id), false);

  await api('POST', `/pedidos/${p.id}/anular`, { motivo: 'test KDS terminadas' });
  await api('POST', `/pedidos/${p2.id}/anular`, { motivo: 'test KDS terminadas' });
});

test('cocina KDS: línea anulada tras enviar aparece como aviso', async () => {
  const cat = (await api('GET', '/catalogo')).datos;
  const bravas = cat.productos.find((p) => p.nombre === 'Patatas bravas');
  const p = (await api('POST', '/pedidos', { nombre: 'Prueba aviso KDS' }, tokenCamarero)).datos;
  let r = await api('POST', `/pedidos/${p.id}/lineas`, { lineas: [{ producto_id: bravas.id }] }, tokenCamarero);
  const linea = r.datos.lineas[0];
  await api('POST', `/pedidos/${p.id}/enviar`, {}, tokenCamarero);

  r = await api('DELETE', `/pedidos/${p.id}/lineas/${linea.id}?motivo=${encodeURIComponent('cliente se va')}`);
  assert.equal(r.estado, 200);

  const kds = (await api('GET', '/cocina', null, tokenCamarero)).datos;
  const tarjeta = kds.comandas.find((t) => t.pedido_id === p.id);
  assert.ok(tarjeta, 'la anulación reciente debe verse en cocina');
  assert.equal(tarjeta.anulada, true);
  assert.equal(tarjeta.lineas[0].anulada, true);
  assert.equal(tarjeta.lineas[0].estado, 'anulado');
  assert.equal(tarjeta.lineas[0].anulado_motivo, 'cliente se va');

  // Y ya no se puede avanzar su estado de cocina
  assert.equal((await api('POST', `/cocina/lineas/${linea.id}/estado`, { estado_cocina: 'en_preparacion' }, tokenCamarero)).estado, 409);

  await api('POST', `/pedidos/${p.id}/anular`, { motivo: 'test aviso KDS' });
});

test('cocina KDS: productos iguales agrupados y toque al grupo entero', async () => {
  const cat = (await api('GET', '/catalogo')).datos;
  const croquetas = await productoDemo('Croquetas caseras');
  const paella = await productoDemo('Paella (ración)');
  const entrecot = await productoDemo('Entrecot');
  const alPunto = cat.modificadores.find((m) => m.nombre === 'Al punto');
  const muyHecho = cat.modificadores.find((m) => m.nombre === 'Muy hecho');
  const menu = await crearMenuPrueba('Menú agrupado KDS', [
    { nombre: 'Primero', tiempo: 1, obligatorio: true, productos: [{ producto_id: croquetas.id }] },
    { nombre: 'Segundo', tiempo: 2, obligatorio: true, productos: [{ producto_id: paella.id }] },
  ], { precio: 1000 });

  const p = (await api('POST', '/pedidos', { nombre: 'Prueba KDS agrupado' }, tokenCamarero)).datos;
  // Dos menús con las mismas elecciones: dos líneas reales de croquetas.
  let r = await api('POST', `/pedidos/${p.id}/menus`, {
    menu_id: menu.id,
    instancias: [0, 1].map(() => ({
      elecciones: [eleccion(menu, 'Primero', croquetas.id), eleccion(menu, 'Segundo', paella.id)],
    })),
  }, tokenCamarero);
  assert.equal(r.estado, 200, JSON.stringify(r.datos));
  // Dos entrecots con distinto punto: no deben mezclarse en un grupo.
  r = await api('POST', `/pedidos/${p.id}/lineas`, {
    lineas: [
      { producto_id: entrecot.id, modificadores: [alPunto.id] },
      { producto_id: entrecot.id, modificadores: [muyHecho.id] },
    ],
  }, tokenCamarero);
  assert.equal(r.estado, 200, JSON.stringify(r.datos));
  await api('POST', `/pedidos/${p.id}/enviar`, {}, tokenCamarero);

  const tarjetaKds = async () =>
    (await api('GET', '/cocina', null, tokenCamarero)).datos.comandas.find((t) => t.pedido_id === p.id);
  let tarjeta = await tarjetaKds();
  assert.equal(tarjeta.lineas.length, 6, 'las líneas reales no cambian');
  const seccion1 = tarjeta.secciones.find((s) => s.tiempo === 1);
  assert.equal(seccion1.grupos.length, 1, 'las dos croquetas se pintan como un grupo');
  assert.equal(seccion1.grupos[0].nombre, 'Croquetas caseras');
  assert.equal(seccion1.grupos[0].cantidad, 2);
  assert.equal(seccion1.grupos[0].linea_ids.length, 2);
  const seccion2 = tarjeta.secciones.find((s) => s.tiempo === 2);
  assert.equal(seccion2.grupos.find((g) => g.nombre === 'Paella (ración)').cantidad, 2);
  const entrecots = seccion2.grupos.filter((g) => g.nombre === 'Entrecot');
  assert.equal(entrecots.length, 2, 'modificadores distintos no se mezclan');
  assert.ok(entrecots.every((g) => g.cantidad === 1));

  // Tocar el grupo avanza las dos líneas a la vez, paso a paso.
  const ids = seccion1.grupos[0].linea_ids;
  r = await api('POST', '/cocina/lineas/estado', { linea_ids: ids, estado_cocina: 'en_preparacion' }, tokenCamarero);
  assert.equal(r.estado, 200, JSON.stringify(r.datos));
  assert.equal(r.datos.actualizadas, 2);
  r = await api('POST', '/cocina/lineas/estado', { linea_ids: ids, estado_cocina: 'listo' }, tokenCamarero);
  assert.equal(r.estado, 200);
  tarjeta = await tarjetaKds();
  assert.ok(tarjeta.lineas.filter((l) => l.nombre === 'Croquetas caseras')
    .every((l) => l.estado_cocina === 'listo'));
  assert.deepEqual(tarjeta.progreso, { listas: 2, total: 6 }, 'progreso en platos reales');

  // La flecha del grupo retrocede las dos.
  r = await api('POST', '/cocina/lineas/estado', { linea_ids: ids, estado_cocina: 'en_preparacion' }, tokenCamarero);
  assert.equal(r.estado, 200);
  tarjeta = await tarjetaKds();
  assert.ok(tarjeta.lineas.filter((l) => l.nombre === 'Croquetas caseras')
    .every((l) => l.estado_cocina === 'en_preparacion'));

  // Estados distintos no se mezclan: una lista y otra en preparación.
  await api('POST', `/cocina/lineas/${ids[0]}/estado`, { estado_cocina: 'listo' }, tokenCamarero);
  tarjeta = await tarjetaKds();
  const gruposCroquetas = tarjeta.secciones.find((s) => s.tiempo === 1).grupos
    .filter((g) => g.nombre === 'Croquetas caseras');
  assert.deepEqual(gruposCroquetas.map((g) => [g.cantidad, g.estado_cocina]).sort(),
    [[1, 'en_preparacion'], [1, 'listo']]);

  // Atómico: saltar un paso en una línea rechaza el grupo entero sin tocar
  // la otra (la lista no pasa a servida).
  r = await api('POST', '/cocina/lineas/estado', { linea_ids: ids, estado_cocina: 'servido' }, tokenCamarero);
  assert.equal(r.estado, 409);
  tarjeta = await tarjetaKds();
  assert.deepEqual(tarjeta.lineas.filter((l) => l.nombre === 'Croquetas caseras')
    .map((l) => l.estado_cocina).sort(), ['en_preparacion', 'listo']);
  assert.equal((await api('POST', '/cocina/lineas/estado', { linea_ids: [], estado_cocina: 'listo' })).estado, 400);

  // Progreso con cantidades en una sola línea: 2 croquetas + 2 patatas +
  // 4 lubinas son 8 platos aunque se pinten 3 filas agrupadas.
  const patatas = await productoDemo('Patatas bravas');
  const lubina = await productoDemo('Lubina a la plancha');
  const pCantidades = (await api('POST', '/pedidos', { nombre: 'Prueba KDS progreso cantidades' }, tokenCamarero)).datos;
  r = await api('POST', `/pedidos/${pCantidades.id}/lineas`, {
    lineas: [
      { producto_id: croquetas.id, cantidad: 2 },
      { producto_id: patatas.id, cantidad: 2 },
      { producto_id: lubina.id, cantidad: 4 },
    ],
  }, tokenCamarero);
  assert.equal(r.estado, 200, JSON.stringify(r.datos));
  await api('POST', `/pedidos/${pCantidades.id}/enviar`, {}, tokenCamarero);
  const tarjetaCantidades = async () =>
    (await api('GET', '/cocina', null, tokenCamarero)).datos.comandas
      .find((t) => t.pedido_id === pCantidades.id);
  tarjeta = await tarjetaCantidades();
  assert.equal(tarjeta.secciones.reduce((n, s) => n + s.grupos.length, 0), 3);
  assert.deepEqual(tarjeta.progreso, { listas: 0, total: 8 });
  const grupoCroquetas = tarjeta.secciones.find((s) => s.tiempo === 1).grupos
    .find((g) => g.nombre === 'Croquetas caseras');
  assert.equal(grupoCroquetas.cantidad, 2);
  r = await api('POST', '/cocina/lineas/estado', {
    linea_ids: grupoCroquetas.linea_ids, estado_cocina: 'en_preparacion',
  }, tokenCamarero);
  assert.equal(r.estado, 200, JSON.stringify(r.datos));
  r = await api('POST', '/cocina/lineas/estado', {
    linea_ids: grupoCroquetas.linea_ids, estado_cocina: 'listo',
  }, tokenCamarero);
  assert.equal(r.estado, 200, JSON.stringify(r.datos));
  tarjeta = await tarjetaCantidades();
  assert.deepEqual(tarjeta.progreso, { listas: 2, total: 8 },
    'al poner listo el grupo de 2 croquetas, el progreso pasa a 2/8');
  await api('POST', `/pedidos/${pCantidades.id}/anular`, { motivo: 'test KDS progreso cantidades' });

  await api('POST', `/pedidos/${p.id}/anular`, { motivo: 'test KDS agrupado' });
});

test('migración v4 sobre una base v3', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { DatabaseSync } = require('node:sqlite');
  const { MIGRACIONES } = require('../server/db/schema');
  const { abrirBaseDatos } = require('../server/db');

  const carpeta = fs.mkdtempSync(path.join(os.tmpdir(), 'tikeo-v3-'));
  const fichero = path.join(carpeta, 'tikeo.db');
  try {
    const vieja = new DatabaseSync(fichero);
    vieja.exec('CREATE TABLE migraciones (version INTEGER PRIMARY KEY, nombre TEXT, aplicada_en TEXT)');
    for (const m of MIGRACIONES.filter((x) => x.version <= 3)) {
      vieja.exec(m.sql);
      vieja.prepare('INSERT INTO migraciones (version, nombre) VALUES (?, ?)').run(m.version, m.nombre);
    }
    vieja.prepare("INSERT INTO familias (nombre, tiempo_defecto) VALUES ('Principales', 2)").run();
    vieja.prepare("INSERT INTO productos (familia_id, nombre, precio, disponible) VALUES (1, 'Entrecot', 2200, 1)").run();
    vieja.prepare("INSERT INTO pedidos (nombre) VALUES ('Mesa antigua')").run();
    vieja.prepare(
      "INSERT INTO lineas_pedido (pedido_id, producto_id, nombre, precio_unitario, tiempo, estado, enviado_en, marchado_en) VALUES (1, 1, 'Entrecot', 2200, 2, 'enviado', '2026-12-13 13:00:00', '2026-12-13 13:00:00')"
    ).run();
    vieja.close();

    const db = abrirBaseDatos(fichero);
    try {
      assert.deepEqual(db.all('SELECT version FROM migraciones ORDER BY version').map((r) => r.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      const linea = db.get('SELECT tiempo, estado_cocina, preparando_en, listo_en, servido_en, anulado_en FROM lineas_pedido WHERE id = 1');
      assert.equal(linea.tiempo, 2);
      assert.equal(linea.estado_cocina, 'pendiente');
      assert.equal(linea.preparando_en, null);
      assert.equal(linea.listo_en, null);
      assert.equal(linea.servido_en, null);
      assert.equal(linea.anulado_en, null);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(carpeta, { recursive: true, force: true });
  }
});

// ---------- Cola de impresión (0.2) ----------

// Servidor propio con impresora falsa inyectada en la cola.
async function servidorCola(opcionesCola, ficheroDb = ':memory:') {
  const srv = await crearServidor({
    ficheroDb, puerto: 0, host: '127.0.0.1', log: () => {}, colaImpresion: opcionesCola,
  });
  const baseLocal = `http://127.0.0.1:${srv.puerto}/api`;
  const llamar = async (metodo, ruta, cuerpo, token) => {
    const r = await fetch(baseLocal + ruta, {
      method: metodo,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: cuerpo ? JSON.stringify(cuerpo) : undefined,
    });
    return { estado: r.status, datos: await r.json() };
  };
  const admin = (await llamar('POST', '/auth/login', { pin: '1234' })).datos.token;
  const camarero = (await llamar('POST', '/auth/login', { pin: '1111' })).datos.token;
  // La impresora de cocina demo es 'ninguna': la convertimos en red para que encole.
  srv.db.run("UPDATE impresoras SET tipo = 'red', direccion = '192.0.2.50:9100' WHERE nombre = 'Cocina'");
  return { srv, llamar, admin, camarero };
}

async function pedidoConEntrecot(llamar, camarero) {
  const cat = (await llamar('GET', '/catalogo', null, camarero)).datos;
  const entrecot = cat.productos.find((p) => p.nombre === 'Entrecot');
  const alPunto = cat.modificadores.find((m) => m.nombre === 'Al punto');
  const mesa = (await llamar('GET', '/sala', null, camarero)).datos.zonas[0].mesas[0];
  const p = (await llamar('POST', '/pedidos', { mesa_id: mesa.id, comensales: 2 }, camarero)).datos;
  await llamar('POST', `/pedidos/${p.id}/lineas`,
    { lineas: [{ producto_id: entrecot.id, modificadores: [alPunto.id] }] }, camarero);
  return p;
}

test('cola de impresión: falla dos veces y el reintento automático lo envía', async () => {
  let reloj = Date.now();
  let fallosQueQuedan = 2;
  const impresos = [];
  const { srv, llamar, camarero } = await servidorCola({
    autoIniciar: false,
    ahora: () => reloj,
    esperasMs: [1000, 2000, 4000],
    imprimir: async (trabajo) => {
      if (fallosQueQuedan-- > 0) throw new Error('Impresora sin papel');
      impresos.push(trabajo.texto);
      return { impreso: true };
    },
  });
  try {
    const p = await pedidoConEntrecot(llamar, camarero);
    const r = await llamar('POST', `/pedidos/${p.id}/enviar`, {}, camarero);
    assert.equal(r.estado, 200);
    assert.equal(r.datos.enviadas, 1);
    assert.equal(r.datos.comandas[0].impreso, false);
    assert.equal(r.datos.comandas[0].estado_impresion, 'error');
    assert.match(r.datos.comandas[0].error, /sin papel/);
    const trabajoId = r.datos.comandas[0].trabajo_id;
    assert.ok(trabajoId);

    let cola = (await llamar('GET', '/impresion/trabajos?estado=error', null, camarero)).datos;
    assert.equal(cola.resumen.errores, 1);
    assert.equal(cola.trabajos[0].intentos, 1);
    assert.match(cola.trabajos[0].texto, /Entrecot/);
    assert.equal(cola.trabajos[0].impresora_nombre, 'Cocina');
    assert.equal(cola.trabajos[0].direccion, '192.0.2.50:9100');

    // Antes de que venza la espera no se reintenta.
    reloj += 500;
    await srv.colaImpresion.procesar();
    assert.equal(srv.colaImpresion.obtener(trabajoId).intentos, 1);

    // Al vencer, segundo intento: sigue fallando y la espera crece.
    reloj += 600;
    await srv.colaImpresion.procesar();
    let trabajo = srv.colaImpresion.obtener(trabajoId);
    assert.equal(trabajo.estado, 'error');
    assert.equal(trabajo.intentos, 2);
    assert.ok(trabajo.proximo_intento_en > trabajo.ultimo_intento_en);

    // Tercer intento: la impresora vuelve y el trabajo sale.
    reloj += 2100;
    await srv.colaImpresion.procesar();
    trabajo = srv.colaImpresion.obtener(trabajoId);
    assert.equal(trabajo.estado, 'enviado');
    assert.equal(trabajo.intentos, 3);
    assert.ok(trabajo.enviado_en);
    assert.equal(trabajo.ultimo_error, null);
    assert.equal(trabajo.proximo_intento_en, null);
    assert.equal(impresos.length, 1);
    cola = (await llamar('GET', '/impresion/trabajos?estado=enviado', null, camarero)).datos;
    assert.equal(cola.resumen.errores, 0);
    assert.equal(cola.trabajos[0].id, trabajoId);
  } finally {
    await srv.cerrar();
  }
});

test('enviar a cocina con la impresora caída no pierde la comanda ni el KDS', async () => {
  const { srv, llamar, admin, camarero } = await servidorCola({
    autoIniciar: false,
    imprimir: async () => { throw new Error('No se pudo conectar con la impresora'); },
  });
  try {
    const p = await pedidoConEntrecot(llamar, camarero);
    const r = await llamar('POST', `/pedidos/${p.id}/enviar`, {}, camarero);
    assert.equal(r.estado, 200);
    assert.equal(r.datos.pedido.lineas[0].estado, 'enviado');
    assert.equal(r.datos.comandas[0].estado_impresion, 'error');

    // La tarjeta sigue en cocina aunque no haya papel.
    const cocina = (await llamar('GET', '/cocina', null, camarero)).datos;
    assert.equal(cocina.comandas.length, 1);
    assert.equal(cocina.comandas[0].lineas[0].nombre, 'Entrecot');

    // Y el trabajo en error se ve por la API, con mesa y descripción.
    const cola = (await llamar('GET', '/impresion/trabajos', null, camarero)).datos;
    assert.equal(cola.trabajos.length, 1);
    assert.match(cola.trabajos[0].descripcion, /Mesa 1 · comanda/);
    const trabajoId = cola.trabajos[0].id;

    // Reimprimir la comanda encola un trabajo nuevo, marcado como reimpresión.
    const re = await llamar('POST', `/pedidos/${p.id}/reimprimir-comanda`, {}, camarero);
    assert.equal(re.estado, 200);
    assert.equal(re.datos.reimpresas, 1);
    assert.match(re.datos.comandas[0].texto, /REIMPRESIÓN/);
    assert.notEqual(re.datos.comandas[0].trabajo_id, trabajoId);
    assert.equal((await llamar('GET', '/impresion/trabajos', null, camarero)).datos.trabajos.length, 2);

    // Un camarero puede reintentar, pero no cancelar.
    const reintento = await llamar('POST', `/impresion/trabajos/${trabajoId}/reintentar`, {}, camarero);
    assert.equal(reintento.estado, 200);
    assert.equal(reintento.datos.estado_impresion, 'error');
    assert.equal(reintento.datos.intentos, 2);
    assert.equal((await llamar('POST', `/impresion/trabajos/${trabajoId}/cancelar`, {}, camarero)).estado, 403);

    // El encargado sí cancela; después ya no se puede reintentar.
    const cancelado = await llamar('POST', `/impresion/trabajos/${trabajoId}/cancelar`, {}, admin);
    assert.equal(cancelado.estado, 200);
    assert.equal(cancelado.datos.estado_impresion, 'cancelado');
    assert.equal((await llamar('POST', `/impresion/trabajos/${trabajoId}/reintentar`, {}, admin)).estado, 409);
    assert.equal((await llamar('POST', '/impresion/trabajos/99999/reintentar', {}, admin)).estado, 404);
    assert.equal((await llamar('GET', '/impresion/trabajos?estado=raro', null, admin)).estado, 400);

    // Reintento y cancelación quedan auditados.
    const acciones = srv.db.all(
      "SELECT accion FROM auditoria WHERE accion IN ('impresion_reintentar','impresion_cancelar','reimprimir_comanda') ORDER BY id"
    ).map((a) => a.accion);
    assert.deepEqual(acciones, ['reimprimir_comanda', 'impresion_reintentar', 'impresion_cancelar']);
  } finally {
    await srv.cerrar();
  }
});

test('la cola se reanuda al arrancar el servidor', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const carpeta = fs.mkdtempSync(path.join(os.tmpdir(), 'tikeo-cola-'));
  const fichero = path.join(carpeta, 'tikeo.db');
  try {
    // Primera sesión: impresora caída, el trabajo queda en error vencido.
    let sesion = await servidorCola({
      autoIniciar: false,
      esperasMs: [10],
      imprimir: async () => { throw new Error('Impresora apagada'); },
    }, fichero);
    const p = await pedidoConEntrecot(sesion.llamar, sesion.camarero);
    const r = await sesion.llamar('POST', `/pedidos/${p.id}/enviar`, {}, sesion.camarero);
    assert.equal(r.datos.comandas[0].estado_impresion, 'error');
    const trabajoId = r.datos.comandas[0].trabajo_id;
    await sesion.srv.cerrar();

    // Segunda sesión con la impresora ya encendida: sale solo al arrancar.
    const impresos = [];
    sesion = await servidorCola({
      intervaloMs: 50,
      imprimir: async (trabajo) => { impresos.push(trabajo.id); return { impreso: true }; },
    }, fichero);
    try {
      const limite = Date.now() + 5000;
      let trabajo;
      do {
        trabajo = sesion.srv.colaImpresion.obtener(trabajoId);
        if (trabajo.estado === 'enviado') break;
        await new Promise((res) => setTimeout(res, 50));
      } while (Date.now() < limite);
      assert.equal(trabajo.estado, 'enviado');
      assert.deepEqual(impresos, [trabajoId]);
    } finally {
      await sesion.srv.cerrar();
    }
  } finally {
    fs.rmSync(carpeta, { recursive: true, force: true });
  }
});

test('migración v5 sobre una base v4', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { DatabaseSync } = require('node:sqlite');
  const { MIGRACIONES } = require('../server/db/schema');
  const { abrirBaseDatos } = require('../server/db');

  const carpeta = fs.mkdtempSync(path.join(os.tmpdir(), 'tikeo-v4-'));
  const fichero = path.join(carpeta, 'tikeo.db');
  try {
    const vieja = new DatabaseSync(fichero);
    vieja.exec('CREATE TABLE migraciones (version INTEGER PRIMARY KEY, nombre TEXT, aplicada_en TEXT)');
    for (const m of MIGRACIONES.filter((x) => x.version <= 4)) {
      vieja.exec(m.sql);
      vieja.prepare('INSERT INTO migraciones (version, nombre) VALUES (?, ?)').run(m.version, m.nombre);
    }
    vieja.prepare("INSERT INTO pedidos (nombre) VALUES ('Mesa antigua')").run();
    vieja.close();

    const db = abrirBaseDatos(fichero);
    try {
      assert.deepEqual(db.all('SELECT version FROM migraciones ORDER BY version').map((r) => r.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      const columnas = db.all('PRAGMA table_info(trabajos_impresion)').map((c) => c.name);
      for (const col of ['impresora_id', 'impresora_nombre', 'tipo_impresora', 'direccion', 'ancho_caracteres',
        'tipo', 'pedido_id', 'texto', 'estado', 'intentos', 'ultimo_error', 'creado_en',
        'proximo_intento_en', 'enviado_en', 'usuario_id'])
        assert.ok(columnas.includes(col), `falta la columna ${col}`);
      const indices = db.all("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'trabajos_impresion'").map((i) => i.name);
      assert.ok(indices.includes('idx_trabajos_impresion_estado'));
      assert.ok(indices.includes('idx_trabajos_impresion_pedido'));
      // Lo anterior sigue ahí y la cola nace vacía.
      assert.equal(db.get('SELECT nombre FROM pedidos WHERE id = 1').nombre, 'Mesa antigua');
      assert.equal(db.get('SELECT COUNT(*) AS n FROM trabajos_impresion').n, 0);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(carpeta, { recursive: true, force: true });
  }
});

// ---------- Copias, restauración y estado del sistema (0.2) ----------

async function servidorSistema(carpeta) {
  const path = require('node:path');
  const srv = await crearServidor({
    ficheroDb: path.join(carpeta, 'tikeo.db'),
    puerto: 0, host: '127.0.0.1', log: () => {},
    carpetaDatos: carpeta,
    carpetaBackups: path.join(carpeta, 'backups'),
  });
  const baseLocal = `http://127.0.0.1:${srv.puerto}/api`;
  const llamar = async (metodo, ruta, cuerpo, token) => {
    const r = await fetch(baseLocal + ruta, {
      method: metodo,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: cuerpo ? JSON.stringify(cuerpo) : undefined,
    });
    return { estado: r.status, datos: await r.json() };
  };
  const entrar = async (pin) => (await llamar('POST', '/auth/login', { pin })).datos.token;
  return { srv, llamar, admin: await entrar('1234'), encargado: await entrar('3333'), camarero: await entrar('1111') };
}

test('copias: listar con resumen, permisos y copia manual auditada', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const carpeta = fs.mkdtempSync(path.join(os.tmpdir(), 'tikeo-copias-'));
  const { srv, llamar, admin, encargado, camarero } = await servidorSistema(carpeta);
  try {
    assert.equal((await llamar('GET', '/backups', null, camarero)).estado, 403);
    assert.equal((await llamar('GET', '/backups', null, encargado)).estado, 403);
    assert.equal((await llamar('POST', '/backup', {}, camarero)).estado, 403);

    const creada = await llamar('POST', '/backup', {}, admin);
    assert.equal(creada.estado, 200);
    assert.match(creada.datos.nombre, /^tikeo-.*\.db$/);
    assert.equal(creada.datos.resumen.negocio, 'Mi Restaurante');
    assert.equal(creada.datos.resumen.version_esquema, 10);
    assert.ok(creada.datos.resumen.productos > 20);
    assert.ok(creada.datos.resumen.mesas > 0);

    // Un fichero corrupto en la carpeta se lista como no válido, sin romper.
    fs.writeFileSync(path.join(carpeta, 'backups', 'rota.db'), 'esto no es sqlite');
    const lista = (await llamar('GET', '/backups', null, admin)).datos;
    const buena = lista.copias.find((c) => c.nombre === creada.datos.nombre);
    assert.equal(buena.valida, true);
    assert.ok(buena.tamano_bytes > 0);
    assert.equal(buena.resumen.ultimo_ticket, null);
    const rota = lista.copias.find((c) => c.nombre === 'rota.db');
    assert.equal(rota.valida, false);
    assert.ok(rota.error);
    assert.equal(lista.restauracion_pendiente, null);

    const acciones = srv.db.all("SELECT accion FROM auditoria WHERE accion = 'backup'").map((a) => a.accion);
    assert.deepEqual(acciones, ['backup']);
  } finally {
    await srv.cerrar();
    fs.rmSync(carpeta, { recursive: true, force: true });
  }
});

test('restauración: se prepara, se puede cancelar y se aplica al reiniciar', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const carpeta = fs.mkdtempSync(path.join(os.tmpdir(), 'tikeo-restaurar-'));
  let sesion = await servidorSistema(carpeta);
  try {
    const copia = (await sesion.llamar('POST', '/backup', {}, sesion.admin)).datos;

    // Cambios posteriores a la copia: otro nombre y un producto nuevo.
    await sesion.llamar('PUT', '/config', { negocio_nombre: 'Nombre cambiado' }, sesion.admin);
    const cat = (await sesion.llamar('GET', '/catalogo', null, sesion.admin)).datos;
    const nuevo = await sesion.llamar('POST', '/productos', {
      nombre: 'Producto posterior a la copia', precio: 999,
      familia_id: cat.familias[0].id, impuesto_id: cat.impuestos[0].id,
    }, sesion.admin);
    assert.equal(nuevo.estado, 201);

    // Sin confirmar, con ruta y sin ser admin: rechazado.
    assert.equal((await sesion.llamar('POST', '/backups/restaurar', { fichero: copia.nombre }, sesion.admin)).estado, 400);
    assert.equal((await sesion.llamar('POST', '/backups/restaurar',
      { fichero: '../tikeo.db', confirmar: true }, sesion.admin)).estado, 400);
    assert.equal((await sesion.llamar('POST', '/backups/restaurar',
      { fichero: 'backups/' + copia.nombre, confirmar: true }, sesion.admin)).estado, 400);
    assert.equal((await sesion.llamar('POST', '/backups/restaurar',
      { fichero: copia.nombre, confirmar: true }, sesion.camarero)).estado, 403);
    assert.equal((await sesion.llamar('POST', '/backups/restaurar',
      { fichero: 'no-existe.db', confirmar: true }, sesion.admin)).estado, 404);

    // Preparar y cancelar: no debe pasar nada al reiniciar.
    let r = await sesion.llamar('POST', '/backups/restaurar', { fichero: copia.nombre, confirmar: true }, sesion.admin);
    assert.equal(r.estado, 200);
    assert.equal(r.datos.requiere_reinicio, true);
    assert.match(r.datos.copia_previa, /^tikeo-antes-de-restaurar-.*\.db$/);
    assert.ok(fs.existsSync(path.join(carpeta, 'backups', r.datos.copia_previa)));
    let lista = (await sesion.llamar('GET', '/backups', null, sesion.admin)).datos;
    assert.equal(lista.restauracion_pendiente.fichero, copia.nombre);
    assert.equal((await sesion.llamar('POST', '/backups/restaurar/cancelar', {}, sesion.admin)).estado, 200);
    lista = (await sesion.llamar('GET', '/backups', null, sesion.admin)).datos;
    assert.equal(lista.restauracion_pendiente, null);
    // Sigue con los datos cambiados: preparar no restaura en caliente.
    assert.equal((await sesion.llamar('GET', '/config', null, sesion.admin)).datos.negocio_nombre, 'Nombre cambiado');

    // Esquema posterior a la copia: la restauración (contenido con
    // ATTACH, sin sustituir el fichero) debe llevárselo también.
    sesion.srv.db.exec('CREATE TABLE tabla_posterior (id INTEGER PRIMARY KEY, x TEXT)');
    sesion.srv.db.exec('CREATE INDEX idx_tabla_posterior ON tabla_posterior(x)');
    sesion.srv.db.exec("INSERT INTO tabla_posterior (x) VALUES ('fuera')");

    // Preparar de nuevo y reiniciar: ahora sí se aplica.
    r = await sesion.llamar('POST', '/backups/restaurar', { fichero: copia.nombre, confirmar: true }, sesion.admin);
    assert.equal(r.estado, 200);
    const acciones = sesion.srv.db.all(
      "SELECT accion FROM auditoria WHERE accion LIKE 'restaurar%' ORDER BY id").map((a) => a.accion);
    assert.deepEqual(acciones, ['restaurar_preparada', 'restaurar_cancelada', 'restaurar_preparada']);
    await sesion.srv.cerrar();

    sesion = await servidorSistema(carpeta);
    assert.equal((await sesion.llamar('GET', '/config', null, sesion.admin)).datos.negocio_nombre, 'Mi Restaurante');
    const cat2 = (await sesion.llamar('GET', '/catalogo', null, sesion.admin)).datos;
    assert.equal(cat2.productos.some((p) => p.nombre === 'Producto posterior a la copia'), false);
    // Ni la tabla posterior ni su índice sobreviven; los índices de la
    // copia vuelven con su esquema.
    const objetos = sesion.srv.db.all(
      "SELECT type, name FROM sqlite_master WHERE name IN ('tabla_posterior', 'idx_tabla_posterior', 'idx_productos_familia')");
    assert.deepEqual(objetos.map((o) => `${o.type}:${o.name}`), ['index:idx_productos_familia']);
    // La copia previa de lo cambiado sigue disponible para deshacer.
    const lista2 = (await sesion.llamar('GET', '/backups', null, sesion.admin)).datos;
    assert.ok(lista2.copias.some((c) => c.previa_a_restaurar && c.valida));
    assert.equal(lista2.restauracion_pendiente, null);
  } finally {
    await sesion.srv.cerrar();
    fs.rmSync(carpeta, { recursive: true, force: true });
  }
});

test('restauración: si la copia rompe claves foráneas, la BD viva queda intacta', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { DatabaseSync } = require('node:sqlite');
  const carpeta = fs.mkdtempSync(path.join(os.tmpdir(), 'tikeo-restaurar-fk-'));
  let sesion = await servidorSistema(carpeta);
  try {
    const copia = (await sesion.llamar('POST', '/backup', {}, sesion.admin)).datos;
    await sesion.llamar('PUT', '/config', { negocio_nombre: 'Nombre cambiado' }, sesion.admin);

    // Copia «válida» para el resumen (integridad ok, admin presente) pero
    // con una fila que rompe una clave foránea: la restauración por
    // contenido debe detectarlo dentro de la transacción y revertir.
    const rutaCopia = path.join(carpeta, 'backups', copia.nombre);
    const rota = new DatabaseSync(rutaCopia);
    rota.exec('PRAGMA foreign_keys = OFF');
    rota.prepare(
      `INSERT INTO pedidos (mesa_id, estado, nombre) VALUES (999999, 'abierto', 'Huérfano')`).run();
    rota.close();

    const r = await sesion.llamar('POST', '/backups/restaurar',
      { fichero: copia.nombre, confirmar: true }, sesion.admin);
    assert.equal(r.estado, 200);
    await sesion.srv.cerrar();

    sesion = await servidorSistema(carpeta);
    // Ni restaurada ni a medias: sigue el nombre cambiado y no hay
    // restauración pendiente (el marcador se apartó como fallida).
    assert.equal((await sesion.llamar('GET', '/config', null, sesion.admin)).datos.negocio_nombre, 'Nombre cambiado');
    assert.equal(sesion.srv.db.get("SELECT COUNT(*) AS n FROM pedidos WHERE nombre = 'Huérfano'").n, 0);
    const lista = (await sesion.llamar('GET', '/backups', null, sesion.admin)).datos;
    assert.equal(lista.restauracion_pendiente, null);
    assert.ok(fs.existsSync(path.join(carpeta, 'tikeo.restaurar.fallida.json')));
  } finally {
    await sesion.srv.cerrar();
    fs.rmSync(carpeta, { recursive: true, force: true });
  }
});

test('estado del sistema, logs sin secretos y diagnóstico', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const carpeta = fs.mkdtempSync(path.join(os.tmpdir(), 'tikeo-sistema-'));
  const { srv, llamar, admin, encargado, camarero } = await servidorSistema(carpeta);
  try {
    await llamar('POST', '/backup', {}, admin);
    // Un intento de login fallido queda en el log, pero sin el PIN.
    await llamar('POST', '/auth/login', { pin: '9999', usuario_id: 1 });

    assert.equal((await llamar('GET', '/sistema', null, camarero)).estado, 403);
    const estado = await llamar('GET', '/sistema', null, encargado);
    assert.equal(estado.estado, 200);
    assert.equal(estado.datos.version_api, 1);
    assert.ok(estado.datos.version_app);
    assert.equal(estado.datos.version_esquema, 10);
    assert.deepEqual(estado.datos.migraciones.map((m) => m.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.ok(estado.datos.tamano_db_bytes > 0);
    assert.ok(estado.datos.ultimo_backup.nombre.endsWith('.db'));
    assert.ok(estado.datos.ultimo_backup.antiguedad_horas < 1);
    assert.equal(estado.datos.caja.abierta, false);
    assert.ok(Array.isArray(estado.datos.impresoras));
    assert.ok(estado.datos.dispositivos_recientes.length >= 1);
    assert.equal(estado.datos.impresion.errores, 0);

    assert.equal((await llamar('GET', '/sistema/logs', null, encargado)).estado, 403);
    const logs = (await llamar('GET', '/sistema/logs', null, admin)).datos.lineas.join('\n');
    assert.match(logs, /Copia de seguridad creada/);
    assert.match(logs, /Intento de acceso fallido/);
    assert.doesNotMatch(logs, /9999|1234|pin_hash|Bearer/);
    assert.ok(fs.existsSync(path.join(carpeta, 'logs', 'tikeo.log')));

    assert.equal((await llamar('GET', '/sistema/diagnostico', null, encargado)).estado, 403);
    const diag = (await llamar('GET', '/sistema/diagnostico', null, admin)).datos;
    assert.equal(diag.configuracion.negocio_nombre, 'Mi Restaurante');
    assert.equal('negocio_nif' in diag.configuracion, false);
    assert.ok(diag.conteos.productos_activos > 20);
    assert.ok(diag.copias.length >= 1);
    const texto = JSON.stringify(diag);
    assert.doesNotMatch(texto, /pin_hash|sesiones|Bearer/);
  } finally {
    await srv.cerrar();
    fs.rmSync(carpeta, { recursive: true, force: true });
  }
});

// ---------- Menú del día (0.3a) ----------

let tokenEncargado;
async function entrarEncargado() {
  if (!tokenEncargado)
    tokenEncargado = (await api('POST', '/auth/login', { pin: '3333' }, null)).datos.token;
  return tokenEncargado;
}
async function productoDemo(nombre) {
  const cat = (await api('GET', '/catalogo')).datos;
  return cat.productos.find((p) => p.nombre === nombre);
}
// Menú de prueba ofrecido siempre (todos los días, sin franja horaria).
async function crearMenuPrueba(nombre, grupos, extra = {}) {
  const r = await api('POST', '/menus', {
    nombre, precio: 1450, impuesto_pct: 10, dias: '1,2,3,4,5,6,7',
    hora_desde: null, hora_hasta: null, grupos, ...extra,
  });
  assert.equal(r.estado, 201, JSON.stringify(r.datos));
  return r.datos;
}
const grupoDe = (menu, nombre) => menu.grupos.find((g) => g.nombre === nombre);
const eleccion = (menu, grupo, productoId) => ({ grupo_id: grupoDe(menu, grupo).id, producto_id: productoId });

test('menús: semilla demo, catálogo, CRUD, duplicar y validaciones', async () => {
  const encargado = await entrarEncargado();
  const menus = (await api('GET', '/menus', null, tokenCamarero)).datos;
  const demo = menus.find((m) => m.nombre === 'Menú del día');
  assert.ok(demo, 'la carta demo trae el menú del día');
  assert.equal(demo.precio, 1450);
  assert.equal(demo.impuesto_pct, 10);
  assert.equal(demo.dias, '1,2,3,4,5');
  assert.equal(demo.hora_desde, '13:00');
  assert.equal(demo.hora_hasta, '16:00');
  assert.equal(typeof demo.disponible_ahora, 'boolean');
  assert.deepEqual(demo.grupos.map((g) => [g.nombre, g.tiempo, g.obligatorio]),
    [['Bebida', 0, 0], ['Primero', 1, 1], ['Segundo', 2, 1], ['Postre', 3, 0]]);
  assert.deepEqual(grupoDe(demo, 'Bebida').productos.map((p) => [p.nombre, p.suplemento]),
    [['Agua 50cl', 0], ['Coca-Cola', 0], ['Cerveza caña', 0], ['Copa Rioja', 150]]);
  assert.deepEqual(grupoDe(demo, 'Primero').productos.map((p) => p.nombre),
    ['Ensalada mixta', 'Croquetas caseras', 'Patatas bravas']);
  assert.deepEqual(grupoDe(demo, 'Segundo').productos.map((p) => [p.nombre, p.suplemento]),
    [['Paella (ración)', 0], ['Lubina a la plancha', 200], ['Entrecot', 400], ['Pasta carbonara', 0]]);
  assert.deepEqual(grupoDe(demo, 'Postre').productos.map((p) => [p.nombre, p.suplemento]),
    [['Flan casero', 0], ['Helado', 0], ['Tarta de queso', 100]]);
  assert.ok(grupoDe(demo, 'Bebida').productos.every((p) => p.disponible === 1 && p.precio > 0));

  // El catálogo para comanderos incluye los menús activos con grupos.
  const cat = (await api('GET', '/catalogo', null, tokenCamarero)).datos;
  assert.ok(cat.menus.some((m) => m.id === demo.id && m.grupos.length === 4));

  // Un camarero ni crea ni ve los desactivados.
  assert.equal((await api('POST', '/menus', { nombre: 'X', precio: 100, grupos: [] }, tokenCamarero)).estado, 403);
  assert.equal((await api('GET', '/menus?todos=1', null, tokenCamarero)).estado, 403);

  const ensalada = await productoDemo('Ensalada mixta');
  const paella = await productoDemo('Paella (ración)');
  const flan = await productoDemo('Flan casero');
  const creado = await api('POST', '/menus', {
    nombre: 'Menú prueba CRUD', precio: 1200, dias: [1, 2, 3, 4, 5],
    hora_desde: '13:00', hora_hasta: '16:00',
    grupos: [
      { nombre: 'Primero', tiempo: 1, obligatorio: true, productos: [{ producto_id: ensalada.id }] },
      { nombre: 'Segundo', tiempo: 2, obligatorio: true, productos: [{ producto_id: paella.id, suplemento: 100 }] },
    ],
  }, encargado);
  assert.equal(creado.estado, 201);
  assert.equal(creado.datos.dias, '1,2,3,4,5');
  assert.equal(creado.datos.impuesto_pct, 10);
  assert.equal(grupoDe(creado.datos, 'Segundo').productos[0].suplemento, 100);
  const menuId = creado.datos.id;

  // Validaciones de configuración.
  const baseValida = {
    nombre: 'Menú inválido', precio: 1000,
    grupos: [{ nombre: 'Primero', tiempo: 1, productos: [{ producto_id: ensalada.id }] }],
  };
  assert.equal((await api('POST', '/menus', { ...baseValida, dias: '9' }, encargado)).estado, 400);
  assert.equal((await api('POST', '/menus', { ...baseValida, dias: '' }, encargado)).estado, 400);
  assert.equal((await api('POST', '/menus', { ...baseValida, hora_desde: '25:00', hora_hasta: '16:00' }, encargado)).estado, 400);
  assert.equal((await api('POST', '/menus', { ...baseValida, hora_desde: '13:00' }, encargado)).estado, 400);
  assert.equal((await api('POST', '/menus', { ...baseValida, hora_desde: '13:00', hora_hasta: '13:00' }, encargado)).estado, 400);
  assert.equal((await api('POST', '/menus', { ...baseValida, precio: -1 }, encargado)).estado, 400);
  assert.equal((await api('POST', '/menus', { ...baseValida, grupos: [] }, encargado)).estado, 400);
  assert.equal((await api('POST', '/menus', {
    ...baseValida, grupos: [{ nombre: 'Primero', tiempo: 9, productos: [{ producto_id: ensalada.id }] }],
  }, encargado)).estado, 400);
  assert.equal((await api('POST', '/menus', {
    ...baseValida, grupos: [{ nombre: 'Primero', tiempo: 1, productos: [] }],
  }, encargado)).estado, 400);
  assert.equal((await api('POST', '/menus', {
    ...baseValida,
    grupos: [{ nombre: 'Primero', tiempo: 1, productos: [{ producto_id: ensalada.id, suplemento: -50 }] }],
  }, encargado)).estado, 400);
  assert.equal((await api('POST', '/menus', {
    ...baseValida,
    grupos: [{ nombre: 'Primero', tiempo: 1, productos: [{ producto_id: 999999 }] }],
  }, encargado)).estado, 400);
  assert.equal((await api('POST', '/menus', {
    ...baseValida,
    grupos: [{ nombre: 'Primero', tiempo: 1, productos: [{ producto_id: ensalada.id }, { producto_id: ensalada.id }] }],
  }, encargado)).estado, 400);

  // Editar: campos sueltos y sustitución de grupos.
  assert.equal((await api('PUT', `/menus/${menuId}`, { precio: 1 }, tokenCamarero)).estado, 403);
  let r = await api('PUT', `/menus/${menuId}`, {
    precio: 1300,
    grupos: [
      { nombre: 'Primero', tiempo: 1, obligatorio: true, productos: [{ producto_id: ensalada.id }] },
      { nombre: 'Segundo', tiempo: 2, obligatorio: true, productos: [{ producto_id: paella.id, suplemento: 100 }] },
      { nombre: 'Postre', tiempo: 3, obligatorio: false, productos: [{ producto_id: flan.id }] },
    ],
  }, encargado);
  assert.equal(r.estado, 200);
  assert.equal(r.datos.precio, 1300);
  assert.equal(r.datos.grupos.length, 3);

  // Duplicar: nace desactivada, con grupos y suplementos copiados.
  assert.equal((await api('POST', `/menus/${menuId}/duplicar`, {}, tokenCamarero)).estado, 403);
  r = await api('POST', `/menus/${menuId}/duplicar`, {}, encargado);
  assert.equal(r.estado, 201);
  assert.equal(r.datos.nombre, 'Menú prueba CRUD (copia)');
  assert.equal(r.datos.activo, 0);
  assert.equal(r.datos.precio, 1300);
  assert.equal(r.datos.grupos.length, 3);
  assert.equal(grupoDe(r.datos, 'Segundo').productos[0].suplemento, 100);
  const copiaId = r.datos.id;
  assert.equal((await api('GET', '/menus', null, tokenCamarero)).datos.some((m) => m.id === copiaId), false);
  assert.ok((await api('GET', '/menus?todos=1', null, encargado)).datos.some((m) => m.id === copiaId));

  // Desactivar (borrado lógico).
  assert.equal((await api('DELETE', `/menus/${copiaId}`, null, tokenCamarero)).estado, 403);
  assert.equal((await api('DELETE', `/menus/${copiaId}`, null, encargado)).estado, 200);
  assert.equal((await api('DELETE', `/menus/${menuId}`, null, encargado)).estado, 200);
  assert.equal((await api('GET', '/menus', null, tokenCamarero)).datos.some((m) => m.id === menuId), false);
  assert.equal((await api('GET', '/menus/999999')).estado, 404);
});

test('menú: total con suplementos al céntimo, IVA por línea, ticket y snapshot', async () => {
  const { desgloseImpuestos } = require('../server/services/impresion');
  const cat = (await api('GET', '/catalogo')).datos;
  const iva21 = cat.impuestos.find((i) => i.porcentaje === 21);
  const principales = cat.familias.find((f) => f.nombre === 'Principales');
  const plato21 = (await api('POST', '/productos', {
    nombre: 'Plato menú IVA21', precio: 2000, familia_id: principales.id, impuesto_id: iva21.id,
  })).datos;
  const copa = await productoDemo('Copa Rioja');
  const agua = await productoDemo('Agua 50cl');
  const ensalada = await productoDemo('Ensalada mixta');
  const paella = await productoDemo('Paella (ración)');
  const flan = await productoDemo('Flan casero');
  const menu = await crearMenuPrueba('Menú total', [
    { nombre: 'Bebida', tiempo: 0, obligatorio: false, productos: [{ producto_id: copa.id, suplemento: 150 }, { producto_id: agua.id }] },
    { nombre: 'Primero', tiempo: 1, obligatorio: true, productos: [{ producto_id: ensalada.id }] },
    { nombre: 'Segundo', tiempo: 2, obligatorio: true, productos: [{ producto_id: plato21.id, suplemento: 200 }, { producto_id: paella.id }] },
    { nombre: 'Postre', tiempo: 3, obligatorio: false, productos: [{ producto_id: flan.id }] },
  ]);

  const p = (await api('POST', '/pedidos', { nombre: 'Prueba menú total' }, tokenCamarero)).datos;
  const r = await api('POST', `/pedidos/${p.id}/menus`, {
    menu_id: menu.id,
    elecciones: [
      eleccion(menu, 'Bebida', copa.id),
      eleccion(menu, 'Primero', ensalada.id),
      eleccion(menu, 'Segundo', plato21.id),
      eleccion(menu, 'Postre', null), // sin postre: no descuenta
    ],
  }, tokenCamarero);
  assert.equal(r.estado, 200, JSON.stringify(r.datos));
  assert.equal(r.datos.total, 1450 + 150 + 200);
  assert.equal(r.datos.lineas.length, 4); // base + 3 elecciones
  assert.ok(r.datos.menu_instancia);
  assert.ok(r.datos.lineas.every((l) => l.menu_instancia === r.datos.menu_instancia
    && l.menu_id === menu.id && l.menu_nombre === 'Menú total'));
  const base = r.datos.lineas.find((l) => l.menu_es_base === 1);
  assert.equal(base.producto_id, null);
  assert.equal(base.nombre, 'Menú total');
  assert.equal(base.precio_unitario, 1450);
  assert.equal(base.impuesto_pct, 10);
  assert.equal(base.cantidad, 1);
  assert.equal(base.impresora_id, null);
  assert.equal(base.estado, 'enviado');
  assert.equal(base.estado_cocina, 'servido');
  const elecciones = r.datos.lineas.filter((l) => !l.menu_es_base);
  assert.deepEqual(elecciones.map((l) => [l.menu_grupo_nombre, l.nombre, l.precio_unitario, l.suplemento, l.tiempo]),
    [['Bebida', 'Copa Rioja', 150, 150, 0],
     ['Primero', 'Ensalada mixta', 0, 0, 1],
     ['Segundo', 'Plato menú IVA21', 200, 200, 2]]);
  assert.equal(elecciones[2].impuesto_pct, 21); // el suplemento hereda el IVA del plato

  // Desglose de IVA: base y suplemento de bebida al 10%, suplemento del
  // segundo al 21%, cuadrando al céntimo con el total.
  const desglose = desgloseImpuestos(r.datos);
  assert.deepEqual(desglose, [
    { pct: 10, base: 1455, cuota: 145, total: 1600 },
    { pct: 21, base: 165, cuota: 35, total: 200 },
  ]);
  assert.equal(desglose.reduce((s, d) => s + d.total, 0), r.datos.total);

  // Cuenta: una línea de menú con el total y las elecciones debajo.
  const ticket = (await api('GET', `/pedidos/${p.id}/ticket`)).datos.texto;
  assert.match(ticket, /Menú total\s+18,00/);
  assert.equal(ticket.match(/Menú total/g).length, 1);
  assert.match(ticket, /Bebida: Copa Rioja \(\+1,50\)/);
  assert.match(ticket, /Primero: Ensalada mixta/);
  assert.match(ticket, /Segundo: Plato menú IVA21 \(\+2,00\)/);
  assert.doesNotMatch(ticket, /Flan/);

  // Snapshot: cambiar menú, suplemento y carta no mueve lo ya pedido.
  await api('PUT', `/menus/${menu.id}`, {
    precio: 9999,
    grupos: [{ nombre: 'Segundo', tiempo: 2, obligatorio: true, productos: [{ producto_id: plato21.id, suplemento: 999 }] }],
  });
  await api('PUT', `/productos/${plato21.id}`, { precio: 5555, nombre: 'Plato cambiado' });
  const despues = (await api('GET', `/pedidos/${p.id}`)).datos;
  assert.equal(despues.total, 1800);
  assert.equal(despues.lineas.find((l) => l.menu_es_base).precio_unitario, 1450);
  assert.equal(despues.lineas.find((l) => l.menu_grupo_nombre === 'Segundo').suplemento, 200);
  assert.equal(despues.lineas.find((l) => l.menu_grupo_nombre === 'Segundo').nombre, 'Plato menú IVA21');
  await api('PUT', `/productos/${plato21.id}`, { precio: 2000, nombre: 'Plato menú IVA21' });

  // Nada enviado a cocina: un camarero puede anular la cuenta con menú.
  assert.equal((await api('POST', `/pedidos/${p.id}/anular`, { motivo: 'test menú total' }, tokenCamarero)).estado, 200);
});

test('menú: agotado y elecciones inválidas no crean medias líneas', async () => {
  const ensalada = await productoDemo('Ensalada mixta');
  const croquetas = await productoDemo('Croquetas caseras');
  const paella = await productoDemo('Paella (ración)');
  const menu = await crearMenuPrueba('Menú agotado', [
    { nombre: 'Primero', tiempo: 1, obligatorio: true, productos: [{ producto_id: ensalada.id }, { producto_id: croquetas.id }] },
    { nombre: 'Segundo', tiempo: 2, obligatorio: true, productos: [{ producto_id: paella.id }] },
  ], { precio: 1000 });
  const p = (await api('POST', '/pedidos', { nombre: 'Prueba menú agotado' }, tokenCamarero)).datos;
  const pedir = (elecciones) => api('POST', `/pedidos/${p.id}/menus`, { menu_id: menu.id, elecciones }, tokenCamarero);

  let r = await pedir([eleccion(menu, 'Segundo', paella.id)]);
  assert.equal(r.estado, 400);
  assert.match(r.datos.error, /Debes elegir una opción de "Primero"/);
  r = await pedir([eleccion(menu, 'Primero', paella.id), eleccion(menu, 'Segundo', paella.id)]);
  assert.equal(r.estado, 400); // la paella no está en el grupo Primero
  r = await pedir([{ grupo_id: 999999, producto_id: ensalada.id }, eleccion(menu, 'Segundo', paella.id)]);
  assert.equal(r.estado, 400);
  r = await pedir([eleccion(menu, 'Primero', null), eleccion(menu, 'Segundo', paella.id)]);
  assert.equal(r.estado, 400);

  await api('PUT', `/productos/${croquetas.id}`, { disponible: 0 });
  r = await pedir([eleccion(menu, 'Primero', croquetas.id), eleccion(menu, 'Segundo', paella.id)]);
  assert.equal(r.estado, 409);
  assert.match(r.datos.error, /agotado: Croquetas caseras/i);
  const vacio = (await api('GET', `/pedidos/${p.id}`)).datos;
  assert.equal(vacio.lineas.length, 0, 'sin medio menú creado');
  assert.equal(vacio.total, 0);
  await api('PUT', `/productos/${croquetas.id}`, { disponible: 1 });

  r = await pedir([eleccion(menu, 'Primero', croquetas.id), eleccion(menu, 'Segundo', paella.id)]);
  assert.equal(r.estado, 200);
  assert.equal(r.datos.total, 1000);
  await api('POST', `/pedidos/${p.id}/anular`, { motivo: 'test menú agotado' });
});

test('menú: marchas por tiempos, comanda marcada y KDS sin línea base', async () => {
  const cana = await productoDemo('Cerveza caña');
  const ensalada = await productoDemo('Ensalada mixta');
  const paella = await productoDemo('Paella (ración)');
  const flan = await productoDemo('Flan casero');
  const menu = await crearMenuPrueba('Menú marchas', [
    { nombre: 'Bebida', tiempo: 0, obligatorio: false, productos: [{ producto_id: cana.id }] },
    { nombre: 'Primero', tiempo: 1, obligatorio: true, productos: [{ producto_id: ensalada.id }] },
    { nombre: 'Segundo', tiempo: 2, obligatorio: true, productos: [{ producto_id: paella.id }] },
    { nombre: 'Postre', tiempo: 3, obligatorio: false, productos: [{ producto_id: flan.id }] },
  ]);
  const mesa = (await api('GET', '/sala')).datos.zonas[0].mesas.find((m) => !m.pedido_id);
  const p = (await api('POST', '/pedidos', { mesa_id: mesa.id, comensales: 2 }, tokenCamarero)).datos;
  let r = await api('POST', `/pedidos/${p.id}/menus`, {
    menu_id: menu.id,
    elecciones: [
      eleccion(menu, 'Bebida', cana.id), eleccion(menu, 'Primero', ensalada.id),
      eleccion(menu, 'Segundo', paella.id), eleccion(menu, 'Postre', flan.id),
    ],
  }, tokenCamarero);
  assert.equal(r.estado, 200);
  assert.equal(r.datos.lineas.length, 5);
  const pendientesSala = async () =>
    (await api('GET', '/sala')).datos.zonas.flatMap((z) => z.mesas).find((m) => m.id === mesa.id).pendientes;
  assert.equal(await pendientesSala(), 4, 'la base no cuenta como pendiente');

  const tarjetaKds = async (extra = '') =>
    (await api('GET', `/cocina${extra}`, null, tokenCamarero)).datos.comandas.find((t) => t.pedido_id === p.id);
  assert.equal(await tarjetaKds(), undefined, 'sin enviar no hay tarjeta');

  r = await api('POST', `/pedidos/${p.id}/enviar`, { tiempos: [0, 1] }, tokenCamarero);
  assert.equal(r.datos.enviadas, 2, 'solo bebida y primero; la base no se envía');
  const textos = r.datos.comandas.map((c) => c.texto).join('\n');
  assert.match(textos, /Cerveza caña \(Menú\)/);
  assert.match(textos, /Ensalada mixta \(Menú\)/);
  assert.doesNotMatch(textos, /Paella/);
  assert.equal(await pendientesSala(), 2);

  let tarjeta = await tarjetaKds();
  assert.equal(tarjeta.lineas.length, 2, 'la línea base no aparece en cocina');
  assert.deepEqual(tarjeta.secciones.map((s) => s.tiempo), [0, 1]);
  assert.ok(tarjeta.lineas.every((l) => l.menu_nombre === 'Menú marchas' && l.menu_instancia));
  assert.deepEqual(tarjeta.lineas.map((l) => l.menu_grupo_nombre), ['Bebida', 'Primero']);
  assert.equal(tarjeta.pendientes_envio, 2);
  assert.deepEqual(tarjeta.progreso, { listas: 0, total: 2 });

  r = await api('POST', `/pedidos/${p.id}/marchar`, { tiempo: 2 }, tokenCamarero);
  assert.equal(r.datos.marchadas, 1);
  assert.match(r.datos.comandas.map((c) => c.texto).join('\n'), /\*\*\* MARCHA 2º \*\*\*/);
  assert.match(r.datos.comandas.map((c) => c.texto).join('\n'), /Paella \(ración\) \(Menú\)/);
  tarjeta = await tarjetaKds();
  assert.deepEqual(tarjeta.secciones.map((s) => s.tiempo), [0, 1, 2]);
  assert.equal(tarjeta.pendientes_envio, 1);

  r = await api('POST', `/pedidos/${p.id}/marchar`, { tiempo: 3 }, tokenCamarero);
  assert.equal(r.datos.marchadas, 1);
  tarjeta = await tarjetaKds();
  assert.deepEqual(tarjeta.progreso, { listas: 0, total: 4 });
  assert.equal(tarjeta.pendientes_envio, 0);

  // Servir la mesa entera: la base no cuenta como línea actualizada.
  r = await api('POST', '/cocina/tarjeta/estado', { pedido_id: p.id, estado_cocina: 'servido' }, tokenCamarero);
  assert.equal(r.datos.actualizadas, 4);
  assert.equal(await tarjetaKds(), undefined);
  tarjeta = await tarjetaKds('?vista=terminadas');
  assert.ok(tarjeta && tarjeta.terminada);
  assert.deepEqual(tarjeta.progreso, { listas: 4, total: 4 });

  await api('POST', `/pedidos/${p.id}/anular`, { motivo: 'test menú marchas' });
});

test('menú: modificar prohibido y reglas de eliminar/anular', async () => {
  const ensalada = await productoDemo('Ensalada mixta');
  const paella = await productoDemo('Paella (ración)');
  const menu = await crearMenuPrueba('Menú eliminar', [
    { nombre: 'Primero', tiempo: 1, obligatorio: true, productos: [{ producto_id: ensalada.id }] },
    { nombre: 'Segundo', tiempo: 2, obligatorio: true, productos: [{ producto_id: paella.id }] },
  ], { precio: 1100 });
  const pedirMenu = async (nombre) => {
    const p = (await api('POST', '/pedidos', { nombre }, tokenCamarero)).datos;
    const r = await api('POST', `/pedidos/${p.id}/menus`, {
      menu_id: menu.id,
      elecciones: [eleccion(menu, 'Primero', ensalada.id), eleccion(menu, 'Segundo', paella.id)],
    }, tokenCamarero);
    assert.equal(r.estado, 200);
    return { p, pedido: r.datos };
  };

  // Antes de enviar: cantidad/tiempo prohibidos, notas y precio sí, y
  // eliminar una elección borra la instancia entera.
  const a = await pedirMenu('Prueba menú eliminar A');
  const elecA = a.pedido.lineas.find((l) => l.menu_grupo_nombre === 'Primero');
  for (const cambio of [{ cantidad: 2 }, { tiempo: 2 }]) {
    const r = await api('PATCH', `/pedidos/${a.p.id}/lineas/${elecA.id}`, cambio, tokenCamarero);
    assert.equal(r.estado, 409, JSON.stringify(cambio));
    assert.match(r.datos.error, /menú/);
  }
  const baseA = a.pedido.lineas.find((l) => l.menu_es_base);
  // Precio libre también en menú: suplemento de la elección y precio
  // cerrado de la base, pendientes incluso por el camarero.
  let rp = await api('PATCH', `/pedidos/${a.p.id}/lineas/${elecA.id}`, { precio: 150 }, tokenCamarero);
  assert.equal(rp.estado, 200);
  assert.equal(rp.datos.total, 1250);
  assert.equal(rp.datos.lineas.find((l) => l.id === elecA.id).suplemento, 150);
  rp = await api('PATCH', `/pedidos/${a.p.id}/lineas/${baseA.id}`, { precio: 1000 }, tokenCamarero);
  assert.equal(rp.estado, 200);
  assert.equal(rp.datos.total, 1150);
  let r = await api('PATCH', `/pedidos/${a.p.id}/lineas/${elecA.id}`, { notas: 'sin cebolla' }, tokenCamarero);
  assert.equal(r.estado, 200);
  assert.equal(r.datos.lineas.find((l) => l.id === elecA.id).notas, 'sin cebolla');
  r = await api('DELETE', `/pedidos/${a.p.id}/lineas/${elecA.id}`, null, tokenCamarero);
  assert.equal(r.estado, 200);
  assert.equal(r.datos.lineas.length, 0);
  assert.equal(r.datos.total, 0);
  await api('POST', `/pedidos/${a.p.id}/anular`, { motivo: 'test' }, tokenCamarero);

  // Con el primero enviado: la base no se anula suelta, la elección enviada
  // exige encargado y la base permanece con su precio.
  const b = await pedirMenu('Prueba menú eliminar B');
  await api('POST', `/pedidos/${b.p.id}/enviar`, { tiempos: [1] }, tokenCamarero);
  const pedidoB = (await api('GET', `/pedidos/${b.p.id}`)).datos;
  const baseB = pedidoB.lineas.find((l) => l.menu_es_base);
  const primeroB = pedidoB.lineas.find((l) => l.menu_grupo_nombre === 'Primero');
  const segundoB = pedidoB.lineas.find((l) => l.menu_grupo_nombre === 'Segundo');
  r = await api('DELETE', `/pedidos/${b.p.id}/lineas/${baseB.id}?motivo=x`);
  assert.equal(r.estado, 409);
  assert.match(r.datos.error, /elecciones activas/);
  assert.equal((await api('DELETE', `/pedidos/${b.p.id}/lineas/${primeroB.id}?motivo=x`, null, tokenCamarero)).estado, 403);
  r = await api('DELETE', `/pedidos/${b.p.id}/lineas/${primeroB.id}?motivo=${encodeURIComponent('no lo quiere')}`);
  assert.equal(r.estado, 200);
  assert.equal(r.datos.total, 1100, 'la base permanece con el precio cerrado');
  assert.equal(r.datos.lineas.find((l) => l.id === primeroB.id).estado, 'anulado');
  // La elección aún pendiente se puede quitar sola sin tocar el precio.
  r = await api('DELETE', `/pedidos/${b.p.id}/lineas/${segundoB.id}`, null, tokenCamarero);
  assert.equal(r.estado, 200);
  assert.equal(r.datos.total, 1100);
  // Sin elecciones activas, quitar la base exige encargado.
  assert.equal((await api('DELETE', `/pedidos/${b.p.id}/lineas/${baseB.id}?motivo=x`, null, tokenCamarero)).estado, 403);
  r = await api('DELETE', `/pedidos/${b.p.id}/lineas/${baseB.id}?motivo=${encodeURIComponent('menú anulado')}`);
  assert.equal(r.estado, 200);
  assert.equal(r.datos.total, 0);
  await api('POST', `/pedidos/${b.p.id}/anular`, { motivo: 'test menú eliminar' });
});

test('menú ×2: dos instancias atómicas, repetir plato, opcionales y dividir una', async () => {
  const agua = await productoDemo('Agua 50cl');
  const copa = await productoDemo('Copa Rioja');
  const ensalada = await productoDemo('Ensalada mixta');
  const croquetas = await productoDemo('Croquetas caseras');
  const paella = await productoDemo('Paella (ración)');
  const entrecot = await productoDemo('Entrecot');
  const flan = await productoDemo('Flan casero');
  const menu = await crearMenuPrueba('Menú por dos', [
    { nombre: 'Bebida', tiempo: 0, obligatorio: false, productos: [{ producto_id: agua.id }, { producto_id: copa.id, suplemento: 150 }] },
    { nombre: 'Primero', tiempo: 1, obligatorio: true, productos: [{ producto_id: ensalada.id }, { producto_id: croquetas.id }] },
    { nombre: 'Segundo', tiempo: 2, obligatorio: true, productos: [{ producto_id: paella.id }, { producto_id: entrecot.id, suplemento: 400 }] },
    { nombre: 'Postre', tiempo: 3, obligatorio: false, productos: [{ producto_id: flan.id }] },
  ]);
  const cat = (await api('GET', '/catalogo')).datos;
  const tarjetaPago = cat.metodos_pago.find((m) => m.tipo === 'tarjeta');
  if (!(await api('GET', '/caja')).datos) await api('POST', '/caja/abrir', { fondo_inicial: 10000 });

  const p = (await api('POST', '/pedidos', { nombre: 'Prueba menú por dos' }, tokenCamarero)).datos;
  const pedirDos = (instancias) => api('POST', `/pedidos/${p.id}/menus`, { menu_id: menu.id, instancias }, tokenCamarero);
  // Persona 1: copa, ensalada, paella, flan.
  // Persona 2: sin bebida, ensalada repetida, entrecot (+4), sin postre.
  const persona1 = [
    eleccion(menu, 'Bebida', copa.id), eleccion(menu, 'Primero', ensalada.id),
    eleccion(menu, 'Segundo', paella.id), eleccion(menu, 'Postre', flan.id),
  ];
  const persona2 = [
    eleccion(menu, 'Bebida', null), eleccion(menu, 'Primero', ensalada.id),
    eleccion(menu, 'Segundo', entrecot.id), eleccion(menu, 'Postre', null),
  ];

  // Sección obligatoria incompleta en la segunda instancia: 400 y nada creado.
  let r = await pedirDos([{ elecciones: persona1 }, { elecciones: [eleccion(menu, 'Primero', ensalada.id)] }]);
  assert.equal(r.estado, 400);
  assert.match(r.datos.error, /"Segundo" en el menú 2 de 2/);
  assert.equal((await api('GET', `/pedidos/${p.id}`)).datos.lineas.length, 0);

  // Agotado en la segunda instancia: 409 nombrándolo y ninguna instancia creada.
  await api('PUT', `/productos/${entrecot.id}`, { disponible: 0 });
  r = await pedirDos([{ elecciones: persona1 }, { elecciones: persona2 }]);
  assert.equal(r.estado, 409);
  assert.match(r.datos.error, /agotado: Entrecot/i);
  assert.equal((await api('GET', `/pedidos/${p.id}`)).datos.lineas.length, 0, 'atómico: ni la primera instancia');
  await api('PUT', `/productos/${entrecot.id}`, { disponible: 1 });

  // ×2 correcto: 2 instancias, mismo plato repetido, opcionales 1 de 2,
  // total = 2 × 14,50 + 1,50 + 4,00.
  r = await pedirDos([{ elecciones: persona1 }, { elecciones: persona2 }]);
  assert.equal(r.estado, 200, JSON.stringify(r.datos));
  assert.equal(r.datos.total, 2 * 1450 + 150 + 400);
  assert.equal(r.datos.menu_instancias.length, 2);
  assert.equal(r.datos.menu_instancia, r.datos.menu_instancias[0], 'compatibilidad con una instancia');
  const [inst1, inst2] = r.datos.menu_instancias;
  assert.notEqual(inst1, inst2);
  const lineasDos = r.datos.lineas;
  const deInstancia = (inst) => lineasDos.filter((l) => l.menu_instancia === inst);
  assert.equal(deInstancia(inst1).length, 5); // base + 4 elecciones
  assert.equal(deInstancia(inst2).length, 3); // base + primero + segundo (sin bebida ni postre)
  assert.equal(lineasDos.filter((l) => l.nombre === 'Ensalada mixta').length, 2, 'mismo plato dos veces');
  assert.equal(lineasDos.filter((l) => l.menu_es_base).length, 2);

  // Marchas: bebida+1º envía 3 elecciones (1 bebida + 2 primeros);
  // marchar 2º envía los dos segundos; postre, solo el de la persona 1.
  r = await api('POST', `/pedidos/${p.id}/enviar`, { tiempos: [0, 1] }, tokenCamarero);
  assert.equal(r.datos.enviadas, 3);
  r = await api('POST', `/pedidos/${p.id}/marchar`, { tiempo: 2 }, tokenCamarero);
  assert.equal(r.datos.marchadas, 2);
  const tarjeta = (await api('GET', '/cocina', null, tokenCamarero)).datos.comandas.find((t) => t.pedido_id === p.id);
  assert.deepEqual(tarjeta.secciones.map((s) => [s.tiempo, s.lineas.length]), [[0, 1], [1, 2], [2, 2]]);
  assert.ok(tarjeta.lineas.every((l) => l.menu_nombre === 'Menú por dos'));
  assert.equal(tarjeta.pendientes_envio, 1); // el flan

  // Dividir: cobrar solo el menú de la persona 2 deja el otro en la cuenta.
  const elecInst2 = deInstancia(inst2).find((l) => !l.menu_es_base);
  r = await api('POST', `/pedidos/${p.id}/cobrar`, {
    lineas: [{ id: elecInst2.id }], pagos: [{ metodo_pago_id: tarjetaPago.id }],
  }, tokenCamarero);
  assert.equal(r.estado, 200, JSON.stringify(r.datos));
  assert.equal(r.datos.pedido.total, 1450 + 400);
  assert.ok(r.datos.pedido.lineas.every((l) => l.menu_instancia === inst2));
  const resto = (await api('GET', `/pedidos/${p.id}`)).datos;
  assert.equal(resto.total, 1450 + 150);
  assert.ok(resto.lineas.every((l) => l.menu_instancia === inst1));
  await api('POST', `/pedidos/${p.id}/anular`, { motivo: 'test menú por dos' });
});

test('menú ×8: ocho instancias atómicas con total correcto', async () => {
  const agua = await productoDemo('Agua 50cl');
  const copa = await productoDemo('Copa Rioja');
  const ensalada = await productoDemo('Ensalada mixta');
  const paella = await productoDemo('Paella (ración)');
  const entrecot = await productoDemo('Entrecot');
  const flan = await productoDemo('Flan casero');
  const menu = await crearMenuPrueba('Menú por ocho', [
    { nombre: 'Bebida', tiempo: 0, obligatorio: false, productos: [{ producto_id: agua.id }, { producto_id: copa.id, suplemento: 150 }] },
    { nombre: 'Primero', tiempo: 1, obligatorio: true, productos: [{ producto_id: ensalada.id }] },
    { nombre: 'Segundo', tiempo: 2, obligatorio: true, productos: [{ producto_id: paella.id }, { producto_id: entrecot.id, suplemento: 400 }] },
    { nombre: 'Postre', tiempo: 3, obligatorio: false, productos: [{ producto_id: flan.id }] },
  ]);
  const p = (await api('POST', '/pedidos', { nombre: 'Prueba menú por ocho' }, tokenCamarero)).datos;
  // 8 personas: 3 copas (+1,50), 2 entrecots (+4,00), resto incluido.
  const instancias = Array.from({ length: 8 }, (_, i) => ({
    elecciones: [
      eleccion(menu, 'Bebida', i < 3 ? copa.id : agua.id),
      eleccion(menu, 'Primero', ensalada.id),
      eleccion(menu, 'Segundo', i < 2 ? entrecot.id : paella.id),
      eleccion(menu, 'Postre', flan.id),
    ],
  }));

  // Agotado en una de las ocho: no se crea ninguna.
  await api('PUT', `/productos/${entrecot.id}`, { disponible: 0 });
  let r = await api('POST', `/pedidos/${p.id}/menus`, { menu_id: menu.id, instancias }, tokenCamarero);
  assert.equal(r.estado, 409);
  assert.equal((await api('GET', `/pedidos/${p.id}`)).datos.lineas.length, 0, 'atómico con 8: nada creado');
  await api('PUT', `/productos/${entrecot.id}`, { disponible: 1 });

  r = await api('POST', `/pedidos/${p.id}/menus`, { menu_id: menu.id, instancias }, tokenCamarero);
  assert.equal(r.estado, 200, JSON.stringify(r.datos));
  assert.equal(r.datos.total, 8 * 1450 + 3 * 150 + 2 * 400);
  assert.equal(r.datos.menu_instancias.length, 8);
  assert.equal(new Set(r.datos.menu_instancias).size, 8, 'ocho instancias distintas');
  assert.equal(r.datos.lineas.filter((l) => l.menu_es_base).length, 8);
  assert.equal(r.datos.lineas.filter((l) => l.nombre === 'Ensalada mixta').length, 8);
  await api('POST', `/pedidos/${p.id}/anular`, { motivo: 'test menú por ocho' });
});

test('menú: dividir y traspasar mueven la instancia entera', async () => {
  const ensalada = await productoDemo('Ensalada mixta');
  const paella = await productoDemo('Paella (ración)');
  const cafe = await productoDemo('Café solo');
  const cat = (await api('GET', '/catalogo')).datos;
  const tarjetaPago = cat.metodos_pago.find((m) => m.tipo === 'tarjeta');
  const menu = await crearMenuPrueba('Menú dividir', [
    { nombre: 'Primero', tiempo: 1, obligatorio: true, productos: [{ producto_id: ensalada.id }] },
    { nombre: 'Segundo', tiempo: 2, obligatorio: true, productos: [{ producto_id: paella.id, suplemento: 200 }] },
  ]);
  if (!(await api('GET', '/caja')).datos) await api('POST', '/caja/abrir', { fondo_inicial: 10000 });

  const p = (await api('POST', '/pedidos', { nombre: 'Prueba menú dividir' }, tokenCamarero)).datos;
  let r = await api('POST', `/pedidos/${p.id}/menus`, {
    menu_id: menu.id,
    elecciones: [eleccion(menu, 'Primero', ensalada.id), eleccion(menu, 'Segundo', paella.id)],
  }, tokenCamarero);
  const instancia = r.datos.menu_instancia;
  await api('POST', `/pedidos/${p.id}/lineas`, { lineas: [{ producto_id: cafe.id }] }, tokenCamarero);
  const completo = (await api('GET', `/pedidos/${p.id}`)).datos;
  assert.equal(completo.total, 1650 + 140);
  const elecSegundo = completo.lineas.find((l) => l.menu_grupo_nombre === 'Segundo');
  const elecPrimero = completo.lineas.find((l) => l.menu_grupo_nombre === 'Primero');

  // Cantidad parcial de una elección: imposible, y no se mueve nada.
  r = await api('POST', `/pedidos/${p.id}/cobrar`, {
    lineas: [{ id: elecSegundo.id, cantidad: 0.5 }],
    pagos: [{ metodo_pago_id: tarjetaPago.id }],
  }, tokenCamarero);
  assert.equal(r.estado, 400);
  assert.match(r.datos.error, /entero/);
  assert.equal((await api('GET', `/pedidos/${p.id}`)).datos.total, 1650 + 140);

  // Seleccionar solo una elección cobra el menú entero aparte.
  r = await api('POST', `/pedidos/${p.id}/cobrar`, {
    lineas: [{ id: elecPrimero.id }],
    pagos: [{ metodo_pago_id: tarjetaPago.id }],
  }, tokenCamarero);
  assert.equal(r.estado, 200, JSON.stringify(r.datos));
  assert.equal(r.datos.cerrado, true);
  assert.equal(r.datos.pedido.total, 1650);
  assert.equal(r.datos.pedido.lineas.length, 3);
  assert.ok(r.datos.pedido.lineas.every((l) => l.menu_instancia === instancia));
  const resto = (await api('GET', `/pedidos/${p.id}`)).datos;
  assert.equal(resto.total, 140);
  assert.deepEqual(resto.lineas.map((l) => l.nombre), ['Café solo']);
  await api('POST', `/pedidos/${p.id}/anular`, { motivo: 'test menú dividir' }, tokenCamarero);

  // Traspaso parcial a otra mesa seleccionando una elección: viaja entero.
  const mesasLibres = (await api('GET', '/sala')).datos.zonas.flatMap((z) => z.mesas)
    .filter((m) => !m.pedido_id);
  const origen = (await api('POST', '/pedidos', { mesa_id: mesasLibres[0].id }, tokenCamarero)).datos;
  r = await api('POST', `/pedidos/${origen.id}/menus`, {
    menu_id: menu.id,
    elecciones: [eleccion(menu, 'Primero', ensalada.id), eleccion(menu, 'Segundo', paella.id)],
  }, tokenCamarero);
  const elecOrigen = r.datos.lineas.find((l) => l.menu_grupo_nombre === 'Segundo');
  r = await api('POST', `/pedidos/${origen.id}/mover`, {
    mesa_id: mesasLibres[1].id, lineas: [elecOrigen.id],
  }, tokenCamarero);
  assert.equal(r.estado, 200);
  assert.equal(r.datos.mesa_id, mesasLibres[1].id);
  assert.equal(r.datos.total, 1650);
  assert.equal(r.datos.lineas.length, 3);
  assert.equal((await api('GET', `/pedidos/${origen.id}`)).estado, 404);
  await api('POST', `/pedidos/${r.datos.id}/anular`, { motivo: 'test menú mover' });
});

test('menú: fuera de franja solo forzado por encargado y auditado', async () => {
  // Franja que cruza la medianoche: pasada las 00:00 manda el día anterior.
  const { disponibleEn } = require('../server/services/menus');
  const nocturno = { dias: '5', hora_desde: '20:00', hora_hasta: '02:00' }; // viernes noche
  assert.equal(disponibleEn(nocturno, new Date(2026, 11, 18, 21, 0)), true); // viernes 21:00
  assert.equal(disponibleEn(nocturno, new Date(2026, 11, 19, 1, 0)), true); // sábado 01:00
  assert.equal(disponibleEn(nocturno, new Date(2026, 11, 19, 21, 0)), false); // sábado noche no
  assert.equal(disponibleEn(nocturno, new Date(2026, 11, 18, 19, 59)), false);

  const encargado = await entrarEncargado();
  const ensalada = await productoDemo('Ensalada mixta');
  const diaHoy = ((new Date().getDay() + 6) % 7) + 1;
  const otroDia = (diaHoy % 7) + 1;
  const menu = await crearMenuPrueba('Menú fuera franja', [
    { nombre: 'Primero', tiempo: 1, obligatorio: true, productos: [{ producto_id: ensalada.id }] },
  ], { precio: 1000, dias: String(otroDia) });
  assert.equal(menu.disponible_ahora, false);

  const p = (await api('POST', '/pedidos', { nombre: 'Prueba menú franja' }, tokenCamarero)).datos;
  const elecciones = [eleccion(menu, 'Primero', ensalada.id)];
  let r = await api('POST', `/pedidos/${p.id}/menus`, { menu_id: menu.id, elecciones }, tokenCamarero);
  assert.equal(r.estado, 409);
  assert.match(r.datos.error, /no se ofrece ahora/);
  r = await api('POST', `/pedidos/${p.id}/menus`, { menu_id: menu.id, elecciones, forzar: true }, tokenCamarero);
  assert.equal(r.estado, 403);
  assert.equal((await api('GET', `/pedidos/${p.id}`)).datos.lineas.length, 0);
  r = await api('POST', `/pedidos/${p.id}/menus`, { menu_id: menu.id, elecciones, forzar: true }, encargado);
  assert.equal(r.estado, 200);
  assert.equal(r.datos.total, 1000);
  const auditoria = (await api('GET', '/auditoria')).datos;
  const forzado = auditoria.find((a) => a.accion === 'menu_forzado');
  assert.ok(forzado, 'el forzado queda auditado');
  assert.match(forzado.detalle, /Menú fuera franja/);
  await api('POST', `/pedidos/${p.id}/anular`, { motivo: 'test menú franja' });

  // Hora inyectable: el menú demo L-V 13:00-16:00 según el reloj del servidor.
  let fechaFalsa = new Date(2026, 11, 14, 13, 30); // lunes
  const srv2 = await crearServidor({
    ficheroDb: ':memory:', puerto: 0, host: '127.0.0.1', log: () => {},
    relojMenus: () => fechaFalsa,
  });
  try {
    const entrar = await fetch(`http://127.0.0.1:${srv2.puerto}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '1111' }),
    }).then((x) => x.json());
    const demoAhora = async () => {
      const lista = await fetch(`http://127.0.0.1:${srv2.puerto}/api/menus`, {
        headers: { Authorization: `Bearer ${entrar.token}` },
      }).then((x) => x.json());
      return lista.find((m) => m.nombre === 'Menú del día').disponible_ahora;
    };
    assert.equal(await demoAhora(), true, 'lunes 13:30 se ofrece');
    fechaFalsa = new Date(2026, 11, 14, 16, 0);
    assert.equal(await demoAhora(), false, 'a las 16:00 ya no');
    fechaFalsa = new Date(2026, 11, 19, 13, 30); // sábado
    assert.equal(await demoAhora(), false, 'el sábado no');
  } finally {
    await srv2.cerrar();
  }
});

test('menú: caja e informes sin duplicar, ticket con IVA y rectificativo', async () => {
  const ensalada = await productoDemo('Ensalada mixta');
  const plato21 = await productoDemo('Plato menú IVA21');
  const cat = (await api('GET', '/catalogo')).datos;
  const tarjetaPago = cat.metodos_pago.find((m) => m.tipo === 'tarjeta');
  const menu = await crearMenuPrueba('Menú caja', [
    { nombre: 'Primero', tiempo: 1, obligatorio: true, productos: [{ producto_id: ensalada.id }] },
    { nombre: 'Segundo', tiempo: 2, obligatorio: true, productos: [{ producto_id: plato21.id, suplemento: 200 }] },
  ]);

  // Turno limpio para cifras exactas.
  const cajaAntes = (await api('GET', '/caja')).datos;
  if (cajaAntes)
    await api('POST', '/caja/cerrar', { efectivo_contado: cajaAntes.informe.efectivo_esperado });
  await api('POST', '/caja/abrir', { fondo_inicial: 5000 });

  const p = (await api('POST', '/pedidos', { nombre: 'Prueba menú caja' }, tokenCamarero)).datos;
  let r = await api('POST', `/pedidos/${p.id}/menus`, {
    menu_id: menu.id,
    elecciones: [eleccion(menu, 'Primero', ensalada.id), eleccion(menu, 'Segundo', plato21.id)],
  }, tokenCamarero);
  const instancia = r.datos.menu_instancia;
  r = await api('POST', `/pedidos/${p.id}/cobrar`, {
    pagos: [{ metodo_pago_id: tarjetaPago.id }],
  }, tokenCamarero);
  assert.equal(r.estado, 200);
  assert.equal(r.datos.pedido.total, 1650);
  assert.match(r.datos.texto_ticket, /Menú caja\s+16,50/);
  assert.match(r.datos.texto_ticket, /Segundo: Plato menú IVA21 \(\+2,00\)/);
  assert.match(r.datos.texto_ticket, /13,18/); // base del 10%
  assert.match(r.datos.texto_ticket, /1,65/); // base del 21% (solo suplemento)

  const informe = (await api('GET', '/caja')).datos.informe;
  assert.equal(informe.ventas_total, 1650);
  const famMenus = informe.por_familia.find((f) => f.nombre === 'Menús');
  assert.deepEqual([famMenus.unidades, famMenus.total], [1, 1450]);
  const famPrincipales = informe.por_familia.find((f) => f.nombre === 'Principales');
  assert.deepEqual([famPrincipales.unidades, famPrincipales.total], [1, 200],
    'la elección suma unidad y solo su suplemento');
  assert.equal(informe.por_familia.reduce((s, f) => s + f.total, 0), 1650);
  const prodMenu = informe.por_producto.find((x) => x.nombre === 'Menú caja');
  assert.deepEqual([prodMenu.unidades, prodMenu.total], [1, 1450]);
  const prodPlato = informe.por_producto.find((x) => x.nombre === 'Plato menú IVA21');
  assert.deepEqual([prodPlato.unidades, prodPlato.total], [1, 200]);
  assert.deepEqual(informe.por_impuesto, [
    { pct: 10, base: 1318, cuota: 132, total: 1450 },
    { pct: 21, base: 165, cuota: 35, total: 200 },
  ]);

  // Rectificativo: copia la instancia entera en negativo.
  r = await api('POST', `/pedidos/${p.id}/rectificar`, { motivo: 'test menú caja' });
  assert.equal(r.estado, 200);
  assert.equal(r.datos.pedido.total, -1650);
  assert.equal(r.datos.pedido.lineas.length, 3);
  assert.ok(r.datos.pedido.lineas.every((l) => l.menu_instancia === instancia));
  assert.equal(r.datos.pedido.lineas.find((l) => l.menu_es_base).cantidad, -1);
  assert.match(r.datos.texto_ticket, /Menú caja\s+-16,50/);
  assert.match(r.datos.texto_ticket, /Segundo: Plato menú IVA21 \(-2,00\)/);

  const cajaFinal = (await api('GET', '/caja')).datos;
  r = await api('POST', '/caja/cerrar', { efectivo_contado: cajaFinal.informe.efectivo_esperado });
  assert.equal(r.estado, 200);
  assert.equal(r.datos.informe.ventas_total, 0);
  assert.equal(r.datos.informe.devoluciones.total, -1650);
});

test('migración v6 sobre una base v5', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { DatabaseSync } = require('node:sqlite');
  const { MIGRACIONES } = require('../server/db/schema');
  const { abrirBaseDatos } = require('../server/db');

  const carpeta = fs.mkdtempSync(path.join(os.tmpdir(), 'tikeo-v5-'));
  const fichero = path.join(carpeta, 'tikeo.db');
  try {
    const vieja = new DatabaseSync(fichero);
    vieja.exec('CREATE TABLE migraciones (version INTEGER PRIMARY KEY, nombre TEXT, aplicada_en TEXT)');
    for (const m of MIGRACIONES.filter((x) => x.version <= 5)) {
      vieja.exec(m.sql);
      vieja.prepare('INSERT INTO migraciones (version, nombre) VALUES (?, ?)').run(m.version, m.nombre);
    }
    vieja.prepare("INSERT INTO usuarios (nombre, pin_hash, rol) VALUES ('Admin', 'x', 'admin')").run();
    vieja.prepare("INSERT INTO familias (nombre, tiempo_defecto) VALUES ('Principales', 2)").run();
    vieja.prepare("INSERT INTO productos (familia_id, nombre, precio) VALUES (1, 'Entrecot', 2200)").run();
    vieja.prepare("INSERT INTO pedidos (nombre) VALUES ('Mesa antigua')").run();
    vieja.prepare(
      "INSERT INTO lineas_pedido (pedido_id, producto_id, nombre, precio_unitario, tiempo, estado) VALUES (1, 1, 'Entrecot', 2200, 2, 'enviado')"
    ).run();
    vieja.close();

    const db = abrirBaseDatos(fichero);
    try {
      assert.deepEqual(db.all('SELECT version FROM migraciones ORDER BY version').map((r) => r.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      const tablas = db.all("SELECT name FROM sqlite_master WHERE type = 'table'").map((t) => t.name);
      for (const tabla of ['menus', 'menu_grupos', 'menu_grupo_productos'])
        assert.ok(tablas.includes(tabla), `falta la tabla ${tabla}`);
      const columnasMenu = db.all('PRAGMA table_info(menus)').map((c) => c.name);
      for (const col of ['nombre', 'precio', 'impuesto_pct', 'activo', 'dias', 'hora_desde', 'hora_hasta', 'orden', 'actualizado_en'])
        assert.ok(columnasMenu.includes(col), `falta la columna menus.${col}`);
      // La línea antigua queda intacta, con los campos de menú a cero/nulo.
      const linea = db.get(
        'SELECT nombre, precio_unitario, tiempo, menu_instancia, menu_id, menu_nombre, menu_grupo_nombre, menu_es_base, suplemento FROM lineas_pedido WHERE id = 1'
      );
      assert.deepEqual({ ...linea }, {
        nombre: 'Entrecot', precio_unitario: 2200, tiempo: 2,
        menu_instancia: null, menu_id: null, menu_nombre: null,
        menu_grupo_nombre: null, menu_es_base: 0, suplemento: 0,
      });
      // Faltan los productos demo (solo hay un entrecot suelto): no se
      // inventa ningún menú roto y la decisión queda registrada con el
      // marcador, para no revisar la siembra en cada arranque.
      assert.equal(db.get('SELECT COUNT(*) AS n FROM menus').n, 0);
      assert.equal(db.getConfig().menu_demo_sembrado, '1');
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(carpeta, { recursive: true, force: true });
  }
});

test('menú demo: al actualizar una base existente con carta demo se siembra una sola vez', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { DatabaseSync } = require('node:sqlite');
  const { MIGRACIONES } = require('../server/db/schema');
  const { abrirBaseDatos } = require('../server/db');
  const { hashPin } = require('../server/util');

  const carpeta = fs.mkdtempSync(path.join(os.tmpdir(), 'tikeo-menu-demo-'));
  const fichero = path.join(carpeta, 'tikeo.db');
  const productosDemo = [
    'Agua 50cl', 'Coca-Cola', 'Cerveza caña', 'Copa Rioja',
    'Ensalada mixta', 'Croquetas caseras', 'Patatas bravas',
    'Paella (ración)', 'Lubina a la plancha', 'Entrecot', 'Pasta carbonara',
    'Flan casero', 'Helado', 'Tarta de queso',
  ];
  try {
    // Base tal como quedaba antes de la 0.3a: migraciones 1-5, carta demo
    // y ningún menú (la tabla ni existía).
    const vieja = new DatabaseSync(fichero);
    vieja.exec('CREATE TABLE migraciones (version INTEGER PRIMARY KEY, nombre TEXT, aplicada_en TEXT)');
    for (const m of MIGRACIONES.filter((x) => x.version <= 5)) {
      vieja.exec(m.sql);
      vieja.prepare('INSERT INTO migraciones (version, nombre) VALUES (?, ?)').run(m.version, m.nombre);
    }
    vieja.prepare("INSERT INTO usuarios (nombre, pin_hash, rol) VALUES ('Administrador', ?, 'admin')")
      .run(hashPin('1234'));
    for (const nombre of productosDemo)
      vieja.prepare('INSERT INTO productos (nombre, precio) VALUES (?, 1000)').run(nombre);
    vieja.close();

    // Primer arranque con el código nuevo: aparece el menú demo usable.
    const srvMenu = await crearServidor({
      ficheroDb: fichero, puerto: 0, host: '127.0.0.1', log: () => {},
    });
    try {
      const baseLocal = `http://127.0.0.1:${srvMenu.puerto}/api`;
      const llamar = async (metodo, ruta, cuerpo, token) => {
        const r = await fetch(baseLocal + ruta, {
          method: metodo,
          headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          body: cuerpo ? JSON.stringify(cuerpo) : undefined,
        });
        return { estado: r.status, datos: await r.json() };
      };
      const admin = (await llamar('POST', '/auth/login', { pin: '1234' })).datos.token;
      const menus = (await llamar('GET', '/menus', null, admin)).datos;
      assert.equal(menus.length, 1, 'se siembra un único menú demo');
      const demo = menus[0];
      assert.equal(demo.nombre, 'Menú del día');
      assert.equal(demo.precio, 1450);
      assert.equal(demo.dias, '1,2,3,4,5');
      assert.equal(demo.hora_desde, '13:00');
      assert.equal(demo.hora_hasta, '16:00');
      assert.deepEqual(demo.grupos.map((g) => [g.nombre, g.tiempo, g.obligatorio]),
        [['Bebida', 0, 0], ['Primero', 1, 1], ['Segundo', 2, 1], ['Postre', 3, 0]]);
      assert.deepEqual(grupoDe(demo, 'Segundo').productos.map((p) => [p.nombre, p.suplemento]),
        [['Paella (ración)', 0], ['Lubina a la plancha', 200], ['Entrecot', 400], ['Pasta carbonara', 0]]);

      // Y se puede pedir de verdad (forzado como admin si es fuera de franja).
      const p = (await llamar('POST', '/pedidos', { nombre: 'Prueba menú sembrado' }, admin)).datos;
      const productoDeGrupo = (grupo, nombre) =>
        grupoDe(demo, grupo).productos.find((x) => x.nombre === nombre).producto_id;
      const r = await llamar('POST', `/pedidos/${p.id}/menus`, {
        menu_id: demo.id,
        forzar: true,
        elecciones: [
          eleccion(demo, 'Bebida', productoDeGrupo('Bebida', 'Agua 50cl')),
          eleccion(demo, 'Primero', productoDeGrupo('Primero', 'Ensalada mixta')),
          eleccion(demo, 'Segundo', productoDeGrupo('Segundo', 'Entrecot')),
          eleccion(demo, 'Postre', productoDeGrupo('Postre', 'Flan casero')),
        ],
      }, admin);
      assert.equal(r.estado, 200, JSON.stringify(r.datos));
      assert.equal(r.datos.total, 1450 + 400, 'precio cerrado + suplemento del entrecot');
    } finally {
      await srvMenu.cerrar();
    }

    // Segundo arranque: no se duplica.
    let db = abrirBaseDatos(fichero);
    try {
      assert.equal(db.get('SELECT COUNT(*) AS n FROM menus').n, 1);
      assert.equal(db.getConfig().menu_demo_sembrado, '1');

      // Si el encargado desactiva el demo, no resucita al rearrancar.
      db.run("UPDATE menus SET activo = 0 WHERE nombre = 'Menú del día'");
    } finally {
      db.close();
    }
    db = abrirBaseDatos(fichero);
    try {
      const filas = db.all('SELECT nombre, activo FROM menus');
      assert.deepEqual(filas.map((f) => [f.nombre, f.activo]), [['Menú del día', 0]]);

      // Ni aunque borre todos los menús a propósito: manda el marcador.
      db.run('DELETE FROM menus');
    } finally {
      db.close();
    }
    db = abrirBaseDatos(fichero);
    try {
      assert.equal(db.get('SELECT COUNT(*) AS n FROM menus').n, 0);
    } finally {
      db.close();
    }

    // Base con menú propio y sin marcador (creado en la 0.3a antes de esta
    // corrección): no se le añade el demo encima.
    db = abrirBaseDatos(fichero);
    try {
      db.run("DELETE FROM config WHERE clave = 'menu_demo_sembrado'");
      db.run("INSERT INTO menus (nombre, precio, activo) VALUES ('Menú de la casa', 1200, 1)");
    } finally {
      db.close();
    }
    db = abrirBaseDatos(fichero);
    try {
      assert.deepEqual(db.all('SELECT nombre FROM menus').map((f) => f.nombre), ['Menú de la casa']);
      assert.equal(db.getConfig().menu_demo_sembrado, '1');
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(carpeta, { recursive: true, force: true });
  }
});

// ---------- Cambiar un plato ya enviado a cocina ----------

test('cambio de plato: postre de menú entre 4 iguales, suplemento, KDS y auditoría', async () => {
  const encargado = await entrarEncargado();
  const ensalada = await productoDemo('Ensalada mixta');
  const flan = await productoDemo('Flan casero');
  const helado = await productoDemo('Helado');
  const tarta = await productoDemo('Tarta de queso');
  const menu = await crearMenuPrueba('Menú cambio postre', [
    { nombre: 'Primero', tiempo: 1, obligatorio: true, productos: [{ producto_id: ensalada.id }] },
    {
      nombre: 'Postre', tiempo: 3, obligatorio: false,
      productos: [{ producto_id: flan.id }, { producto_id: helado.id }, { producto_id: tarta.id, suplemento: 100 }],
    },
  ]);
  const mesa = (await api('GET', '/sala')).datos.zonas[0].mesas.find((m) => !m.pedido_id);
  const p = (await api('POST', '/pedidos', { mesa_id: mesa.id, comensales: 4 }, tokenCamarero)).datos;
  let r = await api('POST', `/pedidos/${p.id}/menus`, {
    menu_id: menu.id,
    instancias: Array.from({ length: 4 }, () => ({
      elecciones: [eleccion(menu, 'Primero', ensalada.id), eleccion(menu, 'Postre', flan.id)],
    })),
  }, tokenCamarero);
  assert.equal(r.estado, 200, JSON.stringify(r.datos));
  assert.equal(r.datos.total, 4 * 1450);
  r = await api('POST', `/pedidos/${p.id}/enviar`, {}, tokenCamarero);
  assert.equal(r.datos.enviadas, 8);
  const postres = () => r.datos.pedido.lineas.filter((l) => l.menu_grupo_nombre === 'Postre');
  assert.equal(postres().length, 4);
  assert.ok(postres().every((l) => l.estado === 'enviado' && l.estado_cocina === 'pendiente'));

  // Opciones: solo platos del grupo Postre, con la diferencia ya calculada.
  const unFlan = postres()[0];
  const opciones = (await api('GET', `/pedidos/${p.id}/lineas/${unFlan.id}/cambio`, null, tokenCamarero)).datos;
  assert.equal(opciones.tipo, 'menu');
  assert.equal(opciones.grupo.nombre, 'Postre');
  assert.equal(opciones.puede_cambiar, true);
  assert.deepEqual(opciones.opciones.map((o) => o.nombre), ['Flan casero', 'Helado', 'Tarta de queso']);
  assert.equal(opciones.opciones.find((o) => o.nombre === 'Tarta de queso').diferencia, 100);
  assert.equal(opciones.opciones.find((o) => o.nombre === 'Flan casero').actual, true);

  // Un camarero cambia UN flan por tarta: suplemento +1,00 €, precio
  // cerrado intacto, los otros 3 flanes no se tocan.
  r = await api('POST', `/pedidos/${p.id}/lineas/${unFlan.id}/cambio`,
    { producto_id: tarta.id }, tokenCamarero);
  assert.equal(r.estado, 200, JSON.stringify(r.datos));
  assert.equal(r.datos.cambio.diferencia_importe, 100);
  assert.equal(r.datos.cambio.anterior.nombre, 'Flan casero');
  assert.equal(r.datos.cambio.nuevo.nombre, 'Tarta de queso');
  assert.equal(r.datos.pedido.total, 4 * 1450 + 100);
  const lineasPostre = r.datos.pedido.lineas.filter((l) => l.menu_grupo_nombre === 'Postre');
  assert.equal(lineasPostre.filter((l) => l.nombre === 'Flan casero').length, 3);
  const tartaLinea = lineasPostre.find((l) => l.nombre === 'Tarta de queso');
  assert.equal(tartaLinea.precio_unitario, 100);
  assert.equal(tartaLinea.suplemento, 100);
  assert.equal(tartaLinea.estado_cocina, 'pendiente');
  assert.equal(tartaLinea.cambio_de_nombre, 'Flan casero');
  assert.ok(tartaLinea.menu_grupo_id);
  // La impresora de cocina demo es «ninguna»: no se encola, pero el texto
  // de la comanda de cambio viene en la respuesta.
  assert.equal(r.datos.comandas.length, 1);
  assert.equal(r.datos.comandas[0].sin_impresora, true);
  assert.match(r.datos.comandas[0].texto, /\*\*\* CAMBIO \*\*\*/);
  assert.match(r.datos.comandas[0].texto, /SALE:\s+1 x Flan casero/);
  assert.match(r.datos.comandas[0].texto, /ENTRA: 1 x Tarta de queso \(Menú\)/);

  // KDS: 3 flanes agrupados + la tarta suelta con aviso de cambio.
  const tarjeta = (await api('GET', '/cocina', null, tokenCamarero)).datos.comandas
    .find((t) => t.pedido_id === p.id);
  const seccionPostre = tarjeta.secciones.find((s) => s.tiempo === 3);
  // El orden va por hora de marcha (resolución de segundos): según caiga
  // el cambio en el mismo segundo o en el siguiente, la tarta sale antes
  // o después. Lo que se comprueba es el agrupado, no el orden.
  assert.deepEqual(
    seccionPostre.grupos.map((g) => [g.cantidad, g.nombre]).sort((a, b) => a[1].localeCompare(b[1])),
    [[3, 'Flan casero'], [1, 'Tarta de queso']],
  );
  assert.equal(seccionPostre.grupos.find((g) => g.nombre === 'Tarta de queso').cambio.de_nombre, 'Flan casero');
  assert.deepEqual(tarjeta.progreso, { listas: 0, total: 8 });

  // Auditoría completa del cambio.
  const audit = srv.db.get(
    "SELECT * FROM auditoria WHERE accion = 'cambio_plato' ORDER BY id DESC LIMIT 1"
  );
  const detalle = JSON.parse(audit.detalle);
  assert.equal(detalle.mesa, `Mesa ${mesa.nombre}`);
  assert.equal(detalle.anterior.nombre, 'Flan casero');
  assert.equal(detalle.nuevo.nombre, 'Tarta de queso');
  assert.equal(detalle.estado_cocina_anterior, 'pendiente');
  assert.equal(detalle.diferencia_importe, 100);
  assert.ok(audit.usuario_id);

  // Sustituto agotado: 409 y la cuenta queda como estaba.
  await api('PUT', `/productos/${helado.id}`, { disponible: 0 });
  const agotado = await api('POST', `/pedidos/${p.id}/lineas/${tartaLinea.id}/cambio`,
    { producto_id: helado.id }, tokenCamarero);
  assert.equal(agotado.estado, 409);
  assert.match(agotado.datos.error, /agotado/i);
  await api('PUT', `/productos/${helado.id}`, { disponible: 1 });
  assert.equal((await api('GET', `/pedidos/${p.id}`)).datos.total, 4 * 1450 + 100);

  // Listo: camarero no, encargado sin confirmar tampoco, con confirmación sí.
  await api('POST', `/cocina/lineas/${tartaLinea.id}/estado`, { estado_cocina: 'en_preparacion' }, tokenCamarero);
  await api('POST', `/cocina/lineas/${tartaLinea.id}/estado`, { estado_cocina: 'listo' }, tokenCamarero);
  assert.equal((await api('POST', `/pedidos/${p.id}/lineas/${tartaLinea.id}/cambio`,
    { producto_id: flan.id }, tokenCamarero)).estado, 403);
  assert.equal((await api('POST', `/pedidos/${p.id}/lineas/${tartaLinea.id}/cambio`,
    { producto_id: flan.id }, encargado)).estado, 409);
  r = await api('POST', `/pedidos/${p.id}/lineas/${tartaLinea.id}/cambio`,
    { producto_id: flan.id, confirmar_listo: true }, encargado);
  assert.equal(r.estado, 200, JSON.stringify(r.datos));
  assert.equal(r.datos.cambio.estado_anterior, 'listo');
  assert.equal(r.datos.cambio.diferencia_importe, -100);
  assert.equal(r.datos.pedido.total, 4 * 1450);
  assert.match(r.datos.comandas[0].texto, /ya estaba LISTO/);
  const flanDeVuelta = r.datos.pedido.lineas.find((l) => l.id === tartaLinea.id);
  assert.equal(flanDeVuelta.nombre, 'Flan casero');
  assert.equal(flanDeVuelta.estado_cocina, 'pendiente');

  // Servido: ya no se cambia ni siendo encargado.
  for (const estado of ['en_preparacion', 'listo', 'servido'])
    await api('POST', `/cocina/lineas/${tartaLinea.id}/estado`, { estado_cocina: estado }, tokenCamarero);
  const servido = await api('POST', `/pedidos/${p.id}/lineas/${tartaLinea.id}/cambio`,
    { producto_id: tarta.id, confirmar_listo: true }, encargado);
  assert.equal(servido.estado, 409);
  assert.match(servido.datos.error, /servido/i);

  await api('POST', `/pedidos/${p.id}/anular`, { motivo: 'test cambio menú' });
});

test('cambio de plato: carta normal, una unidad de varias y precio recalculado', async () => {
  const flan = await productoDemo('Flan casero');
  const tarta = await productoDemo('Tarta de queso');
  const coulant = await productoDemo('Coulant');
  const helado = await productoDemo('Helado');
  const ensalada = await productoDemo('Ensalada mixta');
  const p = (await api('POST', '/pedidos', { nombre: 'Prueba cambio carta' }, tokenCamarero)).datos;
  let r = await api('POST', `/pedidos/${p.id}/lineas`,
    { lineas: [{ producto_id: flan.id, cantidad: 4, tiempo: 3 }] }, tokenCamarero);
  assert.equal(r.datos.total, 4 * 450);
  const linea = r.datos.lineas[0];
  // Sin enviar todavía no se cambia por esta vía.
  assert.equal((await api('POST', `/pedidos/${p.id}/lineas/${linea.id}/cambio`,
    { producto_id: tarta.id }, tokenCamarero)).estado, 409);
  await api('POST', `/pedidos/${p.id}/enviar`, {}, tokenCamarero);

  const opciones = (await api('GET', `/pedidos/${p.id}/lineas/${linea.id}/cambio`, null, tokenCamarero)).datos;
  assert.equal(opciones.tipo, 'carta');
  assert.equal(opciones.familia.nombre, 'Postres');
  assert.equal(opciones.linea.cantidad_cambiable, 1);
  assert.ok(opciones.opciones.every((o) => o.nombre !== 'Ensalada mixta'));
  // Otra familia no vale.
  assert.equal((await api('POST', `/pedidos/${p.id}/lineas/${linea.id}/cambio`,
    { producto_id: ensalada.id }, tokenCamarero)).estado, 400);

  // 4 flanes en una línea: se cambia una unidad y quedan 3 + 1 tarta.
  r = await api('POST', `/pedidos/${p.id}/lineas/${linea.id}/cambio`,
    { producto_id: tarta.id }, tokenCamarero);
  assert.equal(r.estado, 200, JSON.stringify(r.datos));
  assert.equal(r.datos.cambio.cantidad, 1);
  assert.equal(r.datos.cambio.diferencia_importe, 550 - 450);
  assert.equal(r.datos.pedido.total, 3 * 450 + 550);
  const resto = r.datos.pedido.lineas.find((l) => l.id === linea.id);
  assert.equal(resto.nombre, 'Flan casero');
  assert.equal(resto.cantidad, 3);
  const nueva = r.datos.pedido.lineas.find((l) => l.id === r.datos.cambio.linea_id);
  assert.equal(nueva.nombre, 'Tarta de queso');
  assert.equal(nueva.cantidad, 1);
  assert.equal(nueva.precio_unitario, 550);
  assert.equal(nueva.cambio_de_nombre, 'Flan casero');

  // En preparación el camarero también puede: coulant y luego helado.
  r = await api('POST', `/pedidos/${p.id}/lineas/${nueva.id}/cambio`,
    { producto_id: coulant.id }, tokenCamarero);
  assert.equal(r.datos.pedido.total, 3 * 450 + 600);
  await api('POST', `/cocina/lineas/${nueva.id}/estado`, { estado_cocina: 'en_preparacion' }, tokenCamarero);
  r = await api('POST', `/pedidos/${p.id}/lineas/${nueva.id}/cambio`,
    { producto_id: helado.id }, tokenCamarero);
  assert.equal(r.estado, 200, JSON.stringify(r.datos));
  assert.equal(r.datos.cambio.estado_anterior, 'en_preparacion');
  assert.equal(r.datos.pedido.total, 3 * 450 + 400);
  assert.equal(r.datos.pedido.lineas.find((l) => l.id === nueva.id).estado_cocina, 'pendiente');

  await api('POST', `/pedidos/${p.id}/anular`, { motivo: 'test cambio carta' });
});

test('cambio de plato: comanda CAMBIO encolada en la estación', async () => {
  const impresos = [];
  const { srv: srvCambio, llamar, camarero } = await servidorCola({
    autoIniciar: false,
    imprimir: async (trabajo) => { impresos.push(trabajo); return { impreso: true }; },
  });
  try {
    const cat = (await llamar('GET', '/catalogo', null, camarero)).datos;
    const flan = cat.productos.find((x) => x.nombre === 'Flan casero');
    const tarta = cat.productos.find((x) => x.nombre === 'Tarta de queso');
    const mesa = (await llamar('GET', '/sala', null, camarero)).datos.zonas[0].mesas[0];
    const p = (await llamar('POST', '/pedidos', { mesa_id: mesa.id, comensales: 1 }, camarero)).datos;
    await llamar('POST', `/pedidos/${p.id}/lineas`,
      { lineas: [{ producto_id: flan.id, tiempo: 3 }] }, camarero);
    let r = await llamar('POST', `/pedidos/${p.id}/enviar`, {}, camarero);
    const linea = r.datos.pedido.lineas[0];
    r = await llamar('POST', `/pedidos/${p.id}/lineas/${linea.id}/cambio`,
      { producto_id: tarta.id }, camarero);
    assert.equal(r.estado, 200, JSON.stringify(r.datos));
    assert.equal(r.datos.comandas.length, 1);
    assert.equal(r.datos.comandas[0].impreso, true);
    assert.ok(r.datos.comandas[0].trabajo_id);
    assert.match(r.datos.comandas[0].texto, /\*\*\* CAMBIO \*\*\*/);
    assert.match(r.datos.comandas[0].texto, new RegExp(`MESA ${mesa.nombre}`));
    assert.match(r.datos.comandas[0].texto, /SALE:\s+1 x Flan casero/);
    assert.match(r.datos.comandas[0].texto, /ENTRA: 1 x Tarta de queso/);
    const cola = (await llamar('GET', '/impresion/trabajos', null, camarero)).datos;
    assert.equal(cola.trabajos.length, 2);
    assert.match(cola.trabajos[0].descripcion, /cambio Flan casero → Tarta de queso/);
    assert.equal(impresos.length, 2);
    // Cocina ve la tarta pendiente con el aviso, no el flan.
    const tarjeta = (await llamar('GET', '/cocina', null, camarero)).datos.comandas
      .find((t) => t.pedido_id === p.id);
    assert.deepEqual(tarjeta.lineas.map((l) => l.nombre), ['Tarta de queso']);
    assert.equal(tarjeta.lineas[0].cambio.de_nombre, 'Flan casero');
    assert.equal(tarjeta.lineas[0].estado_cocina, 'pendiente');
  } finally {
    await srvCambio.cerrar();
  }
});

test('autoactualización: descarga sola, instala solo a petición y con copia previa', async () => {
  const { EventEmitter } = require('node:events');
  const { crearActualizador } = require('../electron/actualizaciones');
  const falso = new EventEmitter();
  let comprobaciones = 0;
  let instalaciones = 0;
  falso.checkForUpdates = async () => {
    comprobaciones++;
    falso.emit('update-available', { version: '0.3.1' });
    falso.emit('download-progress', { percent: 55 });
    falso.emit('update-downloaded', { version: '0.3.1' });
  };
  falso.quitAndInstall = () => { instalaciones++; };
  const copias = [];
  const act = crearActualizador({
    autoUpdater: falso, versionActual: '0.3.0', empaquetada: true, dev: false,
    esperaArranqueMs: 0, intervaloMs: 60 * 60 * 1000,
    hacerCopia: async (v) => { copias.push(v); return `backups/tikeo-antes-de-actualizar-a-${v}.db`; },
  });
  act.iniciar();
  assert.equal(falso.autoDownload, true);
  assert.equal(falso.autoInstallOnAppQuit, false, 'nunca debe instalar solo al cerrar');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(comprobaciones, 1);
  assert.equal(act.estado().fase, 'descargada');
  assert.equal(act.estado().version_nueva, '0.3.1');
  assert.equal(instalaciones, 0, 'descargada no significa instalada: espera al usuario');
  const r = await act.instalar();
  assert.equal(r.ok, true);
  assert.deepEqual(copias, ['0.3.1'], 'copia de seguridad antes de instalar');
  assert.equal(instalaciones, 1);
  act.detener();

  // En desarrollo no se comprueba nada.
  const dev = crearActualizador({
    autoUpdater: falso, versionActual: '0.3.0', empaquetada: false, dev: true, esperaArranqueMs: 0,
  });
  dev.iniciar();
  await new Promise((r2) => setTimeout(r2, 30));
  assert.equal(dev.estado().fase, 'desactivada');
  assert.equal(comprobaciones, 1, 'en desarrollo no debe llamar a checkForUpdates');
  dev.detener();
});

// ---------- Informes por fechas (0.3b) ----------

test('informes por fechas: menú, suplemento, descuento, mixto y rectificativo cuadran al céntimo', async () => {
  const srv2 = await crearServidor({ ficheroDb: ':memory:', puerto: 0, host: '127.0.0.1', log: () => {} });
  const base2 = `http://127.0.0.1:${srv2.puerto}/api`;
  const api2 = async (metodo, ruta, cuerpo, token) => {
    const r = await fetch(base2 + ruta, {
      method: metodo,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: cuerpo ? JSON.stringify(cuerpo) : undefined,
    });
    return { estado: r.status, datos: await r.json().catch(() => ({})) };
  };
  try {
    const admin = (await api2('POST', '/auth/login', { pin: '1234' }, null)).datos.token;
    const camarero = (await api2('POST', '/auth/login', { pin: '1111' }, null)).datos.token;
    const cat = (await api2('GET', '/catalogo', null, admin)).datos;
    const iva21 = cat.impuestos.find((i) => i.porcentaje === 21);
    const iva10 = cat.impuestos.find((i) => i.porcentaje === 10);
    const principales = cat.familias.find((f) => f.nombre === 'Principales');
    const ensalada = cat.productos.find((p) => p.nombre === 'Ensalada mixta');
    const croquetas = cat.productos.find((p) => p.nombre === 'Croquetas caseras');
    const plato21 = (await api2('POST', '/productos', {
      nombre: 'Plato informe IVA21', precio: 2000, familia_id: principales.id, impuesto_id: iva21.id,
    }, admin)).datos;
    const plato333 = (await api2('POST', '/productos', {
      nombre: 'Plato informe 333', precio: 333, familia_id: principales.id, impuesto_id: iva10.id,
    }, admin)).datos;
    const menu = (await api2('POST', '/menus', {
      nombre: 'Menú informe', precio: 1450, impuesto_pct: 10, dias: '1,2,3,4,5,6,7',
      hora_desde: null, hora_hasta: null,
      grupos: [
        { nombre: 'Primero', tiempo: 1, obligatorio: true, productos: [{ producto_id: ensalada.id }] },
        { nombre: 'Segundo', tiempo: 2, obligatorio: true, productos: [{ producto_id: plato21.id, suplemento: 200 }] },
      ],
    }, admin)).datos;
    const grupo = (n) => menu.grupos.find((g) => g.nombre === n).id;
    const efectivo = cat.metodos_pago.find((m) => m.tipo === 'efectivo');
    const tarjeta = cat.metodos_pago.find((m) => m.tipo === 'tarjeta');
    await api2('POST', '/caja/abrir', { fondo_inicial: 0 }, admin);

    // Ticket A: menú 14,50 + suplemento 2,00 (IVA 21) + plato 3,33; 10% dto.
    const a = (await api2('POST', '/pedidos', { nombre: 'Informe A', comensales: 2 }, camarero)).datos;
    await api2('POST', `/pedidos/${a.id}/menus`, {
      menu_id: menu.id,
      elecciones: [
        { grupo_id: grupo('Primero'), producto_id: ensalada.id },
        { grupo_id: grupo('Segundo'), producto_id: plato21.id },
      ],
    }, camarero);
    await api2('POST', `/pedidos/${a.id}/lineas`, { lineas: [{ producto_id: plato333.id }] }, camarero);
    let r = await api2('PATCH', `/pedidos/${a.id}`, { descuento_pct: 10 }, admin);
    assert.equal(r.datos.subtotal, 1983);
    assert.equal(r.datos.descuento, 198);
    assert.equal(r.datos.total, 1785);
    r = await api2('POST', `/pedidos/${a.id}/cobrar`, {
      pagos: [{ metodo_pago_id: tarjeta.id, importe: 1000 }, { metodo_pago_id: efectivo.id, importe: 785 }],
    }, camarero);
    assert.equal(r.estado, 200, JSON.stringify(r.datos));

    // Ticket B cobrado y rectificado entero; ticket C fuera del periodo.
    const b = (await api2('POST', '/pedidos', { nombre: 'Informe B' }, camarero)).datos;
    await api2('POST', `/pedidos/${b.id}/lineas`, { lineas: [{ producto_id: croquetas.id }] }, camarero);
    await api2('POST', `/pedidos/${b.id}/cobrar`, { pagos: [{ metodo_pago_id: efectivo.id }] }, camarero);
    r = await api2('POST', `/pedidos/${b.id}/rectificar`, { motivo: 'informe' }, admin);
    assert.equal(r.datos.pedido.total, -850);
    const rectId = r.datos.pedido.id;
    const c = (await api2('POST', '/pedidos', { nombre: 'Informe C' }, camarero)).datos;
    await api2('POST', `/pedidos/${c.id}/lineas`, { lineas: [{ producto_id: croquetas.id, cantidad: 2 }] }, camarero);
    await api2('POST', `/pedidos/${c.id}/cobrar`, { pagos: [{ metodo_pago_id: tarjeta.id }] }, camarero);

    // Cuenta anulada con una línea enviada anulada antes.
    const d = (await api2('POST', '/pedidos', { nombre: 'Informe D' }, camarero)).datos;
    r = await api2('POST', `/pedidos/${d.id}/lineas`, {
      lineas: [{ producto_id: croquetas.id }, { producto_id: ensalada.id }],
    }, camarero);
    await api2('POST', `/pedidos/${d.id}/enviar`, {}, camarero);
    const lineaEnsalada = r.datos.lineas.find((l) => l.nombre === 'Ensalada mixta');
    await api2('DELETE', `/pedidos/${d.id}/lineas/${lineaEnsalada.id}`, null, admin);
    await api2('POST', `/pedidos/${d.id}/anular`, { motivo: 'informe' }, admin);

    // Todo a noviembre de 2026 salvo el ticket C (octubre).
    for (const id of [a.id, b.id, rectId, d.id])
      srv2.db.run("UPDATE pedidos SET cerrado_en = '2026-11-15 14:00:00' WHERE id = ?", id);
    srv2.db.run("UPDATE pedidos SET cerrado_en = '2026-10-31 14:00:00' WHERE id = ?", c.id);
    srv2.db.run("UPDATE auditoria SET creado_en = '2026-11-15 13:00:00' WHERE accion = 'anular_linea'");

    // Solo encargado/admin; fechas validadas.
    assert.equal((await api2('GET', '/informes/periodo?desde=2026-11-01&hasta=2026-11-30', null, camarero)).estado, 403);
    assert.equal((await api2('GET', '/informes/periodo?desde=2026-11-31&hasta=2026-11-30', null, admin)).estado, 400);
    assert.equal((await api2('GET', '/informes/periodo?desde=2026-12-01&hasta=2026-11-30', null, admin)).estado, 400);

    const inf = (await api2('GET', '/informes/periodo?desde=2026-11-01&hasta=2026-11-30', null, admin)).datos;
    assert.equal(inf.tickets, 2);
    assert.equal(inf.comensales, 2);
    assert.equal(inf.ventas_brutas, 2833);
    assert.equal(inf.descuentos, 198);
    assert.deepEqual(inf.rectificativos, { n: 1, total: -850 });
    assert.equal(inf.ventas_netas, 1785);
    assert.equal(inf.ventas_brutas - inf.descuentos + inf.rectificativos.total, inf.ventas_netas);
    assert.equal(inf.ticket_medio, 1318);
    assert.deepEqual(inf.mixtos, { n: 1, total: 1785 });
    assert.equal(inf.por_metodo.reduce((s, m) => s + m.total, 0), inf.ventas_netas);
    assert.equal(inf.por_metodo.find((m) => m.tipo === 'tarjeta').total, 1000);
    assert.equal(inf.por_metodo.find((m) => m.tipo === 'efectivo').total, 785);
    // Descuento repartido por resto mayor: menú 1305, suplemento 180, plato 300.
    assert.deepEqual(inf.por_impuesto, [
      { pct: 10, base: 1459, cuota: 146, total: 1605 },
      { pct: 21, base: 149, cuota: 31, total: 180 },
    ]);
    assert.equal(inf.por_familia.reduce((s, f) => s + f.total, 0), inf.ventas_netas);
    assert.deepEqual(inf.por_familia.find((f) => f.nombre === 'Menús'),
      { nombre: 'Menús', unidades: 1, total: 1305 });
    assert.equal(inf.por_familia.find((f) => f.nombre === 'Principales').total, 480);
    assert.equal(inf.por_producto.reduce((s, p) => s + p.total, 0), inf.ventas_netas);
    assert.deepEqual(inf.por_producto.find((p) => p.nombre === 'Menú informe'),
      { nombre: 'Menú informe', unidades: 1, total: 1305 });
    assert.deepEqual(inf.por_producto.find((p) => p.nombre === 'Plato informe IVA21'),
      { nombre: 'Plato informe IVA21', unidades: 1, total: 180 });
    assert.deepEqual(inf.anulaciones, { cuentas: 1, importe_cuentas: 850, lineas: 1 });

    // CSV resumen y detalle: Excel español, detalle suma el resumen, auditado.
    const csv = async (ruta, token) => {
      const res = await fetch(base2 + ruta, { headers: { Authorization: `Bearer ${token}` } });
      return { estado: res.status, tipo: res.headers.get('content-type'),
        nombre: res.headers.get('content-disposition'), texto: await res.text() };
    };
    const resumen = await csv('/informes/periodo/resumen.csv?desde=2026-11-01&hasta=2026-11-30', admin);
    assert.equal(resumen.estado, 200);
    assert.match(resumen.tipo, /text\/csv/);
    assert.match(resumen.nombre, /tikeo-informe-2026-11-01-a-2026-11-30\.csv/);
    assert.ok(resumen.texto.startsWith('\uFEFF') || resumen.texto.startsWith('Informe'), 'CSV con BOM para Excel');
    assert.match(resumen.texto, /Ventas netas;17,85/);
    assert.match(resumen.texto, /10;14,59;1,46;16,05/);
    assert.match(resumen.texto, /Menús;1;13,05/);
    const detalle = await csv('/informes/periodo/tickets.csv?desde=2026-11-01&hasta=2026-11-30', admin);
    const filas = detalle.texto.trim().split('\r\n').slice(1);
    assert.equal(filas.length, 3, 'dos tickets y un rectificativo, sin el de octubre');
    const sumaDetalle = filas.reduce((s, f) => s + Math.round(Number(f.split(';')[9].replace(',', '.')) * 100), 0);
    assert.equal(sumaDetalle, inf.ventas_netas);
    assert.match(detalle.texto, /Rectificativo/);
    assert.equal((await csv('/informes/periodo/tickets.csv?desde=2026-11-01&hasta=2026-11-30', camarero)).estado, 403);
    const exportaciones = srv2.db.all(
      "SELECT detalle FROM auditoria WHERE accion = 'exportar_informe' ORDER BY id");
    assert.equal(exportaciones.length, 2);
    assert.deepEqual(JSON.parse(exportaciones[0].detalle),
      { desde: '2026-11-01', hasta: '2026-11-30', tipo: 'resumen' });
    assert.deepEqual(JSON.parse(exportaciones[1].detalle),
      { desde: '2026-11-01', hasta: '2026-11-30', tipo: 'tickets' });
  } finally {
    await srv2.cerrar();
  }
});

test('precio libre: cualquier artículo de la mesa, pendiente o enviado', async () => {
  const calamares = await productoDemo('Calamares');
  const p = (await api('POST', '/pedidos', { nombre: 'Precio libre' }, tokenCamarero)).datos;
  let r = await api('POST', `/pedidos/${p.id}/lineas`,
    { lineas: [{ producto_id: calamares.id, cantidad: 2 }] }, tokenCamarero);
  const linea = r.datos.lineas[0];
  assert.equal(r.datos.total, calamares.precio * 2);

  // Pendiente: el camarero puede, precio por unidad, total recalculado.
  r = await api('PATCH', `/pedidos/${p.id}/lineas/${linea.id}`, { precio: 900 }, tokenCamarero);
  assert.equal(r.estado, 200);
  assert.equal(r.datos.total, 1800);

  // Con descuento, el total sigue cuadrando tras cambiar el precio.
  r = await api('PATCH', `/pedidos/${p.id}`, { descuento_pct: 10 });
  assert.equal(r.datos.total, 1620);
  r = await api('PATCH', `/pedidos/${p.id}/lineas/${linea.id}`, { precio: 1000 }, tokenCamarero);
  assert.equal(r.datos.subtotal, 2000);
  assert.equal(r.datos.descuento, 200);
  assert.equal(r.datos.total, 1800);
  await api('PATCH', `/pedidos/${p.id}`, { descuento_pct: 0 });

  // Enviado a cocina: camarero no (403), encargado sí, auditado.
  await api('POST', `/pedidos/${p.id}/enviar`, {}, tokenCamarero);
  assert.equal((await api('PATCH', `/pedidos/${p.id}/lineas/${linea.id}`, { precio: 500 }, tokenCamarero)).estado, 403);
  r = await api('PATCH', `/pedidos/${p.id}/lineas/${linea.id}`, { precio: 750 });
  assert.equal(r.estado, 200);
  assert.equal(r.datos.total, 1500);
  const auditoria = srv.db.all(
    "SELECT detalle FROM auditoria WHERE accion = 'cambio_precio' AND entidad_id = ? ORDER BY id", linea.id);
  assert.equal(auditoria.length, 3);
  const ultimo = JSON.parse(auditoria[2].detalle);
  assert.equal(ultimo.antes, 1000);
  assert.equal(ultimo.despues, 750);
  assert.equal(ultimo.estado, 'enviado');

  // Cobrada la cuenta, ya no se toca el precio.
  if (!(await api('GET', '/caja')).datos) await api('POST', '/caja/abrir', { fondo_inicial: 10000 });
  const efectivo = (await api('GET', '/catalogo')).datos.metodos_pago.find((m) => m.tipo === 'efectivo');
  r = await api('POST', `/pedidos/${p.id}/cobrar`, { pagos: [{ metodo_pago_id: efectivo.id }] }, tokenCamarero);
  assert.equal(r.estado, 200);
  assert.equal((await api('PATCH', `/pedidos/${p.id}/lineas/${linea.id}`, { precio: 1 })).estado, 409);
});


test('precios por zona: recargo, precio propio, menú, mover e informe por zona', async () => {
  const srv2 = await crearServidor({ ficheroDb: ':memory:', puerto: 0, host: '127.0.0.1', log: () => {} });
  const base2 = `http://127.0.0.1:${srv2.puerto}/api`;
  const api2 = async (metodo, ruta, cuerpo, token) => {
    const r = await fetch(base2 + ruta, {
      method: metodo,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: cuerpo ? JSON.stringify(cuerpo) : undefined,
    });
    return { estado: r.status, datos: await r.json().catch(() => ({})) };
  };
  try {
    const admin = (await api2('POST', '/auth/login', { pin: '1234' }, null)).datos.token;
    const camarero = (await api2('POST', '/auth/login', { pin: '1111' }, null)).datos.token;
    const sala = (await api2('GET', '/sala', null, admin)).datos;
    const salon = sala.zonas.find((z) => z.nombre === 'Salón');
    const terraza = sala.zonas.find((z) => z.nombre === 'Terraza');
    const barra = sala.zonas.find((z) => z.nombre === 'Barra');
    assert.ok(sala.zonas.every((z) => z.recargo_tipo === 'ninguno'));
    // Terraza +10 %, Barra +0,30 € por artículo.
    assert.equal((await api2('PUT', `/zonas/${terraza.id}`, { recargo_tipo: 'porcentaje', recargo_valor: 10 }, camarero)).estado, 403);
    await api2('PUT', `/zonas/${terraza.id}`, { recargo_tipo: 'porcentaje', recargo_valor: 10 }, admin);
    await api2('PUT', `/zonas/${barra.id}`, { recargo_tipo: 'importe', recargo_valor: 30 }, admin);
    assert.equal((await api2('PUT', `/zonas/${barra.id}`, { recargo_tipo: 'porcentaje', recargo_valor: 999 }, admin)).estado, 400);

    const cat = (await api2('GET', '/catalogo', null, admin)).datos;
    assert.equal(cat.zonas.find((z) => z.id === terraza.id).recargo_valor, 10);
    const cafe = cat.productos.find((p) => p.nombre === 'Café solo'); // 1,40 €
    const ensalada = cat.productos.find((p) => p.nombre === 'Ensalada mixta');
    const croquetas = cat.productos.find((p) => p.nombre === 'Croquetas caseras');
    // Precio propio del café en terraza manda sobre el +10 %.
    let r = await api2('PUT', `/productos/${cafe.id}`, { precios_zona: { [terraza.id]: 280 } }, admin);
    assert.equal(r.datos.precios_zona[terraza.id], 280);
    assert.equal(r.datos[`precio_zona_${terraza.id}`], 280);

    const mesaSalon = salon.mesas[0], mesaTerraza = terraza.mesas[0], mesaBarra = barra.mesas[0];
    const pedirCafe = async (mesa) => {
      const p = (await api2('POST', '/pedidos', { mesa_id: mesa.id }, camarero)).datos;
      const rr = await api2('POST', `/pedidos/${p.id}/lineas`, { lineas: [{ producto_id: cafe.id }] }, camarero);
      return rr.datos;
    };
    assert.equal((await pedirCafe(mesaSalon)).total, 140);
    assert.equal((await pedirCafe(mesaTerraza)).total, 280);
    assert.equal((await pedirCafe(mesaBarra)).total, 170);
    // Venta directa: precio normal.
    const directa = (await api2('POST', '/pedidos', { nombre: 'Directa zona' }, camarero)).datos;
    r = await api2('POST', `/pedidos/${directa.id}/lineas`, { lineas: [{ producto_id: cafe.id }] }, camarero);
    assert.equal(r.datos.total, 140);
    assert.equal(r.datos.zona_id, null);

    // Menú en terraza: +10 % sobre precio cerrado; suplemento intacto.
    const menu = (await api2('POST', '/menus', {
      nombre: 'Menú zona', precio: 1000, impuesto_pct: 10, dias: '1,2,3,4,5,6,7',
      hora_desde: null, hora_hasta: null,
      grupos: [{ nombre: 'Primero', tiempo: 1, obligatorio: true,
        productos: [{ producto_id: ensalada.id }, { producto_id: croquetas.id, suplemento: 100 }] }],
    }, admin)).datos;
    const grupoId = menu.grupos[0].id;
    const pMenu = (await api2('POST', '/pedidos', { mesa_id: terraza.mesas[1].id }, camarero)).datos;
    r = await api2('POST', `/pedidos/${pMenu.id}/menus`, {
      menu_id: menu.id, elecciones: [{ grupo_id: grupoId, producto_id: croquetas.id }],
    }, camarero);
    assert.equal(r.datos.total, 1100 + 100);
    // Precio propio del menú en terraza manda sobre el recargo.
    await api2('PUT', `/menus/${menu.id}`, { precios_zona: { [terraza.id]: 1500 } }, admin);
    const pMenu2 = (await api2('POST', '/pedidos', { mesa_id: terraza.mesas[2].id }, camarero)).datos;
    r = await api2('POST', `/pedidos/${pMenu2.id}/menus`, {
      menu_id: menu.id, elecciones: [{ grupo_id: grupoId, producto_id: ensalada.id }],
    }, camarero);
    assert.equal(r.datos.total, 1500);
    // La cuenta anterior no se mueve (snapshot).
    assert.equal((await api2('GET', `/pedidos/${pMenu.id}`, null, admin)).datos.total, 1200);

    // Mover de salón a terraza: enviada no recalcula, sin enviar sí,
    // precio libre manda. Previsualización enseña el total antes.
    const origen = (await api2('POST', '/pedidos', { mesa_id: salon.mesas[1].id }, camarero)).datos;
    r = await api2('POST', `/pedidos/${origen.id}/lineas`, { lineas: [{ producto_id: croquetas.id }] }, camarero);
    const enviada = r.datos.lineas[0];
    await api2('POST', `/pedidos/${origen.id}/enviar`, {}, camarero);
    r = await api2('POST', `/pedidos/${origen.id}/lineas`, {
      lineas: [{ producto_id: croquetas.id }, { producto_id: cafe.id }, { nombre: 'Varios', precio: 500 }],
    }, camarero);
    assert.equal(r.datos.total, 850 + 850 + 140 + 500);
    const previa = (await api2('POST', `/pedidos/${origen.id}/mover/previsualizar`,
      { mesa_id: terraza.mesas[3].id }, camarero)).datos;
    // Croquetas sin enviar 850 -> 935 (+10 %); café precio propio 280; varios manual intacto.
    assert.equal(previa.total_antes, 2340);
    assert.equal(previa.total_despues, 850 + 935 + 280 + 500);
    assert.equal(previa.cambios.length, 2);
    assert.equal((await api2('GET', `/pedidos/${origen.id}`, null, admin)).datos.total, 2340, 'previsualizar no mueve nada');
    r = await api2('POST', `/pedidos/${origen.id}/mover`, { mesa_id: terraza.mesas[3].id }, camarero);
    assert.equal(r.datos.total, previa.total_despues);
    assert.equal(r.datos.zona_nombre, 'Terraza');
    assert.equal(r.datos.lineas.find((l) => l.id === enviada.id).precio_unitario, 850);
    // Precio libre puesto a mano sobre línea sin enviar: no recalcula al volver.
    const lineaCafe = r.datos.lineas.find((l) => l.producto_id === cafe.id);
    await api2('PATCH', `/pedidos/${origen.id}/lineas/${lineaCafe.id}`, { precio: 999 }, camarero);
    const previa2 = (await api2('POST', `/pedidos/${origen.id}/mover/previsualizar`,
      { mesa_id: salon.mesas[1].id }, camarero)).datos;
    assert.ok(!previa2.cambios.some((c) => c.linea_id === lineaCafe.id));
    assert.ok(previa2.cambios.some((c) => c.despues === 850), 'croquetas sin enviar vuelven a precio salón');

    // Informe por zona cuadra con ventas netas.
    await api2('POST', '/caja/abrir', { fondo_inicial: 0 }, admin);
    const efectivo = cat.metodos_pago.find((m) => m.tipo === 'efectivo');
    for (const mesa of [mesaSalon, mesaTerraza, mesaBarra]) {
      const p = (await api2('GET', '/sala', null, admin)).datos.zonas
        .flatMap((z) => z.mesas).find((m) => m.id === mesa.id);
      await api2('POST', `/pedidos/${p.pedido_id}/cobrar`, { pagos: [{ metodo_pago_id: efectivo.id }] }, camarero);
    }
    await api2('POST', `/pedidos/${directa.id}/cobrar`, { pagos: [{ metodo_pago_id: efectivo.id }] }, camarero);
    const hoy = new Date(); const iso = (f) => f.toISOString().slice(0, 10);
    const inf = (await api2('GET', `/informes/periodo?desde=${iso(hoy)}&hasta=${iso(hoy)}`, null, admin)).datos;
    assert.equal(inf.por_zona.reduce((s, z) => s + z.total, 0), inf.ventas_netas);
    assert.deepEqual(inf.por_zona.find((z) => z.nombre === 'Terraza'), { nombre: 'Terraza', tickets: 1, total: 280 });
    assert.deepEqual(inf.por_zona.find((z) => z.nombre === 'Venta directa'), { nombre: 'Venta directa', tickets: 1, total: 140 });
  } finally {
    await srv2.cerrar();
  }
});

test('reparación v8: base que probó la 0.3b descartada arranca y sirve catálogo', async () => {
  const fs2 = require('node:fs'); const os2 = require('node:os'); const path2 = require('node:path');
  const { DatabaseSync } = require('node:sqlite');
  const { MIGRACIONES } = require('../server/db/schema');
  const { abrirBaseDatos } = require('../server/db');
  const dir = fs2.mkdtempSync(path2.join(os2.tmpdir(), 'tikeo-v8-'));
  const fichero = path2.join(dir, 'tikeo.db');
  try {
    // Base de Agustín: migraciones 1-7 y una v8 distinta (alérgenos
    // descartada) ya marcada, sin tablas de precios por zona.
    const vieja = new DatabaseSync(fichero);
    vieja.exec('CREATE TABLE migraciones (version INTEGER PRIMARY KEY, nombre TEXT, aplicada_en TEXT)');
    for (const m of MIGRACIONES.filter((x) => x.version <= 7)) {
      vieja.exec(m.sql);
      vieja.prepare('INSERT INTO migraciones (version, nombre) VALUES (?, ?)').run(m.version, m.nombre);
    }
    vieja.exec('ALTER TABLE productos ADD COLUMN alergenos_json TEXT');
    vieja.prepare("INSERT INTO migraciones (version, nombre) VALUES (8, 'alergenos')").run();
    vieja.close();
    // Al abrir, la reparación crea lo que falta; segundo arranque, idempotente.
    for (let i = 0; i < 2; i++) {
      const db = abrirBaseDatos(fichero);
      assert.deepEqual(db.all('SELECT * FROM producto_precios_zona'), []);
      assert.deepEqual(db.all('SELECT * FROM menu_precios_zona'), []);
      assert.ok(db.all('PRAGMA table_info(zonas)').some((c) => c.name === 'recargo_tipo'));
      assert.ok(db.all('PRAGMA table_info(pedidos)').some((c) => c.name === 'zona_nombre'));
      assert.ok(db.all('PRAGMA table_info(lineas_pedido)').some((c) => c.name === 'precio_manual'));
      db.close();
    }
    // Y el servidor sirve /api/catalogo sin «no such table».
    const srv3 = await crearServidor({ ficheroDb: fichero, puerto: 0, host: '127.0.0.1', log: () => {} });
    try {
      const login = await fetch(`http://127.0.0.1:${srv3.puerto}/api/auth/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: '1234' }),
      });
      const { token } = await login.json();
      const cat = await fetch(`http://127.0.0.1:${srv3.puerto}/api/catalogo`,
        { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(cat.status, 200);
    } finally { await srv3.cerrar(); }
  } finally { fs2.rmSync(dir, { recursive: true, force: true }); }
});

test('zonas: cambiar una zona avisa a sala y catálogo; mover no baja de lo cobrado a cuenta', async () => {
  const { WebSocket } = require('ws');
  const srv4 = await crearServidor({ ficheroDb: ':memory:', puerto: 0, host: '127.0.0.1', log: () => {} });
  const base4 = `http://127.0.0.1:${srv4.puerto}/api`;
  const api4 = async (metodo, ruta, cuerpo, token) => {
    const r = await fetch(base4 + ruta, {
      method: metodo,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: cuerpo ? JSON.stringify(cuerpo) : undefined,
    });
    return { estado: r.status, datos: await r.json().catch(() => ({})) };
  };
  let ws;
  try {
    const admin = (await api4('POST', '/auth/login', { pin: '1234' }, null)).datos.token;
    const camarero = (await api4('POST', '/auth/login', { pin: '1111' }, null)).datos.token;
    const sala = (await api4('GET', '/sala', null, admin)).datos;
    const salon = sala.zonas.find((z) => z.nombre === 'Salón');
    const terraza = sala.zonas.find((z) => z.nombre === 'Terraza');

    // Renombrar una zona llega como 'sala' (plano) y 'catalogo' (precios).
    // Se espera a que lleguen AMBOS eventos con un límite, sin dormir un
    // tiempo fijo: bajo carga en CI el aviso puede tardar más de 200 ms y
    // el test fallaba de forma intermitente.
    ws = new WebSocket(`ws://127.0.0.1:${srv4.puerto}/ws?token=${admin}`);
    const tipos = new Set();
    const ambosEventos = new Promise((ok, mal) => {
      const limite = setTimeout(
        () => mal(new Error(`No llegaron sala+catalogo; llegaron: ${[...tipos].join(', ') || 'ninguno'}`)),
        5000
      );
      ws.on('message', (m) => {
        tipos.add(JSON.parse(m).tipo);
        if (tipos.has('sala') && tipos.has('catalogo')) { clearTimeout(limite); ok(); }
      });
    });
    await new Promise((ok) => ws.once('message', ok)); // 'hola'
    await api4('PUT', `/zonas/${terraza.id}`, { nombre: 'Terraza' }, admin);
    await ambosEventos;
    assert.ok(tipos.has('sala'), 'el plano de sala se entera del cambio de zona');
    assert.ok(tipos.has('catalogo'));

    // Salón -10 %: moverse allí con pago a cuenta que ya cubre el total.
    await api4('PUT', `/zonas/${salon.id}`, { recargo_tipo: 'porcentaje', recargo_valor: -10 }, admin);
    await api4('POST', '/caja/abrir', { fondo_inicial: 0 }, admin);
    const cat = (await api4('GET', '/catalogo', null, admin)).datos;
    const croquetas = cat.productos.find((p) => p.nombre === 'Croquetas caseras'); // 8,50
    const tarjeta = cat.metodos_pago.find((m) => m.tipo === 'tarjeta');
    const p = (await api4('POST', '/pedidos', { mesa_id: terraza.mesas[0].id }, camarero)).datos;
    await api4('POST', `/pedidos/${p.id}/lineas`, { lineas: [{ producto_id: croquetas.id, cantidad: 2 }] }, camarero);
    let r = await api4('POST', `/pedidos/${p.id}/cobrar`, { pagos: [{ metodo_pago_id: tarjeta.id, importe: 1600 }] }, camarero);
    assert.equal(r.datos.cerrado, false);
    r = await api4('POST', `/pedidos/${p.id}/mover/previsualizar`, { mesa_id: salon.mesas[0].id }, camarero);
    assert.equal(r.estado, 409, 'la previsualización ya avisa');
    assert.match(r.datos.error?.mensaje || r.datos.mensaje || JSON.stringify(r.datos), /ya cobrados a cuenta/);
    r = await api4('POST', `/pedidos/${p.id}/mover`, { mesa_id: salon.mesas[0].id }, camarero);
    assert.equal(r.estado, 409);
    const sigue = (await api4('GET', `/pedidos/${p.id}`, null, admin)).datos;
    assert.equal(sigue.total, 1700);
    assert.equal(sigue.zona_nombre, 'Terraza', 'no se movió nada');
  } finally {
    ws?.terminate();
    await srv4.cerrar();
  }
});

// Servidor propio en memoria para los tests de barra (no comparten estado
// con el servidor principal ni entre sí).
async function servidorPropio() {
  const s = await crearServidor({ ficheroDb: ':memory:', puerto: 0, host: '127.0.0.1', log: () => {} });
  const baseS = `http://127.0.0.1:${s.puerto}/api`;
  const apiS = async (metodo, ruta, cuerpo, token) => {
    const r = await fetch(baseS + ruta, {
      method: metodo,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: cuerpo ? JSON.stringify(cuerpo) : undefined,
    });
    return { estado: r.status, datos: await r.json().catch(() => ({})) };
  };
  const admin = (await apiS('POST', '/auth/login', { pin: '1234' }, null)).datos.token;
  const camarero = (await apiS('POST', '/auth/login', { pin: '1111' }, null)).datos.token;
  return { srv: s, api: apiS, admin, camarero };
}

test('cuentas de barra: número, color, apodo, precio zona Barra y sala', async () => {
  const { srv: srvB, api: apiB, admin, camarero } = await servidorPropio();
  try {
    const sala0 = (await apiB('GET', '/sala', null, admin)).datos;
    const salon = sala0.zonas.find((z) => z.nombre === 'Salón');
    const zonaBarra = sala0.zonas.find((z) => z.nombre === 'Barra');
    assert.deepEqual(sala0.barra, { grupos: 0, total: 0 });
    // Zona Barra +10 %; el café lleva precio propio en Barra (2,00 €).
    await apiB('PUT', `/zonas/${zonaBarra.id}`, { recargo_tipo: 'porcentaje', recargo_valor: 10 }, admin);
    const cat = (await apiB('GET', '/catalogo', null, admin)).datos;
    const cana = cat.productos.find((p) => p.nombre === 'Cerveza caña'); // 2,20
    const cafe = cat.productos.find((p) => p.nombre === 'Café solo'); // 1,40
    await apiB('PUT', `/productos/${cafe.id}`, { precios_zona: { [zonaBarra.id]: 200 } }, admin);

    // +Nueva cuenta sin teclear: número y color derivados, sin apodo.
    let r = await apiB('POST', '/barra/grupos', {}, camarero);
    assert.equal(r.estado, 201);
    const g1 = r.datos;
    assert.equal(g1.barra_numero, 1);
    assert.equal(g1.nombre, 'Barra 1');
    assert.equal(g1.apodo, '');
    assert.equal(g1.color, '#e5484d');
    assert.equal(g1.zona_nombre, 'Barra');
    const g2 = (await apiB('POST', '/barra/grupos', { apodo: 'Manolo' }, camarero)).datos;
    assert.equal(g2.barra_numero, 2);
    assert.equal(g2.color, '#3b82f6');
    assert.equal(g2.nombre, 'Barra 2 · Manolo');
    const g3 = (await apiB('POST', '/barra/grupos', {}, camarero)).datos;
    assert.equal(g3.barra_numero, 3);

    // Precios de la zona Barra: caña con recargo (242), café precio propio (200).
    r = await apiB('POST', `/pedidos/${g1.id}/lineas`,
      { lineas: [{ producto_id: cana.id }, { producto_id: cafe.id, cantidad: 2 }] }, camarero);
    assert.equal(r.datos.total, 242 + 400);
    assert.equal(r.datos.zona_id, zonaBarra.id);

    // Apodo opcional: poner, renombrar con el nombre completo y quitar.
    r = await apiB('PATCH', `/pedidos/${g2.id}`, { apodo: 'Los de la gorra' }, camarero);
    assert.equal(r.datos.nombre, 'Barra 2 · Los de la gorra');
    assert.equal(r.datos.apodo, 'Los de la gorra');
    r = await apiB('PATCH', `/pedidos/${g2.id}`, { nombre: 'Barra 2 · Carmen' }, camarero);
    assert.equal(r.datos.apodo, 'Carmen', 'renombrar desde la cuenta completa no duplica el prefijo');
    r = await apiB('PATCH', `/pedidos/${g2.id}`, { apodo: '' }, camarero);
    assert.equal(r.datos.nombre, 'Barra 2');
    assert.equal(r.datos.apodo, '');

    // GET /barra por antigüedad, con consumiciones y siguiente número.
    const lista = (await apiB('GET', '/barra', null, camarero)).datos;
    assert.deepEqual(lista.grupos.map((g) => g.numero), [1, 2, 3]);
    assert.equal(lista.grupos[0].consumiciones, 3);
    assert.equal(lista.grupos[0].total, 642);
    assert.equal(lista.total_abierto, 642);
    assert.equal(lista.siguiente_numero, 4);
    assert.equal(lista.zona.id, zonaBarra.id);

    // Sala: los grupos no salen en sin_mesa, pero cuentan en el abierto.
    const directa = (await apiB('POST', '/pedidos', { nombre: 'Para llevar' }, camarero)).datos;
    const sala = (await apiB('GET', '/sala', null, admin)).datos;
    assert.deepEqual(sala.sin_mesa.map((p) => p.pedido_id), [directa.id]);
    assert.deepEqual(sala.barra, { grupos: 3, total: 642 });

    // Cobrar exacto: el grupo desaparece y su número se reutiliza.
    await apiB('POST', '/caja/abrir', { fondo_inicial: 0 }, admin);
    const efectivo = cat.metodos_pago.find((m) => m.tipo === 'efectivo');
    const tarjeta = cat.metodos_pago.find((m) => m.tipo === 'tarjeta');
    r = await apiB('POST', `/pedidos/${g1.id}/cobrar`,
      { pagos: [{ metodo_pago_id: efectivo.id, importe: 642, entregado: 642 }] }, camarero);
    assert.equal(r.datos.cerrado, true);
    assert.equal(r.datos.pedido.barra_numero, 1, 'el ticket conserva su número de barra');
    assert.deepEqual((await apiB('GET', '/barra', null, admin)).datos.grupos.map((g) => g.numero), [2, 3]);
    const gNuevo = (await apiB('POST', '/barra/grupos', {}, camarero)).datos;
    assert.equal(gNuevo.barra_numero, 1, 'número libre más bajo reutilizable');
    assert.equal(gNuevo.color, '#e5484d', 'mismo número, mismo color');

    // Informe por zona: la venta del grupo cuenta como Barra.
    const hoy = new Date(); const iso = (f) => f.toISOString().slice(0, 10);
    const inf = (await apiB('GET', `/informes/periodo?desde=${iso(hoy)}&hasta=${iso(hoy)}`, null, admin)).datos;
    assert.deepEqual(inf.por_zona.find((z) => z.nombre === 'Barra'), { nombre: 'Barra', tickets: 1, total: 642 });

    // Partir al cobrar: se cobra 1 de 3 cañas y el grupo sigue abierto.
    await apiB('POST', `/pedidos/${g3.id}/lineas`, { lineas: [{ producto_id: cana.id, cantidad: 3 }] }, camarero);
    const lineaG3 = (await apiB('GET', `/pedidos/${g3.id}`, null, admin)).datos.lineas[0];
    r = await apiB('POST', `/pedidos/${g3.id}/cobrar`,
      { lineas: [{ id: lineaG3.id, cantidad: 1 }], pagos: [{ metodo_pago_id: tarjeta.id }] }, camarero);
    assert.equal(r.datos.cerrado, true);
    assert.equal(r.datos.pedido.total, 242);
    const quedaG3 = (await apiB('GET', `/pedidos/${g3.id}`, null, admin)).datos;
    assert.equal(quedaG3.estado, 'abierto');
    assert.equal(quedaG3.barra_numero, 3);
    assert.equal(quedaG3.total, 484);

    // Pasar a mesa: la previsualización recalcula lo sin enviar a la zona
    // destino (café 200 en Barra -> 140 en Salón) antes de confirmar.
    await apiB('POST', `/pedidos/${g2.id}/lineas`, { lineas: [{ producto_id: cafe.id }] }, camarero);
    const mesaSalon = salon.mesas[0];
    const previa = (await apiB('POST', `/pedidos/${g2.id}/mover/previsualizar`,
      { mesa_id: mesaSalon.id }, camarero)).datos;
    assert.equal(previa.total_antes, 200);
    assert.equal(previa.total_despues, 140);
    assert.equal(previa.cambios.length, 1);
    r = await apiB('POST', `/pedidos/${g2.id}/mover`, { mesa_id: mesaSalon.id }, camarero);
    assert.equal(r.datos.id, g2.id);
    assert.equal(r.datos.mesa_id, mesaSalon.id);
    assert.equal(r.datos.barra_numero, null, 'al pasar a mesa deja de ser grupo y libera el número');
    assert.equal(r.datos.total, 140);
    assert.equal(r.datos.zona_nombre, 'Salón');
    assert.deepEqual((await apiB('GET', '/barra', null, admin)).datos.grupos.map((g) => g.numero), [3, 1],
      'quedan el 3 y el 1 reutilizado, por antigüedad');
    const gOtro = (await apiB('POST', '/barra/grupos', {}, camarero)).datos;
    assert.equal(gOtro.barra_numero, 2, 'el 2 liberado al pasar a mesa es el siguiente');

    // Juntar con una mesa ocupada: las líneas viajan y el grupo desaparece.
    await apiB('POST', `/pedidos/${gOtro.id}/lineas`, { lineas: [{ producto_id: cafe.id }] }, camarero);
    r = await apiB('POST', `/pedidos/${gOtro.id}/mover`, { mesa_id: mesaSalon.id }, camarero);
    assert.equal(r.datos.id, g2.id, 'se junta en la cuenta de la mesa');
    assert.equal(r.datos.total, 140 + 140, 'el café sin enviar se recalcula a Salón al juntar');
    assert.equal((await apiB('GET', `/pedidos/${gOtro.id}`, null, admin)).estado, 404);
  } finally {
    await srvB.cerrar();
  }
});

test('barra: favoritos dinámicos por más vendidos recientes con recencia', async () => {
  const { srv: srvF, api: apiF, admin, camarero } = await servidorPropio();
  try {
    const cat = (await apiF('GET', '/catalogo', null, admin)).datos;
    const prod = (nombre) => cat.productos.find((p) => p.nombre === nombre);
    const fecha = (horasAtras) => {
      const d = new Date(Date.now() - horasAtras * 3600 * 1000);
      const p2 = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
    };
    // Sembrar ventas y envejecer las líneas: café 20 hace 10 días,
    // agua 5 hace 2 días, tercio 4 hace 12 h, caña 3 ahora, entrecot 50
    // ahora (modificador obligatorio: nunca favorito de un toque).
    const venta = async (producto, cantidad, horasAtras) => {
      const p = (await apiF('POST', '/pedidos', { nombre: 'Venta siembra' }, camarero)).datos;
      const mods = producto.nombre === 'Entrecot'
        ? [cat.modificadores.find((m) => m.nombre === 'Al punto').id] : [];
      await apiF('POST', `/pedidos/${p.id}/lineas`,
        { lineas: [{ producto_id: producto.id, cantidad, modificadores: mods }] }, camarero);
      srvF.db.run('UPDATE lineas_pedido SET creado_en = ? WHERE pedido_id = ?', fecha(horasAtras), p.id);
    };
    await venta(prod('Café solo'), 20, 240);
    await venta(prod('Agua 50cl'), 5, 48);
    await venta(prod('Cerveza tercio'), 4, 12);
    await venta(prod('Cerveza caña'), 3, 0);
    await venta(prod('Entrecot'), 50, 0);

    let fav = (await apiF('GET', '/barra/favoritos?limite=9', null, camarero)).datos;
    // Peso con vida media 48 h: tercio 4·0,84≈3,36 > caña 3 > agua 5·0,5=2,5
    // > café 20·0,5^5≈0,63. La recencia manda sobre el volumen antiguo.
    assert.deepEqual(fav.slice(0, 4).map((f) => f.nombre),
      ['Cerveza tercio', 'Cerveza caña', 'Agua 50cl', 'Café solo']);
    assert.ok(fav.slice(0, 4).every((f) => f.origen === 'ventas'));
    assert.ok(!fav.some((f) => f.nombre === 'Entrecot'), 'con modificador obligatorio no es favorito');
    // El resto se rellena con la carta en su orden (bebidas primero).
    assert.equal(fav[4].origen, 'carta');
    assert.equal(fav[4].nombre, 'Coca-Cola');
    assert.equal(fav.length, 9);
    assert.equal((await apiF('GET', '/barra/favoritos?limite=3', null, camarero)).datos.length, 3);

    // Precio del favorito = precio de la zona Barra si existe.
    const zonaBarra = (await apiF('GET', '/sala', null, admin)).datos.zonas.find((z) => z.nombre === 'Barra');
    await apiF('PUT', `/zonas/${zonaBarra.id}`, { recargo_tipo: 'importe', recargo_valor: 30 }, admin);
    fav = (await apiF('GET', '/barra/favoritos?limite=9', null, camarero)).datos;
    const canaFav = fav.find((f) => f.nombre === 'Cerveza caña');
    assert.equal(canaFav.precio_normal, 220);
    assert.equal(canaFav.precio, 250);

    // Agotado (86): sale de favoritos aunque sea el más vendido.
    await apiF('PUT', `/productos/${prod('Cerveza tercio').id}`, { disponible: 0 }, admin);
    fav = (await apiF('GET', '/barra/favoritos?limite=9', null, camarero)).datos;
    assert.ok(!fav.some((f) => f.nombre === 'Cerveza tercio'));
    assert.equal(fav[0].nombre, 'Cerveza caña');
  } finally {
    await srvF.cerrar();
  }
});

test('mover: la previsualización de un traspaso parcial con pagos avisa 409 como mover', async () => {
  const { srv: srvP, api: apiP, admin, camarero } = await servidorPropio();
  try {
    const cat = (await apiP('GET', '/catalogo', null, admin)).datos;
    const cafe = cat.productos.find((p) => p.nombre === 'Café solo');
    const tarjeta = cat.metodos_pago.find((m) => m.tipo === 'tarjeta');
    const mesas = (await apiP('GET', '/sala', null, admin)).datos.zonas[0].mesas;
    const p = (await apiP('POST', '/pedidos', { mesa_id: mesas[0].id }, camarero)).datos;
    await apiP('POST', `/pedidos/${p.id}/lineas`, { lineas: [{ producto_id: cafe.id, cantidad: 2 }] }, camarero);
    await apiP('POST', '/caja/abrir', { fondo_inicial: 0 }, admin);
    const pago = await apiP('POST', `/pedidos/${p.id}/cobrar`,
      { pagos: [{ metodo_pago_id: tarjeta.id, importe: 100 }] }, camarero);
    assert.equal(pago.datos.cerrado, false);
    const linea = (await apiP('GET', `/pedidos/${p.id}`, null, admin)).datos.lineas[0];

    const previa = await apiP('POST', `/pedidos/${p.id}/mover/previsualizar`,
      { mesa_id: mesas[1].id, lineas: [linea.id] }, camarero);
    assert.equal(previa.estado, 409, 'la previsualización ya avisa, antes de confirmar');
    assert.equal(previa.datos.error, 'No se pueden traspasar líneas de una cuenta con pagos a cuenta');
    const mover = await apiP('POST', `/pedidos/${p.id}/mover`,
      { mesa_id: mesas[1].id, lineas: [linea.id] }, camarero);
    assert.equal(mover.estado, 409);
    assert.equal(mover.datos.error, previa.datos.error, 'mismo mensaje en previsualizar y en mover');
    // Mover la cuenta entera sí vale: los pagos a cuenta viajan con ella.
    const previaEntera = await apiP('POST', `/pedidos/${p.id}/mover/previsualizar`,
      { mesa_id: mesas[1].id }, camarero);
    assert.equal(previaEntera.estado, 200);
  } finally {
    await srvP.cerrar();
  }
});

test('migración v9 barra sobre base existente con la v8 quemada', async () => {
  const fs2 = require('node:fs'); const os2 = require('node:os'); const path2 = require('node:path');
  const { DatabaseSync } = require('node:sqlite');
  const { MIGRACIONES } = require('../server/db/schema');
  const { abrirBaseDatos } = require('../server/db');
  for (const v8Quemada of [true, false]) {
    const dir = fs2.mkdtempSync(path2.join(os2.tmpdir(), 'tikeo-v9-'));
    const fichero = path2.join(dir, 'tikeo.db');
    try {
      // Base existente: migraciones 1-7 y la v8 quemada por la 0.3b de
      // alérgenos descartada (o la v8 real de precios por zona), con una
      // cuenta abierta de mesa que debe sobrevivir intacta.
      const vieja = new DatabaseSync(fichero);
      vieja.exec('CREATE TABLE migraciones (version INTEGER PRIMARY KEY, nombre TEXT, aplicada_en TEXT)');
      for (const m of MIGRACIONES.filter((x) => x.version <= 7)) {
        vieja.exec(m.sql);
        vieja.prepare('INSERT INTO migraciones (version, nombre) VALUES (?, ?)').run(m.version, m.nombre);
      }
      if (v8Quemada) {
        vieja.exec('ALTER TABLE productos ADD COLUMN alergenos_json TEXT');
        vieja.prepare("INSERT INTO migraciones (version, nombre) VALUES (8, 'alergenos')").run();
      } else {
        vieja.exec(MIGRACIONES.find((x) => x.version === 8).sql);
        vieja.prepare("INSERT INTO migraciones (version, nombre) VALUES (8, 'precios por zona')").run();
      }
      vieja.exec("INSERT INTO usuarios (id, nombre, pin_hash, rol) VALUES (1, 'Admin', 'x:y', 'admin')");
      vieja.exec("INSERT INTO zonas (id, nombre, orden) VALUES (1, 'Salón', 1), (2, 'Barra', 2)");
      vieja.exec("INSERT INTO mesas (id, zona_id, nombre) VALUES (1, 1, '1')");
      vieja.exec("INSERT INTO pedidos (id, mesa_id, estado, total) VALUES (1, 1, 'abierto', 1400)");
      vieja.close();

      for (let i = 0; i < 2; i++) {
        const db = abrirBaseDatos(fichero);
        assert.ok(db.all('PRAGMA table_info(pedidos)').some((c) => c.name === 'barra_numero'),
          `v9 aplicada (v8 quemada: ${v8Quemada}, arranque ${i + 1})`);
        assert.ok(db.get("SELECT 1 AS x FROM sqlite_master WHERE type='index' AND name='idx_pedido_abierto_barra'"));
        assert.equal(db.get('SELECT nombre FROM migraciones WHERE version = 9').nombre, 'barra por grupos');
        assert.deepEqual(db.all('SELECT * FROM producto_precios_zona'), [], 'la reparación v8 sigue funcionando');
        const intacta = db.get('SELECT mesa_id, total, barra_numero FROM pedidos WHERE id = 1');
        assert.equal(intacta.mesa_id, 1);
        assert.equal(intacta.total, 1400);
        assert.equal(intacta.barra_numero, null);
        db.close();
      }
    } finally { fs2.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('barra: las raciones salen solas a cocina al tocarlas y las bebidas no', async () => {
  const { srv: srvC, api: apiC, admin, camarero } = await servidorPropio();
  try {
    const cat = (await apiC('GET', '/catalogo', null, admin)).datos;
    const prod = (n) => cat.productos.find((p) => p.nombre === n);
    const cana = prod('Cerveza caña'), croquetas = prod('Croquetas caseras'), calamares = prod('Calamares');
    assert.equal(cana.a_cocina, 0, 'la caña va a la estación Barra');
    assert.equal(croquetas.a_cocina, 1, 'las croquetas van a la estación Cocina');
    const fav = (await apiC('GET', '/barra/favoritos?limite=24', null, camarero)).datos;
    assert.equal(fav.find((f) => f.nombre === 'Croquetas caseras').a_cocina, 1);
    assert.equal(fav.find((f) => f.nombre === 'Cerveza caña').a_cocina, 0);

    const g = (await apiC('POST', '/barra/grupos', { apodo: 'Los de la gorra' }, camarero)).datos;

    // Bebida: queda pendiente en la cuenta, sin comanda ni KDS.
    let r = await apiC('POST', `/barra/grupos/${g.id}/lineas`,
      { lineas: [{ producto_id: cana.id }] }, camarero);
    assert.equal(r.estado, 200);
    assert.equal(r.datos.auto_envio_cocina.enviadas, 0);
    assert.equal(r.datos.lineas.find((l) => l.producto_id === cana.id).estado, 'pendiente');
    let kds = (await apiC('GET', '/cocina', null, camarero)).datos;
    assert.ok(!kds.comandas.some((t) => t.pedido_id === g.id), 'sin raciones no hay tarjeta en cocina');

    // Ración: sale sola a cocina en el toque, con comanda del grupo.
    r = await apiC('POST', `/barra/grupos/${g.id}/lineas`,
      { lineas: [{ producto_id: croquetas.id }] }, camarero);
    assert.equal(r.datos.auto_envio_cocina.enviadas, 1);
    assert.equal(r.datos.auto_envio_cocina.comandas.length, 1);
    assert.equal(r.datos.auto_envio_cocina.comandas[0].impresora, 'Cocina');
    assert.match(r.datos.auto_envio_cocina.comandas[0].texto, /BARRA 1 · LOS DE LA GORRA/);
    assert.match(r.datos.auto_envio_cocina.comandas[0].texto, /Croquetas caseras/);
    const lineaCroq = r.datos.lineas.find((l) => l.producto_id === croquetas.id);
    assert.equal(lineaCroq.estado, 'enviado');
    assert.ok(lineaCroq.enviado_en);
    assert.equal(lineaCroq.estacion_cocina, 1);
    assert.equal(r.datos.lineas.find((l) => l.producto_id === cana.id).estado, 'pendiente',
      'la bebida no se arrastra con la ración');

    // KDS: una tarjeta del grupo, solo con la ración.
    kds = (await apiC('GET', '/cocina', null, camarero)).datos;
    const tarjeta = kds.comandas.find((t) => t.pedido_id === g.id);
    assert.ok(tarjeta, 'tarjeta del grupo en cocina');
    assert.equal(tarjeta.barra_numero, 1);
    assert.equal(tarjeta.nombre, 'Barra 1 · Los de la gorra');
    assert.deepEqual(tarjeta.lineas.map((l) => l.nombre), ['Croquetas caseras']);
    assert.equal(tarjeta.pendientes_envio, 1, 'la caña cuenta como pendiente, no como plato');

    // Segundo toque: otra línea enviada; el KDS las agrupa «2×».
    r = await apiC('POST', `/barra/grupos/${g.id}/lineas`,
      { lineas: [{ producto_id: croquetas.id }] }, camarero);
    assert.equal(r.datos.auto_envio_cocina.enviadas, 1);
    kds = (await apiC('GET', '/cocina', null, camarero)).datos;
    const gruposKds = kds.comandas.find((t) => t.pedido_id === g.id).secciones[0].grupos;
    assert.equal(gruposKds.length, 1);
    assert.equal(gruposKds[0].cantidad, 2);

    // Una ración pendiente de antes (cuenta completa) no se arrastra al
    // tocar otra cosa; solo sale la del toque.
    await apiC('POST', `/pedidos/${g.id}/lineas`, { lineas: [{ producto_id: calamares.id }] }, camarero);
    r = await apiC('POST', `/barra/grupos/${g.id}/lineas`,
      { lineas: [{ producto_id: cana.id }] }, camarero);
    assert.equal(r.datos.auto_envio_cocina.enviadas, 0);
    assert.equal(r.datos.lineas.find((l) => l.producto_id === calamares.id).estado, 'pendiente');
    r = await apiC('POST', `/barra/grupos/${g.id}/lineas`,
      { lineas: [{ producto_id: calamares.id }] }, camarero);
    assert.equal(r.datos.auto_envio_cocina.enviadas, 1);
    const calas = r.datos.lineas.filter((l) => l.producto_id === calamares.id);
    assert.deepEqual(calas.map((l) => l.estado).sort(), ['enviado', 'pendiente'],
      'sale solo la ración tocada, la pendiente sigue esperando');

    // La ruta de barra no vale para una mesa.
    const mesa = (await apiC('GET', '/sala', null, admin)).datos.zonas[0].mesas[0];
    const pm = (await apiC('POST', '/pedidos', { mesa_id: mesa.id }, camarero)).datos;
    r = await apiC('POST', `/barra/grupos/${pm.id}/lineas`,
      { lineas: [{ producto_id: croquetas.id }] }, camarero);
    assert.equal(r.estado, 409);
    assert.equal(r.datos.error, 'Esa cuenta no es de barra');
  } finally {
    await srvC.cerrar();
  }
});

test('barra: corregir una ración ya en cocina anula una unidad y avisa a cocina', async () => {
  const { srv: srvQ, api: apiQ, admin, camarero } = await servidorPropio();
  try {
    const cat = (await apiQ('GET', '/catalogo', null, admin)).datos;
    const prod = (n) => cat.productos.find((p) => p.nombre === n);
    const cana = prod('Cerveza caña'), croquetas = prod('Croquetas caseras');
    const g = (await apiQ('POST', '/barra/grupos', {}, camarero)).datos;
    await apiQ('POST', `/barra/grupos/${g.id}/lineas`, { lineas: [{ producto_id: cana.id, cantidad: 2 }] }, camarero);
    let r = await apiQ('POST', `/barra/grupos/${g.id}/lineas`,
      { lineas: [{ producto_id: croquetas.id }, { producto_id: croquetas.id }] }, camarero);
    assert.equal(r.datos.auto_envio_cocina.enviadas, 2, 'dos raciones en un toque salen juntas');
    const totalAntes = r.datos.total;
    const croq = r.datos.lineas.filter((l) => l.producto_id === croquetas.id);

    // Camarero corrige una ya enviada (aún no lista): anulada con aviso.
    r = await apiQ('POST', `/barra/grupos/${g.id}/quitar`, { linea_id: croq[0].id }, camarero);
    assert.equal(r.estado, 200);
    assert.equal(r.datos.correccion.anulada, true);
    assert.match(r.datos.correccion.comanda.texto, /ANULACIÓN/);
    assert.match(r.datos.correccion.comanda.texto, /NO PREPARAR: 1 x Croquetas caseras/);
    assert.equal(r.datos.total, totalAntes - croquetas.precio);
    assert.equal(r.datos.lineas.find((l) => l.id === croq[0].id).estado, 'anulado');
    assert.equal(r.datos.lineas.find((l) => l.id === croq[1].id).estado, 'enviado');
    const aud = srvQ.db.get(
      "SELECT detalle FROM auditoria WHERE accion = 'anular_linea' AND entidad_id = ?", croq[0].id);
    assert.match(aud.detalle, /Corrección en barra/);
    // KDS: la anulada se ve como aviso y queda una activa.
    let kds = (await apiQ('GET', '/cocina', null, camarero)).datos;
    let tarjeta = kds.comandas.find((t) => t.pedido_id === g.id);
    assert.equal(tarjeta.lineas.filter((l) => l.anulada).length, 1);
    assert.equal(tarjeta.progreso.total, 1);

    // Bebida pendiente: quitar baja la cantidad, sin anulación.
    const lineaCana = r.datos.lineas.find((l) => l.producto_id === cana.id);
    r = await apiQ('POST', `/barra/grupos/${g.id}/quitar`, { linea_id: lineaCana.id }, camarero);
    assert.equal(r.datos.correccion.anulada, false);
    assert.equal(r.datos.lineas.find((l) => l.id === lineaCana.id).cantidad, 1);

    // Ya lista en cocina: desde Barra no se toca (encargado, cuenta completa).
    await apiQ('POST', `/cocina/lineas/${croq[1].id}/estado`, { estado_cocina: 'en_preparacion' }, camarero);
    await apiQ('POST', `/cocina/lineas/${croq[1].id}/estado`, { estado_cocina: 'listo' }, camarero);
    r = await apiQ('POST', `/barra/grupos/${g.id}/quitar`, { linea_id: croq[1].id }, camarero);
    assert.equal(r.estado, 409);
    assert.match(r.datos.error, /ya está listo en cocina/);
    const sigue = (await apiQ('GET', `/pedidos/${g.id}`, null, admin)).datos;
    assert.equal(sigue.lineas.find((l) => l.id === croq[1].id).estado, 'enviado', 'no se anuló nada');

    // Línea de otra cuenta o inexistente: 404.
    const g2 = (await apiQ('POST', '/barra/grupos', {}, camarero)).datos;
    r = await apiQ('POST', `/barra/grupos/${g2.id}/quitar`, { linea_id: croq[1].id }, camarero);
    assert.equal(r.estado, 404);
    assert.equal(r.datos.error, 'Línea no encontrada en esta cuenta');

    // Línea enviada de cantidad 2: corregir parte la línea, una anulada
    // y la otra sigue en cocina.
    r = await apiQ('POST', `/barra/grupos/${g2.id}/lineas`,
      { lineas: [{ producto_id: croquetas.id, cantidad: 2 }] }, camarero);
    const lineaDoble = r.datos.lineas.find((l) => l.producto_id === croquetas.id);
    assert.equal(lineaDoble.cantidad, 2);
    r = await apiQ('POST', `/barra/grupos/${g2.id}/quitar`, { linea_id: lineaDoble.id }, camarero);
    assert.equal(r.datos.correccion.anulada, true);
    const partes = r.datos.lineas.filter((l) => l.producto_id === croquetas.id);
    assert.deepEqual(partes.map((l) => [l.estado, l.cantidad]).sort(),
      [['anulado', 1], ['enviado', 1]]);
    assert.equal(r.datos.total, croquetas.precio);
  } finally {
    await srvQ.cerrar();
  }
});

test('migración v10 estaciones de cocina sobre base existente', async () => {
  const fs3 = require('node:fs'); const os3 = require('node:os'); const path3 = require('node:path');
  const { DatabaseSync } = require('node:sqlite');
  const { MIGRACIONES } = require('../server/db/schema');
  const { abrirBaseDatos } = require('../server/db');
  const dir = fs3.mkdtempSync(path3.join(os3.tmpdir(), 'tikeo-v10-'));
  const fichero = path3.join(dir, 'tikeo.db');
  try {
    // Base existente hasta la v9, con estaciones ya configuradas a mano:
    // «Cocina» y «Cocina fría» deben quedar marcadas; «Barra» y la de
    // tickets, no. Los datos no se tocan.
    const vieja = new DatabaseSync(fichero);
    vieja.exec('CREATE TABLE migraciones (version INTEGER PRIMARY KEY, nombre TEXT, aplicada_en TEXT)');
    for (const m of MIGRACIONES.filter((x) => x.version <= 9)) {
      vieja.exec(m.sql);
      vieja.prepare('INSERT INTO migraciones (version, nombre) VALUES (?, ?)').run(m.version, m.nombre);
    }
    vieja.exec("INSERT INTO usuarios (id, nombre, pin_hash, rol) VALUES (1, 'Admin', 'x:y', 'admin')");
    vieja.exec(`INSERT INTO impresoras (id, nombre, tipo, es_tickets) VALUES
      (1, 'Cocina', 'red', 0), (2, 'Barra', 'red', 0),
      (3, 'Tickets', 'red', 1), (4, 'Cocina fría', 'ninguna', 0), (5, 'Plancha', 'ninguna', 0)`);
    vieja.close();
    for (let i = 0; i < 2; i++) {
      const db = abrirBaseDatos(fichero);
      const marcas = Object.fromEntries(
        db.all('SELECT nombre, es_cocina FROM impresoras').map((x) => [x.nombre, x.es_cocina]));
      assert.deepEqual(marcas, { Cocina: 1, Barra: 0, Tickets: 0, 'Cocina fría': 1, Plancha: 0 },
        `v10 aplicada sin tocar datos (arranque ${i + 1})`);
      assert.equal(db.get('SELECT nombre FROM migraciones WHERE version = 10').nombre,
        'estaciones de cocina');
      db.close();
    }
  } finally { fs3.rmSync(dir, { recursive: true, force: true }); }
});
