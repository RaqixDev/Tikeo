const { err, entero, numero, texto, ahora, validarTiempo, NOMBRES_TIEMPO } = require('../util');
const { textoTicket, textoComanda, textoCambio } = require('./impresion');
const { precioProductoZona, precioMenuZona, zonaDePedido } = require('./preciosZona');
const { colorBarra, nombreGrupo, apodoDeNombre } = require('./barra');

const ROLES = { camarero: 1, encargado: 2, admin: 3 };
const tieneRol = (ctx, rol) => ROLES[ctx.usuario.rol] >= ROLES[rol];
function exigirRol(ctx, rol, accion) {
  if (!tieneRol(ctx, rol)) throw err.prohibido(`Solo un ${rol} puede ${accion}`);
}

class ServicioPedidos {
  constructor(db, impresion, eventos, colaImpresion = null) {
    this.db = db;
    this.impresion = impresion;
    this.eventos = eventos;
    this.colaImpresion = colaImpresion;
  }

  // Toda impresión pasa por la cola persistente: se hace el primer intento
  // y, si la impresora no responde, el trabajo queda en error reintentándose
  // solo en vez de perderse. Sin cola (tests antiguos) se imprime directo.
  async imprimirEnCola({ impresora, texto, tipo, pedido_id = null, descripcion = null, ctx = null, opciones = {} }) {
    if (this.colaImpresion)
      return this.colaImpresion.encolarEIntentar({
        impresora, texto, tipo, pedido_id, descripcion,
        usuario_id: ctx?.usuario?.id ?? null, opciones,
      });
    return this.impresion.imprimir(impresora, texto, opciones);
  }

  descripcionPedido(pedido, que) {
    const donde = pedido.mesa_nombre ? `Mesa ${pedido.mesa_nombre}` : pedido.nombre || 'Venta directa';
    return `${donde} · ${que}`;
  }

  // ---------- Lectura ----------

  obtener(id) {
    const p = this.db.get(
      `SELECT p.*, m.nombre AS mesa_nombre, COALESCE(m.zona_id, p.zona_id) AS zona_id,
              COALESCE(z.nombre, p.zona_nombre) AS zona_nombre, u.nombre AS usuario_nombre,
              r.serie || '-' || printf('%06d', r.numero) AS rectifica
       FROM pedidos p
       LEFT JOIN mesas m ON m.id = p.mesa_id
       LEFT JOIN zonas z ON z.id = m.zona_id
       LEFT JOIN usuarios u ON u.id = p.usuario_id
       LEFT JOIN pedidos r ON r.id = p.rectifica_pedido_id
       WHERE p.id = ?`,
      id
    );
    if (!p) throw err.noEncontrado('Pedido no encontrado');
    // Zona efectiva: mesa, foto del grupo de barra o zona Barra actual.
    const zonaEfectiva = zonaDePedido(this.db, id);
    p.zona_id = zonaEfectiva.zona_id;
    p.zona_nombre = zonaEfectiva.zona_nombre;
    if (p.barra_numero != null) {
      p.apodo = apodoDeNombre(p.barra_numero, p.nombre);
      p.color = colorBarra(p.barra_numero);
    }
    p.lineas = this.db
      .all(
        `SELECT l.*, u.nombre AS usuario_nombre, i.nombre AS impresora_nombre,
                COALESCE(i.es_cocina, 0) AS estacion_cocina
         FROM lineas_pedido l
         LEFT JOIN usuarios u ON u.id = l.usuario_id
         LEFT JOIN impresoras i ON i.id = l.impresora_id
         WHERE l.pedido_id = ? ORDER BY l.tiempo, l.id`,
        id
      )
      .map((l) => ({ ...l, modificadores: l.modificadores_json ? JSON.parse(l.modificadores_json) : [] }));
    for (const l of p.lineas) delete l.modificadores_json;
    p.pagos = this.db.all('SELECT * FROM pagos WHERE pedido_id = ? ORDER BY id', id);
    p.pagado = p.pagos.reduce((s, x) => s + x.importe, 0);
    p.pendiente = p.total - p.pagado;
    return p;
  }

  listarAbiertos() {
    return this.db.all(
      `SELECT p.id, p.mesa_id, p.barra_numero, p.nombre, p.total, p.comensales, p.abierto_en, p.cuenta_impresa, p.version,
              m.nombre AS mesa_nombre, u.nombre AS usuario_nombre
       FROM pedidos p LEFT JOIN mesas m ON m.id = p.mesa_id LEFT JOIN usuarios u ON u.id = p.usuario_id
       WHERE p.estado = 'abierto' ORDER BY p.abierto_en`
    );
  }

  historial({ desde, hasta, turno_id, limite = 200 } = {}) {
    const cond = ["p.estado IN ('cobrado','anulado')"];
    const params = [];
    if (turno_id) { cond.push('p.turno_id = ?'); params.push(turno_id); }
    if (desde) { cond.push('p.cerrado_en >= ?'); params.push(desde); }
    if (hasta) { cond.push('p.cerrado_en <= ?'); params.push(hasta); }
    params.push(Math.min(Number(limite) || 200, 1000));
    return this.db.all(
      `SELECT p.id, p.serie, p.numero, p.estado, p.total, p.cerrado_en, p.mesa_id, p.nombre, p.rectifica_pedido_id,
              m.nombre AS mesa_nombre, u.nombre AS usuario_nombre,
              (SELECT group_concat(metodo_nombre, ', ') FROM pagos WHERE pedido_id = p.id) AS metodos,
              EXISTS (SELECT 1 FROM pedidos r WHERE r.rectifica_pedido_id = p.id) AS rectificado
       FROM pedidos p LEFT JOIN mesas m ON m.id = p.mesa_id LEFT JOIN usuarios u ON u.id = p.usuario_id
       WHERE ${cond.join(' AND ')} ORDER BY p.cerrado_en DESC, p.id DESC LIMIT ?`,
      ...params
    );
  }

  // ---------- Helpers ----------

  abierto(id) {
    const p = this.db.get('SELECT * FROM pedidos WHERE id = ?', id);
    if (!p) throw err.noEncontrado('Pedido no encontrado');
    if (p.estado !== 'abierto') throw err.conflicto('El pedido ya está cerrado');
    return p;
  }

  comprobarVersion(p, version) {
    if (version != null && Number(version) !== p.version)
      throw err.conflicto('El pedido ha sido modificado desde otro terminal. Actualiza y vuelve a intentarlo.');
  }

  recalcular(id) {
    const p = this.db.get('SELECT descuento_pct FROM pedidos WHERE id = ?', id);
    const { subtotal } = this.db.get(
      `SELECT COALESCE(SUM(ROUND(precio_unitario * cantidad)), 0) AS subtotal
       FROM lineas_pedido WHERE pedido_id = ? AND estado != 'anulado'`,
      id
    );
    const descuento = Math.round((subtotal * p.descuento_pct) / 100);
    this.db.run(
      `UPDATE pedidos SET subtotal = ?, descuento = ?, total = ?, version = version + 1,
       actualizado_en = datetime('now','localtime') WHERE id = ?`,
      subtotal, descuento, subtotal - descuento, id
    );
  }

  auditar(ctx, accion, entidad, entidadId, detalle) {
    this.db.run(
      'INSERT INTO auditoria (usuario_id, dispositivo_id, accion, entidad, entidad_id, detalle) VALUES (?,?,?,?,?,?)',
      ctx.usuario.id, ctx.dispositivo_id, accion, entidad, entidadId,
      typeof detalle === 'string' ? detalle : JSON.stringify(detalle ?? null)
    );
  }

  notificar(...ids) {
    for (const id of new Set(ids.filter(Boolean))) {
      const p = this.db.get('SELECT id, mesa_id, barra_numero, estado, version FROM pedidos WHERE id = ?', id);
      this.eventos.emitir('pedido', p || { id, estado: 'eliminado' });
    }
    this.eventos.emitir('sala', {});
    this.eventos.emitir('barra', {});
  }

  turnoAbierto() {
    return this.db.get('SELECT * FROM turnos WHERE cerrado_en IS NULL ORDER BY id DESC LIMIT 1');
  }

  // ---------- Operaciones ----------

  crear(datos, ctx) {
    const mesaId = entero(datos.mesa_id, 'mesa_id', { opcional: true });
    const id = this.db.tx(() => {
      let zona = { zona_id: null, zona_nombre: null };
      if (mesaId) {
        const mesa = this.db.get(`SELECT m.id, m.activa, m.zona_id, z.nombre AS zona_nombre
          FROM mesas m JOIN zonas z ON z.id = m.zona_id WHERE m.id = ?`, mesaId);
        if (mesa) zona = mesa;
        if (!mesa || !mesa.activa) throw err.noEncontrado('Mesa no encontrada');
        const existente = this.db.get("SELECT id FROM pedidos WHERE mesa_id = ? AND estado = 'abierto'", mesaId);
        if (existente) return existente.id; // ya abierta: se reutiliza
      }
      return this.db.run(
        'INSERT INTO pedidos (mesa_id, zona_id, zona_nombre, nombre, comensales, usuario_id, dispositivo_id, notas) VALUES (?,?,?,?,?,?,?,?)',
        mesaId, zona.zona_id, zona.zona_nombre,
        texto(datos.nombre, 'nombre', { opcional: true, max: 60 }),
        entero(datos.comensales, 'comensales', { min: 0, opcional: true }) || 0,
        ctx.usuario.id,
        ctx.dispositivo_id,
        texto(datos.notas, 'notas', { opcional: true, max: 500 })
      ).id;
    });
    this.notificar(id);
    return this.obtener(id);
  }

