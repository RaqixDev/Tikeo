// Menú del día (0.3a): precio cerrado con elecciones por grupo/tiempo,
// ofrecido solo en su franja (días + horas).
//
// Al añadir un menú a un pedido se crea una instancia inseparable:
//  - línea base: producto_id NULL, nombre y precio cerrado del menú, IVA del
//    menú, cantidad 1, tiempo 1, sin impresora y ya «enviado/servido», para
//    que no aparezca en cocina (KDS) ni cuente como pendiente de enviar.
//  - una línea por elección: producto real, precio_unitario = suplemento
//    (0 si no tiene), IVA del plato, tiempo del grupo e impresora del
//    producto/familia. Va a cocina/barra y se marcha como cualquier línea.
// Todo es copia (snapshot): cambiar mañana el menú o la carta no altera lo
// ya pedido. El dinero vive en la base y los suplementos, así que totales,
// desglose de IVA, caja e informes cuadran sin doble conteo.
const crypto = require('node:crypto');
const { err, entero, numero, texto, bool, ahora, validarTiempo } = require('../util');
const { tieneRol, exigirRol } = require('./pedidos');
const { precioMenuZona, zonaDePedido, preciosZonaDe } = require('./preciosZona');

const NOMBRES_DIA = ['L', 'M', 'X', 'J', 'V', 'S', 'D']; // lunes=1 .. domingo=7

// Día de la semana lunes=1 .. domingo=7 (getDay: domingo=0).
const diaSemana = (fecha) => ((fecha.getDay() + 6) % 7) + 1;
const horaTexto = (fecha) =>
  `${String(fecha.getHours()).padStart(2, '0')}:${String(fecha.getMinutes()).padStart(2, '0')}`;

// ¿Se ofrece el menú en esa fecha/hora? Sin horas, todo el día. La hora
// «hasta» es excluida (13:00-16:00 deja de ofrecerse a las 16:00). Una
// franja con hasta < desde cruza la medianoche (20:00-02:00): pasada la
// medianoche manda el día anterior, que es cuando empezó el servicio.
function disponibleEn(menu, fecha) {
  const dias = String(menu.dias || '').split(',').map(Number).filter((d) => d >= 1 && d <= 7);
  const hoy = diaSemana(fecha);
  if (!menu.hora_desde || !menu.hora_hasta) return dias.includes(hoy);
  const t = horaTexto(fecha);
  if (menu.hora_desde < menu.hora_hasta)
    return dias.includes(hoy) && t >= menu.hora_desde && t < menu.hora_hasta;
  if (t >= menu.hora_desde) return dias.includes(hoy);
  if (t < menu.hora_hasta) return dias.includes(hoy === 1 ? 7 : hoy - 1);
  return false;
}

function describirFranja(menu) {
  const dias = String(menu.dias || '').split(',').map(Number)
    .filter((d) => d >= 1 && d <= 7).map((d) => NOMBRES_DIA[d - 1]).join('-');
  return menu.hora_desde && menu.hora_hasta ? `${dias} ${menu.hora_desde}-${menu.hora_hasta}` : dias;
}

// ---------- Validación de la configuración ----------

function validarDias(v) {
  const lista = Array.isArray(v) ? v : String(v ?? '').split(',');
  const dias = [...new Set(lista.map((d) => Number(String(d).trim())).filter((d) => d !== 0 || String(d).trim() !== ''))];
  if (!dias.length || dias.some((d) => !Number.isInteger(d) || d < 1 || d > 7))
    throw err.peticion('Los días del menú deben ser una lista de 1 (lunes) a 7 (domingo), p. ej. "1,2,3,4,5"');
  return dias.sort((a, b) => a - b).join(',');
}

function validarHora(v, nombre) {
  if (v === undefined || v === null || v === '') return null;
  const t = String(v).trim();
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t))
    throw err.peticion(`${nombre} debe ser una hora HH:MM (p. ej. 13:00)`);
  return t;
}

