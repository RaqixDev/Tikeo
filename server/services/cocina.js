// Pantalla de cocina (KDS): una sola tarjeta por mesa/pedido con todos
// sus platos, agrupados dentro por tiempo (bebidas, 1º, 2º, postre).
// El filtro por estación solo recorta las líneas visibles de cada tarjeta.
// Convive con la comanda impresa en papel: enviar/marchar sigue imprimiendo
// igual que antes y, además, la línea aparece aquí hasta que se sirve.
const { err, entero, ahora, NOMBRES_TIEMPO, ETIQUETAS_TIEMPO } = require('../util');
const { decorarAlergenos, esNotaAlergia } = require('../alergenos');

const ESTADOS_COCINA = ['pendiente', 'en_preparacion', 'listo', 'servido'];
// Cuánto se sigue viendo en pantalla el aviso de una anulación.
const HORAS_AVISO_ANULACION = 2;
// Cuánto se marca en la tarjeta un plato que entró por un cambio
// («Cambio: Flan → Tarta»). Pasado ese rato es un plato más y se agrupa
// con los iguales como siempre.
const HORAS_AVISO_CAMBIO = 2;
// Mesas terminadas consultables/reabribles: últimas 12 horas, para que un
// servicio que cruza la medianoche no pierda las mesas al cambiar el día.
const HORAS_TERMINADAS = 12;

function validarEstadoCocina(v) {
  if (!ESTADOS_COCINA.includes(v))
    throw err.peticion(`El estado_cocina debe ser uno de: ${ESTADOS_COCINA.join(', ')}`);
  return v;
}

