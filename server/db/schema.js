// Esquema de la base de datos de Tikeo.
//
// Principios de diseño (pensando en los comanderos Android que vendrán después):
//  - Un único proceso (el servidor del TPV) escribe en la base de datos. El TPV y los
//    comanderos acceden SIEMPRE a través de la API REST, nunca al fichero directamente.
//  - Importes en CÉNTIMOS (enteros) para evitar errores de redondeo. Precios con IVA incluido.
//  - Las líneas de pedido guardan una copia (snapshot) del nombre, precio e IVA del producto:
//    cambiar el catálogo no altera tickets ya emitidos.
//  - Las tablas de catálogo llevan `actualizado_en` para que un comandero pueda descargar
//    solo los cambios (GET /api/catalogo?desde=...).
//  - `pedidos.version` se incrementa en cada cambio: permite detectar ediciones concurrentes.
//  - Cada migración es incremental y se aplica una sola vez (tabla `migraciones`).

const MIGRACIONES = [
  {
    version: 1,
    nombre: 'esquema inicial',
    sql: `
      CREATE TABLE config (
        clave TEXT PRIMARY KEY,
        valor TEXT
      );

      CREATE TABLE usuarios (
        id INTEGER PRIMARY KEY,
        nombre TEXT NOT NULL,
        pin_hash TEXT NOT NULL,
        rol TEXT NOT NULL DEFAULT 'camarero' CHECK (rol IN ('admin','encargado','camarero')),
        color TEXT DEFAULT '#4f7cff',
        activo INTEGER NOT NULL DEFAULT 1,
        creado_en TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        actualizado_en TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );

      -- Terminales que acceden a la API: el propio TPV y los comanderos.
      CREATE TABLE dispositivos (
        id INTEGER PRIMARY KEY,
        nombre TEXT NOT NULL,
        tipo TEXT NOT NULL DEFAULT 'comandero' CHECK (tipo IN ('tpv','comandero','otro')),
        ultimo_acceso TEXT,
        ultima_ip TEXT,
        activo INTEGER NOT NULL DEFAULT 1,
        creado_en TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );

      CREATE TABLE sesiones (
        token TEXT PRIMARY KEY,
        usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
        dispositivo_id INTEGER REFERENCES dispositivos(id) ON DELETE SET NULL,
        creado_en TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        ultimo_uso TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );

      CREATE TABLE impuestos (
        id INTEGER PRIMARY KEY,
        nombre TEXT NOT NULL,
        porcentaje REAL NOT NULL,
        activo INTEGER NOT NULL DEFAULT 1,
        actualizado_en TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );

      CREATE TABLE impresoras (
        id INTEGER PRIMARY KEY,
        nombre TEXT NOT NULL,
        tipo TEXT NOT NULL DEFAULT 'red' CHECK (tipo IN ('red','windows','ninguna')),
        direccion TEXT,            -- 'red': IP:puerto (ESC/POS, normalmente 9100). 'windows': nombre de la impresora.
        ancho_caracteres INTEGER NOT NULL DEFAULT 42,
        es_tickets INTEGER NOT NULL DEFAULT 0, -- impresora de tickets de cliente
        activa INTEGER NOT NULL DEFAULT 1,
        actualizado_en TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );

      CREATE TABLE familias (
        id INTEGER PRIMARY KEY,
        nombre TEXT NOT NULL,
        color TEXT NOT NULL DEFAULT '#4f7cff',
        orden INTEGER NOT NULL DEFAULT 0,
        impresora_id INTEGER REFERENCES impresoras(id) ON DELETE SET NULL, -- destino de comandas por defecto
        activa INTEGER NOT NULL DEFAULT 1,
        actualizado_en TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );

      CREATE TABLE productos (
        id INTEGER PRIMARY KEY,
        familia_id INTEGER REFERENCES familias(id) ON DELETE SET NULL,
        nombre TEXT NOT NULL,
        nombre_corto TEXT,         -- texto del botón / comanda
        precio INTEGER NOT NULL DEFAULT 0, -- céntimos, IVA incluido
        impuesto_id INTEGER REFERENCES impuestos(id) ON DELETE SET NULL,
        color TEXT,                -- si es NULL se usa el de la familia
        codigo_barras TEXT,
        impresora_id INTEGER REFERENCES impresoras(id) ON DELETE SET NULL, -- sobrescribe el de la familia
        precio_libre INTEGER NOT NULL DEFAULT 0, -- pide el precio al venderlo
        orden INTEGER NOT NULL DEFAULT 0,
        activo INTEGER NOT NULL DEFAULT 1,
        actualizado_en TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );
      CREATE INDEX idx_productos_familia ON productos(familia_id);
      CREATE INDEX idx_productos_barras ON productos(codigo_barras);

      -- Grupos de modificadores: "Punto de la carne", "Extras", "Sin..."
      CREATE TABLE grupos_modificadores (
        id INTEGER PRIMARY KEY,
        nombre TEXT NOT NULL,
        obligatorio INTEGER NOT NULL DEFAULT 0,
        multiple INTEGER NOT NULL DEFAULT 1,  -- 0 = elegir una sola opción
        orden INTEGER NOT NULL DEFAULT 0,
        activo INTEGER NOT NULL DEFAULT 1,
        actualizado_en TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );

      CREATE TABLE modificadores (
        id INTEGER PRIMARY KEY,
        grupo_id INTEGER NOT NULL REFERENCES grupos_modificadores(id) ON DELETE CASCADE,
        nombre TEXT NOT NULL,
        precio INTEGER NOT NULL DEFAULT 0, -- suplemento en céntimos
        orden INTEGER NOT NULL DEFAULT 0,
        activo INTEGER NOT NULL DEFAULT 1,
        actualizado_en TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );

      CREATE TABLE producto_grupos_modificadores (
        producto_id INTEGER NOT NULL REFERENCES productos(id) ON DELETE CASCADE,
        grupo_id INTEGER NOT NULL REFERENCES grupos_modificadores(id) ON DELETE CASCADE,
        PRIMARY KEY (producto_id, grupo_id)
      );

      CREATE TABLE zonas (
        id INTEGER PRIMARY KEY,
        nombre TEXT NOT NULL,
        orden INTEGER NOT NULL DEFAULT 0,
        activa INTEGER NOT NULL DEFAULT 1,
        actualizado_en TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );

      CREATE TABLE mesas (
        id INTEGER PRIMARY KEY,
        zona_id INTEGER NOT NULL REFERENCES zonas(id) ON DELETE CASCADE,
        nombre TEXT NOT NULL,
        capacidad INTEGER NOT NULL DEFAULT 4,
        forma TEXT NOT NULL DEFAULT 'cuadrada' CHECK (forma IN ('cuadrada','redonda','rectangular')),
        pos_x REAL NOT NULL DEFAULT 0,   -- posición en el plano, en % del ancho
        pos_y REAL NOT NULL DEFAULT 0,   -- posición en el plano, en % del alto
        ancho REAL NOT NULL DEFAULT 12,
        alto REAL NOT NULL DEFAULT 16,
        activa INTEGER NOT NULL DEFAULT 1,
        actualizado_en TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );
      CREATE INDEX idx_mesas_zona ON mesas(zona_id);

      CREATE TABLE metodos_pago (
        id INTEGER PRIMARY KEY,
        nombre TEXT NOT NULL,
        tipo TEXT NOT NULL DEFAULT 'otro' CHECK (tipo IN ('efectivo','tarjeta','otro')),
        abre_cajon INTEGER NOT NULL DEFAULT 0,
        orden INTEGER NOT NULL DEFAULT 0,
        activo INTEGER NOT NULL DEFAULT 1,
        actualizado_en TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );

      -- Turno de caja: desde la apertura (fondo inicial) hasta el cierre Z.
      CREATE TABLE turnos (
        id INTEGER PRIMARY KEY,
        abierto_en TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        abierto_por INTEGER REFERENCES usuarios(id),
        fondo_inicial INTEGER NOT NULL DEFAULT 0,
        cerrado_en TEXT,
        cerrado_por INTEGER REFERENCES usuarios(id),
        efectivo_esperado INTEGER,
        efectivo_contado INTEGER,
        resumen_json TEXT          -- foto del informe Z en el momento del cierre
      );

      CREATE TABLE movimientos_caja (
        id INTEGER PRIMARY KEY,
        turno_id INTEGER NOT NULL REFERENCES turnos(id),
        tipo TEXT NOT NULL CHECK (tipo IN ('entrada','salida')),
        importe INTEGER NOT NULL,
        motivo TEXT,
        usuario_id INTEGER REFERENCES usuarios(id),
        creado_en TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );

      -- Pedido = cuenta abierta de una mesa (o venta directa si mesa_id es NULL).
      -- Al cobrarse recibe número de ticket y pasa a 'cobrado'; desde ese momento es inmutable.
      CREATE TABLE pedidos (
        id INTEGER PRIMARY KEY,
        mesa_id INTEGER REFERENCES mesas(id) ON DELETE SET NULL,
        nombre TEXT,               -- alias para ventas sin mesa ("Barra", "Para llevar - Juan")
        estado TEXT NOT NULL DEFAULT 'abierto' CHECK (estado IN ('abierto','cobrado','anulado')),
        comensales INTEGER NOT NULL DEFAULT 0,
        usuario_id INTEGER REFERENCES usuarios(id),
        dispositivo_id INTEGER REFERENCES dispositivos(id),
        turno_id INTEGER REFERENCES turnos(id),
        descuento_pct REAL NOT NULL DEFAULT 0,
        subtotal INTEGER NOT NULL DEFAULT 0,  -- suma de líneas
        descuento INTEGER NOT NULL DEFAULT 0, -- importe descontado
        total INTEGER NOT NULL DEFAULT 0,
        serie TEXT,
        numero INTEGER,            -- número de ticket (factura simplificada) asignado al cobrar
        notas TEXT,
        cuenta_impresa INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 1,
        abierto_en TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        cerrado_en TEXT,
        actualizado_en TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        anulado_motivo TEXT,
        rectifica_pedido_id INTEGER REFERENCES pedidos(id)
      );
      CREATE INDEX idx_pedidos_estado ON pedidos(estado);
      CREATE INDEX idx_pedidos_mesa ON pedidos(mesa_id, estado);
      CREATE INDEX idx_pedidos_turno ON pedidos(turno_id);
      CREATE UNIQUE INDEX idx_pedidos_numero ON pedidos(serie, numero) WHERE numero IS NOT NULL;
      -- Una mesa solo puede tener una cuenta abierta (evita duplicados entre TPV y comanderos).
      CREATE UNIQUE INDEX idx_pedido_abierto_mesa ON pedidos(mesa_id) WHERE estado = 'abierto' AND mesa_id IS NOT NULL;

      CREATE TABLE lineas_pedido (
        id INTEGER PRIMARY KEY,
        pedido_id INTEGER NOT NULL REFERENCES pedidos(id) ON DELETE CASCADE,
        producto_id INTEGER REFERENCES productos(id) ON DELETE SET NULL,
        nombre TEXT NOT NULL,
        cantidad REAL NOT NULL DEFAULT 1,
        precio_unitario INTEGER NOT NULL,     -- céntimos, IVA incluido, con suplementos
        impuesto_pct REAL NOT NULL DEFAULT 0,
        modificadores_json TEXT,              -- [{id, nombre, precio}]
        notas TEXT,
        impresora_id INTEGER,
        estado TEXT NOT NULL DEFAULT 'pendiente' CHECK (estado IN ('pendiente','enviado','anulado')),
        anulado_motivo TEXT,
        usuario_id INTEGER REFERENCES usuarios(id),
        dispositivo_id INTEGER REFERENCES dispositivos(id),
        creado_en TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        enviado_en TEXT
      );
      CREATE INDEX idx_lineas_pedido ON lineas_pedido(pedido_id);

      CREATE TABLE pagos (
        id INTEGER PRIMARY KEY,
        pedido_id INTEGER NOT NULL REFERENCES pedidos(id) ON DELETE CASCADE,
        metodo_pago_id INTEGER REFERENCES metodos_pago(id),
        metodo_nombre TEXT NOT NULL,
        metodo_tipo TEXT NOT NULL,
        importe INTEGER NOT NULL,             -- lo que se aplica al ticket
        entregado INTEGER,                    -- efectivo entregado por el cliente
        cambio INTEGER NOT NULL DEFAULT 0,
        usuario_id INTEGER REFERENCES usuarios(id),
        turno_id INTEGER REFERENCES turnos(id),
        creado_en TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );
      CREATE INDEX idx_pagos_pedido ON pagos(pedido_id);
      CREATE INDEX idx_pagos_turno ON pagos(turno_id);

      -- Registro de acciones sensibles (anulaciones, descuentos, aperturas de cajón...)
      CREATE TABLE auditoria (
        id INTEGER PRIMARY KEY,
        usuario_id INTEGER,
        dispositivo_id INTEGER,
        accion TEXT NOT NULL,
        entidad TEXT,
        entidad_id INTEGER,
        detalle TEXT,
        creado_en TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );
    `,
  },
  {
    version: 2,
    nombre: 'producto agotado (86)',
    // disponible = 0: el producto sigue en carta, pero no se puede pedir
    // hasta que un encargado lo vuelva a marcar disponible.
    sql: `
      ALTER TABLE productos ADD COLUMN disponible INTEGER NOT NULL DEFAULT 1;
    `,
  },
  {
    version: 3,
    nombre: 'marchas y tiempos',
    // Tiempos: 0 bebidas, 1 primero, 2 segundo, 3 postre. La familia marca el
    // tiempo por defecto y cada línea guarda el suyo como copia al pedirse.
    sql: `
      ALTER TABLE familias ADD COLUMN tiempo_defecto INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE lineas_pedido ADD COLUMN tiempo INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE lineas_pedido ADD COLUMN marchado_en TEXT;
    `,
  },
  {
    version: 4,
    nombre: 'pantalla de cocina (KDS)',
    // Estado de preparación de cada línea ya enviada: pendiente ->
    // en_preparacion -> listo -> servido. anulado_en permite mostrar en el
    // KDS, durante un rato, el aviso de una línea anulada tras enviarla.
    sql: `
      ALTER TABLE lineas_pedido ADD COLUMN estado_cocina TEXT NOT NULL DEFAULT 'pendiente'
        CHECK (estado_cocina IN ('pendiente','en_preparacion','listo','servido'));
      ALTER TABLE lineas_pedido ADD COLUMN preparando_en TEXT;
      ALTER TABLE lineas_pedido ADD COLUMN listo_en TEXT;
      ALTER TABLE lineas_pedido ADD COLUMN servido_en TEXT;
      ALTER TABLE lineas_pedido ADD COLUMN anulado_en TEXT;
      CREATE INDEX idx_lineas_cocina ON lineas_pedido(estado, estado_cocina, enviado_en);
    `,
  },
  {
    version: 5,
    nombre: 'cola de impresión',
    // Cada impresión es un trabajo persistente: si la impresora está sin
    // papel, apagada o ha cambiado de IP, el trabajo queda en error y se
    // reintenta solo, en vez de perderse la comanda o el ticket. Guarda una
    // copia del destino para imprimir igual aunque cambie la configuración.
    // Semántica «al menos una vez»: si imprimió pero falló la confirmación,
    // un reintento puede duplicar el papel (se avisa en la interfaz).
    sql: `
      CREATE TABLE trabajos_impresion (
        id INTEGER PRIMARY KEY,
        impresora_id INTEGER REFERENCES impresoras(id) ON DELETE SET NULL,
        impresora_nombre TEXT NOT NULL,
        tipo_impresora TEXT NOT NULL CHECK (tipo_impresora IN ('red','windows','ninguna')),
        direccion TEXT,
        ancho_caracteres INTEGER NOT NULL DEFAULT 42,
        tipo TEXT NOT NULL CHECK (tipo IN ('comanda','ticket','cuenta','informe','cajon','prueba')),
        pedido_id INTEGER REFERENCES pedidos(id) ON DELETE SET NULL,
        descripcion TEXT,
        texto TEXT NOT NULL DEFAULT '',
        opciones_json TEXT,
        estado TEXT NOT NULL DEFAULT 'pendiente'
          CHECK (estado IN ('pendiente','enviado','error','cancelado')),
        intentos INTEGER NOT NULL DEFAULT 0,
        ultimo_error TEXT,
        usuario_id INTEGER REFERENCES usuarios(id) ON DELETE SET NULL,
        creado_en TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        proximo_intento_en TEXT,
        ultimo_intento_en TEXT,
        enviado_en TEXT,
        cancelado_en TEXT
      );
      CREATE INDEX idx_trabajos_impresion_estado
        ON trabajos_impresion(estado, proximo_intento_en, id);
      CREATE INDEX idx_trabajos_impresion_pedido ON trabajos_impresion(pedido_id, id);
    `,
  },
  {
    version: 6,
    nombre: 'menú del día',
    // Un menú es un precio cerrado con elecciones por grupo/tiempo. Al
    // pedirse se crea una instancia inseparable de líneas: una línea base
    // (producto_id NULL, precio cerrado, IVA del menú, ya «enviada/servida»
    // para no aparecer en cocina ni contar como pendiente) y una línea por
    // elección con el producto real y precio_unitario = suplemento (IVA del
    // plato). Así totales, IVA, caja e informes cuadran sin doble conteo:
    // el dinero vive en la base y en los suplementos; las elecciones cuentan
    // como unidades. `menu_instancia` agrupa las líneas de un mismo menú
    // pedido y las columnas menu_* son la copia (snapshot) de cómo se pidió.
    sql: `
      CREATE TABLE menus (
        id INTEGER PRIMARY KEY,
        nombre TEXT NOT NULL,
        precio INTEGER NOT NULL DEFAULT 0, -- céntimos, IVA incluido, precio cerrado
        impuesto_pct REAL NOT NULL DEFAULT 10,
        activo INTEGER NOT NULL DEFAULT 1,
        dias TEXT NOT NULL DEFAULT '1,2,3,4,5,6,7', -- lunes=1 .. domingo=7
        hora_desde TEXT,           -- 'HH:MM'; NULL con hora_hasta = todo el día
        hora_hasta TEXT,           -- 'HH:MM' (excluida); menor que desde = cruza medianoche
        orden INTEGER NOT NULL DEFAULT 0,
        actualizado_en TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      );

      CREATE TABLE menu_grupos (
        id INTEGER PRIMARY KEY,
        menu_id INTEGER NOT NULL REFERENCES menus(id) ON DELETE CASCADE,
        nombre TEXT NOT NULL,      -- 'Bebida', 'Primero', 'Segundo', 'Postre'...
        tiempo INTEGER NOT NULL DEFAULT 1 CHECK (tiempo IN (0,1,2,3)),
        obligatorio INTEGER NOT NULL DEFAULT 1,
        orden INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX idx_menu_grupos_menu ON menu_grupos(menu_id);

      CREATE TABLE menu_grupo_productos (
        grupo_id INTEGER NOT NULL REFERENCES menu_grupos(id) ON DELETE CASCADE,
        producto_id INTEGER NOT NULL REFERENCES productos(id) ON DELETE CASCADE,
        suplemento INTEGER NOT NULL DEFAULT 0, -- céntimos sobre el precio cerrado
        orden INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (grupo_id, producto_id)
      );

      ALTER TABLE lineas_pedido ADD COLUMN menu_instancia TEXT;
      ALTER TABLE lineas_pedido ADD COLUMN menu_id INTEGER REFERENCES menus(id) ON DELETE SET NULL;
      ALTER TABLE lineas_pedido ADD COLUMN menu_nombre TEXT;
      ALTER TABLE lineas_pedido ADD COLUMN menu_grupo_nombre TEXT;
      ALTER TABLE lineas_pedido ADD COLUMN menu_es_base INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE lineas_pedido ADD COLUMN suplemento INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX idx_lineas_menu_instancia ON lineas_pedido(menu_instancia);
    `,
  },
  {
    version: 7,
    nombre: 'cambio de plato ya enviado a cocina',
    // Una elección de menú guarda también el grupo del que salió, para
    // ofrecer solo sustitutos de ese grupo aunque luego se renombre. Las
    // columnas cambio_* dejan en la propia línea qué plato salió, cuándo y
    // en qué estado de cocina estaba: la tarjeta KDS enseña el aviso un
    // rato y la cuenta conserva la constancia. La auditoría guarda el
    // detalle completo (quién, diferencia de importe, mesa).
    sql: `
      ALTER TABLE lineas_pedido ADD COLUMN menu_grupo_id INTEGER
        REFERENCES menu_grupos(id) ON DELETE SET NULL;
      ALTER TABLE lineas_pedido ADD COLUMN cambio_de_producto_id INTEGER
        REFERENCES productos(id) ON DELETE SET NULL;
      ALTER TABLE lineas_pedido ADD COLUMN cambio_de_nombre TEXT;
      ALTER TABLE lineas_pedido ADD COLUMN cambio_en TEXT;
      ALTER TABLE lineas_pedido ADD COLUMN cambio_estado_anterior TEXT;
      CREATE INDEX idx_lineas_cambio ON lineas_pedido(cambio_en);
    `,
  },
  {
    version: 8,
    nombre: 'precios por zona',
    // Recargo de zona (% o céntimos por artículo) y precio propio opcional
    // por producto/menú y zona. La línea sigue guardando su precio copia;
    // precio_manual marca el precio libre puesto a mano, que manda sobre
    // la zona y no se recalcula al mover la cuenta. pedidos.zona_* es la
    // foto de la zona de venta para informes (NULL = venta directa).
    sql: `
      ALTER TABLE zonas ADD COLUMN recargo_tipo TEXT NOT NULL DEFAULT 'ninguno'
        CHECK (recargo_tipo IN ('ninguno','porcentaje','importe'));
      ALTER TABLE zonas ADD COLUMN recargo_valor REAL NOT NULL DEFAULT 0;
      CREATE TABLE producto_precios_zona (
        producto_id INTEGER NOT NULL REFERENCES productos(id) ON DELETE CASCADE,
        zona_id INTEGER NOT NULL REFERENCES zonas(id) ON DELETE CASCADE,
        precio INTEGER NOT NULL CHECK (precio >= 0),
        PRIMARY KEY (producto_id, zona_id)
      );
      CREATE TABLE menu_precios_zona (
        menu_id INTEGER NOT NULL REFERENCES menus(id) ON DELETE CASCADE,
        zona_id INTEGER NOT NULL REFERENCES zonas(id) ON DELETE CASCADE,
        precio INTEGER NOT NULL CHECK (precio >= 0),
        PRIMARY KEY (menu_id, zona_id)
      );
      ALTER TABLE pedidos ADD COLUMN zona_id INTEGER REFERENCES zonas(id) ON DELETE SET NULL;
      ALTER TABLE pedidos ADD COLUMN zona_nombre TEXT;
      UPDATE pedidos SET zona_id = (SELECT m.zona_id FROM mesas m WHERE m.id = pedidos.mesa_id),
        zona_nombre = (SELECT z.nombre FROM mesas m JOIN zonas z ON z.id = m.zona_id WHERE m.id = pedidos.mesa_id)
        WHERE mesa_id IS NOT NULL;
      ALTER TABLE lineas_pedido ADD COLUMN precio_manual INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 9,
    nombre: 'barra por grupos',
    // Un grupo de barra es un pedido sin mesa con barra_numero: el número
    // que se canta en la barra («Barra 7»). El índice único parcial impide
    // dos grupos abiertos con el mismo número; al cobrarse o anularse, el
    // número queda libre y se reutiliza el más bajo disponible. El apodo
    // opcional vive en pedidos.nombre como «Barra 7 · Los de la gorra»
    // para que ticket, comanda, cocina e informes lo enseñen sin cambios.
    // OJO: la v8 ya quedó quemada por la 0.3b de alérgenos descartada (ver
    // repararPreciosZona en db/index.js); esta migración es la v9, nueva,
    // y no depende de las columnas de la v8, así que se aplica igual sobre
    // una base con la v8 quemada.
    sql: `
      ALTER TABLE pedidos ADD COLUMN barra_numero INTEGER;
      CREATE UNIQUE INDEX idx_pedido_abierto_barra ON pedidos(barra_numero)
        WHERE estado = 'abierto' AND barra_numero IS NOT NULL;
      CREATE INDEX idx_lineas_producto_fecha ON lineas_pedido(producto_id, creado_en);
    `,
  },
  {
    version: 10,
    nombre: 'estaciones de cocina',
    // Marca explícita de estación de cocina en impresoras: desde la
    // pantalla Barra, un producto cuya estación (la suya o la de su
    // familia) sea de cocina sale solo a cocina al tocarlo; las bebidas
    // (estación Barra) no. Al migrar se marca la estación que ya se
    // llama «Cocina» para que funcione sin tocar nada; cualquier otra
    // (plancha, cocina fría…) se marca en Gestión → Impresoras.
    sql: `
      ALTER TABLE impresoras ADD COLUMN es_cocina INTEGER NOT NULL DEFAULT 0;
      UPDATE impresoras SET es_cocina = 1
       WHERE es_tickets = 0 AND lower(nombre) LIKE '%cocina%';
    `,
  },
];

module.exports = { MIGRACIONES };
