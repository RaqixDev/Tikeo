// Barra por grupos: cada grupo es una cuenta abierta sin mesa con
// barra_numero («Barra 7»). No hay tabla nueva: se reusan pedidos, líneas,
// cobro, mover a mesa y dividir tal cual. El color se deriva del número
// (mismo número, mismo color, también al reutilizarse) y el apodo opcional
// se guarda en pedidos.nombre como «Barra 7 · Los de la gorra», para que
// ticket, comanda, KDS e informes enseñen el grupo sin tocar esos módulos.
const { err, entero, texto, ahora } = require('../util');
const { precioProductoZona, zonaBarra } = require('./preciosZona');
const { textoAnulacion } = require('./impresion');

// Paleta de tarjetas: colores bien distintos en pantalla oscura. El grupo
// N lleva COLORES[(N-1) % 12]; con más de 12 grupos se repiten, pero el
// número y el apodo siguen distinguiéndolos.
const COLORES_BARRA = [
  '#e5484d', '#3b82f6', '#22a55a', '#a855f7', '#ec4899', '#14b8a6',
  '#f59f00', '#f97316', '#06b6d4', '#84cc16', '#e879f9', '#facc15',
];
const colorBarra = (numero) => COLORES_BARRA[(Math.max(1, numero) - 1) % COLORES_BARRA.length];

// Nombre completo guardado en pedidos.nombre a partir del apodo (opcional).
function nombreGrupo(numero, apodo) {
  const limpio = String(apodo || '').trim();
  return limpio ? `Barra ${numero} · ${limpio}` : `Barra ${numero}`;
}

// Apodo a partir del nombre guardado; '' si el grupo no tiene apodo. Tolera
// que alguien escriba el nombre completo («Barra 7 · Manolo») al renombrar
// desde la cuenta completa: se queda solo con el apodo.
function apodoDeNombre(numero, nombre) {
  if (!nombre) return '';
  const prefijo = `Barra ${numero}`;
  if (nombre === prefijo) return '';
  if (nombre.startsWith(`${prefijo} · `)) return nombre.slice(prefijo.length + 3).trim();
  if (nombre.startsWith(`${prefijo}·`)) return nombre.slice(prefijo.length + 1).trim();
  return nombre.trim();
}

// Favoritos dinámicos: lo más vendido recientemente, con la recencia
// ponderando (vida media de 48 h: una caña de hoy pesa como dos de hace
// dos días y como 32 de hace diez). Ventana de 30 días. Si aún no hay
// ventas suficientes, se rellena con la carta en su orden (familias y
// productos tal como están en Gestión). Nunca entran productos agotados,
// desactivados, de precio libre ni con modificadores obligatorios: un
// favorito es un toque y dentro, sin diálogos.
const VIDA_MEDIA_HORAS = 48;
const VENTANA_DIAS = 30;

class ServicioBarra {
  constructor(db, pedidos, eventos) {
    this.db = db;
    this.pedidos = pedidos;
    this.eventos = eventos;
  }

  // Grupos abiertos ordenados por antigüedad (el que más lleva, primero),
  // con lo que pinta la tarjeta: color, total, consumiciones y hora de
  // apertura (el cliente calcula los minutos y el ámbar/rojo).
  listar() {
    const grupos = this.db.all(
      `SELECT p.id AS pedido_id, p.barra_numero, p.nombre, p.total, p.comensales,
              p.abierto_en, p.actualizado_en, p.cuenta_impresa, p.version,
              p.zona_id, p.zona_nombre, u.nombre AS usuario_nombre,
              (SELECT COALESCE(SUM(importe),0) FROM pagos WHERE pedido_id = p.id) AS pagado,
              (SELECT COALESCE(SUM(cantidad),0) FROM lineas_pedido l
                WHERE l.pedido_id = p.id AND l.estado != 'anulado' AND l.menu_es_base = 0) AS consumiciones,
              (SELECT COUNT(*) FROM lineas_pedido l
                WHERE l.pedido_id = p.id AND l.estado = 'pendiente' AND l.menu_es_base = 0) AS pendientes
       FROM pedidos p LEFT JOIN usuarios u ON u.id = p.usuario_id
       WHERE p.estado = 'abierto' AND p.barra_numero IS NOT NULL
       ORDER BY p.abierto_en, p.id`
    ).map((g) => ({
      ...g,
      id: g.pedido_id,
      numero: g.barra_numero,
      apodo: apodoDeNombre(g.barra_numero, g.nombre),
      color: colorBarra(g.barra_numero),
      pendiente: g.total - g.pagado,
    }));
    const zona = zonaBarra(this.db);
    return {
      grupos,
      zona: zona ? { id: zona.id, nombre: zona.nombre, recargo_tipo: zona.recargo_tipo, recargo_valor: zona.recargo_valor } : null,
      total_abierto: grupos.reduce((s, g) => s + g.total, 0),
      siguiente_numero: this.numeroLibre(),
    };
  }

