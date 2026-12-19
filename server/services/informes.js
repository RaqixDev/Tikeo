// Informes por fechas (0.3b): ventas e IVA de un periodo para la gestoría,
// sin tocar el servicio. Todo en céntimos y cuadrando con los tickets:
// el descuento de cada cuenta se reparte entre sus líneas por resto mayor,
// así la suma por familia/producto/IVA es exactamente el total cobrado
// (menús una sola vez por su precio cerrado; cada elección solo suma
// unidades en su familia y su suplemento, como en el informe de caja).
const { err } = require('../util');
const { exigirRol } = require('./pedidos');

const FECHA = /^\d{4}-\d{2}-\d{2}$/;

function validarFecha(valor, nombre) {
  if (!valor || !FECHA.test(valor)) throw err.peticion(`Falta la fecha «${nombre}» (AAAA-MM-DD)`);
  const [a, m, d] = valor.split('-').map(Number);
  const f = new Date(Date.UTC(a, m - 1, d));
  if (f.getUTCFullYear() !== a || f.getUTCMonth() !== m - 1 || f.getUTCDate() !== d)
    throw err.peticion(`La fecha «${nombre}» no es válida`);
  return valor;
}

// Periodo inclusivo [desde, hasta] en días naturales locales. cerrado_en se
// guarda en hora local ('AAAA-MM-DD HH:MM:SS'), así que basta comparar texto:
// desde las 00:00 del primer día hasta antes de las 00:00 del día siguiente
// al último.
function validarPeriodo(query = {}) {
  const desde = validarFecha(query.desde, 'desde');
  const hasta = validarFecha(query.hasta, 'hasta');
  if (desde > hasta) throw err.peticion('La fecha «desde» es posterior a «hasta»');
  const [a, m, d] = hasta.split('-').map(Number);
  const siguiente = new Date(Date.UTC(a, m - 1, d + 1)).toISOString().slice(0, 10);
  const dias = Math.round((Date.parse(hasta) - Date.parse(desde)) / 86400000) + 1;
  if (dias > 366 * 5) throw err.peticion('El periodo es demasiado largo (máximo 5 años)');
  return { desde, hasta, inicio: `${desde} 00:00:00`, fin: `${siguiente} 00:00:00`, dias };
}

// Reparte `importe` (descuento, puede ser negativo en un rectificativo)
// entre líneas según su peso, por resto mayor: la suma repartida es
// exactamente el importe, sin perder ni ganar un céntimo.
function repartir(importe, pesos) {
  const totalPeso = pesos.reduce((s, p) => s + Math.abs(p), 0);
  if (!importe || !totalPeso) return pesos.map(() => 0);
  const signo = importe < 0 ? -1 : 1;
  const absoluto = Math.abs(importe);
  const partes = pesos.map((p) => {
    const exacto = (absoluto * Math.abs(p)) / totalPeso;
    return { base: Math.floor(exacto), resto: exacto - Math.floor(exacto) };
  });
  let quedan = absoluto - partes.reduce((s, p) => s + p.base, 0);
  const orden = partes.map((p, i) => i).sort((x, y) => partes[y].resto - partes[x].resto);
  for (const i of orden) {
    if (!quedan) break;
    partes[i].base += 1;
    quedan -= 1;
  }
  return partes.map((p) => signo * p.base);
}