function validarFranja(desde, hasta) {
  if ((desde === null) !== (hasta === null))
    throw err.peticion('Indica hora_desde y hora_hasta, o ninguna de las dos (todo el día)');
  if (desde !== null && desde === hasta)
    throw err.peticion('hora_desde y hora_hasta no pueden ser la misma hora');
}

class ServicioMenus {
  // `ahora` inyectable (devuelve Date o ms) para poder probar franjas sin
  // depender de la hora real a la que corran los tests.
  constructor(db, eventos, pedidos, { ahora: reloj } = {}) {
    this.db = db;
    this.eventos = eventos;
    this.pedidos = pedidos;
    this.reloj = reloj || (() => new Date());
  }

  fechaActual() {
    const f = this.reloj();
    return f instanceof Date ? f : new Date(f);
  }

  disponibleAhora(menu) {
    return disponibleEn(menu, this.fechaActual());
  }

  // ---------- Lectura ----------

  // Menús con sus grupos y productos (con disponible/precio actuales del
  // producto, para pintar agotados y suplementos). Por defecto solo activos;
  // con `todos` también los desactivados (Gestión, requiere encargado).
  listar({ todos = false } = {}, ctx = null) {
    if (todos && ctx) exigirRol(ctx, 'encargado', 'ver los menús desactivados');
    const filas = this.db.all(
      `SELECT * FROM menus ${todos ? '' : 'WHERE activo = 1'} ORDER BY orden, nombre`
    );
    return filas.map((m) => this.conGrupos(m));
  }

  // Para GET /api/catalogo: sin `desde`, los activos; con `desde`, solo los
  // cambiados desde entonces, incluidos desactivados (activo = 0), igual que
  // el resto del catálogo. Tocar grupos/productos actualiza actualizado_en.
  listarCatalogo(desde = null) {
    const filas = desde
      ? this.db.all('SELECT * FROM menus WHERE actualizado_en > ? ORDER BY orden, nombre', desde)
      : this.db.all('SELECT * FROM menus WHERE activo = 1 ORDER BY orden, nombre');
    return filas.map((m) => this.conGrupos(m));
  }

  obtener(id) {
    const m = this.db.get('SELECT * FROM menus WHERE id = ?', id);
    if (!m) throw err.noEncontrado('Menú no encontrado');
    return this.conGrupos(m);
  }

  conGrupos(menu) {
    const grupos = this.db.all(
      'SELECT * FROM menu_grupos WHERE menu_id = ? ORDER BY orden, id', menu.id
    );
    for (const g of grupos) {
      g.productos = this.db.all(
        `SELECT mgp.producto_id, mgp.suplemento, mgp.orden,
                p.nombre, p.nombre_corto, p.precio, p.disponible, p.activo,
                i.porcentaje AS impuesto_pct
         FROM menu_grupo_productos mgp
         JOIN productos p ON p.id = mgp.producto_id
         LEFT JOIN impuestos i ON i.id = p.impuesto_id
         WHERE mgp.grupo_id = ? ORDER BY mgp.orden, p.nombre`,
        g.id
      );
    }
    return { ...menu, precios_zona: preciosZonaDe(this.db, 'menu_precios_zona', 'menu_id', menu.id),
      disponible_ahora: this.disponibleAhora(menu), grupos };
  }

  // ---------- Configuración (encargado) ----------

