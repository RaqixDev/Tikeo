// Generación de tickets/comandas en texto y envío a impresoras.
//  - 'red': impresora térmica ESC/POS en red (IP:9100), el caso habitual en cocina y barra.
//  - 'windows': impresora instalada en Windows; la imprime Electron (hook `imprimirWindows`).
//  - 'ninguna': no imprime; el texto sigue disponible para vista previa.
const net = require('node:net');
const { ETIQUETAS_TIEMPO } = require('../util');

const euros = (c) => (c / 100).toFixed(2).replace('.', ',');

function linea(izq, der, ancho) {
  izq = String(izq);
  der = String(der);
  const hueco = ancho - der.length - 1;
  if (izq.length > hueco) izq = izq.slice(0, hueco);
  return izq + ' '.repeat(ancho - izq.length - der.length) + der;
}

const centro = (t, ancho) => {
  t = String(t).slice(0, ancho);
  return ' '.repeat(Math.floor((ancho - t.length) / 2)) + t;
};

const sep = (ancho, c = '-') => c.repeat(ancho);

function cantidadTxt(c) {
  return Number.isInteger(c) ? String(c) : String(c).replace('.', ',');
}

// Desglose de IVA, repartiendo el descuento general proporcionalmente.
function desgloseImpuestos(pedido) {
  const factor = pedido.subtotal ? pedido.total / pedido.subtotal : 1;
  const porPct = new Map();
  for (const l of pedido.lineas) {
    if (l.estado === 'anulado') continue;
    const importe = Math.round(l.precio_unitario * l.cantidad * factor);
    porPct.set(l.impuesto_pct, (porPct.get(l.impuesto_pct) || 0) + importe);
  }
  return [...porPct.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([pct, total]) => {
      const base = Math.round(total / (1 + pct / 100));
      return { pct, base, cuota: total - base, total };
    });
}

function textoTicket(pedido, cfg, ancho = 42, { proforma = false } = {}) {
  const r = [];
  r.push(centro(cfg.negocio_nombre || 'Tikeo', ancho));
  if (cfg.negocio_razon_social) r.push(centro(cfg.negocio_razon_social, ancho));
  if (cfg.negocio_nif) r.push(centro(`NIF: ${cfg.negocio_nif}`, ancho));
  if (cfg.negocio_direccion) for (const t of cfg.negocio_direccion.split('\n')) r.push(centro(t, ancho));
  if (cfg.negocio_telefono) r.push(centro(`Tel: ${cfg.negocio_telefono}`, ancho));
  if (cfg.ticket_cabecera) for (const t of cfg.ticket_cabecera.split('\n')) r.push(centro(t, ancho));
  r.push(sep(ancho));
  if (proforma) r.push(centro('*** CUENTA - NO VÁLIDO COMO FACTURA ***', ancho));
  else {
    const tipo = pedido.rectifica_pedido_id ? 'FACTURA SIMPLIFICADA RECTIFICATIVA' : 'FACTURA SIMPLIFICADA';
    r.push(centro(tipo, ancho));
    r.push(linea(`Nº: ${pedido.serie}-${String(pedido.numero).padStart(6, '0')}`, pedido.cerrado_en || '', ancho));
    if (pedido.rectifica) r.push(`Rectifica a: ${pedido.rectifica}`);
  }
  const donde = pedido.mesa_nombre ? `Mesa: ${pedido.mesa_nombre}` : pedido.nombre || 'Venta directa';
  r.push(linea(donde, pedido.usuario_nombre ? `Atiende: ${pedido.usuario_nombre}` : '', ancho));
  if (pedido.comensales) r.push(`Comensales: ${pedido.comensales}`);
  r.push(sep(ancho));
  r.push(linea('Ud  Descripción', 'Importe', ancho));
  for (const item of itemsTicket(pedido.lineas)) {
    if (item.menu) {
      // Una línea por menú con el total (base + suplementos) y las
      // elecciones debajo en menor, con su suplemento si lo tiene. Nunca
      // se duplica: el importe es la suma de base y suplementos.
      r.push(linea(
        `${cantidadTxt(item.cantidad).padStart(2)}  ${item.nombre}`, euros(item.total), ancho
      ));
      for (const e of item.elecciones) {
        // En un rectificativo (cantidad negativa) el suplemento también va en negativo.
        const importeSup = e.cantidad < 0 ? -e.suplemento : e.suplemento;
        const sup = e.suplemento > 0 ? ` (${importeSup < 0 ? '-' : '+'}${euros(Math.abs(importeSup))})` : '';
        const grupo = e.menu_grupo_nombre ? `${e.menu_grupo_nombre}: ` : '';
        r.push(`      ${grupo}${e.nombre}${sup}`.slice(0, ancho));
      }
      continue;
    }
    const l = item.linea;
    const importe = Math.round(l.precio_unitario * l.cantidad);
    r.push(linea(`${cantidadTxt(l.cantidad).padStart(2)}  ${l.nombre}`, euros(importe), ancho));
    for (const m of l.modificadores) r.push(`      + ${m.nombre}`.slice(0, ancho));
    if (l.cantidad !== 1) r.push(`      (${euros(l.precio_unitario)} c/u)`);
  }
  r.push(sep(ancho));
  if (pedido.descuento) {
    r.push(linea('Subtotal', euros(pedido.subtotal), ancho));
    r.push(linea(`Descuento ${pedido.descuento_pct}%`, '-' + euros(pedido.descuento), ancho));
  }
  r.push(linea('TOTAL', `${euros(pedido.total)} EUR`, ancho));
  r.push(sep(ancho));
  if (!proforma) {
    r.push(linea('IVA      Base       Cuota', 'Total', ancho));
    for (const d of desgloseImpuestos(pedido))
      r.push(linea(`${String(d.pct).padEnd(4)}% ${euros(d.base).padStart(8)} ${euros(d.cuota).padStart(9)}`, euros(d.total), ancho));
    r.push(sep(ancho));
    for (const p of pedido.pagos || []) {
      r.push(linea(p.metodo_nombre, euros(p.importe), ancho));
      if (p.entregado != null && p.metodo_tipo === 'efectivo') {
        r.push(linea('  Entregado', euros(p.entregado), ancho));
        r.push(linea('  Cambio', euros(p.cambio), ancho));
      }
    }
    r.push(sep(ancho));
  }
  if (cfg.ticket_pie) for (const t of cfg.ticket_pie.split('\n')) r.push(centro(t, ancho));
  return r.join('\n');
}