// Agrupación solo visual/operativa para la tarjeta: dentro de una sección,
// las líneas iguales (mismo plato, modificadores, nota y estación) y en el
// mismo estado se pintan como una sola con la cantidad sumada, p. ej.
// «2× Croquetas caseras», aunque vengan de dos menús distintos. Si el
// estado difiere no se mezclan, para no mentir sobre lo que está listo, y
// las anuladas nunca se mezclan con las activas. Las líneas reales no
// cambian: el grupo guarda sus ids para avanzarlas/retrocederlas juntas.
function agruparLineasCocina(lineas) {
  const grupos = [];
  const porClave = new Map();
  for (const l of lineas) {
    const clave = JSON.stringify([
      l.anulada ? 'anulada' : l.estado_cocina,
      l.anulada ? (l.anulado_motivo || '') : '',
      l.nombre,
      (l.modificadores || []).map((m) => m.nombre),
      l.notas || '',
      // Nunca mezclar una línea con nota de alergia con otra sin ella, ni
      // notas rápidas distintas: cocina prepara cada una como se pidió.
      l.notas_rapidas || [],
      l.alergia ? 'alergia' : '',
      l.impresora_id ?? null,
      // Una unidad que entró por un cambio no se agrupa con las iguales
      // mientras dure el aviso: cocina tiene que ver qué plato cambió.
      l.cambio ? `cambio:${l.cambio.de_nombre}:${l.cambio.en}` : '',
    ]);
    let g = porClave.get(clave);
    if (!g) {
      g = { ...l, cantidad: 0, linea_ids: [], lineas_agrupadas: 0 };
      porClave.set(clave, g);
      grupos.push(g);
    }
    g.cantidad += l.cantidad;
    g.linea_ids.push(l.id);
    g.lineas_agrupadas++;
  }
  return grupos;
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
      const cambioReciente = !anulada && f.cambio_de_nombre && f.cambio_en
        && new Date(f.cambio_en.replace(' ', 'T')).getTime()
          >= Date.now() - HORAS_AVISO_CAMBIO * 3600000;
      t.lineas.push({
        id: f.id,
        nombre: f.nombre,
        cantidad: f.cantidad,
        modificadores: f.modificadores_json ? JSON.parse(f.modificadores_json) : [],
        notas: f.notas,
        notas_rapidas: decorarAlergenos({ ...f }).notas_rapidas,
        alergenos: decorarAlergenos({ ...f }).alergenos,
        alergenos_declarados: f.alergenos_declarados || 0,
        alergia: esNotaAlergia(decorarAlergenos({ ...f, modificadores: f.modificadores_json ? JSON.parse(f.modificadores_json) : [] })),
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
        // Plato que entró por un cambio ya enviado: aviso en la tarjeta
        // durante HORAS_AVISO_CAMBIO («Cambio: Flan → Tarta»).
        cambio: cambioReciente
          ? {
            de_nombre: f.cambio_de_nombre,
            de_producto_id: f.cambio_de_producto_id,
            en: f.cambio_en,
            estado_anterior: f.cambio_estado_anterior,
          }
          : null,
        cambio_de_nombre: cambioReciente ? f.cambio_de_nombre : null,
        cambio_en: cambioReciente ? f.cambio_en : null,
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
          .map((tiempo) => {
            const lineasSeccion = t.lineas.filter((l) => l.tiempo === tiempo);
            return {
              tiempo,
              tiempo_nombre: NOMBRES_TIEMPO[tiempo],
              tiempo_etiqueta: ETIQUETAS_TIEMPO[tiempo],
              lineas: lineasSeccion,
              // Lo que se pinta en la tarjeta: iguales agrupadas (2× …).
              grupos: agruparLineasCocina(lineasSeccion),
            };
          })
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
          // Progreso en platos reales, no en filas agrupadas ni en líneas:
          // una línea de 2× croquetas listas cuenta como 2, igual que dos
          // líneas de croquetas agrupadas en una sola fila.
          progreso: {
            listas: activas
              .filter((l) => l.estado_cocina === 'listo' || l.estado_cocina === 'servido')
              .reduce((n, l) => n + (Number(l.cantidad) || 0), 0),
            total: activas.reduce((n, l) => n + (Number(l.cantidad) || 0), 0),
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

  // Una línea solo puede moverse un paso y debe estar enviada y activa.
  validarLineaCocina(l, destino) {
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
  }

  // Avanza (o retrocede un paso, si cocina se equivoca) el estado de una línea.
  cambiarEstadoLinea(lineaId, datos, ctx) {
    const destino = validarEstadoCocina(datos?.estado_cocina);
    const resultado = this.db.tx(() => {
      const l = this.linea(lineaId);
      this.validarLineaCocina(l, destino);
      return l.estado_cocina === destino ? l : this.aplicarEstado(l, destino, ctx);
    });
    this.notificar(resultado.pedido_id, { linea_id: lineaId, estado_cocina: destino });
    const { modificadores_json, ...linea } = resultado;
    return {
      linea: decorarAlergenos({ ...linea, modificadores: modificadores_json ? JSON.parse(modificadores_json) : [] }),
    };
  }

  // Avanza o retrocede un paso VARIAS líneas a la vez, atómicamente: es el
  // toque sobre una línea agrupada de la tarjeta («2× Croquetas»). Si una
  // sola línea no puede moverse, no se mueve ninguna. Auditoría por línea
  // y un evento cocina por pedido afectado, como en el cambio individual.
  cambiarEstadoLineas(datos, ctx) {
    const destino = validarEstadoCocina(datos?.estado_cocina);
    const idsCrudos = datos?.linea_ids;
    if (!Array.isArray(idsCrudos) || !idsCrudos.length || idsCrudos.length > 100)
      throw err.peticion('linea_ids debe ser una lista de 1 a 100 ids');
    const ids = [...new Set(idsCrudos.map((id) => entero(id, 'linea_ids')))];
    const resultados = this.db.tx(() => {
      const lineas = ids.map((id) => this.linea(id));
      for (const l of lineas) this.validarLineaCocina(l, destino);
      return lineas.map((l) => (l.estado_cocina === destino ? l : this.aplicarEstado(l, destino, ctx)));
    });
    for (const pedidoId of new Set(resultados.map((l) => l.pedido_id)))
      this.notificar(pedidoId, { linea_ids: ids, estado_cocina: destino });
    return {
      actualizadas: resultados.length,
      estado_cocina: destino,
      lineas: resultados.map(({ modificadores_json, ...linea }) => decorarAlergenos({
        ...linea,
        modificadores: modificadores_json ? JSON.parse(modificadores_json) : [],
      })),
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
