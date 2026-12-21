import { useEffect, useRef, useState } from 'react';
import { get, post, patch } from '../api';
import { useApp } from '../App';
import { Modal, useUI } from '../componentes/ui';
import { euros, cantidad, useDatos, useReloj, minutosDesde, duracion, aCentimos, precioEnZona } from '../util';
import Cobro, { asegurarCaja } from './Cobro';
import { SelectorMesa } from './Sala';
import { ModalSeleccionLineas, ModalModificadores } from './Pedido';

// Barra: una cuenta por cliente o grupo, sin teclear al abrirla. A la
// izquierda las tarjetas por antigüedad (color del número, total,
// consumiciones y minutos: ámbar desde ~35, rojo desde ~50); a la derecha
// la cuenta seleccionada con favoritos dinámicos de un toque, la carta por
// familias, cobro exacto/tarjeta, pasar a mesa y partir al cobrar. Todo
// lo demás (menús, descuentos, anular enviado…) vive en la cuenta
// completa, a un toque, para que esta pantalla quede despejada.
const tiempoCorto = (fecha) => {
  const m = minutosDesde(fecha);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
};
const claseTiempo = (fecha) => {
  const m = minutosDesde(fecha);
  // Ojo: 'aviso' a secas es la clase global de los toasts.
  return m >= 50 ? 'tiempo-tarde' : m >= 35 ? 'tiempo-aviso' : '';
};

// Consumos agrupados para pintar «3× Caña»: iguales en producto, precio,
// estado, modificadores y nota se suman; pendiente y enviado no se mezclan.
function agruparConsumos(lineas) {
  const grupos = new Map();
  for (const l of lineas.filter((x) => x.estado !== 'anulado')) {
    const clave = l.menu_es_base
      ? `base-${l.id}`
      : [l.producto_id || l.nombre, l.nombre, l.precio_unitario, l.estado,
         l.estado === 'enviado' ? l.estado_cocina : '',
         JSON.stringify(l.modificadores || []), l.notas || '', l.menu_instancia || ''].join('|');
    const g = grupos.get(clave) || { clave, lineas: [], cantidad: 0, importe: 0 };
    g.lineas.push(l);
    g.cantidad += l.cantidad;
    g.importe += Math.round(l.precio_unitario * l.cantidad);
    grupos.set(clave, g);
  }
  return [...grupos.values()];
}