// Junta líneas idénticas (mismo producto, precio, modificadores y notas) para el ticket.
// Las líneas de menú nunca se juntan con otras ni entre instancias.
function agruparLineas(lineas) {
  const mapa = new Map();
  for (const l of lineas) {
    if (l.estado === 'anulado') continue;
    const clave = l.menu_instancia
      ? `menu|${l.menu_instancia}|${l.id}`
      : [l.producto_id, l.nombre, l.precio_unitario, JSON.stringify(l.modificadores), l.notas || ''].join('|');
    const prev = mapa.get(clave);
    if (prev) prev.cantidad += l.cantidad;
    else mapa.set(clave, { ...l });
  }
  return [...mapa.values()];
}

// Ítems del ticket en orden de aparición: líneas normales agrupadas y un
// ítem por instancia de menú (base + elecciones). Si a una instancia le
// faltara la base (no debería pasar), sus elecciones salen como líneas
// normales para no perder importes.
function itemsTicket(lineas) {
  // Una sola pasada, en el orden en que vienen las líneas (tiempo, id):
  // el menú ocupa el sitio de su primera línea y las normales idénticas se
  // agrupan como siempre.
  const items = [];
  const menus = new Map();
  const normales = new Map();
  for (const l of lineas) {
    if (l.estado === 'anulado') continue;
    if (l.menu_instancia) {
      if (!menus.has(l.menu_instancia)) {
        const item = { menu: true, instancia: l.menu_instancia, base: null, elecciones: [] };
        menus.set(l.menu_instancia, item);
        items.push(item);
      }
      const item = menus.get(l.menu_instancia);
      if (l.menu_es_base) item.base = l;
      else item.elecciones.push(l);
      continue;
    }
    const clave = [l.producto_id, l.nombre, l.precio_unitario, JSON.stringify(l.modificadores), l.notas || ''].join('|');
    const prev = normales.get(clave);
    if (prev) prev.linea.cantidad += l.cantidad;
    else {
      const item = { menu: false, linea: { ...l } };
      normales.set(clave, item);
      items.push(item);
    }
  }

  return items.flatMap((item) => {
    if (!item.menu) return [item];
    if (!item.base)
      return item.elecciones.map((linea) => ({ menu: false, linea }));
    const total = [item.base, ...item.elecciones]
      .reduce((s, l) => s + Math.round(l.precio_unitario * l.cantidad), 0);
    return [{
      ...item,
      nombre: item.base.nombre,
      cantidad: item.base.cantidad,
      total,
      elecciones: [...item.elecciones].sort((a, b) => (a.tiempo ?? 1) - (b.tiempo ?? 1) || a.id - b.id),
    }];
  });
}

