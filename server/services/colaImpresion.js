// Cola de impresión persistente.
//
// Cada comanda, ticket, cuenta, informe, apertura de cajón y página de
// prueba es un trabajo guardado en `trabajos_impresion` con una copia del
// destino (nombre, tipo, dirección y ancho). Un procesador los intenta en
// orden; si la impresora está sin papel, apagada o ha cambiado de IP, el
// trabajo queda en `error`, el TPV avisa y se reintenta solo con espera
// creciente. Al arrancar el servidor se reanudan los que quedaran.
//
// Semántica «al menos una vez»: si la impresora imprimió pero falló la
// confirmación, un reintento puede duplicar el papel. Por eso la interfaz
// muestra intentos y último error antes de reimprimir a mano.
//
// Impresoras de tipo 'ninguna', inactivas o sin configurar no encolan nada:
// no hay salida real y el texto sigue disponible para vista previa.
const { err, entero, fechaHora, fechaHoraMs } = require('../util');

// Espera tras cada fallo: 5 s, 15 s, 30 s, 60 s y después cada 60 s.
const ESPERAS_REINTENTO_MS = [5000, 15000, 30000, 60000];
const INTERVALO_PROCESO_MS = 1000;
const TIPOS_TRABAJO = ['comanda', 'ticket', 'cuenta', 'informe', 'cajon', 'prueba'];
const ESTADOS_TRABAJO = ['pendiente', 'enviado', 'error', 'cancelado'];

class ColaImpresion {
  // opciones: { imprimir, esperasMs, intervaloMs, ahora, autoIniciar, alAviso }
  //  - imprimir(trabajo): sustituye al envío real (tests con impresora falsa).
  //    Debe devolver { impreso: true } o lanzar / devolver { impreso: false, error }.
  //  - ahora(): milisegundos; reloj controlable en tests.
  constructor(db, impresion, eventos, opciones = {}) {
    this.db = db;
    this.impresion = impresion;
    this.eventos = eventos;
    this.imprimirTrabajo = opciones.imprimir || opciones.imprimirTrabajo || null;
    this.esperasMs = opciones.esperasMs?.length ? opciones.esperasMs : ESPERAS_REINTENTO_MS;
    this.intervaloMs = opciones.intervaloMs ?? INTERVALO_PROCESO_MS;
    this.ahoraMs = opciones.ahora || (() => Date.now());
    this.alAviso = opciones.alAviso || (() => {});
    this.enCurso = new Set(); // ids imprimiéndose ahora: nunca dos veces en paralelo
    this.promesaProceso = null;
    this.temporizador = null;
    if (opciones.autoIniciar !== false) this.iniciar();
  }

  ahoraTxt() {
    return fechaHora(this.ahoraMs());
  }

  // Vencimientos con milisegundos, para que la espera de reintento sea exacta.
  ahoraMsTxt() {
    return fechaHoraMs(this.ahoraMs());
  }

  iniciar() {
    if (this.temporizador) return;
    this.temporizador = setInterval(() => this.procesar().catch(() => {}), this.intervaloMs);
    this.temporizador.unref?.();
    // Reanudar lo que quedara pendiente o en error de una sesión anterior.
    setImmediate(() => this.procesar().catch(() => {}));
  }

  cerrar() {
    clearInterval(this.temporizador);
    this.temporizador = null;
  }

  // ---------- Lectura ----------

  obtener(id) {
    const t = this.db.get(
      `SELECT t.*, m.nombre AS mesa_nombre, u.nombre AS usuario_nombre
       FROM trabajos_impresion t
       LEFT JOIN pedidos p ON p.id = t.pedido_id
       LEFT JOIN mesas m ON m.id = p.mesa_id
       LEFT JOIN usuarios u ON u.id = t.usuario_id
       WHERE t.id = ?`,
      id
    );
    return t ? this.publico(t) : null;
  }

  listar({ estado, limite = 100 } = {}) {
    if (estado !== undefined && estado !== '' && !ESTADOS_TRABAJO.includes(estado))
      throw err.peticion(`Estado de impresión no válido: ${estado}`);
    const cond = estado ? 'WHERE t.estado = ?' : '';
    const params = estado ? [estado] : [];
    params.push(Math.min(Math.max(Number(limite) || 100, 1), 500));
    const trabajos = this.db.all(
      `SELECT t.*, m.nombre AS mesa_nombre, u.nombre AS usuario_nombre
       FROM trabajos_impresion t
       LEFT JOIN pedidos p ON p.id = t.pedido_id
       LEFT JOIN mesas m ON m.id = p.mesa_id
       LEFT JOIN usuarios u ON u.id = t.usuario_id
       ${cond} ORDER BY t.id DESC LIMIT ?`,
      ...params
    ).map((t) => this.publico(t));
    return { generado_en: this.ahoraTxt(), resumen: this.resumen(), trabajos };
  }

