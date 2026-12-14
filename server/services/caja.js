const { err, entero, texto, ahora } = require('../util');
const { exigirRol } = require('./pedidos');
const { euros } = require('./impresion');

class ServicioCaja {
  constructor(db, impresion, eventos, pedidos) {
    this.db = db;
    this.impresion = impresion;
    this.eventos = eventos;
    this.pedidos = pedidos;
  }

  actual() {
    const t = this.pedidos.turnoAbierto();
    return t ? { ...t, informe: this.informe(t.id) } : null;
  }

  abrir(datos, ctx) {
    if (this.pedidos.turnoAbierto()) throw err.conflicto('Ya hay un turno de caja abierto');
    const id = this.db.run('INSERT INTO turnos (abierto_por, fondo_inicial) VALUES (?, ?)',
      ctx.usuario.id, entero(datos.fondo_inicial ?? 0, 'fondo_inicial', { min: 0 })).id;
    this.eventos.emitir('caja', { turno_id: id });
    return this.actual();
  }

  movimiento(datos, ctx) {
    const t = this.pedidos.turnoAbierto();
    if (!t) throw err.conflicto('La caja está cerrada');
    if (!['entrada', 'salida'].includes(datos.tipo)) throw err.peticion('Tipo de movimiento no válido');
    this.db.run('INSERT INTO movimientos_caja (turno_id, tipo, importe, motivo, usuario_id) VALUES (?,?,?,?,?)',
      t.id, datos.tipo, entero(datos.importe, 'importe', { min: 1 }), texto(datos.motivo, 'motivo', { opcional: true }), ctx.usuario.id);
    this.pedidos.auditar(ctx, `caja_${datos.tipo}`, 'turno', t.id, datos);
    this.eventos.emitir('caja', { turno_id: t.id });
    return this.actual();
  }

  async cerrar(datos, ctx) {
    exigirRol(ctx, 'encargado', 'cerrar la caja');
    const t = this.pedidos.turnoAbierto();
    if (!t) throw err.conflicto('No hay ningún turno abierto');
    const abiertos = this.db.get("SELECT COUNT(*) AS n FROM pedidos WHERE estado = 'abierto' AND (SELECT COUNT(*) FROM pagos WHERE pedido_id = pedidos.id) > 0").n;
    if (abiertos) throw err.conflicto('Hay cuentas con pagos a cuenta sin terminar de cobrar');
    const contado = entero(datos.efectivo_contado, 'efectivo_contado', { min: 0 });
    const informe = this.informe(t.id);
    informe.efectivo_contado = contado;
    informe.descuadre = contado - informe.efectivo_esperado;
    this.db.run(
      'UPDATE turnos SET cerrado_en = ?, cerrado_por = ?, efectivo_esperado = ?, efectivo_contado = ?, resumen_json = ? WHERE id = ?',
      ahora(), ctx.usuario.id, informe.efectivo_esperado, contado, JSON.stringify(informe), t.id
    );
    const textoInforme = this.textoInforme(this.db.get('SELECT * FROM turnos WHERE id = ?', t.id), informe, 'Z');
    let impresion = null;
    if (datos.imprimir)
      impresion = await this.pedidos.imprimirEnCola({
        impresora: this.pedidos.impresoraTickets(), texto: textoInforme, tipo: 'informe', ctx,
        descripcion: `Informe Z · turno ${t.id}`,
      });
    this.eventos.emitir('caja', { turno_id: null });
    return { turno_id: t.id, informe, texto: textoInforme, impresion };
  }