  // Valida y normaliza los grupos recibidos; no escribe nada.
  validarGrupos(grupos) {
    if (!Array.isArray(grupos) || !grupos.length)
      throw err.peticion('El menú necesita al menos un grupo (bebida, primero, segundo, postre...)');
    return grupos.map((g, i) => {
      if (!g || typeof g !== 'object') throw err.peticion('Grupo de menú no válido');
      const productos = g.productos;
      if (!Array.isArray(productos) || !productos.length)
        throw err.peticion(`El grupo "${g.nombre || i + 1}" necesita al menos un producto`);
      const vistos = new Set();
      return {
        nombre: texto(g.nombre, 'nombre del grupo', { max: 60 }),
        tiempo: g.tiempo === undefined ? 1 : validarTiempo(g.tiempo, 'tiempo del grupo'),
        obligatorio: g.obligatorio === undefined ? 1 : bool(g.obligatorio),
        orden: g.orden === undefined ? i : entero(g.orden, 'orden del grupo'),
        productos: productos.map((p, j) => {
          const productoId = entero(p?.producto_id, 'producto_id');
          if (vistos.has(productoId))
            throw err.peticion(`Producto repetido en el grupo "${g.nombre}"`);
          vistos.add(productoId);
          if (!this.db.get('SELECT id FROM productos WHERE id = ?', productoId))
            throw err.peticion(`El producto ${productoId} no existe`);
          return {
            producto_id: productoId,
            suplemento: p.suplemento === undefined ? 0 : entero(p.suplemento, 'suplemento', { min: 0 }),
            orden: p.orden === undefined ? j : entero(p.orden, 'orden del producto'),
          };
        }),
      };
    });
  }

  guardarGrupos(menuId, grupos) {
    this.db.run('DELETE FROM menu_grupos WHERE menu_id = ?', menuId); // cascada a productos
    for (const g of grupos) {
      const grupoId = this.db.run(
        'INSERT INTO menu_grupos (menu_id, nombre, tiempo, obligatorio, orden) VALUES (?,?,?,?,?)',
        menuId, g.nombre, g.tiempo, g.obligatorio, g.orden
      ).id;
      for (const p of g.productos)
        this.db.run(
          'INSERT INTO menu_grupo_productos (grupo_id, producto_id, suplemento, orden) VALUES (?,?,?,?)',
          grupoId, p.producto_id, p.suplemento, p.orden
        );
    }
  }

  // Campos escalares validados; `base` es el menú actual al editar (para
  // validar la franja resultante cuando solo se envía una de las horas).
  validarCampos(datos, base = null) {
    const v = {};
    if (datos.nombre !== undefined || !base) v.nombre = texto(datos.nombre, 'nombre', { max: 80 });
    if (datos.precio !== undefined || !base) v.precio = entero(datos.precio, 'precio', { min: 0 });
    if (datos.impuesto_pct !== undefined) {
      v.impuesto_pct = numero(datos.impuesto_pct, 'impuesto_pct', { min: 0 });
      if (v.impuesto_pct > 100) throw err.peticion('impuesto_pct no puede superar 100');
    } else if (!base) v.impuesto_pct = 10;
    if (datos.activo !== undefined) v.activo = bool(datos.activo);
    else if (!base) v.activo = 1;
    if (datos.dias !== undefined) v.dias = validarDias(datos.dias);
    else if (!base) v.dias = '1,2,3,4,5,6,7';
    if (datos.orden !== undefined) v.orden = entero(datos.orden, 'orden');
    else if (!base) v.orden = 0;
    if (datos.hora_desde !== undefined || datos.hora_hasta !== undefined || !base) {
      v.hora_desde = datos.hora_desde !== undefined
        ? validarHora(datos.hora_desde, 'hora_desde') : (base?.hora_desde ?? null);
      v.hora_hasta = datos.hora_hasta !== undefined
        ? validarHora(datos.hora_hasta, 'hora_hasta') : (base?.hora_hasta ?? null);
      validarFranja(v.hora_desde, v.hora_hasta);
    }
    return v;
  }

  validarPreciosZona(datos) {
    if (datos?.precios_zona === undefined) return null;
    if (!datos.precios_zona || typeof datos.precios_zona !== 'object' || Array.isArray(datos.precios_zona))
      throw err.peticion('precios_zona debe ser un objeto { zona_id: precio }');
    return Object.entries(datos.precios_zona).map(([zonaId, v]) => {
      const zid = entero(zonaId, 'zona');
      if (!this.db.get('SELECT id FROM zonas WHERE id = ?', zid)) throw err.peticion(`La zona ${zid} no existe`);
      return [zid, v === null || v === '' ? null : entero(v, 'precio de zona', { min: 0 })];
    });
  }

