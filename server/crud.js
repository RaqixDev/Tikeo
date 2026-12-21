// CRUD genérico para las tablas de mantenimiento (catálogo, sala, configuración).
const { err, entero, numero, texto, bool, hashPin, comprobarPin, validarTiempo } = require('./util');
const { exigirRol } = require('./services/pedidos');
const { preciosZonaDe } = require('./services/preciosZona');

const T = {
  texto: (v, n) => texto(v, n, { max: 200 }),
  textoOpc: (v, n) => texto(v, n, { opcional: true, max: 500 }),
  entero: (v, n) => entero(v, n),
  enteroOpc: (v, n) => entero(v, n, { opcional: true }),
  numero: (v, n) => numero(v, n),
  bool: (v) => bool(v),
  tiempo: (v, n) => validarTiempo(v, n),
  color: (v, n) => {
    const t = texto(v, n, { opcional: true, max: 9 });
    if (t && !/^#[0-9a-fA-F]{3,8}$/.test(t)) throw err.peticion(`${n} debe ser un color #rrggbb`);
    return t;
  },
  enumerado: (...vals) => (v, n) => {
    if (!vals.includes(v)) throw err.peticion(`${n} debe ser uno de: ${vals.join(', ')}`);
    return v;
  },
};

const TABLAS = {
  familias: {
    campos: { nombre: T.texto, color: T.color, orden: T.entero, impresora_id: T.enteroOpc, tiempo_defecto: T.tiempo, activa: T.bool },
    activo: 'activa', orden: 'orden, nombre', rol: 'encargado', evento: 'catalogo',
  },
  productos: {
    campos: {
      familia_id: T.enteroOpc, nombre: T.texto, nombre_corto: T.textoOpc, precio: T.entero, impuesto_id: T.enteroOpc,
      color: T.color, codigo_barras: T.textoOpc, impresora_id: T.enteroOpc, precio_libre: T.bool, disponible: T.bool, orden: T.entero, activo: T.bool,
    },
    activo: 'activo', orden: 'orden, nombre', rol: 'encargado', evento: 'catalogo',
    alLeer: (db, filas) => {
      const rel = db.all('SELECT producto_id, grupo_id FROM producto_grupos_modificadores');
      const mapa = new Map();
      for (const r of rel) {
        if (!mapa.has(r.producto_id)) mapa.set(r.producto_id, []);
        mapa.get(r.producto_id).push(r.grupo_id);
      }
      for (const f of filas) {
        f.grupos_modificadores = mapa.get(f.id) || [];
        f.precios_zona = preciosZonaDe(db, 'producto_precios_zona', 'producto_id', f.id);
        for (const [zonaId, precio] of Object.entries(f.precios_zona)) f[`precio_zona_${zonaId}`] = precio;
      }
      return filas;
    },
    alGuardar: (db, id, datos) => {
      if (Array.isArray(datos.grupos_modificadores)) {
        db.run('DELETE FROM producto_grupos_modificadores WHERE producto_id = ?', id);
        for (const g of datos.grupos_modificadores)
          db.run('INSERT OR IGNORE INTO producto_grupos_modificadores (producto_id, grupo_id) VALUES (?,?)', id, entero(g, 'grupo'));
      }
      // Precio propio por zona: { zona_id: céntimos|null } o campos
      // precio_zona_<id> del formulario. Vacío/null = sin precio propio.
      const precios = {};
      if (datos.precios_zona && typeof datos.precios_zona === 'object')
        for (const [z, v] of Object.entries(datos.precios_zona)) precios[z] = v;
      for (const [k, v] of Object.entries(datos)) {
        const m = k.match(/^precio_zona_(\d+)$/);
        if (m) precios[m[1]] = v;
      }
      for (const [zonaId, v] of Object.entries(precios)) {
        const zid = entero(zonaId, 'zona');
        if (!db.get('SELECT id FROM zonas WHERE id = ?', zid)) throw err.peticion(`La zona ${zid} no existe`);
        if (v === null || v === undefined || v === '')
          db.run('DELETE FROM producto_precios_zona WHERE producto_id = ? AND zona_id = ?', id, zid);
        else
          db.run(`INSERT INTO producto_precios_zona (producto_id, zona_id, precio) VALUES (?,?,?)
                  ON CONFLICT(producto_id, zona_id) DO UPDATE SET precio = excluded.precio`,
            id, zid, entero(v, 'precio de zona', { min: 0 }));
      }
    },
  },
  grupos_modificadores: {
    campos: { nombre: T.texto, obligatorio: T.bool, multiple: T.bool, orden: T.entero, activo: T.bool },
    activo: 'activo', orden: 'orden, nombre', rol: 'encargado', evento: 'catalogo',
  },
  modificadores: {
    campos: { grupo_id: T.entero, nombre: T.texto, precio: T.entero, orden: T.entero, activo: T.bool },
    activo: 'activo', orden: 'grupo_id, orden, nombre', rol: 'encargado', evento: 'catalogo',
  },
  impuestos: {
    campos: { nombre: T.texto, porcentaje: T.numero, activo: T.bool },
    activo: 'activo', orden: 'porcentaje', rol: 'admin', evento: 'catalogo',
  },
  zonas: {
    campos: {
      nombre: T.texto, orden: T.entero, activa: T.bool,
      recargo_tipo: T.enumerado('ninguno', 'porcentaje', 'importe'),
      recargo_valor: T.numero,
    },
    // catalogo: el recargo cambia precios; sala: el plano muestra las zonas.
    activo: 'activa', orden: 'orden, nombre', rol: 'encargado', evento: ['catalogo', 'sala', 'barra'],
    antesDeGuardar: (db, id, datos, valores) => {
      const actual = id ? db.get('SELECT recargo_tipo, recargo_valor FROM zonas WHERE id = ?', id) : null;
      const tipo = valores.recargo_tipo ?? actual?.recargo_tipo ?? 'ninguno';
      let valor = valores.recargo_valor ?? actual?.recargo_valor ?? 0;
      if (tipo === 'ninguno') valor = 0;
      if (tipo === 'porcentaje' && (valor < -90 || valor > 500))
        throw err.peticion('El recargo en % debe estar entre -90 y 500');
      if (tipo === 'importe') {
        if (!Number.isInteger(valor) || valor < -100000 || valor > 100000)
          throw err.peticion('El recargo por artículo debe ser un importe en céntimos');
      }
      if (valores.recargo_tipo !== undefined || valores.recargo_valor !== undefined)
        valores.recargo_valor = valor;
    },
  },
  mesas: {
    campos: {
      zona_id: T.entero, nombre: T.texto, capacidad: T.entero, forma: T.enumerado('cuadrada', 'redonda', 'rectangular'),
      pos_x: T.numero, pos_y: T.numero, ancho: T.numero, alto: T.numero, activa: T.bool,
    },
    activo: 'activa', orden: 'zona_id, id', rol: 'encargado', evento: 'sala',
  },
  metodos_pago: {
    campos: { nombre: T.texto, tipo: T.enumerado('efectivo', 'tarjeta', 'otro'), abre_cajon: T.bool, orden: T.entero, activo: T.bool },
    activo: 'activo', orden: 'orden, nombre', rol: 'admin', evento: 'catalogo',
  },
  impresoras: {
    campos: {
      nombre: T.texto, tipo: T.enumerado('red', 'windows', 'ninguna'), direccion: T.textoOpc, ancho_caracteres: T.entero,
      es_tickets: T.bool, es_cocina: T.bool, activa: T.bool,
    },
    activo: 'activa', orden: 'nombre', rol: 'admin', evento: 'config',
  },
  usuarios: {
    campos: { nombre: T.texto, rol: T.enumerado('admin', 'encargado', 'camarero'), color: T.color, activo: T.bool },
    activo: 'activo', orden: 'nombre', rol: 'admin', evento: 'usuarios',
    columnas: 'id, nombre, rol, color, activo, creado_en, actualizado_en',
    antesDeGuardar: (db, id, datos, valores) => {
      if (datos.pin !== undefined && datos.pin !== '') {
        const pin = String(datos.pin);
        if (!/^\d{4,8}$/.test(pin)) throw err.peticion('El PIN debe tener entre 4 y 8 dígitos');
        const repetido = db.all('SELECT id, pin_hash FROM usuarios WHERE activo = 1').some((u) => u.id !== id && comprobarPin(pin, u.pin_hash));
        if (repetido) throw err.conflicto('Ese PIN ya lo usa otro usuario');
        valores.pin_hash = hashPin(pin);
      } else if (!id) throw err.peticion('Falta el PIN');
    },
    antesDeBorrar: (db, id, ctx) => {
      if (id === ctx.usuario.id) throw err.conflicto('No puedes desactivar tu propio usuario');
      const admins = db.get("SELECT COUNT(*) AS n FROM usuarios WHERE rol = 'admin' AND activo = 1 AND id != ?", id).n;
      if (!admins) throw err.conflicto('Debe quedar al menos un administrador activo');
    },
  },
  dispositivos: {
    campos: { nombre: T.texto, tipo: T.enumerado('tpv', 'comandero', 'otro'), activo: T.bool },
    activo: 'activo', orden: 'id', rol: 'admin', evento: 'config',
  },
};

function montarCrud(router, { db, eventos }) {
  for (const [tabla, def] of Object.entries(TABLAS)) {
    const cols = def.columnas || '*';
    const leer = (id) => {
      const f = db.get(`SELECT ${cols} FROM ${tabla} WHERE id = ?`, id);
      if (!f) throw err.noEncontrado();
      return def.alLeer ? def.alLeer(db, [f])[0] : f;
    };

    router.get(`/${tabla}`, (req, res) => {
      // ?todos=1 incluye los desactivados (pantallas de administración)
      const where = req.query.todos ? '' : `WHERE ${def.activo} = 1`;
      let filas = db.all(`SELECT ${cols} FROM ${tabla} ${where} ORDER BY ${def.orden}`);
      if (def.alLeer) filas = def.alLeer(db, filas);
      res.json(filas);
    });

    router.get(`/${tabla}/:id`, (req, res) => res.json(leer(Number(req.params.id))));

    const guardar = (id, datos, ctx) => {
      exigirRol(ctx, def.rol, `modificar ${tabla.replace('_', ' ')}`);
      const valores = {};
      for (const [campo, validar] of Object.entries(def.campos)) {
        if (datos[campo] === undefined) continue;
        valores[campo] = validar(datos[campo], campo);
      }
      if (def.antesDeGuardar) def.antesDeGuardar(db, id, datos, valores);
      return db.tx(() => {
        const claves = Object.keys(valores);
        if (id) {
          leer(id);
          if (claves.length) {
            const tieneFecha = tabla !== 'dispositivos';
            db.run(
              `UPDATE ${tabla} SET ${claves.map((c) => `${c} = ?`).join(', ')}${tieneFecha ? ", actualizado_en = datetime('now','localtime')" : ''} WHERE id = ?`,
              ...claves.map((c) => valores[c]), id
            );
          }
        } else {
          if (!claves.length) throw err.peticion('Sin datos');
          id = db.run(`INSERT INTO ${tabla} (${claves.join(', ')}) VALUES (${claves.map(() => '?').join(', ')})`, ...claves.map((c) => valores[c])).id;
        }
        if (def.alGuardar) def.alGuardar(db, id, datos);
        if (def.alGuardar && tabla === 'productos')
          db.run("UPDATE productos SET actualizado_en = datetime('now','localtime') WHERE id = ?", id);
        return id;
      });
    };

    const avisar = (id) => { for (const e of [].concat(def.evento)) eventos.emitir(e, { tabla, id }); };

    router.post(`/${tabla}`, (req, res) => {
      const id = guardar(null, req.body || {}, req.ctx);
      avisar(id);
      res.status(201).json(leer(id));
    });

    router.put(`/${tabla}/:id`, (req, res) => {
      const id = guardar(Number(req.params.id), req.body || {}, req.ctx);
      avisar(id);
      res.json(leer(id));
    });

    // Borrado lógico: se desactiva para no romper el histórico de tickets.
    router.delete(`/${tabla}/:id`, (req, res) => {
      exigirRol(req.ctx, def.rol, `eliminar ${tabla.replace('_', ' ')}`);
      const id = Number(req.params.id);
      leer(id);
      if (def.antesDeBorrar) def.antesDeBorrar(db, id, req.ctx);
      if (tabla === 'mesas' && db.get("SELECT 1 AS x FROM pedidos WHERE mesa_id = ? AND estado = 'abierto'", id))
        throw err.conflicto('La mesa tiene una cuenta abierta');
      db.run(`UPDATE ${tabla} SET ${def.activo} = 0 WHERE id = ?`, id);
      if (tabla === 'usuarios') db.run('DELETE FROM sesiones WHERE usuario_id = ?', id);
      avisar(id);
      res.json({ ok: true });
    });
  }
}

module.exports = { montarCrud, TABLAS };
