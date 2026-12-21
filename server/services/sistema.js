// Copias de seguridad, restauración y estado del sistema.
//
// Restauración: nunca se restaura con el servidor en marcha (hay
// conexiones, WAL y cola de impresión vivos). Al pedirla se valida la
// copia, se guarda una copia automática de la BD actual y se deja un
// marcador `tikeo.restaurar.json` junto a la BD; al siguiente arranque,
// antes de abrir la BD para servir, `aplicarRestauracionPendiente`
// restaura el CONTENIDO de la copia dentro de la propia BD viva: la
// adjunta con ATTACH y, en una única transacción, borra el esquema
// actual, recrea el de la copia (tablas, índices, vistas, disparadores)
// y copia los datos. No se sustituye ni se borra ningún fichero de BD:
// en Windows, borrar/renombrar el .db o su -wal/-shm choca con los
// bloqueos de fichero (EPERM/EBUSY) aunque las conexiones se cierren, y
// esa vía dejó la restauración sin aplicar en el runner Windows de CI.
// Con ATTACH todo pasa por el motor SQLite sobre el fichero ya abierto:
// el WAL es el de la BD viva y la transacción lo deja coherente, sin
// WAL viejo que reaplicar. Si algo falla a mitad, ROLLBACK y la BD viva
// queda como estaba; el marcador se aparta como `.fallida.json` para no
// entrar en bucle y el error queda en el log.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { MIGRACIONES } = require('../db/schema');
const { err, ahora, fechaHora } = require('../util');

const VERSION_ESQUEMA = Math.max(...MIGRACIONES.map((m) => m.version));
const TABLAS_REQUERIDAS = ['config', 'usuarios', 'productos', 'mesas', 'pedidos', 'turnos', 'migraciones'];
const MAX_LOG_BYTES = 512 * 1024;
const MAX_LINEAS_MEMORIA = 500;

// ---------- Ficheros en Windows ----------
// Borrar o renombrar un fichero que otro proceso (o una sentencia SQLite
// sin cerrar de este mismo proceso) aún tiene abierto da EPERM/EBUSY en
// Windows; en Linux esas operaciones tienen éxito aunque el fichero siga
// abierto. Reintentos cortos con espera síncrona: esto corre al arrancar,
// antes de abrir la BD y de escuchar peticiones, así que bloquear unos
// cientos de ms es aceptable.
const CODIGOS_REINTENTABLES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const dormirSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function reintentarSync(fn, intentos = 8) {
  let espera = 25;
  for (let i = 1; ; i++) {
    try { return fn(); }
    catch (e) {
      if (i >= intentos || !CODIGOS_REINTENTABLES.has(e.code)) throw e;
      dormirSync(espera);
      espera = Math.min(espera * 2, 400);
    }
  }
}