const eurosCsv = (centimos) => (centimos / 100).toFixed(2).replace('.', ',');
const campoCsv = (v) => {
  const s = String(v ?? '');
  return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const filaCsv = (campos) => campos.map(campoCsv).join(';');

class ServicioInformes {
  constructor(db, pedidos) {
    this.db = db;
    this.pedidos = pedidos;
  }

  // Tickets cobrados del periodo con su desglose ya cuadrado. Es la única
  // fuente tanto del resumen como del CSV de detalle: si el detalle suma,
  // el resumen suma.
  ticketsPeriodo(periodo) {
    const pedidos = this.db.all(
      `SELECT p.*, m.nombre AS mesa_nombre, COALESCE(p.zona_nombre, z.nombre) AS zona_nombre, u.nombre AS usuario_nombre,
              r.serie AS rectifica_serie, r.numero AS rectifica_numero
       FROM pedidos p
       LEFT JOIN mesas m ON m.id = p.mesa_id
       LEFT JOIN zonas z ON z.id = m.zona_id
       LEFT JOIN usuarios u ON u.id = p.usuario_id
       LEFT JOIN pedidos r ON r.id = p.rectifica_pedido_id
       WHERE p.estado = 'cobrado' AND p.cerrado_en >= ? AND p.cerrado_en < ?
       ORDER BY p.cerrado_en, p.id`,
      periodo.inicio, periodo.fin
    );
    if (!pedidos.length) return [];
    const ids = pedidos.map((p) => p.id);
    const marcas = ids.map(() => '?').join(',');
    const lineas = this.db.all(
      `SELECT l.*, f.nombre AS familia_nombre
       FROM lineas_pedido l
       LEFT JOIN productos pr ON pr.id = l.producto_id
       LEFT JOIN familias f ON f.id = pr.familia_id
       WHERE l.pedido_id IN (${marcas}) AND l.estado != 'anulado'
       ORDER BY l.id`,
      ...ids
    );
    const pagos = this.db.all(
      `SELECT * FROM pagos WHERE pedido_id IN (${marcas}) ORDER BY id`, ...ids);
    const lineasPor = new Map(), pagosPor = new Map();
    for (const l of lineas) {
      if (!lineasPor.has(l.pedido_id)) lineasPor.set(l.pedido_id, []);
      lineasPor.get(l.pedido_id).push(l);
    }
    for (const pg of pagos) {
      if (!pagosPor.has(pg.pedido_id)) pagosPor.set(pg.pedido_id, []);
      pagosPor.get(pg.pedido_id).push(pg);
    }

    return pedidos.map((p) => {
      const ls = lineasPor.get(p.id) || [];
      const brutos = ls.map((l) => Math.round(l.precio_unitario * l.cantidad));
      const descuentos = repartir(p.descuento, brutos);
      const detalle = ls.map((l, i) => ({
        nombre: l.nombre,
        familia: l.menu_es_base ? 'Menús' : (l.familia_nombre || 'Sin familia'),
        cantidad: l.cantidad,
        impuesto_pct: l.impuesto_pct,
        importe: brutos[i] - descuentos[i],
      }));
      // IVA por tipo dentro del ticket: base redondeada por tipo, cuota el
      // resto. El periodo suma estas bases, así detalle y resumen cuadran.
      const porIva = new Map();
      for (const d of detalle) {
        if (!porIva.has(d.impuesto_pct)) porIva.set(d.impuesto_pct, 0);
        porIva.set(d.impuesto_pct, porIva.get(d.impuesto_pct) + d.importe);
      }
      const iva = [...porIva.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([pct, total]) => {
          const base = Math.round(total / (1 + pct / 100));
          return { pct, base, cuota: total - base, total };
        });
      const pgs = pagosPor.get(p.id) || [];
      return {
        id: p.id,
        numero: p.serie && p.numero != null ? `${p.serie}-${String(p.numero).padStart(6, '0')}` : '',
        fecha: p.cerrado_en,
        mesa: p.mesa_nombre ? `Mesa ${p.mesa_nombre}` : (p.nombre || 'Venta directa'),
        zona: p.zona_nombre || 'Venta directa',
        rectificativo: !!p.rectifica_pedido_id,
        rectifica: p.rectifica_serie && p.rectifica_numero != null
          ? `${p.rectifica_serie}-${String(p.rectifica_numero).padStart(6, '0')}` : '',
        comensales: p.comensales,
        usuario: p.usuario_nombre || '',
        subtotal: p.subtotal,
        descuento: p.descuento,
        total: p.total,
        base: iva.reduce((s, i) => s + i.base, 0),
        cuota: iva.reduce((s, i) => s + i.cuota, 0),
        iva,
        lineas: detalle,
        pagos: pgs.map((pg) => ({ nombre: pg.metodo_nombre, tipo: pg.metodo_tipo, importe: pg.importe })),
      };
    });
  }

  informePeriodo(query, ctx) {
    exigirRol(ctx, 'encargado', 'ver informes por fechas');
    const periodo = validarPeriodo(query);
    const tickets = this.ticketsPeriodo(periodo);
    const normales = tickets.filter((t) => !t.rectificativo);
    const rectificativos = tickets.filter((t) => t.rectificativo);

    const ventasBrutas = normales.reduce((s, t) => s + t.subtotal, 0);
    const descuentos = normales.reduce((s, t) => s + t.descuento, 0);
    const totalRectificativos = rectificativos.reduce((s, t) => s + t.total, 0);
    const ventasNetas = tickets.reduce((s, t) => s + t.total, 0);

    const porMetodo = new Map();
    for (const t of tickets) for (const pg of t.pagos) {
      const clave = `${pg.nombre}|${pg.tipo}`;
      if (!porMetodo.has(clave)) porMetodo.set(clave, { nombre: pg.nombre, tipo: pg.tipo, n: 0, total: 0 });
      const m = porMetodo.get(clave);
      m.n += 1;
      m.total += pg.importe;
    }
    const mixtos = normales.filter((t) => new Set(t.pagos.map((pg) => pg.nombre)).size > 1);

    const porImpuesto = new Map();
    for (const t of tickets) for (const i of t.iva) {
      if (!porImpuesto.has(i.pct)) porImpuesto.set(i.pct, { pct: i.pct, base: 0, cuota: 0, total: 0 });
      const g = porImpuesto.get(i.pct);
      g.base += i.base; g.cuota += i.cuota; g.total += i.total;
    }

    const agrupar = (clave) => {
      const mapa = new Map();
      for (const t of tickets) for (const l of t.lineas) {
        const k = clave(l);
        if (!mapa.has(k)) mapa.set(k, { nombre: k, unidades: 0, total: 0 });
        const g = mapa.get(k);
        g.unidades += l.cantidad;
        g.total += l.importe;
      }
      return [...mapa.values()]
        .map((g) => ({ ...g, unidades: Math.round(g.unidades * 1000) / 1000 }))
        .sort((a, b) => b.total - a.total || a.nombre.localeCompare(b.nombre));
    };

    const porZonaMap = new Map();
    for (const t of tickets) {
      if (!porZonaMap.has(t.zona)) porZonaMap.set(t.zona, { nombre: t.zona, tickets: 0, total: 0 });
      const g = porZonaMap.get(t.zona);
      if (!t.rectificativo) g.tickets += 1;
      g.total += t.total;
    }
    const porZona = [...porZonaMap.values()].sort((a, b) => b.total - a.total || a.nombre.localeCompare(b.nombre));

    const cuentasAnuladas = this.db.get(
      `SELECT COUNT(*) AS n, COALESCE(SUM(total),0) AS total FROM pedidos
       WHERE estado = 'anulado' AND cerrado_en >= ? AND cerrado_en < ?`,
      periodo.inicio, periodo.fin);
    const lineasAnuladas = this.db.get(
      `SELECT COUNT(*) AS n FROM auditoria
       WHERE accion = 'anular_linea' AND creado_en >= ? AND creado_en < ?`,
      periodo.inicio, periodo.fin).n;

    return {
      desde: periodo.desde,
      hasta: periodo.hasta,
      dias: periodo.dias,
      tickets: normales.length,
      comensales: normales.reduce((s, t) => s + t.comensales, 0),
      ventas_brutas: ventasBrutas,
      descuentos,
      rectificativos: { n: rectificativos.length, total: totalRectificativos },
      ventas_netas: ventasNetas,
      ticket_medio: normales.length
        ? Math.round(normales.reduce((s, t) => s + t.total, 0) / normales.length) : 0,
      por_metodo: [...porMetodo.values()].sort((a, b) => b.total - a.total),
      mixtos: { n: mixtos.length, total: mixtos.reduce((s, t) => s + t.total, 0) },
      por_impuesto: [...porImpuesto.values()].sort((a, b) => a.pct - b.pct),
      por_zona: porZona,
      por_familia: agrupar((l) => l.familia),
      por_producto: agrupar((l) => l.nombre),
      anulaciones: {
        cuentas: cuentasAnuladas.n,
        importe_cuentas: cuentasAnuladas.total,
        lineas: lineasAnuladas,
      },
    };
  }

  csvResumen(query, ctx) {
    const inf = this.informePeriodo(query, ctx);
    const r = [];
    r.push(filaCsv(['Informe de ventas por fechas']));
    r.push(filaCsv(['Desde', inf.desde, 'Hasta', inf.hasta]));
    r.push('');
    r.push(filaCsv(['Resumen', 'Importe']));
    r.push(filaCsv(['Ventas brutas (antes de descuentos)', eurosCsv(inf.ventas_brutas)]));
    r.push(filaCsv(['Descuentos', eurosCsv(-inf.descuentos)]));
    r.push(filaCsv([`Rectificativos (${inf.rectificativos.n})`, eurosCsv(inf.rectificativos.total)]));
    r.push(filaCsv(['Ventas netas', eurosCsv(inf.ventas_netas)]));
    r.push(filaCsv(['Tickets', inf.tickets]));
    r.push(filaCsv(['Ticket medio', eurosCsv(inf.ticket_medio)]));
    r.push(filaCsv(['Comensales', inf.comensales]));
    r.push(filaCsv([`Cuentas anuladas (${inf.anulaciones.cuentas})`, eurosCsv(inf.anulaciones.importe_cuentas)]));
    r.push(filaCsv(['Líneas anuladas', inf.anulaciones.lineas]));
    r.push('');
    r.push(filaCsv(['IVA %', 'Base', 'Cuota', 'Total']));
    for (const i of inf.por_impuesto)
      r.push(filaCsv([String(i.pct).replace('.', ','), eurosCsv(i.base), eurosCsv(i.cuota), eurosCsv(i.total)]));
    r.push('');
    r.push(filaCsv(['Forma de pago', 'Cobros', 'Importe']));
    for (const m of inf.por_metodo) r.push(filaCsv([m.nombre, m.n, eurosCsv(m.total)]));
    if (inf.mixtos.n) r.push(filaCsv(['De ellos, tickets con pago mixto', inf.mixtos.n, eurosCsv(inf.mixtos.total)]));
    r.push('');
    r.push(filaCsv(['Zona', 'Tickets', 'Importe']));
    for (const z of inf.por_zona) r.push(filaCsv([z.nombre, z.tickets, eurosCsv(z.total)]));
    r.push('');
    r.push(filaCsv(['Familia', 'Unidades', 'Importe']));
    for (const f of inf.por_familia) r.push(filaCsv([f.nombre, String(f.unidades).replace('.', ','), eurosCsv(f.total)]));
    r.push('');
    r.push(filaCsv(['Producto', 'Unidades', 'Importe']));
    for (const p of inf.por_producto) r.push(filaCsv([p.nombre, String(p.unidades).replace('.', ','), eurosCsv(p.total)]));
    this.pedidos.auditar(ctx, 'exportar_informe', null, null,
      { desde: inf.desde, hasta: inf.hasta, tipo: 'resumen' });
    return { nombre: `tikeo-informe-${inf.desde}-a-${inf.hasta}.csv`, contenido: '\uFEFF' + r.join('\r\n') + '\r\n' };
  }

  csvTickets(query, ctx) {
    exigirRol(ctx, 'encargado', 'exportar informes por fechas');
    const periodo = validarPeriodo(query);
    const tickets = this.ticketsPeriodo(periodo);
    const r = [filaCsv(['Ticket', 'Fecha', 'Mesa/Alias', 'Zona', 'Tipo', 'Rectifica', 'Comensales',
      'Subtotal', 'Descuento', 'Total', 'Base IVA', 'Cuota IVA', 'Formas de pago', 'Usuario'])];
    for (const t of tickets)
      r.push(filaCsv([
        t.numero, t.fecha, t.mesa, t.zona, t.rectificativo ? 'Rectificativo' : 'Ticket', t.rectifica,
        t.comensales, eurosCsv(t.subtotal), eurosCsv(t.descuento), eurosCsv(t.total),
        eurosCsv(t.base), eurosCsv(t.cuota),
        t.pagos.map((pg) => `${pg.nombre}: ${eurosCsv(pg.importe)}`).join(' + '),
        t.usuario,
      ]));
    this.pedidos.auditar(ctx, 'exportar_informe', null, null,
      { desde: periodo.desde, hasta: periodo.hasta, tipo: 'tickets' });
    return { nombre: `tikeo-tickets-${periodo.desde}-a-${periodo.hasta}.csv`, contenido: '\uFEFF' + r.join('\r\n') + '\r\n' };
  }
}

module.exports = { ServicioInformes, validarPeriodo };