  // Número libre más bajo: si se cobra el Barra 3, el siguiente grupo es
  // el 3, no el 19. Así los números cantados se quedan cortos.
  numeroLibre() {
    const usados = new Set(
      this.db.all("SELECT barra_numero FROM pedidos WHERE estado = 'abierto' AND barra_numero IS NOT NULL")
        .map((r) => r.barra_numero)
    );
    let n = 1;
    while (usados.has(n)) n++;
    return n;
  }

  // +Nuevo grupo: sin teclear nada. { apodo? } opcional. Nace con los
  // precios de la zona Barra si existe (foto zona_id/zona_nombre para el
  // informe); si no existe zona Barra, precio normal y zona_nombre
  // «Barra» para que el informe lo agrupe como barra y no como venta
  // directa.
  crear(datos, ctx) {
    const apodo = texto(datos?.apodo ?? datos?.nombre, 'apodo', { opcional: true, max: 40 });
    const id = this.db.tx(() => {
      const numero = this.numeroLibre();
      const zona = zonaBarra(this.db);
      return this.db.run(
        `INSERT INTO pedidos (mesa_id, barra_numero, zona_id, zona_nombre, nombre, usuario_id, dispositivo_id)
         VALUES (NULL, ?, ?, ?, ?, ?, ?)`,
        numero, zona?.id ?? null, zona?.nombre ?? 'Barra',
        nombreGrupo(numero, apodo), ctx.usuario.id, ctx.dispositivo_id
      ).id;
    });
    this.pedidos.notificar(id);
    const pedido = this.pedidos.obtener(id);
    return { ...pedido, numero: pedido.barra_numero, apodo: apodoDeNombre(pedido.barra_numero, pedido.nombre), color: colorBarra(pedido.barra_numero) };
  }

  // ¿La estación efectiva del producto (la suya o la de su familia) es de
  // cocina? Las bebidas van a la estación Barra y no salen solas.
  productoACocina(productoId) {
    const r = this.db.get(
      `SELECT COALESCE(i.es_cocina, 0) AS es_cocina FROM productos p
       LEFT JOIN familias f ON f.id = p.familia_id
       LEFT JOIN impresoras i ON i.id = COALESCE(p.impresora_id, f.impresora_id)
       WHERE p.id = ? AND i.activa = 1 AND i.es_tickets = 0`, productoId);
    return r?.es_cocina ? 1 : 0;
  }

  grupoAbierto(id) {
    const p = this.pedidos.abierto(id);
    if (p.barra_numero == null)
      throw err.conflicto('Esa cuenta no es un grupo de barra');
    return p;
  }

  // Añadir consumiciones desde la pantalla Barra: un toque y dentro, y si
  // lo tocado va a una estación de cocina (croquetas, calamares…) sale
  // solo a cocina en ese momento —comanda impresa y tarjeta KDS del
  // grupo— sin esperar a cobrar ni a pasar a mesa. Las bebidas y lo que
  // no tenga estación de cocina quedan pendientes en la cuenta, como
  // hasta ahora. Solo salen las líneas de este toque: una ración que
  // esperara pendiente de antes (cuenta completa) no se arrastra.
  async agregarLineas(id, lineas, ctx) {
    this.grupoAbierto(id);
    const antes = new Set(this.db.all(
      'SELECT id FROM lineas_pedido WHERE pedido_id = ?', id).map((l) => l.id));
    const pedido = this.pedidos.agregarLineas(id, lineas, ctx);
    const aCocina = pedido.lineas.filter((l) =>
      !antes.has(l.id) && l.estado === 'pendiente' && !l.menu_es_base && l.estacion_cocina);
    if (!aCocina.length)
      return { ...pedido, auto_envio_cocina: { enviadas: 0, linea_ids: [], comandas: [] } };
    const envio = await this.pedidos.enviarCocina(id, ctx, { linea_ids: aCocina.map((l) => l.id) });
    return {
      ...envio.pedido,
      auto_envio_cocina: {
        enviadas: envio.enviadas,
        linea_ids: aCocina.map((l) => l.id),
        comandas: envio.comandas,
      },
    };
  }