export default function Barra() {
  const { catalogo, config, ir } = useApp();
  const ui = useUI();
  useReloj(30000);
  const [datos, recargarBarra] = useDatos(() => get('/barra'), [], ['barra', 'sala', 'pedido']);
  const [favoritos, recargarFavoritos] = useDatos(
    () => get('/barra/favoritos?limite=9'), [], ['barra', 'pedido', 'catalogo']);
  const [seleccionId, setSeleccionId] = useState(null);
  const [detalle, recargarDetalle, , setDetalle] = useDatos(
    () => (seleccionId ? get(`/pedidos/${seleccionId}`) : Promise.resolve(null)),
    [seleccionId], ['barra', 'pedido']);
  const [modo, setModo] = useState('favoritos'); // 'favoritos' | 'carta'
  const [familiaId, setFamiliaId] = useState(null);
  const [modal, setModal] = useState(null);
  const ocupado = useRef(false);

  const grupos = datos?.grupos || [];
  const seleccionado = grupos.find((g) => g.pedido_id === seleccionId) || null;
  const cuenta = detalle && detalle.id === seleccionId ? detalle : null;

  // Al entrar se selecciona la cuenta más antigua; si el seleccionado se
  // cobra o se mueve desde otro terminal, se pasa al siguiente.
  useEffect(() => {
    if (!datos) return;
    if (!grupos.some((g) => g.pedido_id === seleccionId))
      setSeleccionId(grupos[0]?.pedido_id ?? null);
  }, [datos]);

  const zonaBarra = (catalogo.zonas || []).find((z) => z.nombre.trim().toLowerCase() === 'barra') || null;
  const familia = catalogo.familias.find((f) => f.id === familiaId) || catalogo.familias[0];
  const productosCarta = catalogo.productos.filter((p) => p.familia_id === familia?.id);

  const ejecutar = async (fn) => {
    if (ocupado.current) return null;
    ocupado.current = true;
    try {
      return await fn();
    } catch (e) {
      ui.error(e);
      if (e.estado === 409) { recargarBarra(); recargarDetalle(); }
      return null;
    } finally {
      ocupado.current = false;
    }
  };

  const nuevoGrupo = async () => {
    const r = await ejecutar(() => post('/barra/grupos', {}));
    if (!r) return;
    await recargarBarra();
    setSeleccionId(r.id);
    setDetalle(r);
    setModo('favoritos');
  };

  // Un toque y dentro: si ya hay una línea pendiente igual de una bebida,
  // se suma una unidad a esa línea en vez de crear otra. Lo de cocina no
  // se fusiona nunca: cada toque es una línea que sale sola a cocina.
  const anadir = async (producto, mods = [], notas, precio) => {
    if (!cuenta) return;
    const precioFinal = precio ?? precioEnZona(producto, zonaBarra);
    const igual = !producto.a_cocina && !mods.length && !notas && !producto.precio_libre &&
      cuenta.lineas.find((l) => l.estado === 'pendiente' && !l.menu_instancia &&
        l.producto_id === producto.id && !l.modificadores.length && !l.notas &&
        !l.precio_manual && l.precio_unitario === precioFinal);
    const r = await ejecutar(() => igual
      ? patch(`/pedidos/${cuenta.id}/lineas/${igual.id}`, { cantidad: igual.cantidad + 1 })
      : post(`/barra/grupos/${cuenta.id}/lineas`, {
          lineas: [{ producto_id: producto.id, cantidad: 1, modificadores: mods.map((m) => m.id), notas, precio }],
        }));
    if (r) {
      setDetalle(r); recargarBarra(); recargarFavoritos();
      if (r.auto_envio_cocina?.enviadas)
        ui.aviso(`${producto.nombre_corto || producto.nombre} → cocina`, 'ok', 1800);
    }
  };

  const pulsarFavorito = (f) => {
    const producto = catalogo.productos.find((p) => p.id === f.producto_id);
    if (!producto) return ui.aviso('Ese producto ya no está en carta', 'error');
    if (!producto.disponible) return ui.aviso(`Producto agotado: ${producto.nombre}`, 'error');
    anadir(producto);
  };

  const pulsarCarta = async (p) => {
    if (!p.disponible) return ui.aviso(`Producto agotado: ${p.nombre}`, 'error');
    let precio;
    if (p.precio_libre) {
      const v = await ui.pedirNumero({ titulo: p.nombre, mensaje: 'Introduce el precio', decimales: true, sufijo: '€' });
      if (!v) return;
      precio = aCentimos(v);
    }
    if (p.grupos_modificadores?.length)
      setModal({ tipo: 'modificadores', producto: p, precio });
    else anadir(p, [], null, precio);
  };

  // Corregir una consumición: quitar una unidad. Pendiente se borra; si ya
  // salió sola a cocina y aún no está lista, se anula esa unidad y cocina
  // recibe el aviso (KDS + comanda de anulación). Listo/servido ya no se
  // toca desde aquí: encargado en la cuenta completa.
  const quitarUna = async (grupo) => {
    const linea = grupo.lineas.find((l) => !l.menu_instancia && (l.estado === 'pendiente' ||
      (l.estado === 'enviado' && l.estacion_cocina &&
        ['pendiente', 'en_preparacion'].includes(l.estado_cocina))));
    if (!linea || !cuenta) return;
    if (linea.estado === 'enviado' && !(await ui.confirmar(
      `«${linea.nombre}» ya salió a cocina. ¿Anular una unidad? Cocina recibirá la anulación.`,
      { titulo: 'Corregir consumición', si: 'Anular una', peligro: true }))) return;
    const r = await ejecutar(() => post(`/barra/grupos/${cuenta.id}/quitar`, { linea_id: linea.id }));
    if (r) {
      setDetalle(r); recargarBarra(); recargarFavoritos();
      if (r.correccion?.anulada) ui.aviso(`${linea.nombre}: anulación enviada a cocina`, 'ok', 2200);
    }
  };

  const apodo = async () => {
    if (!seleccionado) return;
    const n = await ui.pedirTexto({
      titulo: `Apodo de Barra ${seleccionado.numero}`,
      mensaje: 'Opcional, para reconocer la cuenta (p. ej. «Los de la gorra»). Vacío lo quita.',
      inicial: seleccionado.apodo || '',
    });
    if (n === undefined) return;
    const r = await ejecutar(() => patch(`/pedidos/${seleccionado.pedido_id}`, { apodo: n }));
    if (r) { setDetalle(r); recargarBarra(); }
  };

  const cobrarUnToque = async (tipo) => {
    if (!cuenta || cuenta.pendiente <= 0) return;
    const metodo = catalogo.metodos_pago.find((m) => m.tipo === tipo);
    if (!metodo) return ui.aviso(`No hay forma de pago de tipo ${tipo} configurada`, 'error');
    const cuerpo = {
      version: cuenta.version,
      imprimir: config.imprimir_ticket_al_cobrar === '1',
      pagos: [{
        metodo_pago_id: metodo.id,
        importe: cuenta.pendiente,
        ...(tipo === 'efectivo' ? { entregado: cuenta.pendiente } : {}),
      }],
    };
    const r = await ejecutar(async () => {
      try {
        return await post(`/pedidos/${cuenta.id}/cobrar`, cuerpo);
      } catch (e) {
        if (e.codigo !== 'turno_cerrado') throw e;
        if (!(await asegurarCaja(ui))) return null;
        return post(`/pedidos/${cuenta.id}/cobrar`, cuerpo);
      }
    });
    if (!r) return;
    if (r.cerrado) {
      ui.aviso(`Barra ${seleccionado.numero} cobrada · ${euros(r.pedido.total)} · Ticket ${r.pedido.serie}-${r.pedido.numero}`, 'ok');
      setSeleccionId(null);
      setDetalle(null);
    } else {
      ui.aviso(`Cobrados ${euros(cuenta.pendiente)}; quedan ${euros(r.pedido.pendiente)}`, 'ok');
      setDetalle(r.pedido);
    }
    recargarBarra();
    recargarFavoritos();
  };

  const eliminarVacio = async () => {
    if (!seleccionado) return;
    const r = await ejecutar(() => post(`/pedidos/${seleccionado.pedido_id}/anular`, { motivo: 'cuenta vacía' }));
    if (r) { setSeleccionId(null); setDetalle(null); recargarBarra(); }
  };

  // Pasar a una mesa con la misma previsualización de precios por zona
  // que en la cuenta completa: lo sin enviar se recalcula y se enseña el
  // total nuevo antes de confirmar; si la mesa está ocupada, se juntan.
  const elegirMesaDestino = async (mesa) => {
    if (!cuenta) return;
    let previa;
    try {
      previa = await post(`/pedidos/${cuenta.id}/mover/previsualizar`, { mesa_id: mesa.id });
    } catch (e) { return ui.error(e); }
    if (previa.cambios.length) {
      const detalleCambios = previa.cambios.map((c) => `${c.nombre}: ${euros(c.antes)} → ${euros(c.despues)}`).join(' · ');
      const ok = await ui.confirmar(
        `Al pasar a ${previa.zona_destino}, lo sin enviar se recalcula (${detalleCambios}). ` +
        `Total: ${euros(previa.total_antes)} → ${euros(previa.total_despues)}. Lo ya enviado a cocina y el precio libre no cambian. ¿Seguir?`,
        { titulo: `Pasar Barra ${seleccionado.numero} a la mesa ${mesa.nombre}`, si: previa.destino_ocupado ? 'Juntar' : 'Pasar a mesa' });
      if (!ok) return;
    } else if (previa.destino_ocupado &&
      !(await ui.confirmar(`La mesa ${mesa.nombre} tiene cuenta abierta. ¿Juntar Barra ${seleccionado.numero} con esa mesa?`, { si: 'Juntar' }))) return;
    const r = await ejecutar(() => post(`/pedidos/${cuenta.id}/mover`, { mesa_id: mesa.id }));
    if (!r) return;
    setModal(null);
    ui.aviso(previa.destino_ocupado
      ? `Barra ${seleccionado.numero} juntada con la mesa ${mesa.nombre}`
      : `Barra ${seleccionado.numero} pasada a la mesa ${mesa.nombre}`, 'ok');
    setSeleccionId(null);
    setDetalle(null);
    recargarBarra();
  };

  const consumos = cuenta ? agruparConsumos(cuenta.lineas) : [];
  const vacio = cuenta && !cuenta.lineas.some((l) => l.estado !== 'anulado');
  const huecos = grupos.length ? (4 - (grupos.length % 4)) % 4 : 0;

  if (!datos) return <div className="cargando">Cargando barra…</div>;

  return (
    <div className="barra-pantalla">
      <section className="barra-izq">
        <div className="barra-cab">
          <h1>Barra</h1>
          <span className="barra-cab-info">
            {grupos.length} {grupos.length === 1 ? 'cuenta abierta' : 'cuentas abiertas'} · ordenadas por antigüedad
          </span>
          <button className="btn barra-nuevo" onClick={nuevoGrupo}>＋ Nueva cuenta</button>
        </div>
        {grupos.length === 0 ? (
          <div className="barra-vacia">
            <p>No hay cuentas en la barra.</p>
            <button className="btn barra-nuevo btn-xl" onClick={nuevoGrupo}>＋ Nueva cuenta</button>
            <p className="texto-suave">Se abre sin teclear: Barra {datos.siguiente_numero}, con su color.</p>
          </div>
        ) : (
          <div className="barra-rejilla">
            {grupos.map((g) => (
              <button key={g.pedido_id}
                className={`barra-grupo ${g.pedido_id === seleccionId ? 'sel' : ''}`}
                style={{ '--color-grupo': g.color }}
                onClick={() => { setSeleccionId(g.pedido_id); setModo('favoritos'); }}>
                <span className="barra-grupo-nombre">
                  Barra {g.numero}{g.apodo ? ` · ${g.apodo}` : ''}
                </span>
                <span className="barra-grupo-total">{euros(g.total)}</span>
                {g.pagado > 0 && <span className="barra-grupo-acuenta">quedan {euros(g.pendiente)}</span>}
                <span className="barra-grupo-pie">
                  <span>{cantidad(g.consumiciones)} {g.consumiciones === 1 ? 'consumición' : 'consumiciones'}</span>
                  <span className={`barra-grupo-tiempo ${claseTiempo(g.abierto_en)}`}>{tiempoCorto(g.abierto_en)}</span>
                </span>
              </button>
            ))}
            {Array.from({ length: huecos }, (_, i) => (
              <div key={`libre-${i}`} className="barra-grupo barra-grupo-libre" aria-hidden="true">
                <span className="barra-grupo-nombre">Libre</span>
                <span className="barra-grupo-total">—</span>
              </div>
            ))}
          </div>
        )}
      </section>

      <aside className="barra-cuenta-panel">
        {!seleccionado ? (
          <div className="barra-sin-seleccion texto-suave">
            {grupos.length ? 'Toca una cuenta para verla.' : 'Abre una cuenta para empezar a apuntar consumiciones.'}
          </div>
        ) : (<>
          <div className="barra-cuenta-cab">
            <div className="barra-cuenta-izq">
              <span className="barra-cuenta-titulo" style={{ '--color-grupo': seleccionado.color }}>
                Barra {seleccionado.numero}
                {seleccionado.apodo && <span className="barra-cuenta-apodo">{seleccionado.apodo}</span>}
              </span>
              <span className="barra-cuenta-hace">abierta hace {duracion(seleccionado.abierto_en)}</span>
            </div>
            <div className="barra-cuenta-botones">
              <button className="btn btn-peq" onClick={apodo} title="Poner o quitar el apodo de la cuenta">✎ Apodo</button>
              <button className="btn btn-peq" title="Abrir la cuenta completa (menús, notas, descuento, anular…)"
                onClick={() => ir('pedido', { pedidoId: seleccionado.pedido_id, volverA: 'barra' })}>
                Cuenta ⤢
              </button>
            </div>
          </div>

          <div className="barra-consumos">
            {!cuenta && <div className="texto-suave barra-consumos-vacio">Cargando cuenta…</div>}
            {cuenta && consumos.length === 0 && (
              <div className="texto-suave barra-consumos-vacio">Sin consumiciones todavía. Toca un favorito.</div>
            )}
            {consumos.map((g) => {
              const l = g.lineas[0];
              const puedeQuitar = !l.menu_instancia && (l.estado === 'pendiente' ||
                (l.estado === 'enviado' && l.estacion_cocina &&
                  ['pendiente', 'en_preparacion'].includes(l.estado_cocina)));
              return (
                <div key={g.clave} className="barra-consumo">
                  <span className="barra-consumo-cant">{cantidad(g.cantidad)}×</span>
                  <span className="barra-consumo-nombre">
                    {l.menu_es_base ? `${l.nombre} (menú)` : l.nombre}
                    {l.modificadores?.map((m) => <small key={m.id}>+ {m.nombre}</small>)}
                    {l.menu_instancia && !l.menu_es_base && <small>{l.menu_nombre}</small>}
                    {l.notas && <small className="linea-nota">✎ {l.notas}</small>}
                    {l.estado === 'enviado' && <small>
                      {l.estacion_cocina
                        ? `en cocina ✓${l.estado_cocina === 'listo' ? ' · listo' : l.estado_cocina === 'servido' ? ' · servido' : ''}`
                        : 'enviado ✓'}
                    </small>}
                  </span>
                  <span className="barra-consumo-importe">{euros(g.importe)}</span>
                  {puedeQuitar
                    ? <button className="barra-consumo-quitar" title={`Quitar una consumición de ${l.nombre}`}
                        onClick={() => quitarUna(g)}>−</button>
                    : <span className="barra-consumo-quitar-hueco" />}
                </div>
              );
            })}
          </div>

          <div className="barra-total">
            <span>{cuenta?.pagado > 0 ? 'PENDIENTE' : 'TOTAL'}</span>
            <b>{euros(cuenta?.pendiente ?? seleccionado.pendiente)}</b>
          </div>
          {cuenta?.pagado > 0 && (
            <div className="barra-total-acuenta texto-suave">
              Total {euros(cuenta.total)} · a cuenta {euros(cuenta.pagado)}
            </div>
          )}

          <div className="barra-modo">
            <span className="barra-modo-titulo">
              {modo === 'favoritos' ? 'FAVORITOS — UN TOQUE Y DENTRO' : 'CARTA POR FAMILIAS'}
            </span>
            <button className="btn btn-peq" onClick={() => setModo(modo === 'favoritos' ? 'carta' : 'favoritos')}>
              {modo === 'favoritos' ? 'Carta ›' : '‹ Favoritos'}
            </button>
          </div>

          {modo === 'favoritos' ? (
            <div className="barra-favoritos">
              {(favoritos || []).map((f) => (
                <button key={f.producto_id} className="barra-favorito" onClick={() => pulsarFavorito(f)}>
                  <span className="barra-favorito-nombre">{f.nombre_corto || f.nombre}</span>
                  <span className="barra-favorito-precio">{euros(f.precio)}
                    {f.a_cocina ? <small className="barra-a-cocina"> → cocina</small> : null}</span>
                </button>
              ))}
              {favoritos && favoritos.length === 0 && <div className="texto-suave">No hay productos en carta.</div>}
            </div>
          ) : (<>
            <div className="barra-familias">
              {catalogo.familias.map((f) => (
                <button key={f.id} className={`barra-familia ${f.id === familia?.id ? 'activa' : ''}`}
                  style={{ '--color': f.color }} onClick={() => setFamiliaId(f.id)}>
                  {f.nombre}
                </button>
              ))}
            </div>
            <div className="barra-carta">
              {productosCarta.map((p) => (
                <button key={p.id} disabled={!p.disponible}
                  className={`barra-favorito ${p.disponible ? '' : 'barra-producto-agotado'}`}
                  onClick={() => pulsarCarta(p)}>
                  <span className="barra-favorito-nombre">{p.nombre_corto || p.nombre}</span>
                  <span className="barra-favorito-precio">
                    {p.disponible ? (p.precio_libre ? 'Precio libre' : euros(precioEnZona(p, zonaBarra))) : 'Agotado'}
                    {p.disponible && p.a_cocina ? <small className="barra-a-cocina"> → cocina</small> : null}
                  </span>
                </button>
              ))}
              {productosCarta.length === 0 && <div className="texto-suave">Sin productos en esta familia.</div>}
            </div>
          </>)}

          <div className="barra-cobrar">
            <button className="btn barra-efectivo" disabled={!cuenta || cuenta.pendiente <= 0}
              onClick={() => cobrarUnToque('efectivo')}>Efectivo exacto</button>
            <button className="btn barra-tarjeta" disabled={!cuenta || cuenta.pendiente <= 0}
              onClick={() => cobrarUnToque('tarjeta')}>Tarjeta</button>
          </div>
          {vacio ? (
            <button className="btn btn-peligro btn-bloque" onClick={eliminarVacio}>
              Eliminar cuenta vacía
            </button>
          ) : (
            <div className="barra-secundarias">
              <button className="btn" disabled={!cuenta} onClick={() => setModal({ tipo: 'mover' })}>
                Pasar a una mesa
              </button>
              <button className="btn" disabled={!cuenta} onClick={() => setModal({ tipo: 'partir' })}>
                Partir al cobrar
              </button>
            </div>
          )}
        </>)}
      </aside>

      {modal?.tipo === 'modificadores' && (
        <ModalModificadores producto={modal.producto}
          precioBase={modal.precio ?? precioEnZona(modal.producto, zonaBarra)}
          onCerrar={() => setModal(null)}
          onAceptar={(mods, notas) => { setModal(null); anadir(modal.producto, mods, notas, modal.precio); }} />
      )}
      {modal?.tipo === 'mover' && (
        <Modal titulo={`Pasar Barra ${seleccionado?.numero} a la mesa…`} onCerrar={() => setModal(null)} ancho={900}>
          <SelectorMesa excluirId={null} onElegir={elegirMesaDestino} />
        </Modal>
      )}
      {modal?.tipo === 'partir' && cuenta && (
        <ModalSeleccionLineas pedido={cuenta} titulo={`Partir Barra ${seleccionado.numero}: elige qué se cobra ahora`}
          boton="Cobrar selección" onCerrar={() => setModal(null)}
          onAceptar={(lineas, total) => setModal({ tipo: 'cobro-partido', lineas, total })} />
      )}
      {modal?.tipo === 'cobro-partido' && cuenta && (
        <Cobro pedido={cuenta} lineas={modal.lineas} totalParcial={modal.total}
          onCobrado={() => { recargarBarra(); recargarFavoritos(); }}
          onCerrar={() => { setModal(null); recargarBarra(); recargarDetalle(); recargarFavoritos(); }} />
      )}
    </div>
  );
}
