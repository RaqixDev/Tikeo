const { hashPin } = require('../util');

// Datos mínimos para arrancar y, opcionalmente, una carta de ejemplo.
function sembrarDatosIniciales(db, { datosDemo = true } = {}) {
  db.tx(() => {
    const cfg = {
      negocio_nombre: 'Mi Restaurante',
      negocio_razon_social: '',
      negocio_nif: '',
      negocio_direccion: '',
      negocio_telefono: '',
      ticket_cabecera: '',
      ticket_pie: '¡Gracias por su visita!',
      ticket_serie: 'T',
      ticket_ultimo_numero: '0',
      moneda: 'EUR',
      pedir_comensales: '1',
      imprimir_ticket_al_cobrar: '0',
      enviar_cocina_al_salir: '1',
    };
    for (const [k, v] of Object.entries(cfg)) db.setConfig(k, v);

    db.run("INSERT INTO usuarios (nombre, pin_hash, rol, color) VALUES (?, ?, 'admin', '#e8590c')", 'Administrador', hashPin('1234'));
    db.run("INSERT INTO dispositivos (nombre, tipo) VALUES ('TPV principal', 'tpv')");

    db.run("INSERT INTO impuestos (nombre, porcentaje) VALUES ('IVA 10%', 10)");
    db.run("INSERT INTO impuestos (nombre, porcentaje) VALUES ('IVA 21%', 21)");
    db.run("INSERT INTO impuestos (nombre, porcentaje) VALUES ('IVA 4%', 4)");

    db.run("INSERT INTO metodos_pago (nombre, tipo, abre_cajon, orden) VALUES ('Efectivo', 'efectivo', 1, 1)");
    db.run("INSERT INTO metodos_pago (nombre, tipo, abre_cajon, orden) VALUES ('Tarjeta', 'tarjeta', 0, 2)");
    db.run("INSERT INTO metodos_pago (nombre, tipo, abre_cajon, orden) VALUES ('Bizum', 'otro', 0, 3)");

    if (!datosDemo) {
      db.run("INSERT INTO zonas (nombre, orden) VALUES ('Salón', 1)");
      return;
    }

    db.run("INSERT INTO usuarios (nombre, pin_hash, rol, color) VALUES (?, ?, 'camarero', '#2f9e44')", 'Laura', hashPin('1111'));
    db.run("INSERT INTO usuarios (nombre, pin_hash, rol, color) VALUES (?, ?, 'camarero', '#1c7ed6')", 'Carlos', hashPin('2222'));
    db.run("INSERT INTO usuarios (nombre, pin_hash, rol, color) VALUES (?, ?, 'encargado', '#ae3ec9')", 'Marta', hashPin('3333'));

    const cocina = db.run("INSERT INTO impresoras (nombre, tipo, direccion) VALUES ('Cocina', 'ninguna', '')").id;
    const barra = db.run("INSERT INTO impresoras (nombre, tipo, direccion) VALUES ('Barra', 'ninguna', '')").id;
    db.run("INSERT INTO impresoras (nombre, tipo, direccion, es_tickets) VALUES ('Tickets', 'ninguna', '', 1)");

    // Zonas y mesas
    const salon = db.run("INSERT INTO zonas (nombre, orden) VALUES ('Salón', 1)").id;
    const terraza = db.run("INSERT INTO zonas (nombre, orden) VALUES ('Terraza', 2)").id;
    const barraZona = db.run("INSERT INTO zonas (nombre, orden) VALUES ('Barra', 3)").id;
    const mesa = (zona, nombre, x, y, forma = 'cuadrada', cap = 4, ancho = 12, alto = 16) =>
      db.run(
        'INSERT INTO mesas (zona_id, nombre, capacidad, forma, pos_x, pos_y, ancho, alto) VALUES (?,?,?,?,?,?,?,?)',
        zona, nombre, cap, forma, x, y, ancho, alto
      );
    let n = 1;
    for (let fila = 0; fila < 3; fila++)
      for (let col = 0; col < 5; col++) mesa(salon, String(n++), 6 + col * 18, 8 + fila * 30, col % 2 ? 'redonda' : 'cuadrada');
    for (let i = 0; i < 8; i++) mesa(terraza, `T${i + 1}`, 6 + (i % 4) * 23, 12 + Math.floor(i / 4) * 40, 'redonda', 4);
    for (let i = 0; i < 6; i++) mesa(barraZona, `B${i + 1}`, 5 + i * 15.5, 30, 'redonda', 1, 10, 14);

    // Modificadores
    const punto = db.run("INSERT INTO grupos_modificadores (nombre, obligatorio, multiple, orden) VALUES ('Punto de la carne', 1, 0, 1)").id;
    ['Poco hecho', 'Al punto', 'Hecho', 'Muy hecho'].forEach((m, i) =>
      db.run('INSERT INTO modificadores (grupo_id, nombre, orden) VALUES (?,?,?)', punto, m, i));
    const extras = db.run("INSERT INTO grupos_modificadores (nombre, obligatorio, multiple, orden) VALUES ('Extras', 0, 1, 2)").id;
    [['Extra queso', 100], ['Extra bacon', 150], ['Huevo frito', 120]].forEach(([m, p], i) =>
      db.run('INSERT INTO modificadores (grupo_id, nombre, precio, orden) VALUES (?,?,?,?)', extras, m, p, i));
    const sin = db.run("INSERT INTO grupos_modificadores (nombre, obligatorio, multiple, orden) VALUES ('Sin...', 0, 1, 3)").id;
    ['Sin cebolla', 'Sin tomate', 'Sin salsa', 'Sin gluten'].forEach((m, i) =>
      db.run('INSERT INTO modificadores (grupo_id, nombre, orden) VALUES (?,?,?)', sin, m, i));
    const hielo = db.run("INSERT INTO grupos_modificadores (nombre, obligatorio, multiple, orden) VALUES ('Bebida', 0, 1, 4)").id;
    ['Con hielo', 'Sin hielo', 'Con limón', 'Del tiempo'].forEach((m, i) =>
      db.run('INSERT INTO modificadores (grupo_id, nombre, orden) VALUES (?,?,?)', hielo, m, i));

    // Carta
    const carta = [
      ['Bebidas', '#1c7ed6', barra, 10, 0, [], [
        ['Agua 50cl', 180], ['Coca-Cola', 250, [hielo]], ['Coca-Cola Zero', 250, [hielo]], ['Fanta Naranja', 250, [hielo]],
        ['Cerveza caña', 220], ['Cerveza tercio', 300], ['Tinto de verano', 300], ['Zumo natural', 350],
      ]],
      ['Cafés', '#845ef7', barra, 10, 0, [], [
        ['Café solo', 140], ['Cortado', 150], ['Café con leche', 170], ['Capuchino', 220], ['Infusión', 160],
      ]],
      ['Vinos', '#c2255c', barra, 10, 0, [], [
        ['Copa Rioja', 350], ['Copa Ribera', 380], ['Copa Albariño', 380], ['Botella Rioja', 1800],
      ]],
      ['Entrantes', '#2f9e44', cocina, 10, 1, [sin], [
        ['Patatas bravas', 650], ['Croquetas caseras', 850], ['Calamares', 1100], ['Ensalada mixta', 900],
        ['Pimientos de Padrón', 750], ['Jamón ibérico', 1800],
      ]],
      ['Principales', '#e8590c', cocina, 10, 2, [sin, extras], [
        ['Hamburguesa clásica', 1250], ['Entrecot', 2200, [punto]], ['Solomillo', 2450, [punto]],
        ['Lubina a la plancha', 1950], ['Paella (ración)', 1500], ['Pasta carbonara', 1150],
      ]],
      ['Postres', '#f08c00', cocina, 10, 3, [], [
        ['Tarta de queso', 550], ['Flan casero', 450], ['Helado', 400], ['Coulant', 600],
      ]],
    ];
    const ivaPorPct = (pct) => db.get('SELECT id FROM impuestos WHERE porcentaje = ?', pct).id;
    carta.forEach(([fam, color, imp, iva, tiempoDefecto, gruposFam, prods], i) => {
      const familiaId = db.run('INSERT INTO familias (nombre, color, orden, impresora_id, tiempo_defecto) VALUES (?,?,?,?,?)', fam, color, i, imp, tiempoDefecto).id;
      prods.forEach(([nombre, precio, gruposProd], j) => {
        const pid = db.run(
          'INSERT INTO productos (familia_id, nombre, precio, impuesto_id, orden) VALUES (?,?,?,?,?)',
          familiaId, nombre, precio, ivaPorPct(iva), j
        ).id;
        for (const g of [...(gruposProd || []), ...gruposFam])
          db.run('INSERT OR IGNORE INTO producto_grupos_modificadores (producto_id, grupo_id) VALUES (?,?)', pid, g);
      });
    });

    // Menú del día de ejemplo (L-V 13:00-16:00), solo si los productos de
    // la carta demo existen por nombre; si falta alguno se omite ese plato
    // y si un grupo quedara vacío no se crea el menú.
    const buscarProducto = (fragmento) =>
      db.get(
        "SELECT id FROM productos WHERE activo = 1 AND lower(nombre) LIKE ? ORDER BY id LIMIT 1",
        `%${fragmento.toLowerCase()}%`
      )?.id;
    const gruposMenu = [
      ['Bebida', 0, 0, [['agua', 0], ['coca-cola', 0], ['cerveza caña', 0], ['copa rioja', 150]]],
      ['Primero', 1, 1, [['ensalada', 0], ['croquetas', 0], ['patatas bravas', 0]]],
      ['Segundo', 2, 1, [['paella', 0], ['lubina', 200], ['entrecot', 400], ['pasta', 0]]],
      ['Postre', 3, 0, [['flan', 0], ['helado', 0], ['tarta', 100]]],
    ].map(([nombre, tiempo, obligatorio, prods]) => ({
      nombre, tiempo, obligatorio,
      productos: prods
        .map(([fragmento, suplemento]) => ({ producto_id: buscarProducto(fragmento), suplemento }))
        .filter((p) => p.producto_id),
    }));
    if (gruposMenu.every((g) => g.productos.length)) {
      const menuId = db.run(
        `INSERT INTO menus (nombre, precio, impuesto_pct, activo, dias, hora_desde, hora_hasta, orden)
         VALUES ('Menú del día', 1450, 10, 1, '1,2,3,4,5', '13:00', '16:00', 0)`
      ).id;
      gruposMenu.forEach((g, i) => {
        const grupoId = db.run(
          'INSERT INTO menu_grupos (menu_id, nombre, tiempo, obligatorio, orden) VALUES (?,?,?,?,?)',
          menuId, g.nombre, g.tiempo, g.obligatorio, i
        ).id;
        g.productos.forEach((p, j) =>
          db.run(
            'INSERT INTO menu_grupo_productos (grupo_id, producto_id, suplemento, orden) VALUES (?,?,?,?)',
            grupoId, p.producto_id, p.suplemento, j
          ));
      });
    }
  });
}

module.exports = { sembrarDatosIniciales };
