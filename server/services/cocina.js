// Pantalla de cocina (KDS): comandas ya enviadas agrupadas por mesa,
// tiempo y estación (impresora destino), con su estado de preparación.
// Convive con la comanda impresa en papel: enviar/marchar sigue imprimiendo
// igual que antes y, además, la línea aparece aquí hasta que se sirve.
const { err, entero, ahora, NOMBRES_TIEMPO, ETIQUETAS_TIEMPO } = require('../util');

const ESTADOS_COCINA = ['pendiente', 'en_preparacion', 'listo', 'servido'];
// Cuánto se sigue viendo en pantalla el aviso de una anulación.
const HORAS_AVISO_ANULACION = 2;

function validarEstadoCocina(v) {
  if (!ESTADOS_COCINA.includes(v))
    throw err.peticion(`El estado_cocina debe ser uno de: ${ESTADOS_COCINA.join(', ')}`);
  return v;
}

class ServicioCocina {
  constructor(db, eventos, pedidos) {
    this.db = db;
    this.eventos = eventos;
    this.pedidos = pedidos;
  }

  estaciones() {
    return this.db.all(
      'SELECT id, nombre, tipo FROM impresoras WHERE activa = 1 AND es_tickets = 0 ORDER BY nombre'
    );
  }

  // Tarjetas para la pantalla: una por pedido + tiempo + estación.
  // Solo líneas ya enviadas y aún no servidas, más las anuladas recientes
  // como aviso. Una tarjeta desaparece cuando todo está servido.
  listar({ impresora_id } = {}) {
    const impresoraId = impresora_id !== undefined && impresora_id !== ''
      ? entero(impresora_id, 'impresora_id')
      : null;
    const filas = this.db.all(
      `SELECT l.*, p.mesa_id, p.nombre AS pedido_nombre, p.estado AS pedido_estado,
              p.comensales, p.cerrado_en AS pedido_cerrado_en, p.anulado_motivo AS pedido_anulado_motivo,
              m.nombre AS mesa_nombre, u.nombre AS usuario_nombre,
              lu.nombre AS linea_usuario_nombre, i.nombre AS impresora_nombre
       FROM lineas_pedido l
       JOIN pedidos p ON p.id = l.pedido_id
       LEFT JOIN mesas m ON m.id = p.mesa_id
       LEFT JOIN usuarios u ON u.id = p.usuario_id
       LEFT JOIN usuarios lu ON lu.id = l.usuario_id
       LEFT JOIN impresoras i ON i.id = l.impresora_id
       WHERE l.enviado_en IS NOT NULL
         AND p.rectifica_pedido_id IS NULL
         AND (
           (l.estado = 'enviado' AND l.estado_cocina != 'servido' AND p.estado IN ('abierto', 'cobrado'))
           OR (l.estado = 'anulado' AND p.estado IN ('abierto', 'cobrado')
               AND COALESCE(l.anulado_en, l.enviado_en) >= datetime('now', 'localtime', '-${HORAS_AVISO_ANULACION} hours'))
           OR (p.estado = 'anulado' AND l.estado = 'enviado'
               AND p.cerrado_en >= datetime('now', 'localtime', '-${HORAS_AVISO_ANULACION} hours'))
         )
         ${impresoraId ? 'AND l.impresora_id = ?' : ''}
       ORDER BY COALESCE(l.marchado_en, l.enviado_en), l.pedido_id, l.tiempo, l.id`,
      ...(impresoraId ? [impresoraId] : [])
    );

    const tarjetas = new Map();
    for (const f of filas) {
      const clave = `${f.pedido_id}|${f.tiempo}|${f.impresora_id ?? 0}`;
      if (!tarjetas.has(clave)) {
        tarjetas.set(clave, {
          id: clave,
          pedido_id: f.pedido_id,
          mesa_id: f.mesa_id,
          mesa_nombre: f.mesa_nombre,
          nombre: f.pedido_nombre,
          comensales: f.comensales,
          usuario_nombre: f.usuario_nombre,
          tiempo: f.tiempo,
          tiempo_nombre: NOMBRES_TIEMPO[f.tiempo],
          tiempo_etiqueta: ETIQUETAS_TIEMPO[f.tiempo],
          impresora_id: f.impresora_id,
          impresora_nombre: f.impresora_nombre || 'Sin estación',
          enviado_en: f.enviado_en,
          marchado_en: f.marchado_en,
          pedido_anulado: f.pedido_estado === 'anulado',
          lineas: [],
        });
      }
      const t = tarjetas.get(clave);
      // La tarjeta nace con su primera línea enviada/marchada.
      const marca = f.marchado_en || f.enviado_en;
      if (marca && marca < (t.marchado_en || t.enviado_en)) { t.enviado_en = f.enviado_en; t.marchado_en = f.marchado_en; }
      const anulada = f.estado === 'anulado' || f.pedido_estado === 'anulado';
      t.lineas.push({
        id: f.id,
        nombre: f.nombre,
        cantidad: f.cantidad,
        modificadores: f.modificadores_json ? JSON.parse(f.modificadores_json) : [],
        notas: f.notas,
        tiempo: f.tiempo,
        estado: f.estado,
        estado_cocina: f.estado_cocina,
        anulada,
        anulado_motivo: f.anulado_motivo || (f.pedido_estado === 'anulado' ? f.pedido_anulado_motivo : null),
        usuario_nombre: f.linea_usuario_nombre,
        enviado_en: f.enviado_en,
        marchado_en: f.marchado_en,
        preparando_en: f.preparando_en,
        listo_en: f.listo_en,
        servido_en: f.servido_en,
      });
    }

    const comandas = [...tarjetas.values()].map((t) => {
      const activas = t.lineas.filter((l) => !l.anulada);
      const desde = t.marchado_en || t.enviado_en;
      return {
        ...t,
        // Estado de la tarjeta: el más atrasado de sus líneas activas.
        estado_cocina: activas.length
          ? ESTADOS_COCINA[Math.min(...activas.map((l) => ESTADOS_COCINA.indexOf(l.estado_cocina)))]
          : 'anulado',
        anulada: activas.length === 0,
        minutos: desde
          ? Math.max(0, Math.floor((Date.now() - new Date(desde.replace(' ', 'T')).getTime()) / 60000))
          : 0,
      };
    });
    comandas.sort((a, b) =>
      String(a.marchado_en || a.enviado_en).localeCompare(String(b.marchado_en || b.enviado_en)) ||
      a.pedido_id - b.pedido_id || a.tiempo - b.tiempo);

    return {
      generado_en: this.db.get("SELECT datetime('now','localtime') AS t").t,
      estaciones: this.estaciones(),
      comandas,
    };
  }

