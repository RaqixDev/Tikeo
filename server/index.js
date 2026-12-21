// Servidor de Tikeo: API REST + WebSocket + interfaz web.
// Corre dentro de la app de escritorio (Electron) en el TPV y escucha en la red local,
// para que los comanderos Android (u otros terminales) puedan conectarse por WiFi.
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { abrirBaseDatos } = require('./db');
const { Eventos } = require('./eventos');
const { Impresion } = require('./services/impresion');
const { ServicioPedidos, exigirRol } = require('./services/pedidos');
const { ServicioBarra } = require('./services/barra');
const { ServicioMenus } = require('./services/menus');
const { preciosZonaDe } = require('./services/preciosZona');
const { ServicioCaja } = require('./services/caja');
const { ServicioInformes } = require('./services/informes');
const { ServicioCocina } = require('./services/cocina');
const { ColaImpresion } = require('./services/colaImpresion');
const { ServicioSistema, RegistroLogs, aplicarRestauracionPendiente } = require('./services/sistema');
const { montarCrud } = require('./crud');
const { comprobarPin, nuevoToken, err, ErrorApi, entero, texto } = require('./util');

const VERSION_API = 1;

function ipsLocales() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i.address);
}

async function crearServidor({
  ficheroDb,
  puerto = 3001,
  host = '0.0.0.0',
  carpetaCliente = null,
  carpetaBackups = null,
  carpetaDatos = null,
  versionApp = null,
  actualizacion = null, // () => estado de autoactualización (solo Electron empaquetado)
  imprimirWindows = null,
  datosDemo = true,
  relojMenus = null, // hora inyectable para la franja de menús (tests)
  limiteLogin = {},
  colaImpresion: opcionesCola = {},
  log = console.log,
} = {}) {
  // Logs en la carpeta de datos (o junto a la BD) y restauración pendiente
  // ANTES de abrir la base de datos: nunca se sustituye con el servidor vivo.
  const datos = carpetaDatos || (ficheroDb && ficheroDb !== ':memory:' ? path.dirname(ficheroDb) : null);
  const registro = new RegistroLogs(datos ? path.join(datos, 'logs') : null);
  const logOriginal = log;
  log = (...args) => {
    const mensaje = args.map((a) => (a instanceof Error ? a.stack || a.message : String(a))).join(' ');
    registro.info(mensaje);
    logOriginal(...args);
  };
  if (ficheroDb && ficheroDb !== ':memory:')
    aplicarRestauracionPendiente(ficheroDb, carpetaBackups, registro);
  const db = abrirBaseDatos(ficheroDb, { datosDemo });
  const eventos = new Eventos();
  // Sin alAviso aquí: avisa la cola al primer fallo, para no duplicar toasts.
  const impresion = new Impresion({ imprimirWindows });
  const colaImpresion = new ColaImpresion(db, impresion, eventos, {
    ...opcionesCola,
    alAviso: opcionesCola.alAviso || ((m) => log(m)),
  });
  const pedidos = new ServicioPedidos(db, impresion, eventos, colaImpresion);
  const barra = new ServicioBarra(db, pedidos, eventos);
  const menus = new ServicioMenus(db, eventos, pedidos, { ahora: relojMenus || undefined });
  const caja = new ServicioCaja(db, impresion, eventos, pedidos);
  const informes = new ServicioInformes(db, pedidos);
  const cocina = new ServicioCocina(db, eventos, pedidos);
  const sistema = new ServicioSistema(db, {
    ficheroDb, carpetaBackups, carpetaDatos: datos,
    versionApp: versionApp || (() => { try { return require('../package.json').version; } catch { return null; } })(),
    versionApi: VERSION_API,
    actualizacion,
    puerto: () => servidor.puerto,
    ips: ipsLocales,
    colaImpresion,
    registro,
    auditar: (c, a, e, i, d) => pedidos.auditar(c, a, e, i, d),
  });

  // Freno a intentos de login por PIN: en memoria, por IP + usuario
  // (o solo IP si no se indica usuario). Tras 5 fallos en 10 minutos se
  // bloquea 5 minutos. `limiteLogin` permite ajustar los tiempos en tests
  // ({ maxIntentos, ventanaMs, bloqueoMs, ahora }) sin esperar de verdad.
  const loginLimite = {
    maxIntentos: limiteLogin.maxIntentos ?? 5,
    ventanaMs: limiteLogin.ventanaMs ?? 10 * 60 * 1000,
    bloqueoMs: limiteLogin.bloqueoMs ?? 5 * 60 * 1000,
    ahora: limiteLogin.ahora || (() => Date.now()),
  };
  const intentosLogin = new Map(); // clave -> { fallos: [ms], bloqueadoHasta: ms }
  const claveLogin = (req, usuarioId) => `${req.ip || ''}|${usuarioId ?? ''}`;
  const registroLogin = (clave) => {
    const t = loginLimite.ahora();
    let r = intentosLogin.get(clave);
    if (!r) { r = { fallos: [], bloqueadoHasta: 0 }; intentosLogin.set(clave, r); }
    r.fallos = r.fallos.filter((f) => t - f < loginLimite.ventanaMs);
    if (r.bloqueadoHasta <= t && !r.fallos.length) intentosLogin.delete(clave);
    return r;
  };
  const comprobarBloqueoLogin = (req, clave) => {
    const r = registroLogin(clave);
    const restante = r.bloqueadoHasta - loginLimite.ahora();
    if (restante <= 0) return;
    const segundos = Math.ceil(restante / 1000);
    const minutos = Math.ceil(segundos / 60);
    req.res?.set('Retry-After', String(segundos));
    throw err.demasiadosIntentos(
      `Demasiados intentos de acceso. Espera ${minutos} ${minutos === 1 ? 'minuto' : 'minutos'} y vuelve a intentarlo`
    );
  };

  // ---------- Sesiones ----------
  const validarToken = (token) => {
    if (!token) return null;
    const s = db.get(
      `SELECT s.token, s.dispositivo_id, u.id, u.nombre, u.rol, u.color FROM sesiones s
       JOIN usuarios u ON u.id = s.usuario_id WHERE s.token = ? AND u.activo = 1`,
      token
    );
    return s || null;
  };

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '2mb' }));

  // CORS abierto en la red local (comanderos, futuras apps web)
  app.use('/api', (req, res, next) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Dispositivo');
    res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  const api = express.Router();

  // ---------- Rutas públicas ----------
  api.get('/info', (req, res) => {
    const cfg = db.getConfig();
    res.json({ app: 'Tikeo', version_api: VERSION_API, negocio: cfg.negocio_nombre, ips: ipsLocales(), puerto: servidor.puerto });
  });

  // Lista de usuarios para la pantalla de acceso (sin datos sensibles)
  api.get('/auth/usuarios', (req, res) => {
    res.json(db.all('SELECT id, nombre, color, rol FROM usuarios WHERE activo = 1 ORDER BY nombre'));
  });

  // { pin, usuario_id?, dispositivo_id?, dispositivo_nombre?, dispositivo_tipo? }
  api.post('/auth/login', (req, res) => {
    const { pin, usuario_id } = req.body || {};
    if (!pin) throw err.peticion('Introduce el PIN');
    const clave = claveLogin(req, usuario_id);
    comprobarBloqueoLogin(req, clave);
    const candidatos = usuario_id
      ? db.all('SELECT * FROM usuarios WHERE id = ? AND activo = 1', Number(usuario_id))
      : db.all('SELECT * FROM usuarios WHERE activo = 1');
    const u = candidatos.find((c) => comprobarPin(pin, c.pin_hash));
    if (!u) {
      const r = registroLogin(clave);
      r.fallos.push(loginLimite.ahora());
      intentosLogin.set(clave, r);
      if (r.fallos.length >= loginLimite.maxIntentos) {
        r.bloqueadoHasta = loginLimite.ahora() + loginLimite.bloqueoMs;
        r.fallos = [];
        comprobarBloqueoLogin(req, clave); // responde 429 ya en el intento que bloquea
      }
      registro.aviso(`Intento de acceso fallido (usuario ${usuario_id ?? 'sin indicar'}, IP ${req.ip || 'desconocida'})`);
      throw err.noAutorizado('PIN incorrecto');
    }

    let dispositivoId = entero(req.body.dispositivo_id, 'dispositivo_id', { opcional: true });
    if (dispositivoId) {
      const d = db.get('SELECT * FROM dispositivos WHERE id = ?', dispositivoId);
      if (!d) dispositivoId = null;
      else if (!d.activo) throw err.prohibido('Este terminal está desactivado. Consulta con el administrador.');
    }
    if (!dispositivoId) {
      const nombre = texto(req.body.dispositivo_nombre, 'dispositivo_nombre', { opcional: true, max: 60 }) || `Terminal ${req.ip}`;
      const tipo = ['tpv', 'comandero', 'otro'].includes(req.body.dispositivo_tipo) ? req.body.dispositivo_tipo : 'comandero';
      dispositivoId = db.run('INSERT INTO dispositivos (nombre, tipo) VALUES (?, ?)', nombre, tipo).id;
    }
    db.run("UPDATE dispositivos SET ultimo_acceso = datetime('now','localtime'), ultima_ip = ? WHERE id = ?", req.ip, dispositivoId);
    const token = nuevoToken();
    db.run('INSERT INTO sesiones (token, usuario_id, dispositivo_id) VALUES (?, ?, ?)', token, u.id, dispositivoId);
    // limpieza de sesiones antiguas
    db.run("DELETE FROM sesiones WHERE ultimo_uso < datetime('now','localtime','-30 days')");
    intentosLogin.delete(clave); // un acceso correcto limpia el contador
    res.json({ token, dispositivo_id: dispositivoId, usuario: { id: u.id, nombre: u.nombre, rol: u.rol, color: u.color } });
  });

  // ---------- Autenticación ----------
  api.use((req, res, next) => {
    const token = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const s = validarToken(token);
    if (!s) throw err.noAutorizado();
    db.run("UPDATE sesiones SET ultimo_uso = datetime('now','localtime') WHERE token = ?", token);
    req.ctx = { usuario: { id: s.id, nombre: s.nombre, rol: s.rol, color: s.color }, dispositivo_id: s.dispositivo_id, token };
    next();
  });

  api.post('/auth/logout', (req, res) => {
    db.run('DELETE FROM sesiones WHERE token = ?', req.ctx.token);
    res.json({ ok: true });
  });
  api.get('/auth/yo', (req, res) => res.json(req.ctx));

  // ---------- Catálogo completo (pensado para la sincronización de comanderos) ----------
  // GET /api/catalogo?desde=YYYY-MM-DD HH:MM:SS  -> solo lo modificado desde esa fecha (incluye desactivados)
  api.get('/catalogo', (req, res) => {
    const desde = req.query.desde;
    const sel = (tabla, activo, orden) =>
      desde
        ? db.all(`SELECT * FROM ${tabla} WHERE actualizado_en > ? ORDER BY ${orden}`, desde)
        : db.all(`SELECT * FROM ${tabla} WHERE ${activo} = 1 ORDER BY ${orden}`);
    const productos = sel('productos', 'activo', 'orden, nombre');
    const rel = db.all('SELECT producto_id, grupo_id FROM producto_grupos_modificadores');
    const familiasCat = sel('familias', 'activa', 'orden, nombre');
    const estacionesCocina = new Set(db.all(
      'SELECT id FROM impresoras WHERE activa = 1 AND es_tickets = 0 AND es_cocina = 1'
    ).map((i) => i.id));
    const impresoraFamilia = new Map(familiasCat.map((f) => [f.id, f.impresora_id]));
    for (const p of productos) {
      p.grupos_modificadores = rel.filter((r) => r.producto_id === p.id).map((r) => r.grupo_id);
      p.precios_zona = preciosZonaDe(db, 'producto_precios_zona', 'producto_id', p.id);
      // Desde Barra sale solo a cocina al tocarlo (bebidas no).
      p.a_cocina = estacionesCocina.has(p.impresora_id ?? impresoraFamilia.get(p.familia_id)) ? 1 : 0;
    }
    res.json({
      generado_en: db.get("SELECT datetime('now','localtime') AS t").t,
      incremental: !!desde,
      familias: familiasCat,
      productos,
      grupos_modificadores: sel('grupos_modificadores', 'activo', 'orden, nombre'),
      modificadores: sel('modificadores', 'activo', 'grupo_id, orden, nombre'),
      impuestos: sel('impuestos', 'activo', 'porcentaje'),
      metodos_pago: sel('metodos_pago', 'activo', 'orden, nombre'),
      zonas: sel('zonas', 'activa', 'orden, nombre'),
      // Menús activos con grupos/productos y disponible_ahora; en
      // incremental, los cambiados desde `desde` (incluidos desactivados).
      menus: menus.listarCatalogo(desde || null),
    });
  });

  // ---------- Sala: zonas + mesas con el estado de su cuenta ----------
  api.get('/sala', (req, res) => {
    const zonas = db.all('SELECT * FROM zonas WHERE activa = 1 ORDER BY orden, nombre');
    const mesas = db.all(
      `SELECT m.*, p.id AS pedido_id, p.total, p.comensales, p.abierto_en, p.cuenta_impresa, p.version,
              u.nombre AS usuario_nombre, u.color AS usuario_color,
              (SELECT COUNT(*) FROM lineas_pedido l WHERE l.pedido_id = p.id AND l.estado = 'pendiente' AND l.menu_es_base = 0) AS pendientes,
              (SELECT COALESCE(SUM(importe),0) FROM pagos WHERE pedido_id = p.id) AS pagado
       FROM mesas m
       LEFT JOIN pedidos p ON p.mesa_id = m.id AND p.estado = 'abierto'
       LEFT JOIN usuarios u ON u.id = p.usuario_id
       WHERE m.activa = 1 ORDER BY m.zona_id, m.id`
    );
    // Ventas sin mesa: los grupos de barra NO van aquí (tienen su pantalla),
    // pero su total sí cuenta en el abierto de sala vía `barra`.
    const sinMesa = db.all(
      `SELECT p.id AS pedido_id, p.nombre, p.total, p.abierto_en, p.version, u.nombre AS usuario_nombre
       FROM pedidos p LEFT JOIN usuarios u ON u.id = p.usuario_id
       WHERE p.estado = 'abierto' AND p.mesa_id IS NULL AND p.barra_numero IS NULL ORDER BY p.abierto_en`
    );
    const resumenBarra = db.get(
      `SELECT COUNT(*) AS grupos, COALESCE(SUM(total),0) AS total FROM pedidos
       WHERE estado = 'abierto' AND barra_numero IS NOT NULL`
    );
    res.json({
      zonas: zonas.map((z) => ({ ...z, mesas: mesas.filter((m) => m.zona_id === z.id) })),
      sin_mesa: sinMesa,
      barra: resumenBarra,
    });
  });

  // ---------- Barra por grupos ----------
  // Una cuenta por grupo (pedido sin mesa con barra_numero). Cobrar, pasar
  // a mesa o partir reutilizan las rutas de /pedidos tal cual; añadir y
  // corregir tienen ruta propia porque lo de cocina sale solo al tocarlo
  // y su corrección avisa a cocina.
  api.get('/barra', (req, res) => res.json(barra.listar()));
  api.post('/barra/grupos', (req, res) => res.status(201).json(barra.crear(req.body || {}, req.ctx)));
  api.get('/barra/favoritos', (req, res) => res.json(barra.favoritos(req.query.limite)));
  api.post('/barra/grupos/:id/lineas', async (req, res) =>
    res.json(await barra.agregarLineas(entero(req.params.id, 'id'), req.body?.lineas, req.ctx)));
  api.post('/barra/grupos/:id/quitar', async (req, res) =>
    res.json(await barra.quitarUna(entero(req.params.id, 'id'), req.body?.linea_id, req.ctx)));

  // ---------- Pedidos ----------
  const id = (req) => entero(req.params.id, 'id');
  api.get('/pedidos', (req, res) => res.json(req.query.estado === 'cerrado' ? pedidos.historial(req.query) : pedidos.listarAbiertos()));
  api.post('/pedidos', (req, res) => res.status(201).json(pedidos.crear(req.body || {}, req.ctx)));
  api.get('/pedidos/:id', (req, res) => res.json(pedidos.obtener(id(req))));
  api.patch('/pedidos/:id', (req, res) => res.json(pedidos.actualizar(id(req), req.body || {}, req.ctx)));
  api.post('/pedidos/:id/lineas', (req, res) => res.json(pedidos.agregarLineas(id(req), req.body?.lineas, req.ctx)));
  // Añadir menús del día: { menu_id, elecciones: [...] } o varias instancias
  // atómicas { menu_id, instancias: [{ elecciones: [...] }, ...] }, forzar?
  api.post('/pedidos/:id/menus', (req, res) => res.json(menus.agregarAPedido(id(req), req.body || {}, req.ctx)));

  // ---------- Menús del día ----------
  // Listar activos puede cualquier usuario; ver desactivados (?todos=1),
  // crear, editar, desactivar y duplicar exige encargado.
  api.get('/menus', (req, res) =>
    res.json(menus.listar({ todos: ['1', 'true', 'si', 'sí'].includes(String(req.query.todos).toLowerCase()) }, req.ctx)));
  api.get('/menus/:id', (req, res) => res.json(menus.obtener(id(req))));
  api.post('/menus', (req, res) => res.status(201).json(menus.crear(req.body || {}, req.ctx)));
  api.put('/menus/:id', (req, res) => res.json(menus.actualizar(id(req), req.body || {}, req.ctx)));
  api.delete('/menus/:id', (req, res) => res.json(menus.desactivar(id(req), req.ctx)));
  api.post('/menus/:id/duplicar', (req, res) => res.status(201).json(menus.duplicar(id(req), req.ctx)));
  api.patch('/pedidos/:id/lineas/:linea', (req, res) =>
    res.json(pedidos.modificarLinea(entero(req.params.linea, 'linea'), req.body || {}, req.ctx)));
  // Cambiar un plato ya enviado a cocina (una unidad): opciones del mismo
  // grupo del menú o de la misma familia, y el cambio atómico con comanda
  // CAMBIO. Listo exige encargado y confirmar_listo: true.
  api.get('/pedidos/:id/lineas/:linea/cambio', (req, res) =>
    res.json(pedidos.opcionesCambio(id(req), entero(req.params.linea, 'linea'), req.ctx)));
  api.post('/pedidos/:id/lineas/:linea/cambio', async (req, res) =>
    res.json(await pedidos.cambiarLineaEnviada(id(req), entero(req.params.linea, 'linea'), req.body || {}, req.ctx)));
  api.delete('/pedidos/:id/lineas/:linea', (req, res) =>
    res.json(pedidos.eliminarLinea(entero(req.params.linea, 'linea'), req.query.motivo || req.body?.motivo, req.ctx)));
  api.post('/pedidos/:id/enviar', async (req, res) => res.json(await pedidos.enviarCocina(id(req), req.ctx, req.body || {})));
  api.post('/pedidos/:id/marchar', async (req, res) => res.json(await pedidos.marchar(id(req), req.body || {}, req.ctx)));
  api.post('/pedidos/:id/mover/previsualizar', (req, res) => res.json(pedidos.previsualizarMover(id(req), req.body || {})));
  api.post('/pedidos/:id/mover', (req, res) => res.json(pedidos.mover(id(req), req.body || {}, req.ctx)));
  api.post('/pedidos/:id/cuenta', async (req, res) => res.json(await pedidos.imprimirCuenta(id(req), req.ctx)));
  api.post('/pedidos/:id/cobrar', async (req, res) => res.json(await pedidos.cobrar(id(req), req.body || {}, req.ctx)));
  api.post('/pedidos/:id/anular', (req, res) => res.json(pedidos.anular(id(req), req.body?.motivo, req.ctx)));
  api.post('/pedidos/:id/rectificar', (req, res) => res.json(pedidos.rectificar(id(req), req.body || {}, req.ctx)));
  api.get('/pedidos/:id/ticket', (req, res) => {
    const p = pedidos.obtener(id(req));
    res.json({ texto: pedidos.textoTicket(p, { proforma: p.estado === 'abierto' }) });
  });
  api.post('/pedidos/:id/reimprimir', async (req, res) => {
    const p = pedidos.obtener(id(req));
    const txt = pedidos.textoTicket(p, { proforma: p.estado === 'abierto' });
    const resultado = await pedidos.imprimirEnCola({
      impresora: pedidos.impresoraTickets(), texto: txt,
      tipo: p.estado === 'abierto' ? 'cuenta' : 'ticket', pedido_id: p.id, ctx: req.ctx,
      descripcion: pedidos.descripcionPedido(p, p.estado === 'abierto' ? 'cuenta (reimpresión)' : `ticket ${p.serie}-${p.numero} (reimpresión)`),
    });
    res.json({ texto: txt, ...resultado });
  });
  api.post('/pedidos/:id/reimprimir-comanda', async (req, res) =>
    res.json(await pedidos.reimprimirComanda(id(req), req.body || {}, req.ctx)));
  api.post('/cajon', async (req, res) => {
    pedidos.auditar(req.ctx, 'abrir_cajon', null, null, null);
    res.json(await pedidos.abrirCajon(req.ctx));
  });

  // ---------- Cola de impresión ----------
  // Ver y reintentar puede hacerlo cualquier usuario autenticado (es quien
  // está delante de la impresora); cancelar un trabajo exige encargado,
  // porque es renunciar a que ese papel salga.
  api.get('/impresion/trabajos', (req, res) => res.json(colaImpresion.listar(req.query)));
  api.post('/impresion/trabajos/:id/reintentar', async (req, res) =>
    res.json(await colaImpresion.reintentar(id(req), req.ctx, (c, a, e, i, d) => pedidos.auditar(c, a, e, i, d))));
  api.post('/impresion/trabajos/:id/cancelar', (req, res) => {
    exigirRol(req.ctx, 'encargado', 'cancelar trabajos de impresión');
    res.json(colaImpresion.cancelar(id(req), req.ctx, (c, a, e, i, d) => pedidos.auditar(c, a, e, i, d)));
  });

  // ---------- Cocina (KDS) ----------
  // Cualquier usuario autenticado puede ver la pantalla y avanzar estados:
  // cocinar no requiere ser encargado.
  api.get('/cocina', (req, res) => res.json(cocina.listar(req.query)));
  // Grupo visual de la tarjeta («2× Croquetas»): varias líneas a la vez.
  api.post('/cocina/lineas/estado', (req, res) =>
    res.json(cocina.cambiarEstadoLineas(req.body || {}, req.ctx)));
  api.post('/cocina/lineas/:id/estado', (req, res) =>
    res.json(cocina.cambiarEstadoLinea(entero(req.params.id, 'id'), req.body || {}, req.ctx)));
  api.post('/cocina/tarjeta/estado', (req, res) => res.json(cocina.cambiarEstadoTarjeta(req.body || {}, req.ctx)));

  // ---------- Caja ----------
  api.get('/caja', (req, res) => res.json(caja.actual()));
  api.post('/caja/abrir', (req, res) => res.json(caja.abrir(req.body || {}, req.ctx)));
  api.post('/caja/movimientos', (req, res) => res.json(caja.movimiento(req.body || {}, req.ctx)));
  api.post('/caja/cerrar', async (req, res) => res.json(await caja.cerrar(req.body || {}, req.ctx)));
  api.get('/caja/turnos', (req, res) => {
    exigirRol(req.ctx, 'encargado', 'ver los turnos');
    res.json(caja.listarTurnos());
  });
  api.get('/caja/turnos/:id/informe', (req, res) => {
    exigirRol(req.ctx, 'encargado', 'ver informes');
    const t = db.get('SELECT * FROM turnos WHERE id = ?', id(req));
    if (!t) throw err.noEncontrado('Turno no encontrado');
    const inf = t.resumen_json ? JSON.parse(t.resumen_json) : caja.informe(t.id);
    res.json({ informe: inf, texto: caja.textoInforme(t, inf, t.cerrado_en ? 'Z' : 'X') });
  });
  api.post('/caja/turnos/:id/imprimir', async (req, res) => {
    const t = db.get('SELECT * FROM turnos WHERE id = ?', id(req));
    if (!t) throw err.noEncontrado('Turno no encontrado');
    const inf = t.resumen_json ? JSON.parse(t.resumen_json) : caja.informe(t.id);
    res.json(await pedidos.imprimirEnCola({
      impresora: pedidos.impresoraTickets(),
      texto: caja.textoInforme(t, inf, t.cerrado_en ? 'Z' : 'X'),
      tipo: 'informe', ctx: req.ctx,
      descripcion: `Informe ${t.cerrado_en ? 'Z' : 'X'} · turno ${t.id}`,
    }));
  });

  // ---------- Informes por fechas ----------
  api.get('/informes/periodo', (req, res) => res.json(informes.informePeriodo(req.query, req.ctx)));
  api.get('/informes/periodo/resumen.csv', (req, res) => {
    const csv = informes.csvResumen(req.query, req.ctx);
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${csv.nombre}"`);
    res.send(csv.contenido);
  });
  api.get('/informes/periodo/tickets.csv', (req, res) => {
    const csv = informes.csvTickets(req.query, req.ctx);
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${csv.nombre}"`);
    res.send(csv.contenido);
  });

  // ---------- Configuración ----------
  api.get('/config', (req, res) => res.json(db.getConfig()));
  api.put('/config', (req, res) => {
    exigirRol(req.ctx, 'admin', 'cambiar la configuración');
    const editables = [
      'negocio_nombre', 'negocio_razon_social', 'negocio_nif', 'negocio_direccion', 'negocio_telefono',
      'ticket_cabecera', 'ticket_pie', 'ticket_serie', 'pedir_comensales', 'imprimir_ticket_al_cobrar', 'enviar_cocina_al_salir',
    ];
    db.tx(() => { for (const k of editables) if (req.body?.[k] !== undefined) db.setConfig(k, req.body[k]); });
    eventos.emitir('config', {});
    res.json(db.getConfig());
  });

  // ---------- Copias de seguridad y estado del sistema ----------
  // Copias/restauración/logs/diagnóstico: solo administrador. El estado
  // general lo puede ver también un encargado.
  api.post('/backup', (req, res) => {
    exigirRol(req.ctx, 'admin', 'hacer copias de seguridad');
    res.json(sistema.crearCopia(req.ctx));
  });
  api.get('/backups', (req, res) => {
    exigirRol(req.ctx, 'admin', 'ver las copias de seguridad');
    res.json(sistema.listarCopias());
  });
  api.post('/backups/restaurar', (req, res) => {
    exigirRol(req.ctx, 'admin', 'restaurar copias de seguridad');
    res.json(sistema.prepararRestauracion(req.body || {}, req.ctx));
  });
  api.post('/backups/restaurar/cancelar', (req, res) => {
    exigirRol(req.ctx, 'admin', 'cancelar la restauración');
    res.json(sistema.cancelarRestauracion(req.ctx));
  });
  api.get('/sistema', (req, res) => {
    exigirRol(req.ctx, 'encargado', 'ver el estado del sistema');
    res.json(sistema.estado());
  });
  api.get('/sistema/logs', (req, res) => {
    exigirRol(req.ctx, 'admin', 'ver los logs del sistema');
    res.json({ lineas: registro.ultimas(req.query.limite) });
  });
  api.get('/sistema/diagnostico', (req, res) => {
    exigirRol(req.ctx, 'admin', 'exportar el diagnóstico');
    res.set('Content-Disposition', 'attachment; filename="tikeo-diagnostico.json"');
    res.json(sistema.diagnostico());
  });

  api.get('/auditoria', (req, res) => {
    exigirRol(req.ctx, 'encargado', 'ver el registro de acciones');
    res.json(db.all(
      `SELECT a.*, u.nombre AS usuario_nombre FROM auditoria a LEFT JOIN usuarios u ON u.id = a.usuario_id
       ORDER BY a.id DESC LIMIT 300`));
  });

  api.post('/impresoras/:id/prueba', async (req, res) => {
    exigirRol(req.ctx, 'admin', 'probar impresoras');
    const imp = db.get('SELECT * FROM impresoras WHERE id = ?', id(req));
    if (!imp) throw err.noEncontrado('Impresora no encontrada');
    const ancho = imp.ancho_caracteres;
    const txt = ['Tikeo - pagina de prueba', '-'.repeat(ancho), `Impresora: ${imp.nombre}`, `Ancho: ${ancho} caracteres`,
      'Acentos: áéíóú ñÑ ¿? ¡! €', '1234567890'.repeat(Math.ceil(ancho / 10)).slice(0, ancho), '-'.repeat(ancho)].join('\n');
    // La prueba también pasa por la cola, forzando activa para poder probar
    // una impresora recién creada o desactivada.
    res.json(await pedidos.imprimirEnCola({
      impresora: { ...imp, activa: 1 }, texto: txt, tipo: 'prueba', ctx: req.ctx,
      descripcion: `Página de prueba · ${imp.nombre}`,
    }));
  });

  montarCrud(api, { db, eventos });

  app.use('/api', api);
  app.use('/api', (req, res) => res.status(404).json({ error: 'Ruta no encontrada', codigo: 'no_encontrado' }));

  // Interfaz web (la misma que usa el TPV): también accesible desde un navegador de la red local.
  if (carpetaCliente && fs.existsSync(carpetaCliente)) {
    app.use(express.static(carpetaCliente));
    app.get(/^\/(?!api|ws).*/, (req, res) => res.sendFile(path.join(carpetaCliente, 'index.html')));
  }

  // Errores -> JSON { error, codigo }
  app.use((e, req, res, next) => {
    if (e instanceof ErrorApi) return res.status(e.estado).json({ error: e.message, codigo: e.codigo });
    if (e.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON no válido', codigo: 'peticion_invalida' });
    if (String(e.message).includes('UNIQUE constraint failed: pedidos.barra_numero'))
      return res.status(409).json({ error: 'Ese número de barra ya está en uso', codigo: 'conflicto' });
    if (String(e.message).includes('UNIQUE constraint failed: pedidos.mesa_id'))
      return res.status(409).json({ error: 'La mesa ya tiene una cuenta abierta', codigo: 'conflicto' });
    if (String(e.message).includes('FOREIGN KEY constraint failed'))
      return res.status(400).json({ error: 'Referencia a un elemento que no existe', codigo: 'peticion_invalida' });
    registro.error(`Error en ${req.method} ${req.url}: ${e.stack || e.message}`);
    logOriginal('Error en', req.method, req.url, e);
    res.status(500).json({ error: 'Error interno del servidor', codigo: 'error_interno' });
  });

  const httpServer = http.createServer(app);
  eventos.conectar(httpServer, validarToken);

  const servidor = {
    app, db, eventos, pedidos, barra, menus, caja, informes, cocina, colaImpresion, sistema, registro, puerto,
    ips: ipsLocales,
    cerrar: () => new Promise((resolve) => {
      colaImpresion.cerrar();
      eventos.cerrar();
      httpServer.close(() => { db.close(); resolve(); });
      httpServer.closeAllConnections?.();
    }),
  };

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(puerto, host, () => {
      servidor.puerto = httpServer.address().port;
      resolve();
    });
  });
  registro.info(`Tikeo escuchando en http://localhost:${servidor.puerto}  (red local: ${ipsLocales().map((ip) => `http://${ip}:${servidor.puerto}`).join(', ') || '-'})`);
  logOriginal(`Tikeo escuchando en http://localhost:${servidor.puerto}`);
  return servidor;
}

module.exports = { crearServidor, VERSION_API };