  guardarPreciosZona(menuId, precios) {
    if (!precios) return;
    for (const [zid, v] of precios) {
      if (v === null) this.db.run('DELETE FROM menu_precios_zona WHERE menu_id = ? AND zona_id = ?', menuId, zid);
      else this.db.run(`INSERT INTO menu_precios_zona (menu_id, zona_id, precio) VALUES (?,?,?)
        ON CONFLICT(menu_id, zona_id) DO UPDATE SET precio = excluded.precio`, menuId, zid, v);
    }
  }

  crear(datos, ctx) {
    exigirRol(ctx, 'encargado', 'crear menús');
    const v = this.validarCampos(datos || {});
    const grupos = this.validarGrupos(datos?.grupos);
    const preciosZona = this.validarPreciosZona(datos || {});
    const id = this.db.tx(() => {
      const menuId = this.db.run(
        `INSERT INTO menus (nombre, precio, impuesto_pct, activo, dias, hora_desde, hora_hasta, orden)
         VALUES (?,?,?,?,?,?,?,?)`,
        v.nombre, v.precio, v.impuesto_pct, v.activo, v.dias, v.hora_desde, v.hora_hasta, v.orden
      ).id;
      this.guardarGrupos(menuId, grupos);
      this.guardarPreciosZona(menuId, preciosZona);
      return menuId;
    });
    this.eventos.emitir('catalogo', { tabla: 'menus', id });
    return this.obtener(id);
  }

  // PUT parcial de campos escalares; si viene `grupos`, sustituye todos los
  // grupos del menú. Lo ya pedido no se toca (las líneas son copia).
  actualizar(id, datos, ctx) {
    exigirRol(ctx, 'encargado', 'modificar menús');
    const actual = this.db.get('SELECT * FROM menus WHERE id = ?', id);
    if (!actual) throw err.noEncontrado('Menú no encontrado');
    const v = this.validarCampos(datos || {}, actual);
    const grupos = datos?.grupos !== undefined ? this.validarGrupos(datos.grupos) : null;
    const preciosZona = this.validarPreciosZona(datos || {});
    this.db.tx(() => {
      const claves = Object.keys(v);
      if (claves.length)
        this.db.run(
          `UPDATE menus SET ${claves.map((c) => `${c} = ?`).join(', ')},
             actualizado_en = datetime('now','localtime') WHERE id = ?`,
          ...claves.map((c) => v[c]), id
        );
      if (grupos) this.guardarGrupos(id, grupos);
      this.guardarPreciosZona(id, preciosZona);
      if (grupos || preciosZona)
        this.db.run("UPDATE menus SET actualizado_en = datetime('now','localtime') WHERE id = ?", id);
    });
    this.eventos.emitir('catalogo', { tabla: 'menus', id });
    return this.obtener(id);
  }

  // Borrado lógico, como el resto del catálogo: deja de ofrecerse pero el
  // histórico de tickets conserva su copia en las líneas.
  desactivar(id, ctx) {
    exigirRol(ctx, 'encargado', 'eliminar menús');
    if (!this.db.get('SELECT id FROM menus WHERE id = ?', id)) throw err.noEncontrado('Menú no encontrado');
    this.db.run("UPDATE menus SET activo = 0, actualizado_en = datetime('now','localtime') WHERE id = ?", id);
    this.eventos.emitir('catalogo', { tabla: 'menus', id });
    return { ok: true };
  }