  linea(id) {
    const l = this.db.get(
      `SELECT l.*, p.estado AS pedido_estado, p.rectifica_pedido_id
       FROM lineas_pedido l JOIN pedidos p ON p.id = l.pedido_id WHERE l.id = ?`,
      id
    );
    if (!l) throw err.noEncontrado('Línea no encontrada');
    return l;
  }

  // Aplica un estado a una línea ya validada, con sus marcas de tiempo.
  aplicarEstado(l, destino, ctx) {
    const marca = ahora();
    const campos = { estado_cocina: destino };
    if (destino === 'pendiente') {
      campos.preparando_en = null; campos.listo_en = null; campos.servido_en = null;
    } else if (destino === 'en_preparacion') {
      campos.preparando_en = l.preparando_en || marca;
      campos.listo_en = null; campos.servido_en = null;
    } else if (destino === 'listo') {
      campos.preparando_en = l.preparando_en || marca;
      campos.listo_en = marca; campos.servido_en = null;
    } else if (destino === 'servido') {
      campos.preparando_en = l.preparando_en || marca;
      campos.listo_en = l.listo_en || marca;
      campos.servido_en = marca;
    }
    const claves = Object.keys(campos);
    this.db.run(
      `UPDATE lineas_pedido SET ${claves.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`,
      ...claves.map((c) => campos[c]), l.id
    );
    this.pedidos.auditar(ctx, 'cocina_estado', 'linea', l.id, {
      nombre: l.nombre, de: l.estado_cocina, a: destino,
    });
    return { ...l, ...campos };
  }