  resumen() {
    const fila = this.db.get(
      `SELECT
         SUM(estado = 'pendiente') AS pendientes,
         SUM(estado = 'error') AS errores,
         MIN(CASE WHEN estado IN ('pendiente','error') THEN creado_en END) AS mas_antiguo_en
       FROM trabajos_impresion`
    );
    return {
      pendientes: fila?.pendientes || 0,
      errores: fila?.errores || 0,
      mas_antiguo_en: fila?.mas_antiguo_en || null,
    };
  }

  publico(t) {
    const { opciones_json, ...resto } = t;
    return { ...resto, opciones: opciones_json ? JSON.parse(opciones_json) : {} };
  }

  // Respuesta compatible con la de antes ({ impreso, error }) más el trabajo.
  resultado(trabajo) {
    if (!trabajo) return { impreso: false, sin_impresora: true, trabajo_id: null, estado_impresion: null };
    return {
      impreso: trabajo.estado === 'enviado',
      ...(trabajo.estado === 'error' && trabajo.ultimo_error ? { error: trabajo.ultimo_error } : {}),
      trabajo_id: trabajo.id,
      estado_impresion: trabajo.estado,
      intentos: trabajo.intentos,
      trabajo,
    };
  }

  // ---------- Encolar y procesar ----------

  // Devuelve el trabajo creado, o null si no hay salida real que encolar.
  encolar({ impresora, texto = '', tipo, pedido_id = null, descripcion = null, usuario_id = null, opciones = {} }) {
    if (!impresora || !impresora.activa || impresora.tipo === 'ninguna') return null;
    if (!TIPOS_TRABAJO.includes(tipo)) throw err.peticion(`Tipo de trabajo de impresión no válido: ${tipo}`);
    const ahora = this.ahoraTxt();
    const id = this.db.run(
      `INSERT INTO trabajos_impresion
         (impresora_id, impresora_nombre, tipo_impresora, direccion, ancho_caracteres,
          tipo, pedido_id, descripcion, texto, opciones_json, estado, usuario_id,
          creado_en, proximo_intento_en)
       VALUES (?,?,?,?,?,?,?,?,?,?, 'pendiente', ?, ?, ?)`,
      impresora.id ?? null,
      impresora.nombre,
      impresora.tipo,
      impresora.direccion ?? null,
      impresora.ancho_caracteres ?? 42,
      tipo,
      pedido_id,
      descripcion,
      String(texto ?? ''),
      JSON.stringify(opciones || {}),
      usuario_id,
      ahora,
      this.ahoraMsTxt()
    ).id;
    const trabajo = this.obtener(id);
    this.eventos.emitir('impresion', { accion: 'encolado', trabajo });
    setImmediate(() => this.procesar().catch(() => {}));
    return trabajo;
  }

  // Encola y espera al primer intento (con el timeout habitual de la
  // impresora), para que la respuesta diga si salió. Los reintentos ya no
  // bloquean a nadie: quedan en la cola y el TPV avisa.
  async encolarEIntentar(datos) {
    const trabajo = this.encolar(datos);
    if (!trabajo) return this.resultado(null);
    await this.procesar();
    return this.resultado(this.obtener(trabajo.id));
  }

  // Procesa en orden los trabajos vencidos, uno a uno. Si ya hay un proceso
  // en marcha devuelve su promesa y, al terminar, vuelve a mirar por si
  // entró algo nuevo mientras tanto.
  procesar() {
    if (this.promesaProceso) return this.promesaProceso.then(() => this.procesar());
    this.promesaProceso = (async () => {
      for (;;) {
        const vencido = this.db.get(
          `SELECT id FROM trabajos_impresion
           WHERE estado IN ('pendiente','error')
             AND (proximo_intento_en IS NULL OR proximo_intento_en <= ?)
           ORDER BY id LIMIT 1`,
          this.ahoraMsTxt()
        );
        if (!vencido || this.enCurso.has(vencido.id)) break;
        await this.intentar(vencido.id);
      }
    })().finally(() => {
      this.promesaProceso = null;
    });
    return this.promesaProceso;
  }