  // Corregir una consumición desde Barra, quitando UNA unidad:
  //  - pendiente: se borra o baja la cantidad, como siempre.
  //  - ya salió sola a cocina y aún no está lista: se anula esa unidad
  //    (queda constancia y auditoría), el KDS enseña la anulación en la
  //    tarjeta del grupo y cocina recibe la comanda de anulación. Lo
  //    puede hacer el camarero mientras no esté listo, igual que cambiar
  //    un plato; si ya está listo o servido, encargado desde la cuenta
  //    completa, como hasta ahora.
  async quitarUna(id, lineaIdCrudo, ctx) {
    this.grupoAbierto(id);
    const lineaId = entero(lineaIdCrudo, 'linea_id');
    const resultado = this.db.tx(() => {
      const l = this.db.get(
        `SELECT l.*, COALESCE(i.es_cocina, 0) AS estacion_cocina, i.nombre AS impresora_nombre
         FROM lineas_pedido l LEFT JOIN impresoras i ON i.id = l.impresora_id
         WHERE l.id = ? AND l.pedido_id = ?`, lineaId, id);
      if (!l) throw err.noEncontrado('Línea no encontrada en este grupo');
      if (l.menu_instancia || l.menu_es_base)
        throw err.conflicto('Un menú se corrige desde la cuenta completa');
      if (l.estado === 'anulado') throw err.conflicto('Esa consumición ya está anulada');
      if (l.estado === 'pendiente') {
        if (l.cantidad > 1)
          this.db.run('UPDATE lineas_pedido SET cantidad = cantidad - 1 WHERE id = ?', l.id);
        else this.db.run('DELETE FROM lineas_pedido WHERE id = ?', l.id);
        this.pedidos.recalcular(id);
        this.pedidos.comprobarPagado(id);
        return { anulada: null };
      }
      // Enviada: solo se corrige desde aquí lo que salió a cocina.
      if (!l.estacion_cocina)
        throw err.conflicto('Eso ya se envió a su estación: corrígelo desde la cuenta completa');
      if (l.estado_cocina === 'listo' || l.estado_cocina === 'servido')
        throw err.conflicto(
          `«${l.nombre}» ya está ${l.estado_cocina === 'listo' ? 'listo' : 'servido'} en cocina: solo un encargado puede anularlo desde la cuenta completa`);
      const motivo = 'Corrección en barra';
      let anuladaId = l.id;
      if (l.cantidad > 1) {
        // Se parte la línea: una unidad anulada y el resto sigue en cocina.
        this.db.run('UPDATE lineas_pedido SET cantidad = cantidad - 1 WHERE id = ?', l.id);
        anuladaId = this.db.run(
          `INSERT INTO lineas_pedido (pedido_id, producto_id, nombre, cantidad, precio_unitario,
             impuesto_pct, modificadores_json, notas, impresora_id, tiempo, estado, estado_cocina,
             anulado_motivo, anulado_en, usuario_id, dispositivo_id, precio_manual, creado_en, enviado_en, marchado_en)
           VALUES (?,?,?,1,?,?,?,?,?,?,'anulado',?,?,?,?,?,?,?,?,?)`,
          id, l.producto_id, l.nombre, l.precio_unitario, l.impuesto_pct,
          l.modificadores_json, l.notas, l.impresora_id, l.tiempo, l.estado_cocina,
          motivo, ahora(), ctx.usuario.id, ctx.dispositivo_id, l.precio_manual,
          l.creado_en, l.enviado_en, l.marchado_en).id;
      } else {
        this.db.run(
          "UPDATE lineas_pedido SET estado = 'anulado', anulado_motivo = ?, anulado_en = ? WHERE id = ?",
          motivo, ahora(), l.id);
      }
      this.pedidos.auditar(ctx, 'anular_linea', 'linea', anuladaId, {
        nombre: l.nombre, cantidad: 1, motivo, desde: 'barra', estado_cocina: l.estado_cocina,
      });
      this.pedidos.recalcular(id);
      this.pedidos.comprobarPagado(id);
      return {
        anulada: {
          ...l, id: anuladaId, cantidad: 1,
          modificadores: l.modificadores_json ? JSON.parse(l.modificadores_json) : [],
          usuario_nombre: ctx.usuario.nombre,
        },
      };
    });
    this.pedidos.notificar(id);
    const pedido = this.pedidos.obtener(id);
    let comanda = null;
    if (resultado.anulada) {
      this.eventos.emitir('cocina', { pedido_id: id, linea_id: resultado.anulada.id, anulada: true });
      const impresora = this.db.get('SELECT * FROM impresoras WHERE id = ?', resultado.anulada.impresora_id);
      if (impresora) {
        const txt = textoAnulacion(pedido, resultado.anulada, impresora, impresora.ancho_caracteres);
        const res = await this.pedidos.imprimirEnCola({
          impresora, texto: txt, tipo: 'comanda', pedido_id: id, ctx,
          descripcion: this.pedidos.descripcionPedido(pedido, 'anulación en barra'),
        });
        comanda = { impresora: impresora.nombre, impresora_id: impresora.id, texto: txt, ...res };
      }
    }
    return { ...pedido, correccion: { anulada: !!resultado.anulada, comanda } };
  }