  // Copia menú, grupos y suplementos con « (copia)» en el nombre. Nace
  // desactivada: el encargado la ajusta (precio, días, platos) y la activa,
  // sin que se ofrezcan dos menús iguales mientras tanto.
  duplicar(id, ctx) {
    exigirRol(ctx, 'encargado', 'duplicar menús');
    const original = this.obtener(id);
    const nuevoId = this.db.tx(() => {
      const menuId = this.db.run(
        `INSERT INTO menus (nombre, precio, impuesto_pct, activo, dias, hora_desde, hora_hasta, orden)
         VALUES (?,?,?,?,?,?,?,?)`,
        `${original.nombre} (copia)`.slice(0, 80), original.precio, original.impuesto_pct, 0,
        original.dias, original.hora_desde, original.hora_hasta, original.orden
      ).id;
      this.guardarPreciosZona(menuId, Object.entries(original.precios_zona || {}));
      this.guardarGrupos(menuId, original.grupos.map((g) => ({
        nombre: g.nombre, tiempo: g.tiempo, obligatorio: g.obligatorio, orden: g.orden,
        productos: g.productos.map((p) => ({
          producto_id: p.producto_id, suplemento: p.suplemento, orden: p.orden,
        })),
      })));
      return menuId;
    });
    this.eventos.emitir('catalogo', { tabla: 'menus', id: nuevoId });
    return this.obtener(nuevoId);
  }

  // ---------- Pedir menús ----------