  informe(turnoId) {
    const t = this.db.get('SELECT * FROM turnos WHERE id = ?', turnoId);
    if (!t) throw err.noEncontrado('Turno no encontrado');
    const q = (sql) => this.db.all(sql, turnoId);
    const tickets = this.db.get(
      `SELECT COUNT(*) AS n, COALESCE(SUM(total),0) AS total, COALESCE(SUM(descuento),0) AS descuentos,
              COALESCE(SUM(comensales),0) AS comensales
       FROM pedidos WHERE turno_id = ? AND estado = 'cobrado' AND rectifica_pedido_id IS NULL`, turnoId);
    const devoluciones = this.db.get(
      `SELECT COUNT(*) AS n, COALESCE(SUM(total),0) AS total FROM pedidos
       WHERE turno_id = ? AND estado = 'cobrado' AND rectifica_pedido_id IS NOT NULL`, turnoId);
    const porMetodo = q(
      `SELECT metodo_nombre AS nombre, metodo_tipo AS tipo, COUNT(*) AS n, SUM(importe) AS total
       FROM pagos WHERE turno_id = ? GROUP BY metodo_nombre, metodo_tipo ORDER BY total DESC`);
    // Menús sin doble conteo: la línea base suma como familia «Menús» por
    // su precio cerrado; cada elección suma unidades en su familia real
    // pero solo su suplemento (precio_unitario de la elección), igual que
    // en por_producto y por_impuesto (base al IVA del menú, suplementos al
    // IVA de cada plato).
    const porFamilia = q(
      `SELECT CASE WHEN l.menu_es_base = 1 THEN 'Menús' ELSE COALESCE(f.nombre, 'Sin familia') END AS nombre,
              SUM(l.cantidad) AS unidades,
              SUM(ROUND(l.precio_unitario * l.cantidad * (1 - p.descuento_pct / 100.0))) AS total
       FROM lineas_pedido l JOIN pedidos p ON p.id = l.pedido_id
       LEFT JOIN productos pr ON pr.id = l.producto_id LEFT JOIN familias f ON f.id = pr.familia_id
       WHERE p.turno_id = ? AND p.estado = 'cobrado' AND l.estado != 'anulado'
       GROUP BY 1 ORDER BY total DESC`);
    const porProducto = q(
      `SELECT l.nombre, SUM(l.cantidad) AS unidades, SUM(ROUND(l.precio_unitario * l.cantidad)) AS total
       FROM lineas_pedido l JOIN pedidos p ON p.id = l.pedido_id
       WHERE p.turno_id = ? AND p.estado = 'cobrado' AND l.estado != 'anulado'
       GROUP BY l.nombre ORDER BY unidades DESC LIMIT 30`);
    const porImpuesto = q(
      `SELECT l.impuesto_pct AS pct, SUM(ROUND(l.precio_unitario * l.cantidad * (1 - p.descuento_pct / 100.0))) AS total
       FROM lineas_pedido l JOIN pedidos p ON p.id = l.pedido_id
       WHERE p.turno_id = ? AND p.estado = 'cobrado' AND l.estado != 'anulado'
       GROUP BY l.impuesto_pct ORDER BY l.impuesto_pct`
    ).map((r) => {
      const base = Math.round(r.total / (1 + r.pct / 100));
      return { pct: r.pct, base, cuota: r.total - base, total: r.total };
    });
    const porUsuario = q(
      `SELECT COALESCE(u.nombre, '-') AS nombre, COUNT(*) AS n, SUM(p.total) AS total
       FROM pedidos p LEFT JOIN usuarios u ON u.id = p.usuario_id
       WHERE p.turno_id = ? AND p.estado = 'cobrado' GROUP BY 1 ORDER BY total DESC`);
    const movimientos = q(
      `SELECT m.*, u.nombre AS usuario_nombre FROM movimientos_caja m LEFT JOIN usuarios u ON u.id = m.usuario_id
       WHERE m.turno_id = ? ORDER BY m.id`);
    const anulaciones = this.db.get(
      `SELECT COUNT(*) AS n FROM auditoria WHERE accion IN ('anular_linea','anular_pedido') AND creado_en >= ?`, t.abierto_en).n;
    const efectivo = porMetodo.filter((m) => m.tipo === 'efectivo').reduce((s, m) => s + m.total, 0);
    const entradas = movimientos.filter((m) => m.tipo === 'entrada').reduce((s, m) => s + m.importe, 0);
    const salidas = movimientos.filter((m) => m.tipo === 'salida').reduce((s, m) => s + m.importe, 0);
    return {
      turno_id: t.id,
      abierto_en: t.abierto_en,
      cerrado_en: t.cerrado_en,
      fondo_inicial: t.fondo_inicial,
      tickets: tickets.n,
      comensales: tickets.comensales,
      ventas_total: tickets.total + devoluciones.total,
      ventas_brutas: tickets.total,
      descuentos: tickets.descuentos,
      ticket_medio: tickets.n ? Math.round(tickets.total / tickets.n) : 0,
      devoluciones,
      anulaciones,
      por_metodo: porMetodo,
      por_familia: porFamilia,
      por_producto: porProducto,
      por_impuesto: porImpuesto,
      por_usuario: porUsuario,
      movimientos,
      entradas,
      salidas,
      efectivo_ventas: efectivo,
      efectivo_esperado: t.fondo_inicial + efectivo + entradas - salidas,
    };
  }