  actualizar(id, datos, ctx) {
    this.db.tx(() => {
      const p = this.abierto(id);
      this.comprobarVersion(p, datos.version);
      if (datos.comensales !== undefined)
        this.db.run('UPDATE pedidos SET comensales = ? WHERE id = ?', entero(datos.comensales, 'comensales', { min: 0 }), id);
      if (datos.nombre !== undefined || datos.apodo !== undefined) {
        const crudo = datos.apodo !== undefined ? datos.apodo : datos.nombre;
        if (p.barra_numero != null) {
          // Grupo de barra: lo que llega es el apodo (opcional); el nombre
          // guardado conserva «Barra N · apodo» para ticket/comanda/KDS.
          const apodo = apodoDeNombre(p.barra_numero,
            texto(crudo, 'apodo', { opcional: true, max: 60 }) || '');
          this.db.run('UPDATE pedidos SET nombre = ? WHERE id = ?',
            nombreGrupo(p.barra_numero, apodo.slice(0, 40)), id);
        } else {
          this.db.run('UPDATE pedidos SET nombre = ? WHERE id = ?',
            texto(crudo, 'nombre', { opcional: true, max: 60 }), id);
        }
      }
      if (datos.notas !== undefined)
        this.db.run('UPDATE pedidos SET notas = ? WHERE id = ?', texto(datos.notas, 'notas', { opcional: true, max: 500 }), id);
      if (datos.descuento_pct !== undefined) {
        const pct = numero(datos.descuento_pct, 'descuento_pct', { min: 0 });
        if (pct > 100) throw err.peticion('El descuento no puede superar el 100%');
        if (pct !== p.descuento_pct) {
          exigirRol(ctx, 'encargado', 'aplicar descuentos');
          this.db.run('UPDATE pedidos SET descuento_pct = ? WHERE id = ?', pct, id);
          this.auditar(ctx, 'descuento', 'pedido', id, { pct });
        }
      }
      this.recalcular(id);
      this.comprobarPagado(id);
    });
    this.notificar(id);
    return this.obtener(id);
  }

