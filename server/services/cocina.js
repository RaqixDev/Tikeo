// Pantalla de cocina (KDS): una sola tarjeta por mesa/pedido con todos
// sus platos, agrupados dentro por tiempo (bebidas, 1º, 2º, postre).
// El filtro por estación solo recorta las líneas visibles de cada tarjeta.
// Convive con la comanda impresa en papel: enviar/marchar sigue imprimiendo
// igual que antes y, además, la línea aparece aquí hasta que se sirve.
const { err, entero, ahora, NOMBRES_TIEMPO, ETIQUETAS_TIEMPO } = require('../util');

const ESTADOS_COCINA = ['pendiente', 'en_preparacion', 'listo', 'servido'];
// Cuánto se sigue viendo en pantalla el aviso de una anulación.
const HORAS_AVISO_ANULACION = 2;
// Mesas terminadas consultables/reabribles: últimas 12 horas, para que un
// servicio que cruza la medianoche no pierda las mesas al cambiar el día.
const HORAS_TERMINADAS = 12;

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

  // Tarjetas para la pantalla: UNA por pedido/mesa, con todas sus líneas
  // enviadas agrupadas dentro por tiempo (bebidas, 1º, 2º, postre).
  // Vista «en_cocina» (defecto): mesas con algo sin servir o sin enviar, más
  // los avisos de anulación recientes. Los platos ya servidos de una mesa
  // que sigue en cocina se quedan visibles en su tarjeta, para poder
  // retrocederlos si se tocaron por error.
  // Vista «terminadas»: mesas cuyas líneas activas visibles están todas
  // servidas (y sin líneas pendientes de enviar) en las últimas 12 horas,
  // para consultarlas y reabrirlas. Con filtro de estación, «terminada» se
  // juzga solo con las líneas de esa estación.
  listar({ impresora_id, vista, terminadas } = {}) {
    const impresoraId = impresora_id !== undefined && impresora_id !== ''
      ? entero(impresora_id, 'impresora_id')
      : null;
    let vistaPedida = vista;
    if (vistaPedida === undefined && terminadas !== undefined)
      vistaPedida = ['1', 'true', 'si', 'sí'].includes(String(terminadas).toLowerCase())
        ? 'terminadas' : 'en_cocina';
    if (vistaPedida === undefined || vistaPedida === '' || vistaPedida === 'cocina')
      vistaPedida = 'en_cocina';
    if (!['en_cocina', 'terminadas'].includes(vistaPedida))
      throw err.peticion('La vista debe ser en_cocina o terminadas');

    const params = [];
    // Una línea servida antigua solo hace falta si su mesa sigue en cocina
    // por otra línea sin servir o sin enviar (mismo alcance de estación).
    // La línea base de un menú nunca aparece en cocina ni bloquea la
    // tarjeta (nace enviada/servida): fuera de la lista y de este EXISTS.
    const existeActiva = impresoraId
      ? `EXISTS (SELECT 1 FROM lineas_pedido x WHERE x.pedido_id = l.pedido_id
           AND x.impresora_id = ? AND x.menu_es_base = 0
           AND ((x.estado = 'enviado' AND x.estado_cocina != 'servido')
                OR x.estado = 'pendiente'))`
      : `EXISTS (SELECT 1 FROM lineas_pedido x WHERE x.pedido_id = l.pedido_id
           AND x.menu_es_base = 0
           AND ((x.estado = 'enviado' AND x.estado_cocina != 'servido')
                OR x.estado = 'pendiente'))`;
    if (impresoraId) params.push(impresoraId);
    if (impresoraId) params.push(impresoraId);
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
       WHERE p.rectifica_pedido_id IS NULL
         AND l.menu_es_base = 0
         AND (p.estado IN ('abierto', 'cobrado')
              OR (p.estado = 'anulado'
                  AND p.cerrado_en >= datetime('now', 'localtime', '-${HORAS_AVISO_ANULACION} hours')))
         AND (
           (l.estado = 'enviado' AND l.enviado_en IS NOT NULL AND (
             l.estado_cocina != 'servido'
             OR p.estado = 'anulado'
             OR l.servido_en >= datetime('now', 'localtime', '-${HORAS_TERMINADAS} hours')
             OR ${existeActiva}
           ))
           OR l.estado = 'pendiente'
           OR (l.estado = 'anulado' AND l.enviado_en IS NOT NULL
               AND COALESCE(l.anulado_en, l.enviado_en) >= datetime('now', 'localtime', '-${HORAS_AVISO_ANULACION} hours'))
         )
         ${impresoraId ? 'AND l.impresora_id = ?' : ''}
       ORDER BY l.pedido_id, l.tiempo, COALESCE(l.marchado_en, l.enviado_en), l.id`,
      ...params
    );

    const tarjetas = new Map();
    for (const f of filas) {
      if (!tarjetas.has(f.pedido_id)) {
        tarjetas.set(f.pedido_id, {
          id: String(f.pedido_id),
          pedido_id: f.pedido_id,
          mesa_id: f.mesa_id,
          mesa_nombre: f.mesa_nombre,
          nombre: f.pedido_nombre,
          comensales: f.comensales,
          usuario_nombre: f.usuario_nombre,
          // Estación del filtro aplicado (null = todas): los botones de
          // tarjeta actúan sobre lo visible en ese filtro.
          impresora_id: impresoraId,
          impresora_nombre: impresoraId ? (f.impresora_nombre || 'Sin estación') : null,
          pedido_anulado: f.pedido_estado === 'anulado',
          pendientes_envio: 0,
          lineas: [],
        });
      }
      const t = tarjetas.get(f.pedido_id);
      if (f.estado === 'pendiente') { t.pendientes_envio++; continue; }
      const anulada = f.estado === 'anulado' || f.pedido_estado === 'anulado';
      t.lineas.push({
        id: f.id,
        nombre: f.nombre,
        cantidad: f.cantidad,
        modificadores: f.modificadores_json ? JSON.parse(f.modificadores_json) : [],
        notas: f.notas,
        tiempo: f.tiempo,
        tiempo_nombre: NOMBRES_TIEMPO[f.tiempo],
        tiempo_etiqueta: ETIQUETAS_TIEMPO[f.tiempo],
        impresora_id: f.impresora_id,
        impresora_nombre: f.impresora_nombre || 'Sin estación',
        estado: f.estado,
        estado_cocina: f.estado_cocina,
        // Elección de un menú: para pintar «Menú» en la tarjeta. La línea
        // base nunca llega aquí.
        menu_instancia: f.menu_instancia,
        menu_id: f.menu_id,
        menu_nombre: f.menu_nombre,
        menu_grupo_nombre: f.menu_grupo_nombre,
        anulada,
        anulado_motivo: f.anulado_motivo || (f.pedido_estado === 'anulado' ? f.pedido_anulado_motivo : null),
        usuario_nombre: f.linea_usuario_nombre,
        enviado_en: f.enviado_en,
        marchado_en: f.marchado_en,
        preparando_en: f.preparando_en,
        listo_en: f.listo_en,
        servido_en: f.servido_en,
        anulado_en: f.anulado_en,
      });
    }

    const limiteTerminadas = Date.now() - HORAS_TERMINADAS * 3600000;
    const todas = [...tarjetas.values()]
      .filter((t) => t.lineas.length)
      .map((t) => {
        const activas = t.lineas.filter((l) => !l.anulada);
        const sinServir = activas.filter((l) => l.estado_cocina !== 'servido');
        const terminadoEn = activas.length && !sinServir.length
          ? activas.map((l) => l.servido_en).filter(Boolean).sort().at(-1) || null
          : null;
        const terminada = Boolean(
          activas.length && !sinServir.length && !t.pendientes_envio
          && !t.pedido_anulado && terminadoEn
          && new Date(terminadoEn.replace(' ', 'T')).getTime() >= limiteTerminadas
        );
        // Antigüedad en cocina: desde la primera línea activa sin servir;
        // si solo queda el aviso de anulación, desde esa línea.
        const referencia = sinServir.length ? sinServir : activas.length ? activas : t.lineas;
        const desde = referencia
          .map((l) => l.marchado_en || l.enviado_en)
          .filter(Boolean)
          .sort()[0] || null;
        const primera = referencia.find((l) => (l.marchado_en || l.enviado_en) === desde);
        const secciones = [0, 1, 2, 3]
          .map((tiempo) => ({
            tiempo,
            tiempo_nombre: NOMBRES_TIEMPO[tiempo],
            tiempo_etiqueta: ETIQUETAS_TIEMPO[tiempo],
            lineas: t.lineas.filter((l) => l.tiempo === tiempo),
          }))
          .filter((sec) => sec.lineas.length);
        return {
          ...t,
          secciones,
          terminada,
          terminado_en: terminada ? terminadoEn : null,
          enviado_en: primera ? primera.enviado_en : null,
          marchado_en: primera ? primera.marchado_en : null,
          // Estado de la tarjeta: el más atrasado de sus líneas activas.
          estado_cocina: activas.length
            ? ESTADOS_COCINA[Math.min(...activas.map((l) => ESTADOS_COCINA.indexOf(l.estado_cocina)))]
            : 'anulado',
          anulada: activas.length === 0,
          progreso: {
            listas: activas.filter((l) => l.estado_cocina === 'listo' || l.estado_cocina === 'servido').length,
            total: activas.length,
          },
          minutos: desde
            ? Math.max(0, Math.floor((Date.now() - new Date(desde.replace(' ', 'T')).getTime()) / 60000))
            : 0,
        };
      });

    const enCocina = todas.filter((t) => !t.terminada);
    enCocina.sort((a, b) =>
      String(a.marchado_en || a.enviado_en || '').localeCompare(String(b.marchado_en || b.enviado_en || '')) ||
      a.pedido_id - b.pedido_id);
    const terminadasLista = todas.filter((t) => t.terminada);
    terminadasLista.sort((a, b) =>
      String(b.terminado_en).localeCompare(String(a.terminado_en)) || b.pedido_id - a.pedido_id);

    return {
      generado_en: this.db.get("SELECT datetime('now','localtime') AS t").t,
      vista: vistaPedida,
      estaciones: this.estaciones(),
      contadores: { en_cocina: enCocina.length, terminadas: terminadasLista.length },
      comandas: vistaPedida === 'terminadas' ? terminadasLista : enCocina,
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
      if (l.menu_es_base) throw err.conflicto('La línea base de un menú no va a cocina');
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

  // Marca de golpe como lista o servida la mesa completa, o solo una
  // sección: `tiempo` e `impresora_id` son opcionales y acotan qué líneas
  // se marcan (botón por tiempo dentro de la tarjeta, o filtro de estación
  // activo). Compatibilidad: la llamada antigua { pedido_id, tiempo,
  // impresora_id } sigue marcando esa sección en esa estación, y con
  // impresora_id: null explícito sigue siendo «sin estación»; omitir
  // impresora_id marca en todas las estaciones. Aquí sí se permite saltar
  // pasos: es el botón rápido.
  // Reabrir: pasar a «listo» una mesa/sección ya servida la devuelve a
  // cocina. Con `reabrir: true` solo retroceden las líneas servidas; sin
  // esa marca, si todo lo acotado está servido se entiende reapertura, y
  // si hay mezcla «listo» solo avanza lo no servido sin deshacer servidos.
  cambiarEstadoTarjeta(datos, ctx) {
    const destino = validarEstadoCocina(datos?.estado_cocina);
    if (destino !== 'listo' && destino !== 'servido')
      throw err.peticion('Una tarjeta solo se puede marcar como lista o servida');
    const pedidoId = entero(datos.pedido_id, 'pedido_id');
    const tieneTiempo = datos.tiempo !== undefined && datos.tiempo !== null;
    const tiempo = tieneTiempo ? entero(datos.tiempo, 'tiempo') : null;
    if (tieneTiempo && (tiempo < 0 || tiempo > 3))
      throw err.peticion('El tiempo debe ser 0, 1, 2 o 3');
    const tieneImpresora = Object.prototype.hasOwnProperty.call(datos, 'impresora_id')
      && datos.impresora_id !== undefined;
    const impresoraId = tieneImpresora && datos.impresora_id !== null
      ? entero(datos.impresora_id, 'impresora_id')
      : null;

    const condiciones = [];
    const params = [pedidoId];
    if (tieneTiempo) { condiciones.push('l.tiempo = ?'); params.push(tiempo); }
    if (tieneImpresora) {
      if (impresoraId) { condiciones.push('l.impresora_id = ?'); params.push(impresoraId); }
      else condiciones.push('l.impresora_id IS NULL');
    }

    const actualizadas = this.db.tx(() => {
      const lineas = this.db.all(
        `SELECT l.*, p.estado AS pedido_estado, p.rectifica_pedido_id
         FROM lineas_pedido l JOIN pedidos p ON p.id = l.pedido_id
         WHERE l.pedido_id = ? AND l.estado = 'enviado' AND l.menu_es_base = 0
           AND p.estado IN ('abierto', 'cobrado') AND p.rectifica_pedido_id IS NULL
           ${condiciones.length ? `AND ${condiciones.join(' AND ')}` : ''}`,
        ...params
      );
      if (!lineas.length) throw err.noEncontrado('No hay líneas de esa tarjeta en cocina');
      const reabrir = destino === 'listo'
        && (datos.reabrir === true || lineas.every((l) => l.estado_cocina === 'servido'));
      let n = 0;
      for (const l of lineas) {
        if (l.estado_cocina === destino) continue;
        if (reabrir) {
          if (l.estado_cocina !== 'servido') continue;
        } else if (ESTADOS_COCINA.indexOf(l.estado_cocina) > ESTADOS_COCINA.indexOf(destino)) {
          continue;
        }
        this.aplicarEstado(l, destino, ctx);
        n++;
      }
      if (reabrir && n)
        this.pedidos.auditar(ctx, 'cocina_reabrir', 'pedido', pedidoId, {
          tiempo, impresora_id: impresoraId, lineas: n,
        });
      return { actualizadas: n, reapertura: reabrir && n > 0 };
    });
    this.notificar(pedidoId, { tiempo, impresora_id: impresoraId, estado_cocina: destino });
    return {
      actualizadas: actualizadas.actualizadas,
      reapertura: actualizadas.reapertura,
      estado_cocina: destino, pedido_id: pedidoId, tiempo, impresora_id: impresoraId,
    };
  }
}

module.exports = { ServicioCocina, ESTADOS_COCINA, validarEstadoCocina };