  notificar(pedidoId, datos = {}) {
    this.eventos.emitir('cocina', { pedido_id: pedidoId, ...datos });
    this.pedidos.notificar(pedidoId);
  }

  // Avanza (o retrocede un paso, si cocina se equivoca) el estado de una línea.
  cambiarEstadoLinea(lineaId, datos, ctx) {
    const destino = validarEstadoCocina(datos?.estado_cocina);
    const resultado = this.db.tx(() => {
      const l = this.linea(lineaId);
      if (l.rectifica_pedido_id) throw err.conflicto('Esa línea es de un ticket rectificativo');
      if (l.estado === 'anulado' || l.pedido_estado === 'anulado')
        throw err.conflicto('La línea está anulada');
      if (l.estado !== 'enviado')
        throw err.conflicto('La línea aún no se ha enviado a cocina');
      const de = ESTADOS_COCINA.indexOf(l.estado_cocina);
      const a = ESTADOS_COCINA.indexOf(destino);
      if (Math.abs(a - de) > 1)
        throw err.conflicto(
          `No se puede pasar de ${l.estado_cocina} a ${destino}: avanza paso a paso o usa el botón de la tarjeta`
        );
      return a === de ? l : this.aplicarEstado(l, destino, ctx);
    });
    this.notificar(resultado.pedido_id, { linea_id: lineaId, estado_cocina: destino });
    const { modificadores_json, ...linea } = resultado;
    return {
      linea: { ...linea, modificadores: modificadores_json ? JSON.parse(modificadores_json) : [] },
    };
  }

  // Marca de golpe toda una tarjeta (pedido + tiempo + estación) como
  // lista o servida. Aquí sí se permite saltar pasos: es el botón rápido.
  cambiarEstadoTarjeta(datos, ctx) {
    const destino = validarEstadoCocina(datos?.estado_cocina);
    if (destino !== 'listo' && destino !== 'servido')
      throw err.peticion('Una tarjeta solo se puede marcar como lista o servida');
    const pedidoId = entero(datos.pedido_id, 'pedido_id');
    const tiempo = entero(datos.tiempo, 'tiempo');
    if (tiempo < 0 || tiempo > 3) throw err.peticion('El tiempo debe ser 0, 1, 2 o 3');
    const impresoraId = datos.impresora_id === undefined || datos.impresora_id === null
      ? null
      : entero(datos.impresora_id, 'impresora_id');

    const actualizadas = this.db.tx(() => {
      const lineas = this.db.all(
        `SELECT l.*, p.estado AS pedido_estado, p.rectifica_pedido_id
         FROM lineas_pedido l JOIN pedidos p ON p.id = l.pedido_id
         WHERE l.pedido_id = ? AND l.tiempo = ? AND l.estado = 'enviado'
           AND p.estado IN ('abierto', 'cobrado') AND p.rectifica_pedido_id IS NULL
           AND ${impresoraId ? 'l.impresora_id = ?' : 'l.impresora_id IS NULL'}`,
        ...(impresoraId ? [pedidoId, tiempo, impresoraId] : [pedidoId, tiempo])
      );
      if (!lineas.length) throw err.noEncontrado('No hay líneas de esa tarjeta en cocina');
      let n = 0;
      for (const l of lineas) {
        if (l.estado_cocina === destino) continue;
        if (ESTADOS_COCINA.indexOf(l.estado_cocina) > ESTADOS_COCINA.indexOf(destino)) continue;
        this.aplicarEstado(l, destino, ctx);
        n++;
      }
      return n;
    });
    this.notificar(pedidoId, { tiempo, impresora_id: impresoraId, estado_cocina: destino });
    return { actualizadas, estado_cocina: destino };
  }
}

module.exports = { ServicioCocina, ESTADOS_COCINA, validarEstadoCocina };