  favoritos(limiteCrudo) {
    const limite = Math.min(24, Math.max(1, Number(limiteCrudo) || 9));
    const zona = zonaBarra(this.db);
    const zonaId = zona?.id ?? null;
    // Productos que no pueden ser favorito de un toque.
    const noAptos = new Set(this.db.all(
      `SELECT DISTINCT pg.producto_id FROM producto_grupos_modificadores pg
       JOIN grupos_modificadores g ON g.id = pg.grupo_id
       WHERE g.activo = 1 AND g.obligatorio = 1`
    ).map((r) => r.producto_id));
    const apto = (p) => p.activo && p.disponible && !p.precio_libre && !noAptos.has(p.id);
    const pintar = (p, origen, extra = {}) => ({
      producto_id: p.id,
      nombre: p.nombre,
      nombre_corto: p.nombre_corto,
      familia_id: p.familia_id,
      // Al tocarlo en Barra sale solo a cocina (estación de cocina).
      a_cocina: this.productoACocina(p.id),
      precio: precioProductoZona(this.db, p, zonaId),
      precio_normal: p.precio,
      origen,
      ...extra,
    });

    // Ventas recientes ponderadas por recencia. Cuentan las líneas de
    // cuentas abiertas y cobradas (lo que se está vendiendo ahora mismo
    // también mueve los favoritos); no cuentan anuladas, rectificativos
    // ni la línea base de un menú.
    const ventas = this.db.all(
      `SELECT p.*, i.porcentaje AS impuesto_pct,
              SUM(l.cantidad) AS unidades,
              SUM(l.cantidad * pow(0.5,
                (julianday('now','localtime') - julianday(l.creado_en)) * 24.0 / ?)) AS peso
       FROM lineas_pedido l
       JOIN pedidos pe ON pe.id = l.pedido_id
       JOIN productos p ON p.id = l.producto_id
       LEFT JOIN impuestos i ON i.id = p.impuesto_id
       WHERE l.estado != 'anulado' AND l.menu_es_base = 0 AND l.cantidad > 0
         AND pe.estado IN ('abierto','cobrado') AND pe.rectifica_pedido_id IS NULL
         AND l.creado_en >= datetime('now','localtime', ?)
       GROUP BY p.id
       ORDER BY peso DESC, unidades DESC, p.orden, p.nombre`,
      VIDA_MEDIA_HORAS, `-${VENTANA_DIAS} days`
    );
    const resultado = [];
    const dentro = new Set();
    for (const p of ventas) {
      if (resultado.length >= limite) break;
      if (!apto(p)) continue;
      dentro.add(p.id);
      resultado.push(pintar(p, 'ventas', {
        unidades_recientes: p.unidades,
        peso_reciente: Math.round(p.peso * 1000) / 1000,
      }));
    }
    // Fallback carta: sin ventas (o con pocas), la carta en su orden.
    if (resultado.length < limite) {
      const carta = this.db.all(
        `SELECT p.* FROM productos p LEFT JOIN familias f ON f.id = p.familia_id
         WHERE p.activo = 1 AND (f.id IS NULL OR f.activa = 1)
         ORDER BY COALESCE(f.orden, 999), p.orden, p.nombre`
      );
      for (const p of carta) {
        if (resultado.length >= limite) break;
        if (dentro.has(p.id) || !apto(p)) continue;
        dentro.add(p.id);
        resultado.push(pintar(p, 'carta', { unidades_recientes: 0, peso_reciente: 0 }));
      }
    }
    return resultado;
  }
}

module.exports = { ServicioBarra, COLORES_BARRA, colorBarra, nombreGrupo, apodoDeNombre };