// Comanda agrupada por tiempo (bebidas, 1º, 2º, postre), con el tiempo en
// grande para que cocina sepa qué sale ahora. Con `marcha` el encabezado de
// cada grupo lo dice expresamente: *** MARCHA 2º ***.
function textoComanda(pedido, lineas, impresora, ancho = 42, { marcha = false } = {}) {
  const r = [];
  r.push(centro(`*** ${impresora.nombre.toUpperCase()} ***`, ancho));
  r.push('');
  r.push(pedido.mesa_nombre ? `MESA ${pedido.mesa_nombre}` : (pedido.nombre || 'VENTA DIRECTA').toUpperCase());
  r.push(linea(new Date().toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' }), pedido.usuario_nombre || '', ancho));
  if (pedido.comensales) r.push(`Comensales: ${pedido.comensales}`);
  r.push(sep(ancho, '='));
  const porTiempo = new Map();
  for (const l of lineas) {
    const t = l.tiempo ?? 1;
    if (!porTiempo.has(t)) porTiempo.set(t, []);
    porTiempo.get(t).push(l);
  }
  const tiempos = [...porTiempo.keys()].sort((a, b) => a - b);
  tiempos.forEach((t, i) => {
    if (i > 0) r.push(sep(ancho));
    const etiqueta = (ETIQUETAS_TIEMPO[t] || String(t)).toUpperCase();
    r.push(centro(marcha ? `*** MARCHA ${etiqueta} ***` : `*** ${etiqueta} ***`, ancho));
    for (const l of porTiempo.get(t)) {
      // La elección de un menú se marca en papel para que cocina/barra sepa
      // que forma parte del menú (la base nunca se imprime en comanda).
      const marcaMenu = l.menu_instancia && !l.menu_es_base ? ' (Menú)' : '';
      r.push(`${cantidadTxt(l.cantidad).padStart(2)} x ${l.nombre}${marcaMenu}`);
      for (const m of l.modificadores) r.push(`     > ${m.nombre}`);
      if (l.notas) r.push(`     ! ${l.notas}`);
    }
  });
  r.push(sep(ancho, '='));
  return r.join('\n');
}

// Comanda de cambio de un plato ya enviado: papel corto y muy claro para
// que cocina no prepare el plato viejo. Sale por la cola de impresión a la
// estación del plato (y también a la antigua si el sustituto va a otra).
function textoCambio(pedido, cambio, impresora, ancho = 42) {
  const r = [];
  r.push(centro(`*** ${impresora.nombre.toUpperCase()} ***`, ancho));
  r.push('');
  r.push(centro('*** CAMBIO ***', ancho));
  r.push(pedido.mesa_nombre ? `MESA ${pedido.mesa_nombre}` : (pedido.nombre || 'VENTA DIRECTA').toUpperCase());
  r.push(linea(new Date().toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' }), cambio.usuario_nombre || '', ancho));
  if (pedido.comensales) r.push(`Comensales: ${pedido.comensales}`);
  r.push(sep(ancho, '='));
  const etiqueta = (ETIQUETAS_TIEMPO[cambio.tiempo ?? 1] || String(cambio.tiempo ?? 1)).toUpperCase();
  r.push(centro(`*** ${etiqueta} ***`, ancho));
  r.push(`SALE:  ${cantidadTxt(cambio.cantidad)} x ${cambio.anterior.nombre}`);
  r.push(`ENTRA: ${cantidadTxt(cambio.cantidad)} x ${cambio.nuevo.nombre}${cambio.es_menu ? ' (Menú)' : ''}`);
  for (const m of cambio.nuevo.modificadores || []) r.push(`     > ${m.nombre}`);
  if (cambio.nuevo.notas) r.push(`     ! ${cambio.nuevo.notas}`);
  if (cambio.estado_anterior === 'listo')
    r.push('OJO: el plato anterior ya estaba LISTO');
  r.push(sep(ancho, '='));
  return r.join('\n');
}

// Comanda de anulación de una ración de barra corregida tras salir a
// cocina: papel corto para que cocina no la prepare (o la retire).
function textoAnulacion(pedido, lineaAnulada, impresora, ancho = 42) {
  const r = [];
  r.push(centro(`*** ${impresora.nombre.toUpperCase()} ***`, ancho));
  r.push('');
  r.push(centro('*** ANULACIÓN ***', ancho));
  r.push(pedido.mesa_nombre ? `MESA ${pedido.mesa_nombre}` : (pedido.nombre || 'VENTA DIRECTA').toUpperCase());
  r.push(linea(new Date().toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' }), lineaAnulada.usuario_nombre || '', ancho));
  r.push(sep(ancho, '='));
  const etiqueta = (ETIQUETAS_TIEMPO[lineaAnulada.tiempo ?? 1] || String(lineaAnulada.tiempo ?? 1)).toUpperCase();
  r.push(centro(`*** ${etiqueta} ***`, ancho));
  r.push(`NO PREPARAR: ${cantidadTxt(lineaAnulada.cantidad)} x ${lineaAnulada.nombre}`);
  for (const m of lineaAnulada.modificadores || []) r.push(`     > ${m.nombre}`);
  if (lineaAnulada.notas) r.push(`     ! ${lineaAnulada.notas}`);
  if (lineaAnulada.estado_cocina === 'en_preparacion')
    r.push('OJO: ya estaba EN PREPARACIÓN');
  r.push(sep(ancho, '='));
  return r.join('\n');
}

// ---- ESC/POS ----
// Página de códigos PC858 (latín-1 + €) para que salgan bien tildes y eñes.
const CP858 = {
  'á': 0xa0, 'é': 0x82, 'í': 0xa1, 'ó': 0xa2, 'ú': 0xa3, 'ñ': 0xa4, 'Ñ': 0xa5, 'ü': 0x81, 'Ü': 0x9a,
  'Á': 0xb5, 'É': 0x90, 'Í': 0xd6, 'Ó': 0xe0, 'Ú': 0xe9, '¿': 0xa8, '¡': 0xad, 'º': 0xa7, 'ª': 0xa6,
  '€': 0xd5, 'ç': 0x87, 'Ç': 0x80, 'à': 0x85, 'è': 0x8a, 'ò': 0x95,
};

function codificarEscPos(texto, { cortar = true, abrirCajon = false } = {}) {
  const bytes = [0x1b, 0x40, 0x1b, 0x74, 19]; // init + PC858
  for (const ch of texto) {
    if (ch === '\n') bytes.push(0x0a);
    else if (CP858[ch] !== undefined) bytes.push(CP858[ch]);
    else {
      const c = ch.charCodeAt(0);
      bytes.push(c < 128 ? c : 0x3f);
    }
  }
  bytes.push(0x0a, 0x0a, 0x0a, 0x0a);
  if (cortar) bytes.push(0x1d, 0x56, 0x42, 0x00);
  if (abrirCajon) bytes.push(0x1b, 0x70, 0x00, 0x19, 0xfa);
  return Buffer.from(bytes);
}

function enviarRed(direccion, datos, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const [host, puerto] = String(direccion || '').split(':');
    if (!host) return reject(new Error('Impresora sin dirección IP'));
    const s = net.createConnection({ host, port: Number(puerto) || 9100 });
    s.setTimeout(timeoutMs);
    s.on('connect', () => s.end(datos));
    s.on('close', (huboError) => !huboError && resolve());
    s.on('timeout', () => { s.destroy(); reject(new Error(`Sin respuesta de la impresora ${direccion}`)); });
    s.on('error', reject);
  });
}

class Impresion {
  constructor({ imprimirWindows, alAviso } = {}) {
    this.imprimirWindows = imprimirWindows; // async (texto, nombreImpresora, { abrirCajon }) => void
    this.alAviso = alAviso || (() => {});
  }

  async imprimir(impresora, texto, opciones = {}) {
    if (!impresora || !impresora.activa || impresora.tipo === 'ninguna') return { impreso: false };
    try {
      if (impresora.tipo === 'red') await enviarRed(impresora.direccion, codificarEscPos(texto, opciones));
      else if (impresora.tipo === 'windows') {
        if (!this.imprimirWindows) throw new Error('Impresión Windows solo disponible en la app de escritorio');
        await this.imprimirWindows(texto, impresora.direccion, opciones);
      }
      return { impreso: true };
    } catch (e) {
      const mensaje = `No se pudo imprimir en "${impresora.nombre}": ${e.message}`;
      this.alAviso(mensaje);
      return { impreso: false, error: mensaje };
    }
  }
}

module.exports = { Impresion, textoTicket, textoComanda, textoCambio, textoAnulacion, desgloseImpuestos, euros, agruparLineas, itemsTicket };