  // lineas: [{ producto_id, cantidad, modificadores: [id...], notas, precio (solo precio libre), tiempo? }]
  // Sin `tiempo`, la línea hereda el tiempo_defecto de la familia del producto (1 si no tiene).
  // También se admiten líneas sin producto ("varios"): { nombre, precio, impuesto_pct }
  agregarLineas(id, lineas, ctx) {
    if (!Array.isArray(lineas) || !lineas.length) throw err.peticion('No hay líneas que añadir');
    this.db.tx(() => {
      this.abierto(id);
      const zonaId = zonaDePedido(this.db, id).zona_id;
      for (const l of lineas) {
        const cantidad = numero(l.cantidad ?? 1, 'cantidad', { min: 0.001 });
        let nombre, precio, impuestoPct, productoId = null, impresoraId = null, mods = [], tiempoDefecto = 1, precioManual = 0;
        if (l.producto_id) {
          const prod = this.db.get(
            `SELECT p.*, i.porcentaje AS iva, f.impresora_id AS impresora_familia, f.tiempo_defecto AS tiempo_familia
             FROM productos p LEFT JOIN impuestos i ON i.id = p.impuesto_id
             LEFT JOIN familias f ON f.id = p.familia_id WHERE p.id = ?`,
            entero(l.producto_id, 'producto_id')
          );
          if (!prod || !prod.activo) throw err.noEncontrado('Producto no encontrado');
          if (!prod.disponible) throw err.conflicto(`Producto agotado: ${prod.nombre}`);
          productoId = prod.id;
          nombre = prod.nombre_corto || prod.nombre;
          precioManual = prod.precio_libre ? 1 : 0;
          precio = prod.precio_libre ? entero(l.precio, 'precio', { min: 0 }) : precioProductoZona(this.db, prod, zonaId);
          impuestoPct = prod.iva ?? 0;
          impresoraId = prod.impresora_id ?? prod.impresora_familia ?? null;
          tiempoDefecto = prod.tiempo_familia ?? 1;
          mods = this.validarModificadores(prod.id, l.modificadores || []);
        } else {
          nombre = texto(l.nombre, 'nombre', { max: 80 });
          precio = entero(l.precio, 'precio', { min: 0 });
          precioManual = 1;
          impuestoPct = numero(l.impuesto_pct ?? 10, 'impuesto_pct', { min: 0 });
        }
        precio += mods.reduce((s, m) => s + m.precio, 0);
        const tiempo = l.tiempo !== undefined ? validarTiempo(l.tiempo) : tiempoDefecto;
        this.db.run(
          `INSERT INTO lineas_pedido (pedido_id, producto_id, nombre, cantidad, precio_unitario, impuesto_pct,
             modificadores_json, notas, impresora_id, tiempo, usuario_id, dispositivo_id, precio_manual)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          id, productoId, nombre, cantidad, precio, impuestoPct,
          mods.length ? JSON.stringify(mods) : null,
          texto(l.notas, 'notas', { opcional: true, max: 200 }),
          impresoraId, tiempo, ctx.usuario.id, ctx.dispositivo_id, precioManual
        );
      }
      this.recalcular(id);
    });
    this.notificar(id);
    return this.obtener(id);
  }

  validarModificadores(productoId, ids) {
    const grupos = this.db.all(
      `SELECT g.* FROM grupos_modificadores g JOIN producto_grupos_modificadores pg ON pg.grupo_id = g.id
       WHERE pg.producto_id = ? AND g.activo = 1`,
      productoId
    );
    const elegidos = ids.map((mid) => {
      const m = this.db.get('SELECT id, grupo_id, nombre, precio, activo FROM modificadores WHERE id = ?', entero(mid, 'modificador'));
      if (!m || !m.activo || !grupos.some((g) => g.id === m.grupo_id)) throw err.peticion('Modificador no válido para este producto');
      return m;
    });
    for (const g of grupos) {
      const n = elegidos.filter((m) => m.grupo_id === g.id).length;
      if (g.obligatorio && n === 0) throw err.peticion(`Debes elegir una opción de "${g.nombre}"`);
      if (!g.multiple && n > 1) throw err.peticion(`Solo puedes elegir una opción de "${g.nombre}"`);
    }
    return elegidos.map(({ id, nombre, precio }) => ({ id, nombre, precio }));
  }

  // Cantidad y tiempo solo en líneas pendientes. El precio, en cambio, se
  // puede cambiar en cualquier artículo de una cuenta abierta (precio
  // libre por unidad): pendiente lo puede hacer el camarero; ya enviado a
  // cocina exige encargado. En un menú, la base es el precio cerrado de
  // esa instancia y cada elección su suplemento; ambos editables igual.
  // Cuenta cobrada/cerrada: abierto() lo impide. Todo queda auditado y
  // recalcular() rehace subtotal, descuento y total (IVA e informes salen
  // de precio_unitario, así que cuadran con el nuevo precio).
  modificarLinea(lineaId, datos, ctx) {
    const l = this.db.get('SELECT * FROM lineas_pedido WHERE id = ?', lineaId);
    if (!l) throw err.noEncontrado('Línea no encontrada');
    this.db.tx(() => {
      this.abierto(l.pedido_id);
      if (l.estado === 'anulado' && datos.precio !== undefined)
        throw err.conflicto('La línea está anulada: no se le puede cambiar el precio');
      if (l.menu_instancia) {
        const cambia = (campo, valor) => datos[campo] !== undefined && Number(datos[campo]) !== valor;
        if (cambia('cantidad', l.cantidad) || cambia('tiempo', l.tiempo))
          throw err.conflicto(
            'En un menú no se pueden cambiar cantidad ni tiempo: elimina el menú entero (antes de enviarlo) y vuelve a pedirlo'
          );
        if (datos.notas !== undefined && (l.menu_es_base || l.estado !== 'pendiente'))
          throw err.conflicto('Esa línea del menú ya se envió a cocina: no se pueden cambiar sus notas');
      }
      if (l.estado !== 'pendiente') {
        if (datos.tiempo !== undefined && validarTiempo(datos.tiempo) !== l.tiempo)
          throw err.conflicto('La línea ya se envió a cocina: no se puede cambiar su tiempo');
        if (datos.cantidad !== undefined)
          throw err.conflicto('La línea ya se envió a cocina: anúlala o añade una nueva');
      }
      if (datos.tiempo !== undefined)
        this.db.run('UPDATE lineas_pedido SET tiempo = ? WHERE id = ?', validarTiempo(datos.tiempo), lineaId);
      if (datos.cantidad !== undefined) {
        const cantidad = numero(datos.cantidad, 'cantidad', { min: 0.001 });
        // Aumentar la cantidad es pedir más: tampoco vale si el producto se agotó.
        if (cantidad > l.cantidad && l.producto_id) {
          const prod = this.db.get('SELECT nombre, disponible FROM productos WHERE id = ?', l.producto_id);
          if (prod && !prod.disponible) throw err.conflicto(`Producto agotado: ${prod.nombre}`);
        }
        this.db.run('UPDATE lineas_pedido SET cantidad = ? WHERE id = ?', cantidad, lineaId);
      }
      if (datos.notas !== undefined)
        this.db.run('UPDATE lineas_pedido SET notas = ? WHERE id = ?', texto(datos.notas, 'notas', { opcional: true, max: 200 }), lineaId);
      if (datos.precio !== undefined) {
        const precio = entero(datos.precio, 'precio', { min: 0 });
        // ¿Ya salió algo de esta línea/menú a cocina? La base nunca se
        // envía: manda si alguna elección de su instancia ya se envió.
        const enviada = (l.estado === 'enviado' && !l.menu_es_base) || (l.menu_instancia && !!this.db.get(
          'SELECT 1 FROM lineas_pedido WHERE menu_instancia = ? AND menu_es_base = 0 AND enviado_en IS NOT NULL', l.menu_instancia));
        if (enviada) exigirRol(ctx, 'encargado', 'cambiar el precio de un artículo ya enviado a cocina');
        if (precio !== l.precio_unitario) {
          // Elección de menú: precio_unitario ES el suplemento, van juntos.
          if (l.menu_instancia && !l.menu_es_base)
            this.db.run('UPDATE lineas_pedido SET precio_unitario = ?, suplemento = ?, precio_manual = 1 WHERE id = ?', precio, precio, lineaId);
          else
            this.db.run('UPDATE lineas_pedido SET precio_unitario = ?, precio_manual = 1 WHERE id = ?', precio, lineaId);
          this.auditar(ctx, 'cambio_precio', 'linea', lineaId, {
            nombre: l.nombre, cantidad: l.cantidad, antes: l.precio_unitario, despues: precio,
            estado: l.estado, menu_instancia: l.menu_instancia || null,
            tipo: l.menu_es_base ? 'precio_cerrado_menu' : l.menu_instancia ? 'suplemento_menu' : 'articulo',
          });
        }
      }
      this.recalcular(l.pedido_id);
      this.comprobarPagado(l.pedido_id);
    });
    this.notificar(l.pedido_id);
    return this.obtener(l.pedido_id);
  }

  // Pendiente -> se borra. Enviada -> se anula (queda constancia) y requiere encargado.
  // Menús: antes de enviar cualquier elección, eliminar cualquier línea de
  // la instancia borra el menú entero. Con elecciones ya enviadas, una
  // elección enviada se anula como siempre (encargado + motivo) y la base
  // permanece con su precio; una elección aún pendiente se puede quitar
  // sola (el precio cerrado no cambia, como «sin postre»). La línea base no
  // se puede anular suelta mientras queden elecciones activas; sin ellas,
  // quitarla exige encargado si el menú llegó a enviarse algo.
  eliminarLinea(lineaId, motivo, ctx) {
    const l = this.db.get('SELECT * FROM lineas_pedido WHERE id = ?', lineaId);
    if (!l) throw err.noEncontrado('Línea no encontrada');
    let anulada = l.estado === 'enviado' && !l.menu_es_base;
    this.db.tx(() => {
      this.abierto(l.pedido_id);
      if (l.menu_instancia) {
        const elecciones = this.db.all(
          'SELECT * FROM lineas_pedido WHERE menu_instancia = ? AND menu_es_base = 0', l.menu_instancia
        );
        const algunaEnviada = elecciones.some((e) => e.enviado_en);
        if (!algunaEnviada) {
          // Nada ha salido a cocina: el menú entero desaparece.
          this.db.run('DELETE FROM lineas_pedido WHERE menu_instancia = ?', l.menu_instancia);
          anulada = false;
        } else if (l.menu_es_base) {
          if (elecciones.some((e) => e.estado !== 'anulado'))
            throw err.conflicto(
              'No se puede anular el menú mientras queden elecciones activas: anula primero las elecciones enviadas'
            );
          exigirRol(ctx, 'encargado', 'anular un menú ya enviado a cocina');
          this.db.run('DELETE FROM lineas_pedido WHERE id = ?', lineaId);
          this.auditar(ctx, 'anular_linea', 'linea', lineaId,
            { nombre: l.nombre, cantidad: l.cantidad, motivo, menu_instancia: l.menu_instancia });
          anulada = false;
        } else if (l.estado === 'pendiente') {
          this.db.run('DELETE FROM lineas_pedido WHERE id = ?', lineaId);
        } else if (l.estado === 'enviado') {
          exigirRol(ctx, 'encargado', 'anular productos ya enviados a cocina');
          this.db.run("UPDATE lineas_pedido SET estado = 'anulado', anulado_motivo = ?, anulado_en = ? WHERE id = ?",
            texto(motivo, 'motivo', { opcional: true }), ahora(), lineaId);
          this.auditar(ctx, 'anular_linea', 'linea', lineaId,
            { nombre: l.nombre, cantidad: l.cantidad, motivo, menu_instancia: l.menu_instancia });
        }
      } else if (l.estado === 'pendiente') this.db.run('DELETE FROM lineas_pedido WHERE id = ?', lineaId);
      else if (l.estado === 'enviado') {
        exigirRol(ctx, 'encargado', 'anular productos ya enviados a cocina');
        this.db.run("UPDATE lineas_pedido SET estado = 'anulado', anulado_motivo = ?, anulado_en = ? WHERE id = ?",
          texto(motivo, 'motivo', { opcional: true }), ahora(), lineaId);
        this.auditar(ctx, 'anular_linea', 'linea', lineaId, { nombre: l.nombre, cantidad: l.cantidad, motivo });
      }
      this.recalcular(l.pedido_id);
      this.comprobarPagado(l.pedido_id);
    });
    this.notificar(l.pedido_id);
    this.eventos.emitir('cocina', { pedido_id: l.pedido_id, linea_id: lineaId, anulada });
    return this.obtener(l.pedido_id);
  }

  // ---------- Cambiar un plato ya enviado a cocina ----------
  //
  // Caso real: 4 menús enviados, un cliente cambia su postre antes de que
  // se lo sirvan. Se cambia UNA unidad (si la línea o el grupo visual de
  // cocina trae varias iguales, las demás no se tocan): la línea se parte
  // si hace falta y la unidad cambiada entra en cocina como pendiente, con
  // aviso «Cambio: Flan → Tarta» en la tarjeta y comanda CAMBIO impresa.
  // Sustitutos: en un menú, solo platos del mismo grupo (manda el
  // suplemento; el precio cerrado no se toca); en carta, solo de la misma
  // familia, al precio actual. Pendiente/en preparación puede el camarero;
  // listo exige encargado y confirmación expresa (cocina ya lo hizo);
  // servido o anulado no se cambia.

  lineaDePedido(pedidoId, lineaId) {
    const l = this.db.get(
      'SELECT * FROM lineas_pedido WHERE id = ? AND pedido_id = ?', lineaId, pedidoId
    );
    if (!l) throw err.noEncontrado('Línea no encontrada en este pedido');
    return l;
  }

  // Motivo por el que una línea no se puede cambiar, o null si sí se puede
  // (sin mirar el rol: eso lo decide quien llama según el estado).
  motivoNoCambiable(l) {
    if (l.menu_es_base) return 'La línea base de un menú no es un plato: cambia una de sus elecciones';
    if (l.estado === 'anulado') return 'La línea está anulada: no se puede cambiar';
    if (l.estado !== 'enviado') return 'La línea aún no se ha enviado a cocina';
    if (l.estado_cocina === 'servido')
      return 'El plato ya está servido: no se puede cambiar, hay que anularlo y añadir el nuevo';
    return null;
  }

  // Grupo del menú del que salió una elección. Las líneas anteriores a la
  // migración v7 no traen menu_grupo_id: se busca por menú + nombre del
  // grupo + tiempo, que es la copia que sí guardaban.
  grupoMenuDeLinea(l) {
    if (!l.menu_instancia || l.menu_es_base) return null;
    if (l.menu_grupo_id) {
      const g = this.db.get('SELECT * FROM menu_grupos WHERE id = ?', l.menu_grupo_id);
      if (g) return g;
    }
    if (!l.menu_id) return null;
    return this.db.get(
      `SELECT * FROM menu_grupos WHERE menu_id = ? AND nombre = ? AND tiempo = ?
       ORDER BY orden, id LIMIT 1`,
      l.menu_id, l.menu_grupo_nombre, l.tiempo
    ) || this.db.get(
      'SELECT * FROM menu_grupos WHERE menu_id = ? AND nombre = ? ORDER BY orden, id LIMIT 1',
      l.menu_id, l.menu_grupo_nombre
    ) || null;
  }

  productoConDestino(productoId) {
    return this.db.get(
      `SELECT p.*, i.porcentaje AS iva, f.nombre AS familia_nombre,
              f.impresora_id AS impresora_familia
       FROM productos p LEFT JOIN impuestos i ON i.id = p.impuesto_id
       LEFT JOIN familias f ON f.id = p.familia_id WHERE p.id = ?`,
      productoId
    );
  }

  // Sustitutos ofrecidos para cambiar una línea enviada, con la diferencia
  // de importe por unidad ya calculada para enseñarla antes de confirmar.
  opcionesCambio(pedidoId, lineaId, ctx) {
    this.abierto(pedidoId);
    const l = this.lineaDePedido(pedidoId, lineaId);
    const cantidadCambiable = Math.min(1, l.cantidad);
    const requiereEncargado = l.estado_cocina === 'listo';
    let motivo = this.motivoNoCambiable(l);
    if (!motivo && requiereEncargado && !tieneRol(ctx, 'encargado'))
      motivo = 'El plato ya está listo en cocina: solo un encargado puede cambiarlo';
    const base = {
      linea: {
        id: l.id, pedido_id: l.pedido_id, producto_id: l.producto_id, nombre: l.nombre,
        cantidad: l.cantidad, cantidad_cambiable: cantidadCambiable,
        precio_unitario: l.precio_unitario, suplemento: l.suplemento || 0,
        tiempo: l.tiempo, estado: l.estado, estado_cocina: l.estado_cocina,
        menu_instancia: l.menu_instancia, menu_nombre: l.menu_nombre,
        menu_grupo_nombre: l.menu_grupo_nombre, notas: l.notas,
        modificadores: l.modificadores_json ? JSON.parse(l.modificadores_json) : [],
      },
      estado_cocina: l.estado_cocina,
      requiere_encargado: requiereEncargado,
      requiere_confirmacion: requiereEncargado,
      puede_cambiar: !motivo,
      motivo: motivo || null,
      opciones: [],
    };
    if (l.menu_es_base) return { ...base, tipo: 'menu', grupo: null };
    if (l.menu_instancia) {
      const grupo = this.grupoMenuDeLinea(l);
      if (!grupo)
        return {
          ...base, tipo: 'menu', grupo: null, puede_cambiar: false,
          motivo: motivo || 'Ya no existe el grupo de menú de esta elección: no se puede cambiar',
        };
      const opciones = this.db.all(
        `SELECT mgp.producto_id, mgp.suplemento, mgp.orden, p.nombre, p.nombre_corto,
                p.precio, p.disponible, p.activo, p.precio_libre, i.porcentaje AS impuesto_pct
         FROM menu_grupo_productos mgp
         JOIN productos p ON p.id = mgp.producto_id
         LEFT JOIN impuestos i ON i.id = p.impuesto_id
         WHERE mgp.grupo_id = ? AND (p.activo = 1 OR p.id = ?)
         ORDER BY mgp.orden, p.nombre`,
        grupo.id, l.producto_id
      ).map((p) => ({
        producto_id: p.producto_id,
        nombre: p.nombre,
        nombre_corto: p.nombre_corto,
        suplemento: p.suplemento,
        precio: p.precio,
        precio_unitario_nuevo: p.suplemento,
        diferencia_unitaria: p.suplemento - (l.suplemento || 0),
        diferencia: Math.round((p.suplemento - (l.suplemento || 0)) * cantidadCambiable),
        disponible: p.disponible,
        activo: p.activo,
        precio_libre: 0,
        grupos_modificadores: [],
        actual: p.producto_id === l.producto_id,
      }));
      return {
        ...base, tipo: 'menu',
        grupo: { id: grupo.id, nombre: grupo.nombre, tiempo: grupo.tiempo, menu_id: grupo.menu_id },
        familia: null,
        opciones,
      };
    }
    const actual = l.producto_id ? this.productoConDestino(l.producto_id) : null;
    if (!actual || !actual.familia_id)
      return {
        ...base, tipo: 'carta', grupo: null, familia: null, puede_cambiar: false,
        motivo: motivo || 'Esta línea no tiene familia de carta: no se puede cambiar por otro plato',
      };
    const zonaIdCambio = zonaDePedido(this.db, pedidoId).zona_id;
    const opciones = this.db.all(
      `SELECT p.*, i.porcentaje AS impuesto_pct FROM productos p
       LEFT JOIN impuestos i ON i.id = p.impuesto_id
       WHERE p.familia_id = ? AND (p.activo = 1 OR p.id = ?)
       ORDER BY p.orden, p.nombre`,
      actual.familia_id, l.producto_id
    ).map((p) => {
      const precioZona = p.precio_libre ? p.precio : precioProductoZona(this.db, p, zonaIdCambio);
      return {
      producto_id: p.id,
      nombre: p.nombre,
      nombre_corto: p.nombre_corto,
      suplemento: 0,
      precio: precioZona,
      precio_unitario_nuevo: precioZona,
      diferencia_unitaria: precioZona - l.precio_unitario,
      diferencia: Math.round((precioZona - l.precio_unitario) * cantidadCambiable),
      disponible: p.disponible,
      activo: p.activo,
      precio_libre: p.precio_libre,
      grupos_modificadores: this.db.all(
        'SELECT grupo_id FROM producto_grupos_modificadores WHERE producto_id = ?', p.id
      ).map((r) => r.grupo_id),
      actual: p.id === l.producto_id,
      };
    });
    return {
      ...base, tipo: 'carta', grupo: null,
      familia: { id: actual.familia_id, nombre: actual.familia_nombre },
      opciones,
    };
  }

  // Cambia una unidad de una línea ya enviada por otro plato, atómicamente:
  // validación completa y escritura en una transacción; si el sustituto se
  // agotó o el estado cambió entre medias, error claro y la cuenta queda
  // como estaba. Después se imprime la comanda CAMBIO por la cola.
  // datos: { producto_id, modificadores?, precio?, notas?, confirmar_listo?,
  //          version? }
  async cambiarLineaEnviada(pedidoId, lineaId, datos, ctx) {
    const productoId = entero(datos?.producto_id, 'producto_id');
    const resultado = this.db.tx(() => {
      const pedido = this.abierto(pedidoId);
      this.comprobarVersion(pedido, datos?.version);
      const l = this.lineaDePedido(pedidoId, lineaId);
      const motivo = this.motivoNoCambiable(l);
      if (motivo) throw err.conflicto(motivo);
      if (l.estado_cocina === 'listo') {
        exigirRol(ctx, 'encargado', 'cambiar un plato que ya está listo en cocina');
        if (datos?.confirmar_listo !== true && datos?.confirmar !== true)
          throw err.conflicto(
            'El plato ya está listo en cocina: confirma el cambio para que cocina lo rehaga'
          );
      }
      const esMenu = Boolean(l.menu_instancia);
      const grupo = esMenu ? this.grupoMenuDeLinea(l) : null;
      if (esMenu && !grupo)
        throw err.conflicto('Ya no existe el grupo de menú de esta elección: no se puede cambiar');
      const prod = this.productoConDestino(productoId);
      if (!prod || !prod.activo)
        throw err.conflicto(`Producto no disponible: ${prod?.nombre || productoId}`);
      let suplemento = 0;
      if (esMenu) {
        const relacion = this.db.get(
          'SELECT suplemento FROM menu_grupo_productos WHERE grupo_id = ? AND producto_id = ?',
          grupo.id, productoId
        );
        if (!relacion)
          throw err.peticion(
            `Ese producto no está en el grupo "${grupo.nombre}" del menú: solo se puede cambiar por un plato del mismo grupo`
          );
        suplemento = relacion.suplemento;
        if (datos?.modificadores?.length)
          throw err.peticion('Las elecciones de menú no llevan modificadores');
      } else {
        const actual = l.producto_id ? this.productoConDestino(l.producto_id) : null;
        if (!actual || !actual.familia_id)
          throw err.conflicto('Esta línea no tiene familia de carta: no se puede cambiar por otro plato');
        if (prod.familia_id !== actual.familia_id)
          throw err.peticion(
            `Solo se puede cambiar por un plato de la misma familia (${actual.familia_nombre})`
          );
      }
      if (!prod.disponible) throw err.conflicto(`Producto agotado: ${prod.nombre}`);

      const mods = esMenu ? [] : this.validarModificadores(prod.id, datos?.modificadores || []);
      const modsAntes = l.modificadores_json ? JSON.parse(l.modificadores_json) : [];
      const mismosMods = JSON.stringify(mods.map((m) => m.id).sort((a, b) => a - b))
        === JSON.stringify(modsAntes.map((m) => m.id).sort((a, b) => a - b));
      if (productoId === l.producto_id && mismosMods)
        throw err.peticion(`La línea ya es «${l.nombre}»: elige un plato distinto`);
      const precioUnitario = esMenu
        ? suplemento
        : (prod.precio_libre ? entero(datos?.precio, 'precio', { min: 0 })
            : precioProductoZona(this.db, prod, zonaDePedido(this.db, pedidoId).zona_id))
          + mods.reduce((s, m) => s + m.precio, 0);
      const cantidadCambio = Math.min(1, l.cantidad);
      const diferencia = Math.round((precioUnitario - l.precio_unitario) * cantidadCambio);
      const totalAntes = pedido.total;
      const marca = ahora();
      const notas = datos?.notas !== undefined
        ? texto(datos.notas, 'notas', { opcional: true, max: 200 })
        : l.notas;

      // Si la línea trae varias unidades, se parte: queda el resto como
      // estaba y la unidad cambiada es una línea nueva (misma instancia de
      // menú si lo era). Con una sola unidad se transforma la propia línea.
      let lineaNuevaId = l.id;
      if (l.cantidad > cantidadCambio) {
        this.db.run('UPDATE lineas_pedido SET cantidad = ? WHERE id = ?', l.cantidad - cantidadCambio, l.id);
        lineaNuevaId = this.db.run(
          `INSERT INTO lineas_pedido (pedido_id, producto_id, nombre, cantidad, precio_unitario, impuesto_pct,
             modificadores_json, notas, impresora_id, estado, anulado_motivo, usuario_id, dispositivo_id,
             creado_en, enviado_en, tiempo, marchado_en, estado_cocina, preparando_en, listo_en, servido_en,
             anulado_en, menu_instancia, menu_id, menu_nombre, menu_grupo_nombre, menu_es_base, suplemento,
             menu_grupo_id, cambio_de_producto_id, cambio_de_nombre, cambio_en, cambio_estado_anterior, precio_manual)
           SELECT pedido_id, producto_id, nombre, ?, precio_unitario, impuesto_pct,
             modificadores_json, notas, impresora_id, estado, anulado_motivo, usuario_id, dispositivo_id,
             creado_en, enviado_en, tiempo, marchado_en, estado_cocina, preparando_en, listo_en, servido_en,
             anulado_en, menu_instancia, menu_id, menu_nombre, menu_grupo_nombre, menu_es_base, suplemento,
             menu_grupo_id, cambio_de_producto_id, cambio_de_nombre, cambio_en, cambio_estado_anterior, precio_manual
           FROM lineas_pedido WHERE id = ?`,
          cantidadCambio, l.id
        ).id;
      }
      this.db.run(
        `UPDATE lineas_pedido SET producto_id = ?, nombre = ?, precio_unitario = ?, impuesto_pct = ?,
           modificadores_json = ?, notas = ?, impresora_id = ?, suplemento = ?,
           menu_grupo_id = ?, estado = 'enviado', estado_cocina = 'pendiente',
           enviado_en = ?, marchado_en = ?, preparando_en = NULL, listo_en = NULL, servido_en = NULL,
           anulado_motivo = NULL, anulado_en = NULL, usuario_id = ?, dispositivo_id = ?,
           cambio_de_producto_id = ?, cambio_de_nombre = ?, cambio_en = ?, cambio_estado_anterior = ?, precio_manual = ?
         WHERE id = ?`,
        prod.id, prod.nombre_corto || prod.nombre, precioUnitario, prod.iva ?? 0,
        mods.length ? JSON.stringify(mods) : null, notas,
        prod.impresora_id ?? prod.impresora_familia ?? null,
        esMenu ? suplemento : 0,
        esMenu ? grupo.id : null,
        marca, marca, ctx.usuario.id, ctx.dispositivo_id,
        l.producto_id, l.nombre, marca, l.estado_cocina, (!esMenu && prod.precio_libre) ? 1 : 0,
        lineaNuevaId
      );
      this.recalcular(pedidoId);
      this.comprobarPagado(pedidoId);
      const totalDespues = this.db.get('SELECT total FROM pedidos WHERE id = ?', pedidoId).total;
      const mesa = pedido.mesa_id
        ? this.db.get('SELECT nombre FROM mesas WHERE id = ?', pedido.mesa_id)?.nombre
        : null;
      const cambio = {
        linea_id: lineaNuevaId,
        linea_original_id: l.id,
        pedido_id: pedidoId,
        mesa_nombre: mesa,
        cantidad: cantidadCambio,
        tiempo: l.tiempo,
        es_menu: esMenu,
        menu_nombre: l.menu_nombre,
        grupo_nombre: grupo?.nombre || l.menu_grupo_nombre || null,
        familia_nombre: esMenu ? null : prod.familia_nombre,
        estado_anterior: l.estado_cocina,
        anterior: {
          producto_id: l.producto_id, nombre: l.nombre,
          precio_unitario: l.precio_unitario, suplemento: l.suplemento || 0,
          impresora_id: l.impresora_id,
        },
        nuevo: {
          producto_id: prod.id, nombre: prod.nombre_corto || prod.nombre,
          precio_unitario: precioUnitario, suplemento: esMenu ? suplemento : 0,
          impuesto_pct: prod.iva ?? 0,
          impresora_id: prod.impresora_id ?? prod.impresora_familia ?? null,
          modificadores: mods, notas,
        },
        diferencia_importe: diferencia,
        total_antes: totalAntes,
        total_despues: totalDespues,
        usuario_nombre: ctx.usuario.nombre,
        cambio_en: marca,
      };
      this.auditar(ctx, 'cambio_plato', 'linea', lineaNuevaId, {
        pedido_id: pedidoId,
        mesa: mesa ? `Mesa ${mesa}` : pedido.nombre || 'Venta directa',
        linea_original_id: l.id,
        cantidad: cantidadCambio,
        es_menu: esMenu,
        menu_nombre: l.menu_nombre,
        grupo: cambio.grupo_nombre,
        familia: cambio.familia_nombre,
        anterior: cambio.anterior,
        nuevo: cambio.nuevo,
        estado_cocina_anterior: l.estado_cocina,
        diferencia_importe: diferencia,
        total_antes: totalAntes,
        total_despues: totalDespues,
      });
      return cambio;
    });

    const pedido = this.obtener(pedidoId);
    // Comanda CAMBIO a la estación del plato nuevo y, si el viejo iba a otra
    // estación, también a la suya para que no lo prepare. Impresora
    // «ninguna» o sin impresora: no se encola nada.
    const comandas = [];
    const impresorasIds = [...new Set(
      [resultado.nuevo.impresora_id, resultado.anterior.impresora_id].filter(Boolean)
    )];
    for (const impId of impresorasIds) {
      const impresora = this.db.get('SELECT * FROM impresoras WHERE id = ?', impId);
      if (!impresora) continue;
      const txt = textoCambio(pedido, resultado, impresora, impresora.ancho_caracteres);
      const res = await this.imprimirEnCola({
        impresora, texto: txt, tipo: 'comanda', pedido_id: pedidoId, ctx,
        descripcion: this.descripcionPedido(
          pedido, `cambio ${resultado.anterior.nombre} → ${resultado.nuevo.nombre}`
        ),
      });
      comandas.push({ impresora: impresora.nombre, impresora_id: impresora.id, texto: txt, ...res });
    }
    this.notificar(pedidoId);
    this.eventos.emitir('cocina', {
      pedido_id: pedidoId, linea_id: resultado.linea_id, cambio: true,
      anterior: resultado.anterior.nombre, nuevo: resultado.nuevo.nombre,
    });
    this.eventos.emitir('comanda', {
      pedido_id: pedidoId, mesa_id: pedido.mesa_id, tiempos: [resultado.tiempo],
      marcha: false, cambio: true,
    });
    return { pedido: this.obtener(pedidoId), cambio: resultado, comandas };
  }

  comprobarPagado(id) {
    const p = this.db.get('SELECT total, (SELECT COALESCE(SUM(importe),0) FROM pagos WHERE pedido_id = ?) AS pagado FROM pedidos WHERE id = ?', id, id);
    if (p.pagado > p.total) throw err.conflicto('El total no puede quedar por debajo de lo ya cobrado a cuenta');
  }

  // Tiempos a enviar según las opciones: { tiempos: [0,1] }, { tiempo: 2 } o
  // nada (todo lo pendiente, comportamiento de siempre para clientes antiguos).
  tiemposAEnviar(opciones = {}) {
    if (opciones.tiempos !== undefined) {
      if (!Array.isArray(opciones.tiempos) || !opciones.tiempos.length)
        throw err.peticion('Indica al menos un tiempo que enviar');
      return [...new Set(opciones.tiempos.map((t) => validarTiempo(t)))].sort((a, b) => a - b);
    }
    if (opciones.tiempo !== undefined) return [validarTiempo(opciones.tiempo)];
    return null; // todos
  }

  // Marca como enviadas las líneas pendientes (solo las de los tiempos
  // indicados, si se indican) y manda una comanda a cada impresora,
  // agrupada por tiempo. Enviar un tiempo es marcharlo: queda registrado
  // en marchado_en además de enviado_en.
  async enviarCocina(id, ctx, opciones = {}) {
    const tiempos = this.tiemposAEnviar(opciones);
    const marcha = !!opciones.marcha;
    // Auto-envío desde Barra: solo las líneas recién tocadas, sin arrastrar
    // bebidas pendientes ni raciones que esperaban en la cuenta.
    const soloIds = Array.isArray(opciones.linea_ids) && opciones.linea_ids.length
      ? [...new Set(opciones.linea_ids.map((x) => entero(x, 'linea_ids')))] : null;
    const { pedido, grupos, enviadasIds } = this.db.tx(() => {
      this.abierto(id);
      // La línea base de un menú nunca va a cocina (nace enviada/servida);
      // se excluye expresamente para que no cuente como enviada ni pendiente.
      const pend = soloIds
        ? this.db.all(
            `SELECT id FROM lineas_pedido WHERE pedido_id = ? AND estado = 'pendiente' AND menu_es_base = 0
             AND id IN (${soloIds.map(() => '?').join(',')})`, id, ...soloIds)
        : tiempos
          ? this.db.all(
              `SELECT id FROM lineas_pedido WHERE pedido_id = ? AND estado = 'pendiente' AND menu_es_base = 0
               AND tiempo IN (${tiempos.map(() => '?').join(',')})`, id, ...tiempos)
          : this.db.all("SELECT id FROM lineas_pedido WHERE pedido_id = ? AND estado = 'pendiente' AND menu_es_base = 0", id);
      if (!pend.length) return { pedido: null, grupos: [], enviadasIds: [] };
      const ids = pend.map((x) => x.id);
      const marca = ahora();
      this.db.run(
        `UPDATE lineas_pedido SET estado = 'enviado', enviado_en = ?, marchado_en = ?,
           estado_cocina = CASE WHEN estado_cocina = 'servido' THEN 'pendiente' ELSE estado_cocina END,
           servido_en = CASE WHEN estado_cocina = 'servido' THEN NULL ELSE servido_en END
         WHERE id IN (${ids.map(() => '?').join(',')})`,
        marca, marca, ...ids
      );
      this.db.run('UPDATE pedidos SET version = version + 1 WHERE id = ?', id);
      const pedido = this.obtener(id);
      const conjunto = new Set(ids);
      const porImpresora = new Map();
      for (const l of pedido.lineas.filter((x) => conjunto.has(x.id) && x.impresora_id)) {
        if (!porImpresora.has(l.impresora_id)) porImpresora.set(l.impresora_id, []);
        porImpresora.get(l.impresora_id).push(l);
      }
      const grupos = [...porImpresora.entries()].map(([impId, lineas]) => ({
        impresora: this.db.get('SELECT * FROM impresoras WHERE id = ?', impId),
        lineas,
      }));
      return { pedido, grupos, enviadasIds: ids };
    });
    const tiemposEnviados = tiempos || [0, 1, 2, 3];
    if (!pedido) {
      const que = tiempos ? tiempos.map((t) => NOMBRES_TIEMPO[t].toLowerCase()).join(' y ') : 'ningún tiempo';
      return {
        enviadas: 0, comandas: [], tiempos: tiemposEnviados,
        mensaje: `No hay nada pendiente de ${marcha ? 'marchar' : 'enviar'} en ${que}`,
        pedido: this.obtener(id),
      };
    }

    const comandas = [];
    for (const g of grupos.filter((x) => x.impresora)) {
      const txt = textoComanda(pedido, g.lineas, g.impresora, g.impresora.ancho_caracteres, { marcha });
      const tiemposGrupo = [...new Set(g.lineas.map((l) => l.tiempo ?? 1))].sort((a, b) => a - b);
      const res = await this.imprimirEnCola({
        impresora: g.impresora, texto: txt, tipo: 'comanda', pedido_id: id, ctx,
        descripcion: this.descripcionPedido(pedido,
          `${marcha ? 'marcha' : 'comanda'} ${tiemposGrupo.map((t) => NOMBRES_TIEMPO[t].toLowerCase()).join(' y ')}`),
      });
      comandas.push({ impresora: g.impresora.nombre, impresora_id: g.impresora.id, texto: txt, ...res });
    }
    this.notificar(id);
    this.eventos.emitir('comanda', { pedido_id: id, mesa_id: pedido.mesa_id, tiempos: tiemposEnviados, marcha });
    return { enviadas: enviadasIds.length, comandas, tiempos: tiemposEnviados, pedido: this.obtener(id) };
  }

  // Marchar un tiempo: envía solo sus líneas pendientes e imprime su comanda.
  // Si no hay nada pendiente de ese tiempo no imprime nada y lo dice claro.
  async marchar(id, datos, ctx) {
    const tiempo = validarTiempo(datos?.tiempo);
    const r = await this.enviarCocina(id, ctx, { tiempo, marcha: true });
    return { ...r, tiempo, marchadas: r.enviadas };
  }

  // Reimprime la comanda de lo ya enviado a cocina, agrupada por estación y
  // tiempo igual que al enviar. Crea trabajos nuevos en la cola (no resucita
  // los antiguos) y el papel lo dice: *** REIMPRESIÓN ***, para que cocina
  // no lo prepare dos veces sin darse cuenta. Con { tiempo } solo ese tiempo.
  async reimprimirComanda(id, datos, ctx) {
    const pedido = this.obtener(id);
    const tiempo = datos?.tiempo !== undefined ? validarTiempo(datos.tiempo) : null;
    const enviadas = pedido.lineas.filter(
      (l) => l.estado === 'enviado' && !l.menu_es_base && l.impresora_id && (tiempo === null || (l.tiempo ?? 1) === tiempo)
    );
    if (!enviadas.length)
      return {
        reimpresas: 0, comandas: [], pedido,
        mensaje: tiempo === null
          ? 'Todavía no se ha enviado nada a cocina en esta cuenta'
          : `No hay nada enviado a cocina en ${NOMBRES_TIEMPO[tiempo].toLowerCase()}`,
      };
    const porImpresora = new Map();
    for (const l of enviadas) {
      if (!porImpresora.has(l.impresora_id)) porImpresora.set(l.impresora_id, []);
      porImpresora.get(l.impresora_id).push(l);
    }
    const comandas = [];
    for (const [impId, lineas] of porImpresora) {
      const impresora = this.db.get('SELECT * FROM impresoras WHERE id = ?', impId);
      if (!impresora) continue;
      const ancho = impresora.ancho_caracteres;
      const cabecera = '*** REIMPRESIÓN ***';
      const txt = `${' '.repeat(Math.max(0, Math.floor((ancho - cabecera.length) / 2)))}${cabecera}\n` +
        textoComanda(pedido, lineas, impresora, ancho, { marcha: tiempo !== null && tiempo >= 2 });
      const res = await this.imprimirEnCola({
        impresora, texto: txt, tipo: 'comanda', pedido_id: id, ctx,
        descripcion: this.descripcionPedido(pedido, 'reimpresión de comanda'),
      });
      comandas.push({ impresora: impresora.nombre, impresora_id: impresora.id, texto: txt, ...res });
    }
    this.auditar(ctx, 'reimprimir_comanda', 'pedido', id, { lineas: enviadas.length, tiempo });
    return { reimpresas: enviadas.length, comandas, pedido: this.obtener(id) };
  }

  // Precio que tendría una línea en otra zona, o null si no se recalcula:
  // enviadas a cocina, precio libre/manual y suplementos de menú no se
  // tocan. La base de un menú solo se recalcula si ninguna elección salió.
  precioLineaEnZona(l, zonaId) {
    if (!zonaId || l.estado === 'anulado' || l.precio_manual) return null;
    if (l.menu_es_base) {
      const enviada = this.db.get(
        'SELECT 1 AS x FROM lineas_pedido WHERE menu_instancia = ? AND menu_es_base = 0 AND enviado_en IS NOT NULL',
        l.menu_instancia);
      if (enviada || !l.menu_id) return null;
      const menu = this.db.get('SELECT * FROM menus WHERE id = ?', l.menu_id);
      return menu ? precioMenuZona(this.db, menu, zonaId) : null;
    }
    if (l.menu_instancia || l.estado !== 'pendiente' || !l.producto_id) return null;
    const prod = this.db.get('SELECT * FROM productos WHERE id = ?', l.producto_id);
    if (!prod || prod.precio_libre) return null;
    const mods = l.modificadores_json ? JSON.parse(l.modificadores_json) : [];
    return precioProductoZona(this.db, prod, zonaId) + mods.reduce((sum, m) => sum + m.precio, 0);
  }

  // Líneas que viajarían al mover/traspasar (un menú viaja entero).
  lineasAMover(id, lineas) {
    if (!lineas) return this.db.all('SELECT * FROM lineas_pedido WHERE pedido_id = ?', id);
    const ids = new Set(lineas);
    for (const lid of lineas) {
      const l = this.db.get('SELECT menu_instancia FROM lineas_pedido WHERE id = ? AND pedido_id = ?', lid, id);
      if (l?.menu_instancia)
        for (const x of this.db.all('SELECT id FROM lineas_pedido WHERE menu_instancia = ? AND pedido_id = ?', l.menu_instancia, id))
          ids.add(x.id);
    }
    return [...ids].map((lid) => this.db.get('SELECT * FROM lineas_pedido WHERE id = ? AND pedido_id = ?', lid, id)).filter(Boolean);
  }

  // Total nuevo antes de confirmar un cambio de mesa/zona: lo sin enviar
  // se recalcula a la zona destino; lo enviado y el precio libre, no.
  previsualizarMover(id, datos) {
    const destinoMesa = entero(datos.mesa_id, 'mesa_id');
    const lineas = Array.isArray(datos.lineas) && datos.lineas.length ? datos.lineas.map((x) => entero(x, 'línea')) : null;
    const p = this.abierto(id);
    if (p.mesa_id === destinoMesa) throw err.peticion('El pedido ya está en esa mesa');
    // La previsualización valida igual que confirmar: un traspaso parcial
    // de una cuenta con pagos a cuenta se avisa ya aquí, con el mismo
    // mensaje que dará mover, y no al confirmar.
    if (lineas && this.db.get('SELECT 1 AS x FROM pagos WHERE pedido_id = ?', id))
      throw err.conflicto('No se pueden traspasar líneas de una cuenta con pagos a cuenta');
    const mesa = this.db.get(`SELECT m.*, z.nombre AS zona_nombre FROM mesas m
      JOIN zonas z ON z.id = m.zona_id WHERE m.id = ? AND m.activa = 1`, destinoMesa);
    if (!mesa) throw err.noEncontrado('Mesa destino no encontrada');
    const destino = this.db.get("SELECT * FROM pedidos WHERE mesa_id = ? AND estado = 'abierto'", destinoMesa);
    const viajan = this.lineasAMover(id, lineas);
    const cambios = [];
    let deltaSubtotal = 0;
    for (const l of viajan) {
      const nuevo = this.precioLineaEnZona(l, mesa.zona_id);
      if (nuevo === null || nuevo === l.precio_unitario) continue;
      cambios.push({ linea_id: l.id, nombre: l.nombre, cantidad: l.cantidad, antes: l.precio_unitario, despues: nuevo });
      deltaSubtotal += Math.round(nuevo * l.cantidad) - Math.round(l.precio_unitario * l.cantidad);
    }
    const subtotalViaja = viajan.filter((l) => l.estado !== 'anulado')
      .reduce((sum, l) => sum + Math.round(l.precio_unitario * l.cantidad), 0);
    const pctDestino = destino ? destino.descuento_pct : (lineas ? 0 : p.descuento_pct);
    const subtotalDestino = (destino ? destino.subtotal : 0) + subtotalViaja + deltaSubtotal;
    const totalDespues = subtotalDestino - Math.round((subtotalDestino * pctDestino) / 100);
    const totalAntes = destino ? destino.total + subtotalViaja - Math.round((subtotalViaja * pctDestino) / 100)
      : (lineas ? subtotalViaja : p.total);
    // Pagos a cuenta que acabarían en la cuenta destino: si el recálculo de
    // zona deja el total por debajo, se avisa ya aquí y no al confirmar.
    const pagosDe = (pid) => this.db.get('SELECT COALESCE(SUM(importe),0) AS s FROM pagos WHERE pedido_id = ?', pid).s;
    const pagado = (destino ? pagosDe(destino.id) : 0) + (lineas ? 0 : pagosDe(id));
    this.comprobarPagadoZona(totalDespues, pagado, mesa.zona_nombre);
    return {
      mesa_destino: destinoMesa, mesa_nombre: mesa.nombre,
      zona_destino: mesa.zona_nombre, zona_id: mesa.zona_id,
      destino_ocupado: !!destino, cambios,
      total_antes: totalAntes, total_despues: totalDespues,
      diferencia: totalDespues - totalAntes,
    };
  }

  comprobarPagadoZona(total, pagado, zonaNombre) {
    if (pagado > total)
      throw err.conflicto(`Con los precios de ${zonaNombre} la cuenta quedaría en ${(total / 100).toFixed(2).replace('.', ',')} €, ` +
        `por debajo de los ${(pagado / 100).toFixed(2).replace('.', ',')} € ya cobrados a cuenta. ` +
        'Devuelve la diferencia o pon precio libre a las líneas antes de moverla.');
  }

  recalcarLineasZona(lineas, zonaId) {
    const cambios = [];
    for (const l of lineas) {
      const nuevo = this.precioLineaEnZona(l, zonaId);
      if (nuevo === null || nuevo === l.precio_unitario) continue;
      this.db.run('UPDATE lineas_pedido SET precio_unitario = ? WHERE id = ?', nuevo, l.id);
      cambios.push({ linea_id: l.id, nombre: l.nombre, cantidad: l.cantidad, antes: l.precio_unitario, despues: nuevo });
    }
    return cambios;
  }

  // Mueve la cuenta a otra mesa. Si la mesa destino tiene cuenta, se juntan.
  // Con `lineas` solo se trasladan esas líneas (traspaso parcial).
  // Al cambiar de zona, lo sin enviar se recalcula al precio de la zona
  // destino; lo enviado a cocina y el precio libre conservan su precio.
  mover(id, datos, ctx) {
    const destinoMesa = entero(datos.mesa_id, 'mesa_id');
    const lineas = Array.isArray(datos.lineas) && datos.lineas.length ? datos.lineas.map((x) => entero(x, 'línea')) : null;
    let destinoId;
    this.db.tx(() => {
      const p = this.abierto(id);
      if (p.mesa_id === destinoMesa) throw err.peticion('El pedido ya está en esa mesa');
      if (this.db.get('SELECT 1 AS x FROM pagos WHERE pedido_id = ?', id) && lineas)
        throw err.conflicto('No se pueden traspasar líneas de una cuenta con pagos a cuenta');
      const mesa = this.db.get(`SELECT m.*, z.nombre AS zona_nombre FROM mesas m
        JOIN zonas z ON z.id = m.zona_id WHERE m.id = ? AND m.activa = 1`, destinoMesa);
      if (!mesa) throw err.noEncontrado('Mesa destino no encontrada');
      const destino = this.db.get("SELECT id FROM pedidos WHERE mesa_id = ? AND estado = 'abierto'", destinoMesa);
      const viajan = this.lineasAMover(id, lineas);
      const cambiosPrecio = this.recalcarLineasZona(viajan, mesa.zona_id);

      if (!destino && !lineas) {
        // Pasar a mesa (también desde un grupo de barra): deja de ser
        // grupo, el número de barra queda libre para el siguiente.
        this.db.run('UPDATE pedidos SET mesa_id = ?, barra_numero = NULL, zona_id = ?, zona_nombre = ?, version = version + 1 WHERE id = ?',
          destinoMesa, mesa.zona_id, mesa.zona_nombre, id);
        destinoId = id;
        this.recalcular(destinoId);
      } else {
        destinoId = destino
          ? destino.id
          : this.db.run(`INSERT INTO pedidos (mesa_id, zona_id, zona_nombre, comensales, usuario_id, dispositivo_id)
              VALUES (?,?,?,?,?,?)`, destinoMesa, mesa.zona_id, mesa.zona_nombre, 0, ctx.usuario.id, ctx.dispositivo_id).id;
        if (destino)
          this.db.run('UPDATE pedidos SET zona_id = ?, zona_nombre = ? WHERE id = ?', mesa.zona_id, mesa.zona_nombre, destinoId);
        if (lineas) {
          for (const l of viajan)
            this.db.run('UPDATE lineas_pedido SET pedido_id = ? WHERE id = ? AND pedido_id = ?', destinoId, l.id, id);
        } else {
          this.db.run('UPDATE lineas_pedido SET pedido_id = ? WHERE pedido_id = ?', destinoId, id);
          this.db.run('UPDATE pagos SET pedido_id = ? WHERE pedido_id = ?', destinoId, id);
          this.db.run('UPDATE pedidos SET comensales = comensales + ? WHERE id = ?', p.comensales, destinoId);
        }
        this.recalcular(destinoId);
        const quedan = this.db.get('SELECT COUNT(*) AS n FROM lineas_pedido WHERE pedido_id = ?', id).n;
        if (!quedan && !this.db.get('SELECT 1 AS x FROM pagos WHERE pedido_id = ?', id)) this.db.run('DELETE FROM pedidos WHERE id = ?', id);
        else { this.recalcular(id); this.comprobarPagado(id); }
      }
      const finalDestino = this.db.get(
        'SELECT total, (SELECT COALESCE(SUM(importe),0) FROM pagos WHERE pedido_id = ?) AS pagado FROM pedidos WHERE id = ?',
        destinoId, destinoId);
      this.comprobarPagadoZona(finalDestino.total, finalDestino.pagado, mesa.zona_nombre);
      this.auditar(ctx, 'mover', 'pedido', id, {
        mesa_destino: destinoMesa, zona_destino: mesa.zona_nombre, lineas,
        barra_numero_origen: p.barra_numero ?? null, cambios_precio: cambiosPrecio,
      });
    });
    this.notificar(id, destinoId);
    return this.obtener(destinoId);
  }

  async imprimirCuenta(id, ctx) {
    this.db.run("UPDATE pedidos SET cuenta_impresa = 1, version = version + 1 WHERE id = ? AND estado = 'abierto'", id);
    const pedido = this.obtener(id);
    const texto = this.textoTicket(pedido, { proforma: pedido.estado === 'abierto' });
    const res = await this.imprimirEnCola({
      impresora: this.impresoraTickets(), texto, tipo: 'cuenta', pedido_id: id, ctx,
      descripcion: this.descripcionPedido(pedido, 'cuenta'),
    });
    this.notificar(id);
    return { texto, ...res, pedido };
  }

  impresoraTickets() {
    return this.db.get('SELECT * FROM impresoras WHERE es_tickets = 1 AND activa = 1 ORDER BY id LIMIT 1');
  }

  textoTicket(pedido, opts) {
    const imp = this.impresoraTickets();
    return textoTicket(pedido, this.db.getConfig(), imp?.ancho_caracteres || 42, opts);
  }

  // Registra pagos. Si `lineas` viene informado ([{id, cantidad}]), esas líneas se separan en
  // un ticket nuevo que se cobra entero (dividir cuenta por productos).
  // Si los pagos no cubren el total, quedan como pago a cuenta (dividir a partes iguales, pago mixto).
  async cobrar(id, datos, ctx) {
    const turno = this.turnoAbierto();
    if (!turno) throw Object.assign(err.conflicto('La caja está cerrada. Abre un turno para poder cobrar.'), { codigo: 'turno_cerrado' });
    if (!Array.isArray(datos.pagos) || !datos.pagos.length) throw err.peticion('Indica al menos un pago');

    const resultado = this.db.tx(() => {
      const original = this.abierto(id);
      this.comprobarVersion(original, datos.version);
      const objetivoId = datos.lineas?.length ? this.separarLineas(original, datos.lineas, ctx) : id;
      const p = this.db.get('SELECT * FROM pedidos WHERE id = ?', objetivoId);
      if (!this.db.get("SELECT 1 AS x FROM lineas_pedido WHERE pedido_id = ? AND estado != 'anulado'", objetivoId))
        throw err.peticion('El pedido no tiene productos');
      let pendiente = p.total - this.db.get('SELECT COALESCE(SUM(importe),0) AS s FROM pagos WHERE pedido_id = ?', objetivoId).s;
      let abrirCajon = false;

      for (const pg of datos.pagos) {
        if (pendiente <= 0) break;
        const metodo = this.db.get('SELECT * FROM metodos_pago WHERE id = ? AND activo = 1', entero(pg.metodo_pago_id, 'metodo_pago_id'));
        if (!metodo) throw err.peticion('Forma de pago no válida');
        let importe = entero(pg.importe ?? pendiente, 'importe', { min: 1 });
        let entregado = null, cambio = 0;
        if (metodo.tipo === 'efectivo') {
          entregado = entero(pg.entregado ?? importe, 'entregado', { min: 0 });
          importe = Math.min(importe, pendiente, entregado);
          cambio = entregado - importe;
        } else if (importe > pendiente) throw err.peticion(`El importe con ${metodo.nombre} supera lo pendiente`);
        if (metodo.abre_cajon) abrirCajon = true;
        this.db.run(
          `INSERT INTO pagos (pedido_id, metodo_pago_id, metodo_nombre, metodo_tipo, importe, entregado, cambio, usuario_id, turno_id)
           VALUES (?,?,?,?,?,?,?,?,?)`,
          objetivoId, metodo.id, metodo.nombre, metodo.tipo, importe, entregado, cambio, ctx.usuario.id, turno.id
        );
        pendiente -= importe;
      }

      let cerrado = false;
      if (pendiente <= 0) {
        this.cerrarPedido(objetivoId, turno.id, 'T');
        cerrado = true;
      } else {
        this.db.run('UPDATE pedidos SET version = version + 1 WHERE id = ?', objetivoId);
      }
      this.auditar(ctx, 'cobro', 'pedido', objetivoId, { pagos: datos.pagos, cerrado });
      return { objetivoId, cerrado, abrirCajon };
    });

    const pedido = this.obtener(resultado.objetivoId);
    let impresion = null;
    const cfg = this.db.getConfig();
    const texto = resultado.cerrado ? this.textoTicket(pedido) : null;
    const imprimir = datos.imprimir ?? cfg.imprimir_ticket_al_cobrar === '1';
    const imp = this.impresoraTickets();
    if (resultado.cerrado && imprimir)
      impresion = await this.imprimirEnCola({
        impresora: imp, texto, tipo: 'ticket', pedido_id: resultado.objetivoId, ctx,
        descripcion: this.descripcionPedido(pedido, `ticket ${pedido.serie}-${pedido.numero}`),
        opciones: { abrirCajon: resultado.abrirCajon },
      });
    else if (resultado.abrirCajon) impresion = await this.abrirCajon(ctx);
    this.notificar(id, resultado.objetivoId);
    return { pedido, cerrado: resultado.cerrado, texto_ticket: texto, impresion, pedido_original_id: id };
  }

  async abrirCajon(ctx = null) {
    const imp = this.impresoraTickets();
    if (!imp || (imp.tipo !== 'red' && imp.tipo !== 'windows')) return { impreso: false, sin_impresora: true };
    return this.imprimirEnCola({
      impresora: imp, texto: '', tipo: 'cajon', ctx,
      descripcion: 'Apertura de cajón',
      opciones: imp.tipo === 'red'
        ? { cortar: false, abrirCajon: true }
        : { abrirCajon: true, soloCajon: true },
    });
  }

  separarLineas(original, lineas, ctx) {
    if (this.db.get('SELECT 1 AS x FROM pagos WHERE pedido_id = ?', original.id))
      throw err.conflicto('Esta cuenta ya tiene pagos a cuenta: termina de cobrarla entera');
    const nombreMesa = original.mesa_id ? this.db.get('SELECT nombre FROM mesas WHERE id = ?', original.mesa_id).nombre : null;
    const nuevoId = this.db.run(
      'INSERT INTO pedidos (mesa_id, zona_id, zona_nombre, nombre, usuario_id, dispositivo_id, descuento_pct, abierto_en) VALUES (NULL,?,?,?,?,?,?,?)',
      original.zona_id ?? null, original.zona_nombre ?? null,
      nombreMesa ? `Mesa ${nombreMesa} (dividida)` : `${original.nombre || 'Venta'} (dividida)`,
      original.usuario_id, ctx.dispositivo_id, original.descuento_pct, original.abierto_en
    ).id;
    const procesadas = new Set();
    for (const sel of lineas) {
      // Ya separada al expandir la instancia de un menú: no repetir.
      if (procesadas.has(entero(sel.id, 'línea'))) continue;
      const l = this.db.get("SELECT * FROM lineas_pedido WHERE id = ? AND pedido_id = ? AND estado != 'anulado'", entero(sel.id, 'línea'), original.id);
      if (!l) throw err.peticion('Línea no válida para dividir');
      const cant = numero(sel.cantidad ?? l.cantidad, 'cantidad', { min: 0.001 });
      if (cant > l.cantidad + 1e-9) throw err.peticion(`Cantidad a cobrar de "${l.nombre}" mayor que la pedida`);
      if (l.menu_instancia) {
        // Un menú se cobra entero: seleccionar una elección (o la base)
        // separa toda la instancia y no admite cantidades parciales.
        if (Math.abs(cant - l.cantidad) >= 1e-9)
          throw err.peticion(`El menú "${l.menu_nombre || l.nombre}" no se puede partir: se cobra entero`);
        for (const x of this.db.all(
          'SELECT id FROM lineas_pedido WHERE menu_instancia = ? AND pedido_id = ?',
          l.menu_instancia, original.id
        )) {
          procesadas.add(x.id);
          this.db.run('UPDATE lineas_pedido SET pedido_id = ? WHERE id = ?', nuevoId, x.id);
        }
      } else if (Math.abs(cant - l.cantidad) < 1e-9) {
        procesadas.add(l.id);
        this.db.run('UPDATE lineas_pedido SET pedido_id = ? WHERE id = ?', nuevoId, l.id);
      } else {
        procesadas.add(l.id);
        this.db.run('UPDATE lineas_pedido SET cantidad = ? WHERE id = ?', l.cantidad - cant, l.id);
        this.db.run(
          `INSERT INTO lineas_pedido (pedido_id, producto_id, nombre, cantidad, precio_unitario, impuesto_pct, modificadores_json,
             notas, impresora_id, tiempo, estado, estado_cocina, usuario_id, dispositivo_id, creado_en, enviado_en, marchado_en,
             preparando_en, listo_en, servido_en, anulado_en,
             menu_instancia, menu_id, menu_nombre, menu_grupo_nombre, menu_es_base, suplemento, menu_grupo_id,
             cambio_de_producto_id, cambio_de_nombre, cambio_en, cambio_estado_anterior, precio_manual)
           SELECT ?, producto_id, nombre, ?, precio_unitario, impuesto_pct, modificadores_json, notas, impresora_id, tiempo, estado,
             estado_cocina, usuario_id, dispositivo_id, creado_en, enviado_en, marchado_en,
             preparando_en, listo_en, servido_en, anulado_en,
             menu_instancia, menu_id, menu_nombre, menu_grupo_nombre, menu_es_base, suplemento, menu_grupo_id,
             cambio_de_producto_id, cambio_de_nombre, cambio_en, cambio_estado_anterior, precio_manual
           FROM lineas_pedido WHERE id = ?`,
          nuevoId, cant, l.id
        );
      }
    }
    this.recalcular(nuevoId);
    this.recalcular(original.id);
    return nuevoId;
  }

  cerrarPedido(id, turnoId, serie) {
    const cfg = this.db.getConfig();
    const serieFinal = serie === 'R' ? `${cfg.ticket_serie || 'T'}R` : cfg.ticket_serie || 'T';
    const claveUltimo = serie === 'R' ? 'ticket_ultimo_numero_rect' : 'ticket_ultimo_numero';
    const numeroTicket = Number(cfg[claveUltimo] || 0) + 1;
    this.db.setConfig(claveUltimo, numeroTicket);
    this.db.run(
      `UPDATE pedidos SET estado = 'cobrado', serie = ?, numero = ?, turno_id = ?, cerrado_en = ?,
       version = version + 1 WHERE id = ?`,
      serieFinal, numeroTicket, turnoId, ahora(), id
    );
    // Las líneas que quedaran sin enviar se dan por servidas, también en el KDS:
    // cobrar una venta directa no debe dejar una comanda fantasma en cocina.
    this.db.run(
      `UPDATE lineas_pedido SET estado = 'enviado', enviado_en = COALESCE(enviado_en, ?),
         estado_cocina = 'servido', servido_en = COALESCE(servido_en, ?)
       WHERE pedido_id = ? AND estado = 'pendiente'`,
      ahora(), ahora(), id
    );
  }

  // Anula una cuenta abierta (nunca cobrada).
  anular(id, motivo, ctx) {
    this.db.tx(() => {
      const p = this.abierto(id);
      if (this.db.get('SELECT 1 AS x FROM pagos WHERE pedido_id = ?', id)) throw err.conflicto('La cuenta tiene pagos a cuenta: no se puede anular');
      // La base de un menú nace «enviada» pero no ha salido nada a cocina:
      // no cuenta para exigir encargado al anular la cuenta.
      const enviadas = this.db.get(
        "SELECT COUNT(*) AS n FROM lineas_pedido WHERE pedido_id = ? AND estado = 'enviado' AND menu_es_base = 0", id
      ).n;
      if (enviadas) exigirRol(ctx, 'encargado', 'anular cuentas con productos enviados');
      if (!enviadas && !this.db.get('SELECT 1 AS x FROM lineas_pedido WHERE pedido_id = ?', id)) {
        this.db.run('DELETE FROM pedidos WHERE id = ?', id); // cuenta vacía: se borra sin más
        return;
      }
      this.db.run("UPDATE pedidos SET estado = 'anulado', anulado_motivo = ?, cerrado_en = ?, version = version + 1 WHERE id = ?",
        texto(motivo, 'motivo', { opcional: true }), ahora(), id);
      this.auditar(ctx, 'anular_pedido', 'pedido', id, { motivo, total: p.total });
    });
    this.notificar(id);
    this.eventos.emitir('cocina', { pedido_id: id, anulada: true });
    return { ok: true };
  }

  // Ticket cobrado -> ticket rectificativo con importes negativos (devolución completa).
  rectificar(id, datos, ctx) {
    exigirRol(ctx, 'encargado', 'hacer devoluciones');
    const turno = this.turnoAbierto();
    if (!turno) throw Object.assign(err.conflicto('La caja está cerrada. Abre un turno para hacer la devolución.'), { codigo: 'turno_cerrado' });
    const nuevoId = this.db.tx(() => {
      const p = this.db.get('SELECT * FROM pedidos WHERE id = ?', id);
      if (!p || p.estado !== 'cobrado') throw err.conflicto('Solo se pueden rectificar tickets cobrados');
      if (p.rectifica_pedido_id) throw err.conflicto('No se puede rectificar un ticket rectificativo');
      if (this.db.get('SELECT 1 AS x FROM pedidos WHERE rectifica_pedido_id = ?', id)) throw err.conflicto('Este ticket ya fue rectificado');
      const nid = this.db.run(
        `INSERT INTO pedidos (mesa_id, zona_id, zona_nombre, nombre, usuario_id, dispositivo_id, descuento_pct, rectifica_pedido_id, notas, anulado_motivo)
         VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        p.zona_id ?? null, p.zona_nombre ?? null,
        `Devolución ${p.serie}-${p.numero}`, ctx.usuario.id, ctx.dispositivo_id, p.descuento_pct, id,
        texto(datos.motivo, 'motivo', { opcional: true }), texto(datos.motivo, 'motivo', { opcional: true })
      ).id;
      // Se copia también la instancia de menú: el rectificativo muestra el
      // menú entero en negativo, con elecciones y suplementos.
      this.db.run(
        `INSERT INTO lineas_pedido (pedido_id, producto_id, nombre, cantidad, precio_unitario, impuesto_pct, modificadores_json,
           notas, tiempo, estado, estado_cocina, usuario_id, dispositivo_id, enviado_en, marchado_en, servido_en,
           menu_instancia, menu_id, menu_nombre, menu_grupo_nombre, menu_es_base, suplemento, menu_grupo_id,
             cambio_de_producto_id, cambio_de_nombre, cambio_en, cambio_estado_anterior, precio_manual)
         SELECT ?, producto_id, nombre, -cantidad, precio_unitario, impuesto_pct, modificadores_json, notas, tiempo, 'enviado', 'servido', ?, ?, enviado_en, marchado_en, servido_en,
           menu_instancia, menu_id, menu_nombre, menu_grupo_nombre, menu_es_base, suplemento, menu_grupo_id,
             cambio_de_producto_id, cambio_de_nombre, cambio_en, cambio_estado_anterior, precio_manual
         FROM lineas_pedido WHERE pedido_id = ? AND estado != 'anulado'`,
        nid, ctx.usuario.id, ctx.dispositivo_id, id
      );
      this.recalcular(nid);
      const total = this.db.get('SELECT total FROM pedidos WHERE id = ?', nid).total;
      // Se devuelve por la misma forma de pago que el original (repartido proporcionalmente).
      const pagos = this.db.all('SELECT * FROM pagos WHERE pedido_id = ?', id);
      const totalOriginal = pagos.reduce((s, x) => s + x.importe, 0) || 1;
      let restante = total;
      pagos.forEach((pg, i) => {
        const imp = i === pagos.length - 1 ? restante : Math.round((total * pg.importe) / totalOriginal);
        restante -= imp;
        this.db.run(
          `INSERT INTO pagos (pedido_id, metodo_pago_id, metodo_nombre, metodo_tipo, importe, usuario_id, turno_id)
           VALUES (?,?,?,?,?,?,?)`,
          nid, pg.metodo_pago_id, pg.metodo_nombre, pg.metodo_tipo, imp, ctx.usuario.id, turno.id
        );
      });
      this.cerrarPedido(nid, turno.id, 'R');
      this.auditar(ctx, 'rectificar', 'pedido', id, { rectificativo: nid, motivo: datos.motivo });
      return nid;
    });
    this.notificar(nuevoId);
    const pedido = this.obtener(nuevoId);
    return { pedido, texto_ticket: this.textoTicket(pedido) };
  }
}

module.exports = { ServicioPedidos, tieneRol, exigirRol };