// Borra si existe; que no exista no es error, pero un EPERM persistente
// SÍ se propaga: seguir adelante con un -wal viejo desharía la restauración.
function borrarSiExiste(ruta) {
  try {
    reintentarSync(() => fs.unlinkSync(ruta));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}

// Sustituye destino por temporal: renombrado (atómico en el mismo volumen)
// con reintentos y, si Windows sigue bloqueando el renombrado, copia sobre
// el destino y borra el temporal.
function reemplazarFichero(temporal, destino) {
  try {
    reintentarSync(() => fs.renameSync(temporal, destino));
    return;
  } catch (e) {
    if (!CODIGOS_REINTENTABLES.has(e.code)) throw e;
  }
  reintentarSync(() => fs.copyFileSync(temporal, destino));
  const fd = fs.openSync(destino, 'r+');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  borrarSiExiste(temporal);
}

// ---------- Logs ----------
// Anillo en memoria + fichero rotativo sencillo (tikeo.log y tikeo.log.1)
// en la carpeta de datos. Nunca se registran PIN, tokens ni contraseñas:
// `limpiar` tapa lo que huela a secreto antes de guardar la línea.
function limpiar(textoLog) {
  return String(textoLog)
    .replace(/(Bearer\s+)[\w.-]+/gi, '$1***')
    .replace(/([?&]token=)[^&\s]+/gi, '$1***')
    .replace(/("(?:pin|token|password|contrasena|pin_hash)"\s*:\s*")[^"]*(")/gi, '$1***$2')
    .replace(/\b(pin|token|password)\s*[:=]\s*\S+/gi, '$1=***');
}

class RegistroLogs {
  constructor(carpetaLogs) {
    this.carpeta = carpetaLogs || null;
    this.fichero = this.carpeta ? path.join(this.carpeta, 'tikeo.log') : null;
    this.lineas = [];
    if (this.carpeta) {
      try {
        fs.mkdirSync(this.carpeta, { recursive: true });
        // Carga el final del log anterior para que «últimos errores»
        // sobreviva a un reinicio.
        if (fs.existsSync(this.fichero)) {
          const txt = fs.readFileSync(this.fichero, 'utf8');
          this.lineas = txt.split('\n').filter(Boolean).slice(-MAX_LINEAS_MEMORIA);
        }
      } catch { /* sin log en fichero: queda el de memoria */ this.fichero = null; }
    }
  }

  registrar(nivel, mensaje) {
    const linea = `${ahora()} [${nivel}] ${limpiar(mensaje)}`;
    this.lineas.push(linea);
    if (this.lineas.length > MAX_LINEAS_MEMORIA) this.lineas.splice(0, this.lineas.length - MAX_LINEAS_MEMORIA);
    if (this.fichero) {
      try {
        const st = fs.existsSync(this.fichero) ? fs.statSync(this.fichero) : null;
        if (st && st.size > MAX_LOG_BYTES) fs.renameSync(this.fichero, `${this.fichero}.1`);
        fs.appendFileSync(this.fichero, `${linea}\n`);
      } catch { /* el log nunca debe tumbar el TPV */ }
    }
    return linea;
  }

  info(m) { return this.registrar('info', m); }
  aviso(m) { return this.registrar('aviso', m); }
  error(m) { return this.registrar('error', m); }

  ultimas(n = 100) {
    const limite = Math.min(Math.max(Number(n) || 100, 1), MAX_LINEAS_MEMORIA);
    return this.lineas.slice(-limite);
  }
}

// ---------- Resumen/validación de una copia ----------
function resumenCopia(ruta) {
  const cabecera = Buffer.alloc(16);
  const fd = fs.openSync(ruta, 'r');
  try { fs.readSync(fd, cabecera, 0, 16, 0); } finally { fs.closeSync(fd); }
  if (cabecera.toString('latin1') !== 'SQLite format 3\0')
    throw new Error('no es una base de datos SQLite');

  const copia = new DatabaseSync(ruta, { readOnly: true });
  // Las sentencias se cierran antes que la conexión: en Windows una
  // sentencia sin cerrar mantiene el fichero bloqueado y el renombrado
  // posterior de la restauración falla con EPERM.
  const sentencias = [];
  const preparar = (sql) => { const s = copia.prepare(sql); sentencias.push(s); return s; };
  try {
    const integridad = preparar('PRAGMA integrity_check').get();
    const valorIntegridad = integridad && Object.values(integridad)[0];
    if (valorIntegridad !== 'ok') throw new Error(`integridad: ${valorIntegridad || 'desconocida'}`);

    const tablas = new Set(preparar(
      "SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    const faltan = TABLAS_REQUERIDAS.filter((t) => !tablas.has(t));
    if (faltan.length) throw new Error(`no parece una copia de Tikeo (faltan tablas: ${faltan.join(', ')})`);

    const migraciones = preparar('SELECT version FROM migraciones ORDER BY version').all().map((r) => r.version);
    const versionEsquema = migraciones.length ? Math.max(...migraciones) : 0;
    if (versionEsquema > VERSION_ESQUEMA)
      throw new Error(`esquema v${versionEsquema} más nuevo que el de esta versión de Tikeo (v${VERSION_ESQUEMA})`);

    const cuenta = (tabla, donde = '') =>
      preparar(`SELECT COUNT(*) AS n FROM ${tabla} ${donde}`).get().n;
    const admins = cuenta('usuarios', "WHERE activo = 1 AND rol = 'admin'");
    if (!admins) throw new Error('no tiene ningún administrador activo: al restaurarla no se podría entrar');

    const negocio = preparar("SELECT valor FROM config WHERE clave = 'negocio_nombre'").get();
    const ultimoTicket = preparar(
      `SELECT serie, numero, total, cerrado_en FROM pedidos
       WHERE numero IS NOT NULL ORDER BY cerrado_en DESC, id DESC LIMIT 1`).get() || null;
    const ultimoCierreZ = preparar(
      `SELECT id, cerrado_en, efectivo_esperado, efectivo_contado FROM turnos
       WHERE cerrado_en IS NOT NULL ORDER BY cerrado_en DESC, id DESC LIMIT 1`).get() || null;

    return {
      negocio: negocio?.valor || null,
      version_esquema: versionEsquema,
      migraciones,
      productos: cuenta('productos', 'WHERE activo = 1'),
      mesas: cuenta('mesas', 'WHERE activa = 1'),
      usuarios: cuenta('usuarios', 'WHERE activo = 1'),
      ultimo_ticket: ultimoTicket,
      ultimo_cierre_z: ultimoCierreZ,
    };
  } finally {
    for (const s of sentencias.reverse()) { try { s.close?.(); } catch { /* ya cerrada */ } }
    copia.close();
  }
}

// Solo nombres de fichero dentro de la carpeta de copias: nada de rutas.
function rutaCopiaSegura(carpetaBackups, fichero) {
  if (!carpetaBackups) throw err.peticion('Copias de seguridad no configuradas');
  const nombre = String(fichero ?? '').trim();
  if (!nombre || nombre !== path.basename(nombre) || nombre.includes('/') || nombre.includes('\\') ||
      nombre === '.' || nombre === '..' || !nombre.toLowerCase().endsWith('.db'))
    throw err.peticion('Nombre de copia no válido: debe ser un fichero .db de la carpeta de copias');
  const ruta = path.join(carpetaBackups, nombre);
  if (path.dirname(path.resolve(ruta)) !== path.resolve(carpetaBackups))
    throw err.peticion('Nombre de copia no válido');
  return { nombre, ruta };
}

function marcadorRestauracion(ficheroDb) {
  if (!ficheroDb || ficheroDb === ':memory:') return null;
  return path.join(path.dirname(ficheroDb), 'tikeo.restaurar.json');
}

function leerMarcador(ficheroDb) {
  const marcador = marcadorRestauracion(ficheroDb);
  if (!marcador || !fs.existsSync(marcador)) return null;
  try { return { ...JSON.parse(fs.readFileSync(marcador, 'utf8')), marcador }; }
  catch { return { fichero: null, error: 'marcador ilegible', marcador }; }
}

const citarId = (nombre) => `"${String(nombre).replace(/"/g, '""')}"`;

// Restaura el contenido de `rutaCopia` dentro de la BD viva `ficheroDb`
// sin sustituir el fichero: ATTACH + una transacción que borra el
// esquema actual, recrea el de la copia y copia los datos. Es la vía
// fiable en Windows, donde borrar/renombrar el .db o su -wal/-shm da
// EPERM/EBUSY con cualquier handle residual. Si algo falla, ROLLBACK:
// la BD viva queda exactamente como estaba.
function restaurarContenido(ficheroDb, rutaCopia) {
  fs.mkdirSync(path.dirname(ficheroDb), { recursive: true });
  const viva = new DatabaseSync(ficheroDb);
  const sentencias = [];
  const preparar = (sql) => { const s = viva.prepare(sql); sentencias.push(s); return s; };
  const consultar = (sql, ...params) => preparar(sql).all(...params);
  const uno = (sql, ...params) => preparar(sql).get(...params);
  let adjunta = false;
  try {
    viva.exec('PRAGMA busy_timeout = 5000;');
    viva.exec('PRAGMA journal_mode = WAL;');
    preparar('ATTACH DATABASE ? AS copia').run(rutaCopia);
    adjunta = true;

    // Esquema de la copia, en orden de creación. Las tablas virtuales
    // (FTS y similares) tienen tablas sombra que no se pueden copiar
    // así; Tikeo no las usa y una copia con ellas se rechaza entera
    // antes de tocar la BD viva.
    const objetos = consultar(
      `SELECT type, name, tbl_name, sql FROM copia.sqlite_master
       WHERE name NOT LIKE 'sqlite_%' ORDER BY rowid`);
    if (objetos.some((o) => o.sql && /^CREATE\s+VIRTUAL\s+TABLE/i.test(o.sql)))
      throw new Error('la copia contiene tablas virtuales, que esta restauración no sabe copiar');
    const tablasCopia = objetos.filter((o) => o.type === 'table' && o.sql);
    const restoCopia = objetos.filter((o) => o.type !== 'table' && o.sql);
    const versionUsuario = uno('PRAGMA copia.user_version').user_version;
    const idAplicacion = uno('PRAGMA copia.application_id').application_id;
    const tieneSecuenciaCopia = !!uno(
      "SELECT 1 AS x FROM copia.sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'");

    // Columnas copiables de cada tabla: fuera las generadas (SQLite no
    // deja insertar en ellas; se recalculan solas).
    const columnasDe = new Map();
    for (const t of tablasCopia) {
      const cols = consultar(`PRAGMA copia.table_xinfo(${citarId(t.name)})`)
        .filter((c) => !c.hidden)
        .map((c) => c.name);
      columnasDe.set(t.name, cols);
    }

    // foreign_keys y legacy_alter_table solo se pueden cambiar fuera de
    // la transacción. Con FK desactivadas se puede borrar y recrear en
    // cualquier orden; la coherencia se verifica antes de confirmar.
    viva.exec('PRAGMA foreign_keys = OFF;');
    viva.exec('PRAGMA legacy_alter_table = ON;');
    viva.exec('BEGIN IMMEDIATE');
    try {
      const actuales = consultar(
        `SELECT type, name FROM main.sqlite_master
         WHERE name NOT LIKE 'sqlite_%' ORDER BY rowid DESC`);
      for (const tipo of ['trigger', 'view', 'table']) {
        for (const o of actuales.filter((x) => x.type === tipo))
          viva.exec(`DROP ${tipo.toUpperCase()} IF EXISTS main.${citarId(o.name)}`);
      }
      for (const t of tablasCopia) viva.exec(t.sql);
      for (const t of tablasCopia) {
        const cols = columnasDe.get(t.name).map(citarId).join(', ');
        viva.exec(`INSERT INTO main.${citarId(t.name)} (${cols}) SELECT ${cols} FROM copia.${citarId(t.name)}`);
      }
      // sqlite_sequence: conservar los contadores de AUTOINCREMENT de la
      // copia, no solo el máximo id presente tras copiar.
      const tieneSecuenciaViva = !!uno(
        "SELECT 1 AS x FROM main.sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'");
      if (tieneSecuenciaViva) {
        viva.exec('DELETE FROM main.sqlite_sequence');
        if (tieneSecuenciaCopia)
          viva.exec('INSERT INTO main.sqlite_sequence (name, seq) SELECT name, seq FROM copia.sqlite_sequence');
      }
      for (const o of restoCopia) viva.exec(o.sql);
      viva.exec(`PRAGMA main.user_version = ${Number(versionUsuario) || 0}`);
      viva.exec(`PRAGMA main.application_id = ${Number(idAplicacion) || 0}`);

      const violaciones = consultar('PRAGMA main.foreign_key_check');
      if (violaciones.length)
        throw new Error(`la copia tiene ${violaciones.length} filas que rompen claves foráneas`);
      const integridad = uno('PRAGMA main.integrity_check');
      const valorIntegridad = integridad && Object.values(integridad)[0];
      if (valorIntegridad !== 'ok')
        throw new Error(`integridad tras restaurar: ${valorIntegridad || 'desconocida'}`);
      viva.exec('COMMIT');
    } catch (e) {
      if (viva.isTransaction) { try { viva.exec('ROLLBACK'); } catch { /* el error principal es e */ } }
      throw e;
    }
    // Checkpoint: la restauración queda volcada en el fichero principal
    // y el WAL vacío; ningún dato viejo puede reaplicarse al reabrir.
    try { viva.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* la transacción ya confirmó */ }
  } finally {
    if (adjunta) { try { viva.exec('DETACH DATABASE copia'); } catch { /* cerrar igualmente */ } }
    for (const s of sentencias.reverse()) { try { s.close?.(); } catch { /* ya cerrada */ } }
    viva.close();
  }
}

// Se llama ANTES de abrir la BD al arrancar. Devuelve qué ha hecho.
function aplicarRestauracionPendiente(ficheroDb, carpetaBackups, registro = null) {
  const pendiente = leerMarcador(ficheroDb);
  if (!pendiente) return null;
  const { marcador } = pendiente;
  const apartar = (motivo) => {
    const destino = marcador.replace(/\.json$/, '.fallida.json');
    try {
      fs.writeFileSync(destino, JSON.stringify({ ...pendiente, marcador: undefined, error: motivo, fallida_en: ahora() }, null, 2));
      borrarSiExiste(marcador);
    } catch (e) {
      // Si ni apartar el marcador se puede, que al menos conste en el log
      // de arranque: al siguiente reinicio se reintentará la restauración.
      registro?.error(`No se pudo apartar el marcador de restauración (${marcador}): ${e.code || ''} ${e.message}`);
    }
    registro?.error(`Restauración pendiente descartada: ${motivo}`);
    return { aplicada: false, fichero: pendiente.fichero || null, error: motivo };
  };
  const motivoDe = (e) => `${e.code ? `${e.code}: ` : ''}${e.message}`;

  let ruta;
  try {
    ({ ruta } = rutaCopiaSegura(carpetaBackups, pendiente.fichero));
    if (!fs.existsSync(ruta)) throw new Error(`la copia ${pendiente.fichero} ya no existe`);
    resumenCopia(ruta); // valida antes de tocar la BD viva
  } catch (e) {
    return apartar(motivoDe(e));
  }

  try {
    // Contenido dentro de la BD viva (ATTACH + transacción), sin tocar
    // el fichero: en Windows sustituirlo choca con los bloqueos.
    restaurarContenido(ficheroDb, ruta);
    resumenCopia(ficheroDb); // la BD ya restaurada se lee y es válida
    // El marcador tiene que desaparecer sí o sí: si quedara, el siguiente
    // arranque restauraría otra vez encima de datos ya nuevos.
    borrarSiExiste(marcador);
    registro?.info(`Base de datos restaurada desde la copia ${pendiente.fichero} (copia previa: ${pendiente.copia_previa || 'sin copia previa'})`);
    return { aplicada: true, fichero: pendiente.fichero, copia_previa: pendiente.copia_previa || null };
  } catch (e) {
    return apartar(motivoDe(e));
  }
}

class ServicioSistema {
  constructor(db, { ficheroDb, carpetaBackups, carpetaDatos, versionApp, versionApi, actualizacion, puerto, ips, colaImpresion, registro, auditar }) {
    this.db = db;
    this.ficheroDb = ficheroDb;
    this.carpetaBackups = carpetaBackups;
    this.carpetaDatos = carpetaDatos || (ficheroDb && ficheroDb !== ':memory:' ? path.dirname(ficheroDb) : null);
    this.versionApp = versionApp || null;
    this.versionApi = versionApi;
    this.actualizacion = actualizacion || null; // función o null fuera del TPV
    this.puerto = puerto; // función: el puerto real se conoce tras escuchar
    this.ips = ips;
    this.colaImpresion = colaImpresion;
    this.registro = registro;
    this.auditar = auditar;
    this.arrancadoEn = Date.now();
  }

  // ---------- Copias ----------
  listarCopias() {
    if (!this.carpetaBackups) throw err.peticion('Copias de seguridad no configuradas');
    fs.mkdirSync(this.carpetaBackups, { recursive: true });
    const copias = fs.readdirSync(this.carpetaBackups)
      .filter((n) => n.toLowerCase().endsWith('.db'))
      .map((nombre) => {
        const ruta = path.join(this.carpetaBackups, nombre);
        const st = fs.statSync(ruta);
        let resumen = null;
        let error = null;
        try { resumen = resumenCopia(ruta); } catch (e) { error = e.message; }
        return {
          nombre,
          fecha: fechaHora(st.mtimeMs),
          antiguedad_horas: Math.round(((Date.now() - st.mtimeMs) / 3600000) * 10) / 10,
          tamano_bytes: st.size,
          automatica: nombre.startsWith('tikeo-auto-'),
          previa_a_restaurar: nombre.startsWith('tikeo-antes-de-restaurar-'),
          valida: !error,
          error,
          resumen,
        };
      })
      .sort((a, b) => b.fecha.localeCompare(a.fecha) || b.nombre.localeCompare(a.nombre));
    const pendiente = leerMarcador(this.ficheroDb);
    return {
      copias,
      restauracion_pendiente: pendiente
        ? { fichero: pendiente.fichero, copia_previa: pendiente.copia_previa || null, solicitada_en: pendiente.solicitada_en || null, requiere_reinicio: true }
        : null,
    };
  }

  crearCopia(ctx, prefijo = 'tikeo') {
    if (!this.carpetaBackups) throw err.peticion('Copias de seguridad no configuradas');
    fs.mkdirSync(this.carpetaBackups, { recursive: true });
    const sello = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    let nombre = `${prefijo}-${sello}.db`;
    let destino = path.join(this.carpetaBackups, nombre);
    for (let i = 2; fs.existsSync(destino); i++) {
      nombre = `${prefijo}-${sello}-${i}.db`;
      destino = path.join(this.carpetaBackups, nombre);
    }
    this.db.backup(destino);
    const st = fs.statSync(destino);
    let resumen = null;
    try { resumen = resumenCopia(destino); } catch { /* la copia recién hecha debería leerse; si no, se dice sin resumen */ }
    this.auditar?.(ctx, 'backup', 'copia', null, { fichero: nombre });
    this.registro?.info(`Copia de seguridad creada: ${nombre} (${st.size} bytes)`);
    // `fichero` con ruta completa por compatibilidad con la interfaz anterior.
    return { ok: true, nombre, fichero: destino, fecha: fechaHora(st.mtimeMs), tamano_bytes: st.size, resumen };
  }

  prepararRestauracion(datos, ctx) {
    if (datos?.confirmar !== true)
      throw err.peticion('Para restaurar hay que confirmar explícitamente (confirmar: true)');
    if (!this.ficheroDb || this.ficheroDb === ':memory:')
      throw err.peticion('Este servidor no usa una base de datos en fichero: no se puede restaurar');
    const { nombre, ruta } = rutaCopiaSegura(this.carpetaBackups, datos.fichero);
    if (!fs.existsSync(ruta)) throw err.noEncontrado(`No existe la copia ${nombre}`);
    let resumen;
    try { resumen = resumenCopia(ruta); }
    catch (e) { throw err.peticion(`La copia ${nombre} no es válida: ${e.message}`); }

    // Copia automática de lo actual antes de preparar nada.
    const previa = this.crearCopia(ctx, 'tikeo-antes-de-restaurar');

    const marcador = marcadorRestauracion(this.ficheroDb);
    const contenido = {
      fichero: nombre,
      copia_previa: previa.nombre,
      solicitada_en: ahora(),
      solicitada_por: ctx.usuario.nombre,
    };
    const temporal = `${marcador}.tmp-${process.pid}`;
    fs.writeFileSync(temporal, JSON.stringify(contenido, null, 2));
    reemplazarFichero(temporal, marcador);
    this.auditar?.(ctx, 'restaurar_preparada', 'copia', null, { fichero: nombre, copia_previa: previa.nombre });
    this.registro?.aviso(`Restauración preparada desde ${nombre}; se aplicará al reiniciar Tikeo. Copia previa de lo actual: ${previa.nombre}`);
    return {
      ok: true,
      fichero: nombre,
      resumen,
      copia_previa: previa.nombre,
      requiere_reinicio: true,
      mensaje: 'Restauración preparada. Cierra y vuelve a abrir Tikeo para aplicarla; hasta entonces se sigue trabajando con los datos actuales. Puedes cancelarla antes de reiniciar.',
    };
  }

  cancelarRestauracion(ctx) {
    const pendiente = leerMarcador(this.ficheroDb);
    if (!pendiente) throw err.conflicto('No hay ninguna restauración pendiente');
    borrarSiExiste(pendiente.marcador);
    this.auditar?.(ctx, 'restaurar_cancelada', 'copia', null, { fichero: pendiente.fichero });
    this.registro?.info(`Restauración pendiente cancelada (${pendiente.fichero})`);
    return { ok: true, fichero: pendiente.fichero };
  }

  // ---------- Estado ----------
  estado() {
    const db = this.db;
    const cfg = db.getConfig();
    const tamano = (ruta) => { try { return fs.statSync(ruta).size; } catch { return 0; } };
    const enFichero = this.ficheroDb && this.ficheroDb !== ':memory:';
    let ultimoBackup = null;
    if (this.carpetaBackups && fs.existsSync(this.carpetaBackups)) {
      const copias = fs.readdirSync(this.carpetaBackups)
        .filter((n) => n.toLowerCase().endsWith('.db'))
        .map((n) => ({ nombre: n, mtime: fs.statSync(path.join(this.carpetaBackups, n)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      if (copias.length) {
        ultimoBackup = {
          nombre: copias[0].nombre,
          fecha: fechaHora(copias[0].mtime),
          antiguedad_horas: Math.round(((Date.now() - copias[0].mtime) / 3600000) * 10) / 10,
          total_copias: copias.length,
        };
      }
    }
    const turno = db.get('SELECT * FROM turnos WHERE cerrado_en IS NULL ORDER BY id DESC LIMIT 1') || null;
    const pendiente = leerMarcador(this.ficheroDb);
    return {
      generado_en: ahora(),
      version_app: this.versionApp,
      actualizacion: this.actualizacion ? this.actualizacion() : null,
      version_api: this.versionApi,
      version_esquema: VERSION_ESQUEMA,
      migraciones: db.all('SELECT version, nombre, aplicada_en FROM migraciones ORDER BY version'),
      hora_servidor: ahora(),
      arrancado_en: fechaHora(this.arrancadoEn),
      ips: this.ips ? this.ips() : [],
      puerto: typeof this.puerto === 'function' ? this.puerto() : this.puerto,
      negocio: cfg.negocio_nombre || null,
      carpeta_datos: this.carpetaDatos ? path.basename(this.carpetaDatos) : null,
      fichero_db: enFichero ? path.basename(this.ficheroDb) : ':memory:',
      tamano_db_bytes: enFichero ? tamano(this.ficheroDb) + tamano(`${this.ficheroDb}-wal`) : null,
      ultimo_backup: ultimoBackup,
      restauracion_pendiente: pendiente
        ? { fichero: pendiente.fichero, copia_previa: pendiente.copia_previa || null, solicitada_en: pendiente.solicitada_en || null }
        : null,
      impresion: this.colaImpresion ? this.colaImpresion.resumen() : null,
      impresoras: db.all('SELECT id, nombre, tipo, direccion, es_tickets, es_cocina, activa FROM impresoras ORDER BY nombre'),
      dispositivos_recientes: db.all(
        `SELECT id, nombre, tipo, ultimo_acceso, ultima_ip, activo FROM dispositivos
         ORDER BY ultimo_acceso DESC LIMIT 10`),
      caja: turno
        ? { abierta: true, turno_id: turno.id, abierto_en: turno.abierto_en, fondo_inicial: turno.fondo_inicial }
        : { abierta: false },
    };
  }

  diagnostico() {
    const db = this.db;
    const cfg = db.getConfig();
    const cuenta = (tabla, donde = '') => {
      try { return db.get(`SELECT COUNT(*) AS n FROM ${tabla} ${donde}`).n; } catch { return null; }
    };
    const cola = this.colaImpresion ? this.colaImpresion.listar({ limite: 20 }) : null;
    return {
      generado_en: ahora(),
      estado: this.estado(),
      // Configuración no sensible: fuera NIF, dirección y teléfono.
      configuracion: {
        negocio_nombre: cfg.negocio_nombre || null,
        ticket_serie: cfg.ticket_serie || null,
        pedir_comensales: cfg.pedir_comensales || null,
        imprimir_ticket_al_cobrar: cfg.imprimir_ticket_al_cobrar || null,
        enviar_cocina_al_salir: cfg.enviar_cocina_al_salir || null,
      },
      conteos: {
        usuarios_activos: cuenta('usuarios', 'WHERE activo = 1'),
        productos_activos: cuenta('productos', 'WHERE activo = 1'),
        mesas_activas: cuenta('mesas', 'WHERE activa = 1'),
        pedidos_abiertos: cuenta('pedidos', "WHERE estado = 'abierto'"),
        pedidos_cobrados: cuenta('pedidos', "WHERE estado = 'cobrado'"),
        turnos: cuenta('turnos'),
        dispositivos: cuenta('dispositivos'),
      },
      impresion: cola ? {
        resumen: cola.resumen,
        // Sin el texto de los trabajos: puede llevar datos de clientes.
        trabajos_recientes: cola.trabajos.map(({ texto, opciones_json, ...resto }) => resto),
      } : null,
      copias: this.carpetaBackups ? this.listarCopias().copias.map(({ resumen, ...resto }) => resto) : [],
      logs: this.registro ? this.registro.ultimas(100) : [],
    };
  }
}

module.exports = { ServicioSistema, RegistroLogs, aplicarRestauracionPendiente, restaurarContenido, resumenCopia, rutaCopiaSegura, limpiar };