  listarTurnos(limite = 60) {
    return this.db.all(
      `SELECT t.id, t.abierto_en, t.cerrado_en, t.fondo_inicial, t.efectivo_esperado, t.efectivo_contado,
              ua.nombre AS abierto_por_nombre, uc.nombre AS cerrado_por_nombre,
              (SELECT COALESCE(SUM(total),0) FROM pedidos WHERE turno_id = t.id AND estado = 'cobrado') AS ventas
       FROM turnos t LEFT JOIN usuarios ua ON ua.id = t.abierto_por LEFT JOIN usuarios uc ON uc.id = t.cerrado_por
       ORDER BY t.id DESC LIMIT ?`, limite);
  }

  textoInforme(turno, inf, tipo = 'X') {
    const cfg = this.db.getConfig();
    const A = 42;
    const l = (a, b) => { a = String(a).slice(0, A - String(b).length - 1); return a + ' '.repeat(A - a.length - String(b).length) + b; };
    const r = [];
    r.push(cfg.negocio_nombre || 'Tikeo');
    r.push(`INFORME ${tipo} - TURNO ${turno.id}`);
    r.push(`Apertura: ${turno.abierto_en}`);
    if (turno.cerrado_en) r.push(`Cierre:   ${turno.cerrado_en}`);
    r.push('-'.repeat(A));
    r.push(l('Tickets', inf.tickets));
    r.push(l('Comensales', inf.comensales));
    r.push(l('Ventas brutas', euros(inf.ventas_brutas)));
    r.push(l('Devoluciones', euros(inf.devoluciones.total)));
    r.push(l('VENTAS NETAS', euros(inf.ventas_total)));
    r.push(l('Descuentos aplicados', euros(inf.descuentos)));
    r.push(l('Ticket medio', euros(inf.ticket_medio)));
    r.push('-'.repeat(A));
    r.push('FORMAS DE PAGO');
    for (const m of inf.por_metodo) r.push(l(`  ${m.nombre} (${m.n})`, euros(m.total)));
    r.push('-'.repeat(A));
    r.push('IMPUESTOS          Base     Cuota');
    for (const i of inf.por_impuesto) r.push(l(`  ${i.pct}%   ${euros(i.base).padStart(10)} ${euros(i.cuota).padStart(9)}`, euros(i.total)));
    r.push('-'.repeat(A));
    r.push('FAMILIAS');
    for (const f of inf.por_familia) r.push(l(`  ${f.nombre} (${f.unidades})`, euros(f.total)));
    r.push('-'.repeat(A));
    r.push('EFECTIVO');
    r.push(l('  Fondo inicial', euros(inf.fondo_inicial)));
    r.push(l('  Ventas en efectivo', euros(inf.efectivo_ventas)));
    r.push(l('  Entradas', euros(inf.entradas)));
    r.push(l('  Salidas', '-' + euros(inf.salidas)));
    r.push(l('  Esperado en caja', euros(inf.efectivo_esperado)));
    if (inf.efectivo_contado != null) {
      r.push(l('  Contado', euros(inf.efectivo_contado)));
      r.push(l('  Descuadre', euros(inf.descuadre)));
    }
    return r.join('\n');
  }
}

module.exports = { ServicioCaja };