  // datos: { menu_id, elecciones: [{ grupo_id, producto_id|null, notas? }], forzar? }
  // o varias instancias atómicas (p. ej. ×2 en la pantalla de pedido):
  // { menu_id, instancias: [{ elecciones: [...] }, { elecciones: [...] }], forzar? }
  // Grupo obligatorio sin elección -> 400. Grupo opcional con producto_id
  // null (o ausente) -> sin esa elección, sin descontar precio. Plato
  // agotado -> 409 nombrándolo y sin crear ninguna línea de ninguna
  // instancia (validación completa previa + transacción).
  // Fuera de franja: camarero rechazado; encargado con forzar=true puede y
  // queda auditado (menu_forzado).
  agregarAPedido(pedidoId, datos, ctx) {
    const menuId = entero(datos?.menu_id, 'menu_id');
    if (datos?.elecciones !== undefined && datos?.instancias !== undefined)
      throw err.peticion('Indica elecciones o instancias, no ambas');
    const lista = datos?.instancias !== undefined ? datos.instancias : [{ elecciones: datos?.elecciones }];
    if (!Array.isArray(lista) || !lista.length || lista.length > 20)
      throw err.peticion('Indica entre 1 y 20 instancias del menú');
    for (const inst of lista)
      if (!inst || !Array.isArray(inst.elecciones))
        throw err.peticion('Indica las elecciones de cada menú');
    const instancias = lista.map(() => crypto.randomUUID());
    this.db.tx(() => {
      this.pedidos.abierto(pedidoId);
      const menu = this.db.get('SELECT * FROM menus WHERE id = ?', menuId);
      if (!menu) throw err.noEncontrado('Menú no encontrado');
      if (!menu.activo) throw err.conflicto(`El menú "${menu.nombre}" no está activo`);

      if (!this.disponibleAhora(menu)) {
        if (!datos.forzar)
          throw err.conflicto(
            `El menú "${menu.nombre}" no se ofrece ahora (se ofrece ${describirFranja(menu)})`
          );
        if (!tieneRol(ctx, 'encargado'))
          throw err.prohibido('Solo un encargado puede forzar un menú fuera de su franja');
        this.pedidos.auditar(ctx, 'menu_forzado', 'pedido', pedidoId, {
          menu_id: menu.id, menu_nombre: menu.nombre, franja: describirFranja(menu),
          menu_instancia: instancias[0], menu_instancias: instancias, cantidad: instancias.length,
        });
      }

      const grupos = this.db.all(
        'SELECT * FROM menu_grupos WHERE menu_id = ? ORDER BY orden, id', menu.id
      );
      // Validar TODAS las instancias antes de insertar nada: si la segunda
      // trae un plato agotado, no se crea tampoco la primera.
      const validadas = lista.map((inst, indice) => {
        const porGrupo = new Map();
        for (const e of inst.elecciones) {
          const grupoId = entero(e?.grupo_id, 'grupo_id');
          if (!grupos.some((g) => g.id === grupoId))
            throw err.peticion('Ese grupo no pertenece a este menú');
          if (porGrupo.has(grupoId)) throw err.peticion('Solo una elección por grupo del menú');
          porGrupo.set(grupoId, e);
        }
        const elegidas = [];
        for (const g of grupos) {
          const e = porGrupo.get(g.id);
          const productoId = e?.producto_id ?? null;
          if (productoId === null) {
            if (g.obligatorio)
              throw err.peticion(
                lista.length > 1
                  ? `Debes elegir una opción de "${g.nombre}" en el menú ${indice + 1} de ${lista.length}`
                  : `Debes elegir una opción de "${g.nombre}"`
              );
            continue;
          }
          const relacion = this.db.get(
            'SELECT suplemento FROM menu_grupo_productos WHERE grupo_id = ? AND producto_id = ?',
            g.id, entero(productoId, 'producto_id')
          );
          if (!relacion)
            throw err.peticion(`Ese producto no está en el grupo "${g.nombre}" del menú`);
          const prod = this.db.get(
            `SELECT p.*, i.porcentaje AS iva, f.impresora_id AS impresora_familia
             FROM productos p LEFT JOIN impuestos i ON i.id = p.impuesto_id
             LEFT JOIN familias f ON f.id = p.familia_id WHERE p.id = ?`,
            productoId
          );
          if (!prod || !prod.activo)
            throw err.conflicto(`Producto no disponible: ${prod?.nombre || productoId}`);
          if (!prod.disponible) throw err.conflicto(`Producto agotado: ${prod.nombre}`);
          elegidas.push({
            grupo: g, prod, suplemento: relacion.suplemento,
            notas: texto(e.notas, 'notas', { opcional: true, max: 200 }),
          });
        }
        return elegidas;
      });

      const marca = ahora();
      validadas.forEach((elegidas, i) => {
        const instancia = instancias[i];
        // Línea base: el precio cerrado. Ya «enviada/servida» para que no
        // aparezca en cocina ni cuente como pendiente; sin impresora.
        this.db.run(
          `INSERT INTO lineas_pedido (pedido_id, producto_id, nombre, cantidad, precio_unitario, impuesto_pct,
             impresora_id, tiempo, estado, estado_cocina, enviado_en, marchado_en, servido_en,
             usuario_id, dispositivo_id, menu_instancia, menu_id, menu_nombre, menu_grupo_nombre,
             menu_es_base, suplemento)
           VALUES (?, NULL, ?, 1, ?, ?, NULL, 1, 'enviado', 'servido', ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, 0)`,
          pedidoId, menu.nombre, precioMenuZona(this.db, menu, zonaDePedido(this.db, pedidoId).zona_id), menu.impuesto_pct, marca, marca, marca,
          ctx.usuario.id, ctx.dispositivo_id, instancia, menu.id, menu.nombre
        );
        for (const { grupo, prod, suplemento, notas } of elegidas)
          this.db.run(
            `INSERT INTO lineas_pedido (pedido_id, producto_id, nombre, cantidad, precio_unitario, impuesto_pct,
               notas, impresora_id, tiempo, usuario_id, dispositivo_id,
               menu_instancia, menu_id, menu_nombre, menu_grupo_nombre, menu_grupo_id, menu_es_base, suplemento)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?)`,
            pedidoId, prod.id, prod.nombre_corto || prod.nombre, 1, suplemento, prod.iva ?? 0,
            notas, prod.impresora_id ?? prod.impresora_familia ?? null, grupo.tiempo,
            ctx.usuario.id, ctx.dispositivo_id, instancia, menu.id, menu.nombre, grupo.nombre, grupo.id,
            suplemento
          );
      });
      this.pedidos.recalcular(pedidoId);
    });
    this.pedidos.notificar(pedidoId);
    const pedido = this.pedidos.obtener(pedidoId);
    pedido.menu_instancia = instancias[0]; // compatibilidad: primera instancia
    pedido.menu_instancias = instancias;
    return pedido;
  }
}

module.exports = { ServicioMenus, disponibleEn, describirFranja };
