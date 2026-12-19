const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { MIGRACIONES } = require('./schema');
const { sembrarDatosIniciales, asegurarMenuDemo } = require('./seed');

// node:sqlite no acepta undefined ni booleanos como parámetros.
function limpiar(params) {
  return params.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));
}

class Database {
  constructor(ficheroDb) {
    if (ficheroDb !== ':memory:') fs.mkdirSync(path.dirname(ficheroDb), { recursive: true });
    this.fichero = ficheroDb;
    this.db = new DatabaseSync(ficheroDb);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.cache = new Map();
    this.enTransaccion = 0;
  }

  stmt(sql) {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }

  get(sql, ...params) {
    return this.stmt(sql).get(...limpiar(params));
  }

  all(sql, ...params) {
    return this.stmt(sql).all(...limpiar(params));
  }

  run(sql, ...params) {
    const r = this.stmt(sql).run(...limpiar(params));
    return { cambios: Number(r.changes), id: Number(r.lastInsertRowid) };
  }

  exec(sql) {
    this.db.exec(sql);
  }

  // Ejecuta fn dentro de una transacción (anidable mediante SAVEPOINT).
  tx(fn) {
    const nombre = `sp${this.enTransaccion}`;
    this.db.exec(this.enTransaccion === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${nombre}`);
    this.enTransaccion++;
    try {
      const r = fn();
      this.enTransaccion--;
      this.db.exec(this.enTransaccion === 0 ? 'COMMIT' : `RELEASE ${nombre}`);
      return r;
    } catch (e) {
      this.enTransaccion--;
      this.db.exec(this.enTransaccion === 0 ? 'ROLLBACK' : `ROLLBACK TO ${nombre}; RELEASE ${nombre}`);
      throw e;
    }
  }

  migrar() {
    this.db.exec(`CREATE TABLE IF NOT EXISTS migraciones (
      version INTEGER PRIMARY KEY, nombre TEXT, aplicada_en TEXT DEFAULT (datetime('now','localtime')))`);
    const aplicadas = new Set(this.all('SELECT version FROM migraciones').map((r) => r.version));
    let nuevas = 0;
    for (const m of MIGRACIONES) {
      if (aplicadas.has(m.version)) continue;
      this.tx(() => {
        this.db.exec(m.sql);
        this.run('INSERT INTO migraciones (version, nombre) VALUES (?, ?)', m.version, m.nombre);
      });
      nuevas++;
    }
    this.repararPreciosZona();
    return nuevas;
  }

  // Reparación idempotente de la v8 (precios por zona). Una base que probó
  // la 0.3b de alérgenos descartada ya tiene la versión 8 marcada en
  // `migraciones` con otro contenido, así que la migración de precios por
  // zona se saltaba y /api/catalogo fallaba con «no such table:
  // producto_precios_zona». Al arrancar se crean las tablas/columnas que
  // falten, sin tocar datos ni duplicar nada si ya están.
  repararPreciosZona() {
    const tabla = (n) => !!this.get(
      "SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?", n);
    const columna = (t, c) => tabla(t)
      && this.all(`PRAGMA table_info(${t})`).some((r) => r.name === c);
    const falta = !tabla('producto_precios_zona') || !tabla('menu_precios_zona')
      || !columna('zonas', 'recargo_tipo') || !columna('zonas', 'recargo_valor')
      || !columna('pedidos', 'zona_id') || !columna('pedidos', 'zona_nombre')
      || !columna('lineas_pedido', 'precio_manual');
    if (!falta) return false;
    this.tx(() => {
      if (!columna('zonas', 'recargo_tipo')) this.db.exec(
        `ALTER TABLE zonas ADD COLUMN recargo_tipo TEXT NOT NULL DEFAULT 'ninguno'
         CHECK (recargo_tipo IN ('ninguno','porcentaje','importe'))`);
      if (!columna('zonas', 'recargo_valor')) this.db.exec(
        'ALTER TABLE zonas ADD COLUMN recargo_valor REAL NOT NULL DEFAULT 0');
      this.db.exec(`CREATE TABLE IF NOT EXISTS producto_precios_zona (
        producto_id INTEGER NOT NULL REFERENCES productos(id) ON DELETE CASCADE,
        zona_id INTEGER NOT NULL REFERENCES zonas(id) ON DELETE CASCADE,
        precio INTEGER NOT NULL CHECK (precio >= 0),
        PRIMARY KEY (producto_id, zona_id))`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS menu_precios_zona (
        menu_id INTEGER NOT NULL REFERENCES menus(id) ON DELETE CASCADE,
        zona_id INTEGER NOT NULL REFERENCES zonas(id) ON DELETE CASCADE,
        precio INTEGER NOT NULL CHECK (precio >= 0),
        PRIMARY KEY (menu_id, zona_id))`);
      if (!columna('pedidos', 'zona_id')) this.db.exec(
        'ALTER TABLE pedidos ADD COLUMN zona_id INTEGER REFERENCES zonas(id) ON DELETE SET NULL');
      if (!columna('pedidos', 'zona_nombre')) this.db.exec(
        'ALTER TABLE pedidos ADD COLUMN zona_nombre TEXT');
      this.db.exec(`UPDATE pedidos SET zona_id = (SELECT m.zona_id FROM mesas m WHERE m.id = pedidos.mesa_id),
        zona_nombre = (SELECT z.nombre FROM mesas m JOIN zonas z ON z.id = m.zona_id WHERE m.id = pedidos.mesa_id)
        WHERE mesa_id IS NOT NULL AND zona_id IS NULL`);
      if (!columna('lineas_pedido', 'precio_manual')) this.db.exec(
        'ALTER TABLE lineas_pedido ADD COLUMN precio_manual INTEGER NOT NULL DEFAULT 0');
      this.run("INSERT OR IGNORE INTO migraciones (version, nombre) VALUES (8, 'precios por zona')");
    });
    return true;
  }

  getConfig() {
    const cfg = {};
    for (const r of this.all('SELECT clave, valor FROM config')) cfg[r.clave] = r.valor;
    return cfg;
  }

  setConfig(clave, valor) {
    this.run(
      'INSERT INTO config (clave, valor) VALUES (?, ?) ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor',
      clave,
      valor == null ? null : String(valor)
    );
  }

  backup(destino) {
    fs.mkdirSync(path.dirname(destino), { recursive: true });
    this.db.exec(`VACUUM INTO '${destino.replace(/'/g, "''")}'`);
  }

  close() {
    if (this.cerrada) return;
    this.cerrada = true;
    // Cerrar primero las sentencias cacheadas: en Windows una sentencia
    // sin cerrar mantiene el fichero de la BD (y su -wal/-shm) bloqueado,
    // y la restauración al reiniciar no puede borrarlos ni sustituir la BD.
    for (const s of this.cache.values()) { try { s.close?.(); } catch { /* ya cerrada */ } }
    this.cache.clear();
    // Checkpoint final: vuelca el WAL en la BD y lo deja vacío, para que
    // no quede un -wal viejo que reaplicar sobre una BD restaurada.
    try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* cerrar igualmente */ }
    this.db.close();
  }
}

function abrirBaseDatos(ficheroDb, { datosDemo = true } = {}) {
  const db = new Database(ficheroDb);
  db.migrar();
  const vacia = !db.get('SELECT 1 AS x FROM usuarios LIMIT 1');
  if (vacia) sembrarDatosIniciales(db, { datosDemo });
  // Base ya existente (p. ej. creada antes de la 0.3a, sin menús): si tiene
  // la carta demo, se siembra el menú del día de ejemplo una sola vez. Con
  // menús propios, sin productos demo o con la decisión ya tomada
  // (marcador), no se toca nada. Ver asegurarMenuDemo en seed.js.
  else asegurarMenuDemo(db);
  return db;
}

module.exports = { abrirBaseDatos, Database };
