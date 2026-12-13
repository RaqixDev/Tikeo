import { useMemo, useState, useRef, useEffect } from 'react';
import { get, post, put, patch, del } from '../api';
import { useApp } from '../App';
import { Modal, useUI } from '../componentes/ui';
import { euros, cantidad, useDatos, duracion, aCentimos, esEncargado, useEvento } from '../util';
import Cobro, { asegurarCaja } from './Cobro';
import { SelectorMesa } from './Sala';

const NOTAS_RAPIDAS = ['Para compartir', 'Sin sal', 'Poco hecho', 'Muy hecho', 'Alergia', 'Para llevar', 'Templado', 'Rápido'];

// Tiempos de la comanda: 0 bebidas, 1 primero, 2 segundo, 3 postre.
export const TIEMPOS = [
  { valor: 0, etiqueta: 'Bebidas', corto: 'Bebidas' },
  { valor: 1, etiqueta: '1º', corto: '1º' },
  { valor: 2, etiqueta: '2º', corto: '2º' },
  { valor: 3, etiqueta: 'Postre', corto: 'Postre' },
];
const etiquetaTiempo = (t) => TIEMPOS.find((x) => x.valor === t)?.etiqueta || `${t}`;

export default function Pedido({ pedidoId }) {
  const { catalogo, config, ir, usuario, recargarCatalogo } = useApp();
  const ui = useUI();
  const [pedido, recargar, errorCarga, setPedido] = useDatos(() => get(`/pedidos/${pedidoId}`), [pedidoId], []);
  const [familiaId, setFamiliaId] = useState(null);
  const [busqueda, setBusqueda] = useState('');
  const [seleccion, setSeleccion] = useState(null); // id de línea
  const [modal, setModal] = useState(null);
  const [multiplicador, setMultiplicador] = useState(1);
  const [modoAgotado, setModoAgotado] = useState(false); // modo 86: tocar un producto lo marca/desmarca agotado
  const [tiempoSel, setTiempoSel] = useState(null); // null = automático: el tiempo por defecto de la familia
  const ocupado = useRef(false);
  const listaRef = useRef();

  // Otro terminal cambia o cierra el pedido -> recargar o volver a la sala.
  // `cerrandoAqui` evita el aviso cuando el cierre lo hace este mismo terminal (cobro, mover, anular).
  const cerrandoAqui = useRef(false);
  useEventoPedido(pedidoId, pedido?.version, recargar, () => {
    if (cerrandoAqui.current) return;
    ui.aviso('Esta cuenta se ha cerrado o movido desde otro terminal');
    ir('sala');
  });

  useEffect(() => {
    if (errorCarga?.estado === 404) { ui.aviso('La cuenta ya no existe'); ir('sala'); }
  }, [errorCarga]);

  const familias = catalogo.familias;
  const familia = familias.find((f) => f.id === familiaId) || familias[0];
  const productos = useMemo(() => {
    if (busqueda.trim()) {
      const q = busqueda.trim().toLowerCase();
      return catalogo.productos.filter((p) => p.nombre.toLowerCase().includes(q) || p.codigo_barras === q);
    }
    return catalogo.productos.filter((p) => p.familia_id === familia?.id);
  }, [catalogo, familia, busqueda]);
  const colorFamilia = (fid) => familias.find((f) => f.id === fid)?.color || '#555';

  if (!pedido) return <div className="cargando">Cargando cuenta…</div>;

  const lineaSel = pedido.lineas.find((l) => l.id === seleccion);
  const pendientes = pedido.lineas.filter((l) => l.estado === 'pendiente');
  const activas = pedido.lineas.filter((l) => l.estado !== 'anulado');
  const pendientesPorTiempo = TIEMPOS.map((t) => pendientes.filter((l) => (l.tiempo ?? 1) === t.valor).length);
  const pendientesIniciales = pendientesPorTiempo[0] + pendientesPorTiempo[1];

  const ejecutar = async (fn, { exito } = {}) => {
    if (ocupado.current) return;
    ocupado.current = true;
    try {
      const r = await fn();
      if (r && r.lineas) setPedido(r);
      if (exito) ui.aviso(exito, 'ok');
      return r;
    } catch (e) {
      ui.error(e);
      if (e.estado === 409) recargar();
    } finally {
      ocupado.current = false;
    }
  };

  const anadir = async (producto, mods = [], notas, precio) => {
    const cant = multiplicador;
    setMultiplicador(1);
    // Tiempo elegido a mano, o el de la familia del producto si está en automático.
    // En automático no se manda `tiempo`: lo hereda el servidor de la familia.
    const tiempoEfectivo = tiempoSel ?? familias.find((f) => f.id === producto.familia_id)?.tiempo_defecto ?? 1;
    // Si ya hay una línea pendiente idéntica en el mismo tiempo, se suma cantidad
    const igual = !mods.length && !notas && !producto.precio_libre &&
      pedido.lineas.find((l) => l.estado === 'pendiente' && l.producto_id === producto.id && l.tiempo === tiempoEfectivo && !l.modificadores.length && !l.notas);
    const r = await ejecutar(() => igual
      ? patch(`/pedidos/${pedido.id}/lineas/${igual.id}`, { cantidad: igual.cantidad + cant })
      : post(`/pedidos/${pedido.id}/lineas`, {
          lineas: [{ producto_id: producto.id, cantidad: cant, modificadores: mods.map((m) => m.id), notas, precio, ...(tiempoSel !== null ? { tiempo: tiempoSel } : {}) }],
        }));
    if (r) {
      setSeleccion(igual ? igual.id : Math.max(...r.lineas.map((l) => l.id)));
      setTimeout(() => listaRef.current?.scrollTo({ top: 1e6, behavior: 'smooth' }), 30);
    }
  };

  const pulsarProducto = async (p) => {
    if (modoAgotado) {
      // Botón rápido 86 (solo encargado): alterna disponible sin salir del pedido.
      const r = await ejecutar(() => put(`/productos/${p.id}`, { disponible: p.disponible ? 0 : 1 }));
      if (r) {
        ui.aviso(p.disponible ? `${p.nombre}: marcado agotado` : `${p.nombre}: disponible de nuevo`, 'ok');
        recargarCatalogo?.().catch(() => {});
      }
      return;
    }
    if (!p.disponible) return ui.aviso(`Producto agotado: ${p.nombre}`, 'error');
    let precio;
    if (p.precio_libre) {
      const v = await ui.pedirNumero({ titulo: p.nombre, mensaje: 'Introduce el precio', decimales: true, sufijo: '€' });
      if (!v) return;
      precio = aCentimos(v);
    }
    if (p.grupos_modificadores?.length) setModal({ tipo: 'modificadores', producto: p, precio });
    else anadir(p, [], null, precio);
  };

  const cambiarCantidad = (l, delta) => {
    if (l.estado !== 'pendiente') {
      // Línea ya enviada: "+" añade otra igual; "−" requiere anular
      if (delta > 0) return ejecutar(() => post(`/pedidos/${pedido.id}/lineas`, {
        lineas: [{ producto_id: l.producto_id, cantidad: 1, modificadores: l.modificadores.map((m) => m.id), notas: l.notas, tiempo: l.tiempo }],
      }));
      return eliminarLinea(l);
    }
    const nueva = l.cantidad + delta;
    if (nueva <= 0) return eliminarLinea(l);
    ejecutar(() => patch(`/pedidos/${pedido.id}/lineas/${l.id}`, { cantidad: nueva }));
  };

  const eliminarLinea = async (l) => {
    let motivo = '';
    if (l.estado === 'enviado') {
      if (!esEncargado(usuario)) return ui.aviso('Ya está en cocina: solo un encargado puede anularlo', 'error');
      motivo = await ui.pedirTexto({ titulo: `Anular ${l.nombre}`, mensaje: 'Ya se envió a cocina. Motivo de la anulación:', sugerencias: ['Error del camarero', 'Cliente cancela', 'Invitación', 'Producto agotado'] });
      if (motivo === undefined) return;
    }
    await ejecutar(() => del(`/pedidos/${pedido.id}/lineas/${l.id}?motivo=${encodeURIComponent(motivo)}`));
    setSeleccion(null);
  };

  const notaLinea = async (l) => {
    const n = await ui.pedirTexto({ titulo: `Nota para ${l.nombre}`, inicial: l.notas || '', sugerencias: NOTAS_RAPIDAS });
    if (n === undefined) return;
    ejecutar(() => patch(`/pedidos/${pedido.id}/lineas/${l.id}`, { notas: n }));
  };

  const precioLinea = async (l) => {
    const v = await ui.pedirNumero({ titulo: `Precio de ${l.nombre}`, inicial: (l.precio_unitario / 100).toFixed(2).replace('.', ','), decimales: true, sufijo: '€' });
    if (v == null) return;
    ejecutar(() => patch(`/pedidos/${pedido.id}/lineas/${l.id}`, { precio: aCentimos(v) }));
  };

  // Sin opciones envía todo lo pendiente. Con { tiempos: [0,1] } solo esos tiempos.
  const enviar = async (opciones = {}, etiqueta = 'Pedido enviado') => {
    const r = await ejecutar(() => post(`/pedidos/${pedido.id}/enviar`, opciones));
    if (!r) return null;
    setPedido(r.pedido);
    const errores = r.comandas.filter((c) => c.error);
    if (errores.length) ui.aviso(`${errores.map((c) => c.error).join(' · ')}. Queda en la cola de impresión y se reintentará solo.`, 'error', 6000);
    else if (!r.enviadas) ui.aviso(r.mensaje || 'No hay nada pendiente de enviar');
    else {
      const impresas = r.comandas.filter((c) => c.impreso).map((c) => c.impresora);
      ui.aviso(impresas.length ? `${etiqueta}: comanda impresa en ${impresas.join(', ')}` : `${etiqueta} (sin impresoras de cocina configuradas)`, 'ok');
    }
    return r;
  };

  const marchar = async (tiempo) => {
    const r = await ejecutar(() => post(`/pedidos/${pedido.id}/marchar`, { tiempo }));
    if (!r) return null;
    setPedido(r.pedido);
    const errores = r.comandas.filter((c) => c.error);
    if (errores.length) ui.aviso(`${errores.map((c) => c.error).join(' · ')}. Queda en la cola de impresión y se reintentará solo.`, 'error', 6000);
    else if (!r.marchadas) ui.aviso(r.mensaje || `No hay nada pendiente de marchar en ${etiquetaTiempo(tiempo)}`);
    else {
      const impresas = r.comandas.filter((c) => c.impreso).map((c) => c.impresora);
      ui.aviso(impresas.length ? `Marchado ${etiquetaTiempo(tiempo)}: comanda impresa en ${impresas.join(', ')}` : `Marchado ${etiquetaTiempo(tiempo)} (sin impresoras de cocina configuradas)`, 'ok');
    }
    return r;
  };

  const volver = async () => {
    cerrandoAqui.current = true;
    if (pendientes.length && config.enviar_cocina_al_salir === '1') await enviar();
    else if (!activas.length && !pedido.pagado) {
      // cuenta vacía: se borra al salir
      try { await post(`/pedidos/${pedido.id}/anular`, { motivo: 'vacía' }); } catch { /* da igual */ }
    }
    ir('sala');
  };

  const cuenta = async () => {
    const r = await ejecutar(() => post(`/pedidos/${pedido.id}/cuenta`));
    if (!r) return;
    setPedido(r.pedido);
    if (r.impreso) ui.aviso('Cuenta impresa', 'ok');
    else if (r.error) ui.aviso(`${r.error}. La cuenta queda en la cola de impresión.`, 'error', 6000);
    else ui.verTicket(r.texto, 'Cuenta (sin impresora configurada)');
  };

  const reimprimirComanda = async () => {
    const r = await ejecutar(() => post(`/pedidos/${pedido.id}/reimprimir-comanda`, {}));
    if (!r) return;
    if (!r.reimpresas) return ui.aviso(r.mensaje || 'Todavía no se ha enviado nada a cocina');
    const errores = r.comandas.filter((c) => c.error);
    if (errores.length)
      ui.aviso(`${errores.map((c) => c.error).join(' · ')}. La reimpresión queda en la cola de impresión.`, 'error', 6000);
    else {
      const impresas = r.comandas.filter((c) => c.impreso).map((c) => c.impresora);
      ui.aviso(impresas.length ? `Comanda reimpresa en ${impresas.join(', ')}` : 'Comanda encolada para reimprimir', 'ok');
    }
  };

  const cobrar = async () => {
    if (!activas.length) return ui.aviso('La cuenta está vacía');
    try {
      if (!(await get('/caja')) && !(await asegurarCaja(ui))) return;
    } catch (e) { return ui.error(e); }
    if (pendientes.length) await enviar();
    cerrandoAqui.current = true;
    setModal({ tipo: 'cobro' });
  };

  const mover = () => setModal({ tipo: 'mover' });

  const elegirMesaDestino = async (mesa, lineas) => {
    const destinoOcupado = !!mesa.pedido_id;
    if (destinoOcupado && !lineas && !(await ui.confirmar(`La mesa ${mesa.nombre} tiene cuenta abierta. ¿Juntar ambas cuentas?`, { si: 'Juntar' }))) return;
    cerrandoAqui.current = true;
    const r = await ejecutar(() => post(`/pedidos/${pedido.id}/mover`, { mesa_id: mesa.id, lineas }));
    setModal(null);
    if (!r || lineas) cerrandoAqui.current = false;
    if (!r) return;
    if (lineas) { ui.aviso(`Productos traspasados a la mesa ${mesa.nombre}`, 'ok'); recargar(); }
    else { ui.aviso(destinoOcupado ? `Cuentas juntadas en la mesa ${mesa.nombre}` : `Cuenta movida a la mesa ${mesa.nombre}`, 'ok'); ir('pedido', { pedidoId: r.id }); }
  };

  const descuento = async () => {
    const v = await ui.pedirNumero({ titulo: 'Descuento', mensaje: 'Porcentaje sobre el total', inicial: pedido.descuento_pct || '', decimales: true, sufijo: '%' });
    if (v === undefined) return;
    ejecutar(() => patch(`/pedidos/${pedido.id}`, { descuento_pct: Number(String(v ?? 0).replace(',', '.')) || 0, version: pedido.version }));
  };

  const comensales = async () => {
    const v = await ui.pedirNumero({ titulo: 'Comensales', inicial: pedido.comensales || '' });
    if (v === undefined) return;
    ejecutar(() => patch(`/pedidos/${pedido.id}`, { comensales: Number(v) || 0 }));
  };

  const anularCuenta = async () => {
    const enviadas = pedido.lineas.some((l) => l.estado === 'enviado');
    let motivo = '';
    if (enviadas) {
      if (!esEncargado(usuario)) return ui.aviso('La cuenta tiene productos enviados: solo un encargado puede anularla', 'error');
      motivo = await ui.pedirTexto({ titulo: 'Anular cuenta', mensaje: 'Motivo de la anulación', sugerencias: ['Cliente se marcha', 'Error', 'Invitación de la casa'] });
      if (motivo === undefined) return;
    } else if (!(await ui.confirmar('¿Anular esta cuenta?', { si: 'Anular', peligro: true }))) return;
    cerrandoAqui.current = true;
    const r = await ejecutar(() => post(`/pedidos/${pedido.id}/anular`, { motivo }));
    if (r) ir('sala');
    else cerrandoAqui.current = false;
  };

  const varios = async () => {
    const nombre = await ui.pedirTexto({ titulo: 'Producto varios', mensaje: 'Descripción', inicial: 'Varios' });
    if (!nombre) return;
    const v = await ui.pedirNumero({ titulo: nombre, mensaje: 'Precio (IVA incluido)', decimales: true, sufijo: '€' });
    if (!v) return;
    ejecutar(() => post(`/pedidos/${pedido.id}/lineas`, { lineas: [{ nombre, precio: aCentimos(v), cantidad: multiplicador, impuesto_pct: 10, tiempo: tiempoSel ?? 1 }] }));
    setMultiplicador(1);
  };

  const titulo = pedido.mesa_nombre ? `Mesa ${pedido.mesa_nombre}` : pedido.nombre || 'Venta directa';

  return (
    <div className="pedido">
      <section className="ticket">
        <div className="ticket-cab">
          <button className="btn btn-volver" onClick={volver}>‹ Sala</button>
          <div className="ticket-titulo">
            <b>{titulo}</b>
            <small>{pedido.usuario_nombre} · {duracion(pedido.abierto_en)}</small>
          </div>
          <button className="btn btn-peq" onClick={comensales}>👤 {pedido.comensales || '–'}</button>
        </div>

        <div className="ticket-lineas" ref={listaRef}>
          {pedido.lineas.length === 0 && <div className="vacio">Toca un producto para añadirlo</div>}
          {TIEMPOS.map((t) => {
            const delTiempo = pedido.lineas.filter((l) => (l.tiempo ?? 1) === t.valor);
            if (!delTiempo.length) return null;
            const pend = delTiempo.filter((l) => l.estado === 'pendiente').length;
            return (
              <div key={t.valor} className="grupo-tiempo">
                <div className="grupo-tiempo-cab">
                  <span>{t.etiqueta}</span>
                  {pend > 0 && <span className="grupo-tiempo-pend">{pend} sin enviar</span>}
                </div>
                {delTiempo.map((l) => (
            <div key={l.id} className={`linea linea-${l.estado} ${seleccion === l.id ? 'sel' : ''}`} onClick={() => setSeleccion(seleccion === l.id ? null : l.id)}>
              <span className="linea-cant">{cantidad(l.cantidad)}</span>
              <span className="linea-nombre">
                {l.nombre}
                {l.modificadores.map((m) => <small key={m.id}>+ {m.nombre}{m.precio ? ` (${euros(m.precio)})` : ''}</small>)}
                {l.notas && <small className="linea-nota">✎ {l.notas}</small>}
                {l.estado === 'anulado' && <small>Anulado{l.anulado_motivo ? `: ${l.anulado_motivo}` : ''}</small>}
              </span>
              <span className="linea-importe">{euros(Math.round(l.precio_unitario * l.cantidad))}</span>
              <span className="linea-estado" title={l.estado}>{l.estado === 'enviado' ? '✓' : l.estado === 'pendiente' ? '•' : ''}</span>
            </div>
                ))}
              </div>
            );
          })}
        </div>

        {lineaSel && lineaSel.estado !== 'anulado' && (
          <div className="linea-acciones">
            <button className="btn" onClick={() => cambiarCantidad(lineaSel, -1)}>−</button>
            <button className="btn" onClick={() => cambiarCantidad(lineaSel, 1)}>＋</button>
            <button className="btn" onClick={() => notaLinea(lineaSel)}>✎ Nota</button>
            {esEncargado(usuario) && lineaSel.estado === 'pendiente' && <button className="btn" onClick={() => precioLinea(lineaSel)}>€ Precio</button>}
            <button className="btn btn-peligro" onClick={() => eliminarLinea(lineaSel)}>{lineaSel.estado === 'pendiente' ? '🗑 Quitar' : 'Anular'}</button>
            {lineaSel.estado === 'pendiente' && (
              <div className="linea-tiempos">
                <span>Tiempo:</span>
                {TIEMPOS.map((t) => (
                  <button key={t.valor} className={`btn btn-tiempo ${(lineaSel.tiempo ?? 1) === t.valor ? 'activo' : ''}`}
                    onClick={() => ejecutar(() => patch(`/pedidos/${pedido.id}/lineas/${lineaSel.id}`, { tiempo: t.valor }))}>
                    {t.corto}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="ticket-totales">
          {pedido.descuento > 0 && <>
            <div><span>Subtotal</span><span>{euros(pedido.subtotal)}</span></div>
            <div className="descuento"><span>Descuento {pedido.descuento_pct}%</span><span>−{euros(pedido.descuento)}</span></div>
          </>}
          {pedido.pagado > 0 && <div><span>Pagado a cuenta</span><span>{euros(pedido.pagado)}</span></div>}
          <div className="total"><span>{pedido.pagado > 0 ? 'Pendiente' : 'Total'}</span><span>{euros(pedido.pendiente)}</span></div>
        </div>

        {(pendientesIniciales > 0 || pendientesPorTiempo[2] > 0 || pendientesPorTiempo[3] > 0) && (
          <div className="ticket-marchas">
            {pendientesIniciales > 0 && (
              <button className="btn btn-marcha" onClick={() => enviar({ tiempos: [0, 1] }, 'Bebidas y 1º enviados')}>
                🍳 Enviar bebidas y 1º ({pendientesIniciales})
              </button>
            )}
            {pendientesPorTiempo[2] > 0 && (
              <button className="btn btn-marcha" onClick={() => marchar(2)}>🔥 Marchar 2º ({pendientesPorTiempo[2]})</button>
            )}
            {pendientesPorTiempo[3] > 0 && (
              <button className="btn btn-marcha" onClick={() => marchar(3)}>🍰 Marchar postre ({pendientesPorTiempo[3]})</button>
            )}
          </div>
        )}
        <div className="ticket-acciones">
          <button className="btn btn-accion" disabled={!pendientes.length} onClick={() => enviar()}>
            🍳 Enviar todo{pendientes.length ? ` (${pendientes.length})` : ''}
          </button>
          <button className="btn btn-accion" onClick={cuenta}>🧾 Cuenta</button>
          <button className="btn btn-accion" onClick={() => setModal({ tipo: 'mas' })}>⋯ Más</button>
          <button className="btn btn-cobrar" onClick={cobrar}>Cobrar<b>{euros(pedido.pendiente)}</b></button>
        </div>
      </section>

      <section className="carta">
        <div className="carta-cab">
          <input className="campo buscador" placeholder="🔍 Buscar producto o código de barras" value={busqueda}
            onChange={(e) => setBusqueda(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && productos.length === 1) { pulsarProducto(productos[0]); setBusqueda(''); } }} />
          {busqueda && <button className="btn" onClick={() => setBusqueda('')}>✕</button>}
          {esEncargado(usuario) && (
            <button className={`btn btn-86 ${modoAgotado ? 'activo' : ''}`} title="Marcar productos agotados (86)"
              onClick={() => setModoAgotado(!modoAgotado)}>86{modoAgotado ? ' ✓' : ''}</button>
          )}
          <div className="multiplicador">
            {[1, 2, 3, 4, 5].map((n) => (
              <button key={n} className={`btn btn-mult ${multiplicador === n ? 'activo' : ''}`} onClick={() => setMultiplicador(n)}>×{n}</button>
            ))}
          </div>
        </div>
        <div className="familias">
          {familias.map((f) => (
            <button key={f.id} className={`familia ${f.id === familia?.id && !busqueda ? 'activa' : ''}`}
              style={{ '--color': f.color }} onClick={() => { setFamiliaId(f.id); setBusqueda(''); }}>
              {f.nombre}
            </button>
          ))}
        </div>
        <div className="selector-tiempos" aria-label="Tiempo en el que se añade el producto">
          <span className="selector-tiempos-titulo">Tiempo:</span>
          <button className={`btn btn-tiempo ${tiempoSel === null ? 'activo' : ''}`} disabled={modoAgotado}
            title="Cada producto entra en el tiempo por defecto de su familia"
            onClick={() => setTiempoSel(null)}>
            Auto{familia ? ` (${etiquetaTiempo(familia.tiempo_defecto ?? 1)})` : ''}
          </button>
          {TIEMPOS.map((t) => (
            <button key={t.valor} className={`btn btn-tiempo ${tiempoSel === t.valor ? 'activo' : ''}`} disabled={modoAgotado}
              onClick={() => setTiempoSel(t.valor)}>{t.etiqueta}</button>
          ))}
        </div>
        {modoAgotado && <div className="aviso-agotado">Modo 86: toca un producto para marcarlo agotado o volver a ponerlo disponible. Pulsa 86 otra vez para salir.</div>}
        <div className="productos">
          {productos.map((p) => (
            <button key={p.id} disabled={!p.disponible && !modoAgotado}
              className={`producto ${p.disponible ? '' : 'producto-agotado'}`}
              style={{ '--color': p.color || colorFamilia(p.familia_id) }} onClick={() => pulsarProducto(p)}>
              <span className="producto-nombre">{p.nombre_corto || p.nombre}</span>
              {p.disponible
                ? <span className="producto-precio">{p.precio_libre ? 'Precio libre' : euros(p.precio)}</span>
                : <span className="producto-etiqueta-agotado">Agotado</span>}
              {p.grupos_modificadores?.length > 0 && <span className="producto-mods">⋯</span>}
            </button>
          ))}
          {productos.length === 0 && <div className="vacio">No hay productos{busqueda ? ' que coincidan' : ' en esta familia'}</div>}
        </div>
      </section>

      {modal?.tipo === 'modificadores' && (
        <ModalModificadores producto={modal.producto} onCerrar={() => setModal(null)}
          onAceptar={(mods, notas) => { setModal(null); anadir(modal.producto, mods, notas, modal.precio); }} />
      )}
      {modal?.tipo === 'cobro' && (
        <Cobro pedido={pedido} lineas={modal.lineas} totalParcial={modal.total}
          onCobrado={(r, parcial) => { if (parcial || modal.lineas) recargar(); }}
          onCerrar={async (terminado) => {
            setModal(null);
            // Si se cobró solo una parte, la cuenta original sigue abierta
            try {
              const p = await get(`/pedidos/${pedido.id}`);
              if (p.estado === 'abierto' && (!terminado || p.lineas.some((l) => l.estado !== 'anulado'))) {
                cerrandoAqui.current = false;
                return setPedido(p);
              }
            } catch { /* ya no existe */ }
            ir('sala');
          }} />
      )}
      {modal?.tipo === 'mover' && (
        <Modal titulo={modal.lineas ? 'Traspasar productos a la mesa…' : 'Mover / juntar con la mesa…'} onCerrar={() => setModal(null)} ancho={900}>
          <SelectorMesa excluirId={pedido.mesa_id} onElegir={(m) => elegirMesaDestino(m, modal.lineas)} />
        </Modal>
      )}
      {modal?.tipo === 'seleccionar' && (
        <ModalSeleccionLineas pedido={pedido} titulo={modal.titulo} boton={modal.boton} soloEnteras={modal.soloEnteras}
          onCerrar={() => setModal(null)} onAceptar={modal.onAceptar} />
      )}
      {modal?.tipo === 'mas' && (
        <Modal titulo="Más acciones" onCerrar={() => setModal(null)} ancho={560}>
          <div className="rejilla-acciones">
            <button className="btn btn-grande" onClick={() => setModal({
              tipo: 'seleccionar', titulo: 'Dividir cuenta: elige qué se cobra ahora', boton: 'Cobrar selección',
              onAceptar: (lineas, total) => setModal({ tipo: 'cobro', lineas, total }),
            })}>✂ Dividir cuenta</button>
            <button className="btn btn-grande" onClick={mover}>⇄ Mover / juntar mesa</button>
            <button className="btn btn-grande" disabled={!pedido.lineas.some((l) => l.estado === 'enviado')}
              onClick={() => { setModal(null); reimprimirComanda(); }}>🖨 Reimprimir comanda</button>
            <button className="btn btn-grande" onClick={() => setModal({
              tipo: 'seleccionar', titulo: 'Traspasar productos: elige cuáles', boton: 'Elegir mesa destino', soloEnteras: true,
              onAceptar: (lineas) => setModal({ tipo: 'mover', lineas: lineas.map((l) => l.id) }),
            })}>↪ Traspasar productos</button>
            <button className="btn btn-grande" onClick={() => { setModal(null); descuento(); }}>% Descuento</button>
            <button className="btn btn-grande" onClick={() => { setModal(null); varios(); }}>＋ Producto varios</button>
            <button className="btn btn-grande" onClick={async () => {
              setModal(null);
              const n = await ui.pedirTexto({ titulo: 'Notas de la cuenta', inicial: pedido.notas || '', multilinea: true });
              if (n !== undefined) ejecutar(() => patch(`/pedidos/${pedido.id}`, { notas: n }));
            }}>✎ Notas de la cuenta</button>
            {!pedido.mesa_id && <button className="btn btn-grande" onClick={async () => {
              setModal(null);
              const n = await ui.pedirTexto({ titulo: 'Nombre de la venta', inicial: pedido.nombre || '' });
              if (n !== undefined) ejecutar(() => patch(`/pedidos/${pedido.id}`, { nombre: n }));
            }}>Aa Renombrar</button>}
            <button className="btn btn-grande btn-peligro" onClick={() => { setModal(null); anularCuenta(); }}>⊘ Anular cuenta</button>
          </div>
        </Modal>
      )}
    </div>
  );
}

// Recarga cuando otro terminal modifica esta cuenta (ignora los cambios propios ya aplicados).
function useEventoPedido(pedidoId, versionActual, recargar, alCerrar) {
  const ref = useRef(versionActual);
  ref.current = versionActual;
  useEvento(['pedido'], (msg) => {
    if (msg.datos.id !== pedidoId) return;
    if (msg.datos.estado !== 'abierto') return alCerrar(msg.datos.estado);
    if (msg.datos.version !== ref.current) recargar();
  });
}

function ModalModificadores({ producto, onAceptar, onCerrar }) {
  const { catalogo } = useApp();
  const grupos = catalogo.grupos_modificadores.filter((g) => producto.grupos_modificadores.includes(g.id));
  const [elegidos, setElegidos] = useState([]);
  const [notas, setNotas] = useState('');
  const ui = useUI();

  const alternar = (g, m) => {
    setElegidos((sel) => {
      if (sel.some((x) => x.id === m.id)) return sel.filter((x) => x.id !== m.id);
      const sinGrupo = g.multiple ? sel : sel.filter((x) => x.grupo_id !== g.id);
      return [...sinGrupo, m];
    });
  };

  const aceptar = () => {
    const falta = grupos.find((g) => g.obligatorio && !elegidos.some((m) => m.grupo_id === g.id));
    if (falta) return ui.aviso(`Elige una opción de "${falta.nombre}"`, 'error');
    onAceptar(elegidos, notas || null);
  };

  const extra = elegidos.reduce((s, m) => s + m.precio, 0);

  return (
    <Modal titulo={producto.nombre} onCerrar={onCerrar} ancho={720}
      pie={<>
        <span className="pie-total">{euros(producto.precio + extra)}</span>
        <button className="btn" onClick={onCerrar}>Cancelar</button>
        <button className="btn btn-primario" onClick={aceptar}>Añadir</button>
      </>}>
      {grupos.map((g) => (
        <div key={g.id} className="grupo-mods">
          <h3>{g.nombre} {g.obligatorio ? <span className="etiqueta">obligatorio</span> : null} {!g.multiple && <span className="etiqueta suave">elige uno</span>}</h3>
          <div className="mods">
            {catalogo.modificadores.filter((m) => m.grupo_id === g.id).map((m) => (
              <button key={m.id} className={`mod ${elegidos.some((x) => x.id === m.id) ? 'activo' : ''}`} onClick={() => alternar(g, m)}>
                {m.nombre}{m.precio ? <small>+{euros(m.precio)}</small> : null}
              </button>
            ))}
          </div>
        </div>
      ))}
      <div className="grupo-mods">
        <h3>Nota para cocina</h3>
        <input className="campo" value={notas} onChange={(e) => setNotas(e.target.value)} placeholder="Opcional" />
        <div className="chips">{NOTAS_RAPIDAS.map((n) => <button key={n} className="chip" onClick={() => setNotas(notas ? `${notas}, ${n}` : n)}>{n}</button>)}</div>
      </div>
    </Modal>
  );
}

// Selección de líneas y cantidades (dividir cuenta / traspasar)
function ModalSeleccionLineas({ pedido, titulo, boton, soloEnteras, onAceptar, onCerrar }) {
  const lineas = pedido.lineas.filter((l) => l.estado !== 'anulado');
  const [cant, setCant] = useState({});
  const ajustar = (l, d) => setCant((c) => ({ ...c, [l.id]: Math.max(0, Math.min(l.cantidad, (c[l.id] || 0) + d)) }));
  const elegidas = lineas.filter((l) => cant[l.id] > 0);
  const total = elegidas.reduce((s, l) => s + Math.round(l.precio_unitario * cant[l.id] * (1 - pedido.descuento_pct / 100)), 0);
  return (
    <Modal titulo={titulo} onCerrar={onCerrar} ancho={640}
      pie={<>
        <span className="pie-total">{soloEnteras ? `${elegidas.length} productos` : euros(total)}</span>
        <button className="btn" onClick={() => setCant(Object.fromEntries(lineas.map((l) => [l.id, l.cantidad])))}>Todo</button>
        <button className="btn btn-primario" disabled={!elegidas.length}
          onClick={() => onAceptar(elegidas.map((l) => ({ id: l.id, cantidad: cant[l.id] })), total)}>{boton}</button>
      </>}>
      <div className="lista-seleccion">
        {lineas.map((l) => (
          <div key={l.id} className={`fila-sel ${cant[l.id] ? 'activa' : ''}`}>
            <span className="fila-sel-nombre">{l.nombre}<small>{cantidad(l.cantidad)} × {euros(l.precio_unitario)}</small></span>
            {soloEnteras ? (
              <button className={`btn ${cant[l.id] ? 'btn-primario' : ''}`} onClick={() => setCant((c) => ({ ...c, [l.id]: c[l.id] ? 0 : l.cantidad }))}>
                {cant[l.id] ? '✓ Elegido' : 'Elegir'}
              </button>
            ) : (
              <span className="paso">
                <button className="btn" onClick={() => ajustar(l, -1)}>−</button>
                <b>{cantidad(cant[l.id] || 0)}</b>
                <button className="btn" onClick={() => ajustar(l, 1)}>＋</button>
              </span>
            )}
          </div>
        ))}
      </div>
    </Modal>
  );
}
