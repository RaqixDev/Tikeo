// CRUD genérico para las tablas de mantenimiento (catálogo, sala, configuración).
const { err, entero, numero, texto, bool, hashPin, comprobarPin, validarTiempo } = require('./util');
const { exigirRol } = require('./services/pedidos');
const { validarAlergenos, decorarAlergenos, parseLista } = require('./alergenos');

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
      for (const f of filas) { f.grupos_modificadores = mapa.get(f.id) || []; decorarAlergenos(f); }
      return filas;
    },
    alGuardar: (db, id, datos, ctx) => {
      if (Array.isArray(datos.grupos_modificadores)) {
        db.run('DELETE FROM producto_grupos_modificadores WHERE producto_id = ?', id);
        for (const g of datos.grupos_modificadores)
          db.run('INSERT OR IGNORE INTO producto_grupos_modificadores (producto_id, grupo_id) VALUES (?,?)', id, entero(g, 'grupo'));
      }
      // Alérgenos: marcar alguno implica declarado; quitarlos todos con
      // el interruptor en sí deja «declarado sin alérgenos», y con el
      // interruptor en no vuelve a «sin declarar». Queda auditado quién
      // marcó o quitó qué.
      if (datos.alergenos !== undefined || datos.alergenos_declarados !== undefined) {
        const antes = db.get('SELECT nombre, alergenos_declarados, alergenos_json FROM productos WHERE id = ?', id);
        const alergenos = datos.alergenos !== undefined
          ? validarAlergenos(datos.alergenos) : parseLista(antes.alergenos_json);
        let declarados = datos.alergenos_declarados !== undefined
          ? bool(datos.alergenos_declarados) : antes.alergenos_declarados;
        if (alergenos.length) declarados = 1;
        if (!declarados) {
          // Sin declarar no se guarda lista: no afirmar lo que no se sabe.
          db.run("UPDATE productos SET alergenos_declarados = 0, alergenos_json = '[]' WHERE id = ?", id);
        } else {
          db.run('UPDATE productos SET alergenos_declarados = 1, alergenos_json = ? WHERE id = ?',
            JSON.stringify(alergenos), id);
        }
        const antesLista = parseLista(antes.alergenos_json);
        const cambio = antes.alergenos_declarados !== declarados
          || JSON.stringify(antesLista) !== JSON.stringify(declarados ? alergenos : []);
        if (cambio && ctx)
          db.run(
            'INSERT INTO auditoria (usuario_id, dispositivo_id, accion, entidad, entidad_id, detalle) VALUES (?,?,?,?,?,?)',
            ctx.usuario.id, ctx.dispositivo_id, 'alergenos_producto', 'producto', id,
            JSON.stringify({
              nombre: antes.nombre,
              antes: { declarados: antes.alergenos_declarados, alergenos: antesLista },
              despues: { declarados, alergenos: declarados ? alergenos : [] },
            })
          );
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
    campos: { nombre: T.texto, orden: T.entero, activa: T.bool },
    activo: 'activa', orden: 'orden, nombre', rol: 'encargado', evento: 'sala',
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
      es_tickets: T.bool, activa: T.bool,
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
        if (def.alGuardar) def.alGuardar(db, id, datos, ctx);
        if (def.alGuardar && tabla === 'productos')
          db.run("UPDATE productos SET actualizado_en = datetime('now','localtime') WHERE id = ?", id);
        return id;
      });
    };

    router.post(`/${tabla}`, (req, res) => {
      const id = guardar(null, req.body || {}, req.ctx);
      eventos.emitir(def.evento, { tabla, id });
      res.status(201).json(leer(id));
    });

    router.put(`/${tabla}/:id`, (req, res) => {
      const id = guardar(Number(req.params.id), req.body || {}, req.ctx);
      eventos.emitir(def.evento, { tabla, id });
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
      eventos.emitir(def.evento, { tabla, id });
      res.json({ ok: true });
    });
  }
}

module.exports = { montarCrud, TABLAS };