  async intentar(id) {
    if (this.enCurso.has(id)) return this.obtener(id);
    const previo = this.obtener(id);
    if (!previo || !['pendiente', 'error'].includes(previo.estado)) return previo;
    this.enCurso.add(id);
    const intentos = previo.intentos + 1;
    this.db.run(
      'UPDATE trabajos_impresion SET intentos = ?, ultimo_intento_en = ? WHERE id = ?',
      intentos, this.ahoraTxt(), id
    );
    const trabajo = this.obtener(id);
    try {
      const res = this.imprimirTrabajo
        ? await this.imprimirTrabajo(trabajo)
        : await this.impresion.imprimir(
            {
              id: trabajo.impresora_id,
              nombre: trabajo.impresora_nombre,
              tipo: trabajo.tipo_impresora,
              direccion: trabajo.direccion,
              ancho_caracteres: trabajo.ancho_caracteres,
              activa: 1,
            },
            trabajo.texto,
            trabajo.opciones
          );
      if (!res?.impreso) throw new Error(res?.error || `No se pudo imprimir en "${trabajo.impresora_nombre}"`);
      this.db.run(
        `UPDATE trabajos_impresion SET estado = 'enviado', enviado_en = ?,
           proximo_intento_en = NULL, ultimo_error = NULL WHERE id = ?`,
        this.ahoraTxt(), id
      );
      const enviado = this.obtener(id);
      this.eventos.emitir('impresion', { accion: 'enviado', trabajo: enviado });
      return enviado;
    } catch (e) {
      const espera = this.esperasMs[Math.min(intentos - 1, this.esperasMs.length - 1)];
      const mensaje = e.message || String(e);
      this.db.run(
        `UPDATE trabajos_impresion SET estado = 'error', ultimo_error = ?,
           proximo_intento_en = ? WHERE id = ?`,
        mensaje, fechaHoraMs(this.ahoraMs() + espera), id
      );
      const fallido = this.obtener(id);
      this.eventos.emitir('impresion', { accion: 'error', trabajo: fallido });
      // Aviso emergente solo al primer fallo: después manda el aviso fijo
      // de la app, para no repetir el mismo toast en cada reintento.
      if (intentos === 1) {
        this.alAviso(mensaje);
        this.eventos.emitir('aviso', { mensaje: `${mensaje}. Queda en la cola de impresión y se reintentará solo.` });
      }
      return fallido;
    } finally {
      this.enCurso.delete(id);
    }
  }

  // ---------- Acciones manuales ----------

  async reintentar(id, ctx, auditar) {
    const trabajo = this.obtener(entero(id, 'id'));
    if (!trabajo) throw err.noEncontrado('Trabajo de impresión no encontrado');
    if (trabajo.estado === 'enviado') throw err.conflicto('Ese trabajo ya se imprimió');
    if (trabajo.estado === 'cancelado') throw err.conflicto('Ese trabajo está cancelado');
    this.db.run(
      "UPDATE trabajos_impresion SET estado = 'pendiente', proximo_intento_en = ? WHERE id = ?",
      this.ahoraMsTxt(), id
    );
    auditar?.(ctx, 'impresion_reintentar', 'trabajo_impresion', id, {
      tipo: trabajo.tipo, impresora: trabajo.impresora_nombre, intentos: trabajo.intentos,
    });
    this.eventos.emitir('impresion', { accion: 'reintentar', trabajo: this.obtener(id) });
    await this.procesar();
    return this.resultado(this.obtener(id));
  }

  cancelar(id, ctx, auditar) {
    const trabajo = this.obtener(entero(id, 'id'));
    if (!trabajo) throw err.noEncontrado('Trabajo de impresión no encontrado');
    if (!['pendiente', 'error'].includes(trabajo.estado))
      throw err.conflicto('Solo se puede cancelar un trabajo pendiente o en error');
    if (this.enCurso.has(trabajo.id)) throw err.conflicto('Ese trabajo se está imprimiendo ahora mismo');
    this.db.run(
      `UPDATE trabajos_impresion SET estado = 'cancelado', cancelado_en = ?,
         proximo_intento_en = NULL WHERE id = ?`,
      this.ahoraTxt(), id
    );
    auditar?.(ctx, 'impresion_cancelar', 'trabajo_impresion', id, {
      tipo: trabajo.tipo, impresora: trabajo.impresora_nombre, intentos: trabajo.intentos,
    });
    const cancelado = this.obtener(id);
    this.eventos.emitir('impresion', { accion: 'cancelado', trabajo: cancelado });
    return this.resultado(cancelado);
  }
}

module.exports = { ColaImpresion, ESPERAS_REINTENTO_MS, INTERVALO_PROCESO_MS, TIPOS_TRABAJO, ESTADOS_TRABAJO };
