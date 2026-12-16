import { useMemo, useState, useRef, useEffect } from 'react';
import { get, post, put, patch, del } from '../api';
import { useApp } from '../App';
import { Modal, useUI } from '../componentes/ui';
import { euros, cantidad, useDatos, duracion, aCentimos, esEncargado, useEvento } from '../util';
import Cobro, { asegurarCaja } from './Cobro';
import { SelectorMesa } from './Sala';
import { AsistenteMenu, agruparMenus, resumenElecciones, textoFranja } from './Menus';
import { NOTAS_RAPIDAS as NOTAS_RAPIDAS_DEF, NOMBRE_NOTA, textoAlergenos, conflictoAlergia, esNotaAlergia } from '../alergenos';

const NOTAS_RAPIDAS = ['Para compartir', 'Sin sal', 'Poco hecho', 'Muy hecho', 'Sin gluten', 'Alergia', 'Marchar ya', 'Para llevar', 'Templado', 'Rápido'];

// Tiempos de la comanda: 0 bebidas, 1 primero, 2 segundo, 3 postre.
export const TIEMPOS = [
  { valor: 0, etiqueta: 'Bebidas', corto: 'Bebidas' },
  { valor: 1, etiqueta: '1º', corto: '1º' },
  { valor: 2, etiqueta: '2º', corto: '2º' },
  { valor: 3, etiqueta: 'Postre', corto: 'Postre' },
];
const etiquetaTiempo = (t) => TIEMPOS.find((x) => x.valor === t)?.etiqueta || `${t}`;
const ETIQUETA_COCINA = {
  pendiente: 'Pendiente', en_preparacion: 'Preparando', listo: 'Listo', servido: 'Servido',
};

export default function Pedido({ pedidoId }) {
  const { catalogo, config, ir, usuario, recargarCatalogo } = useApp();
  const ui = useUI();
  const [pedido, recargar, errorCarga, setPedido] = useDatos(() => get(`/pedidos/${pedidoId}`), [pedidoId], []);
  const [familiaId, setFamiliaId] = useState(null);
  const [modoMenus, setModoMenus] = useState(false); // la carta enseña menús en vez de productos
  const [menusLista, setMenusLista] = useState(null); // menús frescos de GET /menus
  const [busqueda, setBusqueda] = useState('');
  const [seleccion, setSeleccion] = useState(null); // id de línea (suelta o elección de menú)
  const [menuSel, setMenuSel] = useState(null); // instancia de menú seleccionada
  const [menusAbiertos, setMenusAbiertos] = useState(() => new Set()); // instancias desplegadas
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
  // Menús pedidos: cada instancia es un grupo inseparable en la comanda.
  const gruposMenu = agruparMenus(pedido.lineas);
  const grupoSel = menuSel ? gruposMenu.get(menuSel) : null;
  const alternarMenuAbierto = (instancia) => setMenusAbiertos((s) => {
    const n = new Set(s);
    if (n.has(instancia)) n.delete(instancia); else n.add(instancia);
    return n;
  });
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

  const anadir = async (producto, mods = [], notas, precio, notasRapidas = []) => {
    const cant = multiplicador;
    setMultiplicador(1);
    // Tiempo elegido a mano, o el de la familia del producto si está en automático.
    // En automático no se manda `tiempo`: lo hereda el servidor de la familia.
    const tiempoEfectivo = tiempoSel ?? familias.find((f) => f.id === producto.familia_id)?.tiempo_defecto ?? 1;
    // Si ya hay una línea pendiente idéntica en el mismo tiempo, se suma cantidad
    const igual = !mods.length && !notas && !notasRapidas.length && !producto.precio_libre &&
      pedido.lineas.find((l) => l.estado === 'pendiente' && !l.menu_instancia && l.producto_id === producto.id && l.tiempo === tiempoEfectivo && !l.modificadores.length && !l.notas && !(l.notas_rapidas || []).length);
    const r = await ejecutar(() => igual
      ? patch(`/pedidos/${pedido.id}/lineas/${igual.id}`, { cantidad: igual.cantidad + cant })
      : post(`/pedidos/${pedido.id}/lineas`, {
          lineas: [{ producto_id: producto.id, cantidad: cant, modificadores: mods.map((m) => m.id), notas, notas_rapidas: notasRapidas, precio, ...(tiempoSel !== null ? { tiempo: tiempoSel } : {}) }],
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
        lineas: [{ producto_id: l.producto_id, cantidad: 1, modificadores: l.modificadores.map((m) => m.id), notas: l.notas, notas_rapidas: l.notas_rapidas || [], tiempo: l.tiempo }],
      }));
      return eliminarLinea(l);
    }
    const nueva = l.cantidad + delta;
    if (nueva <= 0) return eliminarLinea(l);
    ejecutar(() => patch(`/pedidos/${pedido.id}/lineas/${l.id}`, { cantidad: nueva }));
  };

  // ---- Menús del día ----
  const abrirMenus = async () => {
    setModoMenus(true);
    setBusqueda('');
    setMenusLista(null);
    try {
      setMenusLista(await get('/menus'));
    } catch (e) {
      ui.error(e);
      setMenusLista(catalogo.menus || []);
    }
  };

  const pulsarMenu = async (menu) => {
    // El selector ×1..×5 también manda en menús: ×2 compone dos menús a
    // la vez, tecleando dos elecciones en cada sección.
    const cantidad = multiplicador;
    // No se resetea el ×N al abrir: si se cancela el asistente, el ×N
    // sigue puesto para reintentar. Se resetea al añadir los menús.
    if (menu.disponible_ahora) { return setModal({ tipo: 'menu', menu, cantidad, forzar: false }); }
    // Fuera de franja solo lo ve (y lo puede forzar) un encargado.
    if (!esEncargado(usuario)) return;
    const ok = await ui.confirmar(
      `«${menu.nombre}» no se ofrece ahora (franja: ${textoFranja(menu)}). ¿Forzarlo como encargado? Quedará registrado en auditoría.`,
      { titulo: 'Menú fuera de franja', si: 'Forzar menú' },
    );
    if (ok) { setModal({ tipo: 'menu', menu, cantidad, forzar: true }); }
  };

  const menuAnadido = (r) => {
    setModal(null);
    setMultiplicador(1);
    setPedido(r);
    setSeleccion(null);
    setMenuSel(r.menu_instancia || null);
    ui.aviso(r.menu_instancias?.length > 1 ? `${r.menu_instancias.length} menús añadidos a la cuenta` : 'Menú añadido a la cuenta', 'ok');
    setTimeout(() => listaRef.current?.scrollTo({ top: 1e6, behavior: 'smooth' }), 30);
  };

  // Quitar el menú entero: solo antes de enviar cualquier elección (o,
  // si ya no queda ninguna elección activa, un encargado puede quitar
  // la base que quedaba). Con elecciones enviadas no se puede: se anula
  // elección a elección.
  const quitarMenuEntero = async (grupo) => {
    if (!grupo?.base) return;
    if (grupo.algunaEnviada && grupo.elecciones.some((l) => l.estado !== 'anulado'))
      return ui.aviso('El menú ya tiene elecciones enviadas: anula cada elección enviada (encargado y motivo)', 'error');
    let motivo = '';
    if (grupo.algunaEnviada) {
      if (!esEncargado(usuario)) return ui.aviso('Solo un encargado puede quitar un menú ya enviado', 'error');
      motivo = await ui.pedirTexto({ titulo: `Quitar ${grupo.nombre}`, mensaje: 'Motivo:', sugerencias: ['Error del camarero', 'Cliente cancela', 'Invitación'] });
      if (motivo === undefined) return;
    } else if (!(await ui.confirmar(`¿Quitar el menú entero «${grupo.nombre}» de la cuenta?`, { si: 'Quitar menú', peligro: true }))) return;
    await ejecutar(() => del(`/pedidos/${pedido.id}/lineas/${grupo.base.id}?motivo=${encodeURIComponent(motivo)}`));
    setSeleccion(null);
    setMenuSel(null);
  };

  const eliminarLinea = async (l) => {
    let motivo = '';
    if (l.menu_instancia) {
      const grupo = gruposMenu.get(l.menu_instancia);
      if (l.estado === 'pendiente' && grupo && !grupo.algunaEnviada) {
        // Nada enviado todavía: quitar una elección quita el menú entero.
        if (!(await ui.confirmar(`Todavía no se ha enviado nada: se quitará el menú entero «${grupo.nombre}». ¿Seguir?`, { si: 'Quitar menú', peligro: true }))) return;
      } else if (l.estado === 'pendiente') {
        if (!(await ui.confirmar(`¿Quitar «${l.nombre}» del menú? El precio cerrado no cambia (como «sin ${l.menu_grupo_nombre?.toLowerCase() || 'elección'}»).`, { si: 'Quitar elección', peligro: true }))) return;
      }
    }
    if (l.estado === 'enviado') {
      if (!esEncargado(usuario)) return ui.aviso('Ya está en cocina: solo un encargado puede anularlo', 'error');
      motivo = await ui.pedirTexto({ titulo: `Anular ${l.nombre}`, mensaje: 'Ya se envió a cocina. Motivo de la anulación:', sugerencias: ['Error del camarero', 'Cliente cancela', 'Invitación', 'Producto agotado'] });
      if (motivo === undefined) return;
    }
    await ejecutar(() => del(`/pedidos/${pedido.id}/lineas/${l.id}?motivo=${encodeURIComponent(motivo)}`));
    setSeleccion(null);
    if (l.menu_instancia && !gruposMenu.get(l.menu_instancia)?.algunaEnviada) setMenuSel(null);
  };

  // Cambiar un plato ya enviado (una unidad): el cliente cambia su postre
  // antes de que se lo sirvan. Pendiente/en preparación puede el camarero;
  // listo exige encargado y confirmación; servido ya no se cambia.
  const abrirCambio = async (l) => {
    if (l.estado !== 'enviado' || l.menu_es_base) return;
    if (l.estado_cocina === 'servido')
      return ui.aviso('El plato ya está servido: no se puede cambiar, hay que anularlo y añadir el nuevo', 'error');
    if (l.estado_cocina === 'listo' && !esEncargado(usuario))
      return ui.aviso('El plato ya está listo en cocina: solo un encargado puede cambiarlo', 'error');
    let datos;
    try {
      datos = await get(`/pedidos/${pedido.id}/lineas/${l.id}/cambio`);
    } catch (e) {
      return ui.error(e);
    }
    if (!datos.puede_cambiar) return ui.aviso(datos.motivo || 'Esta línea no se puede cambiar', 'error');
    let confirmarListo = false;
    if (l.estado_cocina === 'listo') {
      confirmarListo = await ui.confirmar(
        `«${l.nombre}» ya está listo en cocina. Si lo cambias, cocina tendrá que rehacerlo y saldrá una comanda de cambio. ¿Seguir?`,
        { titulo: 'Plato ya listo', si: 'Sí, cambiarlo', peligro: true },
      );
      if (!confirmarListo) return;
    }
    setModal({ tipo: 'cambio', linea: l, datos, confirmarListo });
  };

  const confirmarCambio = async (payload) => {
    if (ocupado.current || modal?.tipo !== 'cambio') return false;
    ocupado.current = true;
    try {
      const r = await post(`/pedidos/${pedido.id}/lineas/${modal.linea.id}/cambio`, {
        ...payload,
        ...(modal.confirmarListo ? { confirmar_listo: true } : {}),
        version: pedido.version,
      });
      setPedido(r.pedido);
      setSeleccion(r.cambio.linea_id);
      if (modal.linea.menu_instancia) {
        setMenuSel(modal.linea.menu_instancia);
        setMenusAbiertos((s) => new Set(s).add(modal.linea.menu_instancia));
      }
      const errores = (r.comandas || []).filter((c) => c.error);
      if (errores.length)
        ui.aviso(`Cambio hecho: ${r.cambio.anterior.nombre} → ${r.cambio.nuevo.nombre}. ${errores.map((c) => c.error).join(' · ')}. La comanda de cambio queda en la cola de impresión.`, 'error', 6000);
      else
        ui.aviso(`Cambio hecho: ${r.cambio.anterior.nombre} → ${r.cambio.nuevo.nombre}. Cocina ya lo ve en su tarjeta.`, 'ok');
      return true;
    } catch (e) {
      ui.error(e);
      if (e.estado === 409) recargar();
      return false;
    } finally {
      ocupado.current = false;
    }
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
    let r;
    try {
      r = await post(`/pedidos/${pedido.id}/enviar`, opciones);
    } catch (e) {
      if (e.datos?.alergia && !opciones.confirmar_alergia) {
        const ok = await ui.confirmar(`${e.message}`, { titulo: '⚠ Aviso de alergia', si: 'Enviar igualmente', peligro: true });
        if (!ok) return null;
        return enviar({ ...opciones, confirmar_alergia: true }, etiqueta);
      }
      ui.error(e); if (e.estado === 409) recargar(); return null;
    }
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

  const marchar = async (tiempo, confirmarAlergia = false) => {
    let r;
    try {
      r = await post(`/pedidos/${pedido.id}/marchar`, { tiempo, ...(confirmarAlergia ? { confirmar_alergia: true } : {}) });
    } catch (e) {
      if (e.datos?.alergia && !confirmarAlergia) {
        const ok = await ui.confirmar(`${e.message}`, { titulo: '⚠ Aviso de alergia', si: 'Marchar igualmente', peligro: true });
        if (!ok) return null;
        return marchar(tiempo, true);
      }
      ui.error(e); if (e.estado === 409) recargar(); return null;
    }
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
          {pedido.lineas.length === 0 && <div className="vacio">Toca un producto o un menú para añadirlo</div>}
          {TIEMPOS.map((t) => {
            // Líneas sueltas de este tiempo + grupos de menú anclados en él
            // (el menú se pinta una sola vez, como grupo inseparable).
            const sueltas = pedido.lineas.filter((l) => !l.menu_instancia && (l.tiempo ?? 1) === t.valor);
            const menusDelTiempo = [...gruposMenu.values()].filter((g) => g.tiempo === t.valor);
            if (!sueltas.length && !menusDelTiempo.length) return null;
            const pend = sueltas.filter((l) => l.estado === 'pendiente').length
              + menusDelTiempo.reduce((s, g) => s + g.pendientes, 0);
            const items = [
              ...sueltas.map((l) => ({ clave: `l${l.id}`, orden: l.id, linea: l })),
              ...menusDelTiempo.map((g) => ({ clave: `m${g.instancia}`, orden: g.orden, grupo: g })),
            ].sort((a, b) => a.orden - b.orden);
            return (
              <div key={t.valor} className="grupo-tiempo">
                <div className="grupo-tiempo-cab">
                  <span>{t.etiqueta}</span>
                  {pend > 0 && <span className="grupo-tiempo-pend">{pend} sin enviar</span>}
                </div>
                {items.map(({ clave, linea: l, grupo: g }) => (g ? (
                  <GrupoMenuLinea key={clave} grupo={g}
                    abierto={menusAbiertos.has(g.instancia)}
                    seleccionado={menuSel === g.instancia}
                    seleccion={seleccion}
                    onCabecera={() => { setMenuSel(g.instancia); setSeleccion(null); alternarMenuAbierto(g.instancia); }}
                    onEleccion={(e) => { setMenuSel(g.instancia); setSeleccion(seleccion === e.id ? null : e.id); }} />
                ) : (
            <div key={clave} className={`linea linea-${l.estado} ${seleccion === l.id ? 'sel' : ''}`}
              onClick={() => { setMenuSel(null); setSeleccion(seleccion === l.id ? null : l.id); }}>
              <span className="linea-cant">{cantidad(l.cantidad)}</span>
              <span className="linea-nombre">
                {l.nombre}
                {l.modificadores.map((m) => <small key={m.id}>+ {m.nombre}{m.precio ? ` (${euros(m.precio)})` : ''}</small>)}
                {l.cambio_de_nombre && <small className="linea-cambio">↔ Cambio: {l.cambio_de_nombre} → {l.nombre}</small>}
                {(l.notas_rapidas || []).length > 0 && (
                  <small className={esNotaAlergia(l) ? 'linea-alergia' : 'linea-nota'}>
                    {esNotaAlergia(l) ? '⚠ ' : '✎ '}{(l.notas_rapidas || []).map((c) => NOMBRE_NOTA[c] || c).join(' · ')}
                  </small>
                )}
                {l.notas && <small className={esNotaAlergia(l) ? 'linea-alergia' : 'linea-nota'}>✎ {l.notas}</small>}
                {l.estado === 'anulado' && <small>Anulado{l.anulado_motivo ? `: ${l.anulado_motivo}` : ''}</small>}
              </span>
              <span className="linea-importe">{euros(Math.round(l.precio_unitario * l.cantidad))}</span>
              <span className="linea-estado" title={l.estado}>{l.estado === 'enviado' ? '✓' : l.estado === 'pendiente' ? '•' : ''}</span>
            </div>
                )))}
              </div>
            );
          })}
        </div>

        {lineaSel && lineaSel.estado !== 'anulado' && !lineaSel.menu_instancia && (
          <div className="linea-acciones">
            <button className="btn" onClick={() => cambiarCantidad(lineaSel, -1)}>−</button>
            <button className="btn" onClick={() => cambiarCantidad(lineaSel, 1)}>＋</button>
            <button className="btn" onClick={() => notaLinea(lineaSel)}>✎ Nota</button>
            {lineaSel.estado === 'enviado' && (
              <button className="btn btn-cambio" onClick={() => abrirCambio(lineaSel)}
                title="Cambiar una unidad ya enviada por otro plato de la misma familia">
                ↔ Cambiar plato
              </button>
            )}
            {esEncargado(usuario) && lineaSel.estado === 'pendiente' && <button className="btn" onClick={() => precioLinea(lineaSel)}>€ Precio</button>}
            <button className="btn btn-peligro" onClick={() => eliminarLinea(lineaSel)}>{lineaSel.estado === 'pendiente' ? '🗑 Quitar' : 'Anular'}</button>
            {lineaSel.estado === 'pendiente' && (
              <div className="linea-notas-rapidas" aria-label="Notas rápidas">
                {NOTAS_RAPIDAS_DEF.map((n) => {
                  const activa = (lineaSel.notas_rapidas || []).includes(n.codigo);
                  return (
                    <button key={n.codigo} className={`chip ${activa ? 'activo' : ''} ${n.codigo === 'alergia' || n.codigo === 'sin_gluten' ? 'chip-alergia' : ''}`}
                      aria-pressed={activa}
                      onClick={() => ejecutar(() => patch(`/pedidos/${pedido.id}/lineas/${lineaSel.id}`, {
                        notas_rapidas: activa
                          ? (lineaSel.notas_rapidas || []).filter((c) => c !== n.codigo)
                          : [...(lineaSel.notas_rapidas || []), n.codigo],
                      }))}>{n.nombre}</button>
                  );
                })}
              </div>
            )}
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

        {lineaSel && lineaSel.menu_instancia && lineaSel.estado !== 'anulado' && (
          <div className="linea-acciones linea-acciones-menu">
            <span className="menu-acciones-titulo">
              {lineaSel.menu_grupo_nombre ? `${lineaSel.menu_grupo_nombre}: ` : ''}{lineaSel.nombre}
              <small>
                {lineaSel.estado === 'enviado'
                  ? `En cocina: ${ETIQUETA_COCINA[lineaSel.estado_cocina] || lineaSel.estado_cocina} · se puede cambiar por otro plato del mismo grupo`
                  : 'Elección de menú: no se cambia cantidad, precio ni tiempo'}
              </small>
            </span>
            {lineaSel.estado === 'pendiente' && (
              <div className="linea-notas-rapidas" aria-label="Notas rápidas">
                {NOTAS_RAPIDAS_DEF.map((n) => {
                  const activa = (lineaSel.notas_rapidas || []).includes(n.codigo);
                  return (
                    <button key={n.codigo} className={`chip ${activa ? 'activo' : ''} ${n.codigo === 'alergia' || n.codigo === 'sin_gluten' ? 'chip-alergia' : ''}`}
                      aria-pressed={activa}
                      onClick={() => ejecutar(() => patch(`/pedidos/${pedido.id}/lineas/${lineaSel.id}`, {
                        notas_rapidas: activa
                          ? (lineaSel.notas_rapidas || []).filter((c) => c !== n.codigo)
                          : [...(lineaSel.notas_rapidas || []), n.codigo],
                      }))}>{n.nombre}</button>
                  );
                })}
              </div>
            )}
            {lineaSel.estado === 'pendiente' && <button className="btn" onClick={() => notaLinea(lineaSel)}>✎ Nota</button>}
            {lineaSel.estado === 'enviado' && (
              <button className="btn btn-cambio" onClick={() => abrirCambio(lineaSel)}
                title="Cambiar esta elección ya enviada por otro plato del mismo grupo del menú">
                ↔ Cambiar plato
              </button>
            )}
            <button className="btn btn-peligro" onClick={() => eliminarLinea(lineaSel)}>
              {lineaSel.estado === 'pendiente'
                ? (grupoSel && !grupoSel.algunaEnviada ? '🗑 Quitar menú entero' : '🗑 Quitar elección')
                : 'Anular elección'}
            </button>
          </div>
        )}

        {!lineaSel && grupoSel && grupoSel.activas.length > 0 && (
          <div className="linea-acciones linea-acciones-menu">
            <span className="menu-acciones-titulo">
              {grupoSel.nombre} · {euros(grupoSel.total)}
              <small>{grupoSel.pendientes ? `${grupoSel.pendientes} elección(es) sin enviar` : 'Todo enviado'}</small>
            </span>
            <button className="btn" onClick={() => alternarMenuAbierto(grupoSel.instancia)}>
              {menusAbiertos.has(grupoSel.instancia) ? '▾ Plegar' : '▸ Ver elecciones'}
            </button>
            <button className="btn btn-peligro"
              disabled={grupoSel.algunaEnviada && grupoSel.elecciones.some((l) => l.estado !== 'anulado')}
              title={grupoSel.algunaEnviada ? 'Ya hay elecciones enviadas: anúlalas una a una' : 'Quitar el menú entero de la cuenta'}
              onClick={() => quitarMenuEntero(grupoSel)}>
              🗑 Quitar menú entero
            </button>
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
          <button className={`familia familia-menus ${modoMenus && !busqueda ? 'activa' : ''}`}
            onClick={abrirMenus} title="Menús del día: precio cerrado con elecciones">
            🍽 Menús{multiplicador > 1 ? ` ×${multiplicador}` : ''}
          </button>
          {familias.map((f) => (
            <button key={f.id} className={`familia ${f.id === familia?.id && !busqueda && !modoMenus ? 'activa' : ''}`}
              style={{ '--color': f.color }} onClick={() => { setFamiliaId(f.id); setBusqueda(''); setModoMenus(false); }}>
              {f.nombre}
            </button>
          ))}
        </div>
        {modoMenus && !busqueda ? (
          <PanelMenus menus={menusLista} usuario={usuario} cantidad={multiplicador} onPulsar={pulsarMenu} />
        ) : (<>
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
              <span className={`producto-alergenos ${p.alergenos?.length ? '' : 'sin-declarar'}`}>{textoAlergenos(p)}</span>
              {p.grupos_modificadores?.length > 0 && <span className="producto-mods">⋯</span>}
            </button>
          ))}
          {productos.length === 0 && <div className="vacio">No hay productos{busqueda ? ' que coincidan' : ' en esta familia'}</div>}
        </div>
        </>)}
      </section>

      {modal?.tipo === 'menu' && (
        <AsistenteMenu menu={modal.menu} cantidad={modal.cantidad || 1} forzar={modal.forzar} pedidoId={pedido.id}
          onCerrar={() => setModal(null)} onAnadido={menuAnadido} />
      )}
      {modal?.tipo === 'cambio' && (
        <ModalCambioPlato linea={modal.linea} datos={modal.datos}
          onCerrar={() => setModal(null)}
          onConfirmar={async (payload) => {
            const ok = await confirmarCambio(payload);
            if (ok) setModal(null);
            return ok;
          }} />
      )}
      {modal?.tipo === 'modificadores' && (
        <ModalModificadores producto={modal.producto} onCerrar={() => setModal(null)}
          onAceptar={(mods, notas, notasRapidas) => { setModal(null); anadir(modal.producto, mods, notas, modal.precio, notasRapidas); }} />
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

// Un menú pedido en la comanda: una sola línea de grupo desplegable con
// el precio cerrado + suplementos; al desplegar, cada elección con su
// estado (pendiente/enviado/anulado). Nunca salen base y elecciones
// como líneas sueltas.
function GrupoMenuLinea({ grupo, abierto, seleccionado, seleccion, onCabecera, onEleccion }) {
  const todoAnulado = grupo.activas.length === 0;
  const estadoIcono = todoAnulado ? '' : grupo.pendientes ? '•' : '✓';
  return (
    <div className={`grupo-menu ${seleccionado ? 'sel' : ''} ${todoAnulado ? 'anulado' : ''}`}>
      <div className="linea linea-menu" onClick={onCabecera} role="button" aria-expanded={abierto}
        title={abierto ? 'Plegar elecciones' : 'Ver elecciones del menú'}>
        <span className="linea-cant">🍽</span>
        <span className="linea-nombre">
          {grupo.nombre} <span className="etiqueta etiqueta-menu">Menú</span>
          <small>{resumenElecciones(grupo)}</small>
          {grupo.pendientes > 0 && <small className="menu-pendientes">{grupo.pendientes} elección(es) sin enviar</small>}
          {todoAnulado && <small>Menú anulado</small>}
        </span>
        <span className="linea-importe">{euros(grupo.total)}</span>
        <span className="linea-estado menu-estado">{estadoIcono}<span className="menu-chevron">{abierto ? '▾' : '▸'}</span></span>
      </div>
      {abierto && (
        <div className="menu-elecciones">
          {grupo.base && grupo.base.estado !== 'anulado' && (
            <div className="menu-eleccion menu-eleccion-base">
              <span className="menu-eleccion-grupo">Precio cerrado</span>
              <span className="menu-eleccion-nombre">{grupo.nombre}</span>
              <span className="menu-eleccion-importe">{euros(grupo.base.precio_unitario)}</span>
              <span className="menu-eleccion-estado" />
            </div>
          )}
          {grupo.elecciones.map((l) => (
            <div key={l.id}
              className={`menu-eleccion linea-${l.estado} ${seleccion === l.id ? 'sel' : ''}`}
              onClick={() => l.estado !== 'anulado' && onEleccion(l)}>
              <span className="menu-eleccion-grupo">{l.menu_grupo_nombre || etiquetaTiempo(l.tiempo ?? 1)}</span>
              <span className="menu-eleccion-nombre">
                {l.nombre}
                {l.cambio_de_nombre && <small className="linea-cambio">↔ Cambio: {l.cambio_de_nombre} → {l.nombre}</small>}
                {(l.notas_rapidas || []).length > 0 && (
                  <small className={esNotaAlergia(l) ? 'linea-alergia' : 'linea-nota'}>
                    {esNotaAlergia(l) ? '⚠ ' : '✎ '}{(l.notas_rapidas || []).map((c) => NOMBRE_NOTA[c] || c).join(' · ')}
                  </small>
                )}
                {l.notas && <small className={esNotaAlergia(l) ? 'linea-alergia' : 'linea-nota'}>✎ {l.notas}</small>}
                {l.estado === 'anulado' && <small>Anulado{l.anulado_motivo ? `: ${l.anulado_motivo}` : ''}</small>}
              </span>
              <span className="menu-eleccion-importe">{l.precio_unitario ? `+${euros(l.precio_unitario)}` : ''}</span>
              <span className={`menu-eleccion-estado estado-${l.estado}`}>
                {l.estado === 'pendiente'
                  ? '• Sin enviar'
                  : l.estado === 'enviado'
                    ? `✓ ${ETIQUETA_COCINA[l.estado_cocina] || 'Enviado'}`
                    : 'Anulado'}
              </span>
            </div>
          ))}
          {grupo.elecciones.length === 0 && <div className="menu-eleccion"><span className="menu-eleccion-nombre texto-suave">Sin elecciones</span></div>}
        </div>
      )}
    </div>
  );
}

// Panel de menús en la carta: el camarero solo ve los que se ofrecen
// ahora; el encargado ve también los de fuera de franja, marcados, y
// puede forzarlos (con confirmación y auditoría).
function PanelMenus({ menus, usuario, cantidad = 1, onPulsar }) {
  if (!menus) return <div className="vacio panel-menus-vacio">Cargando menús…</div>;
  const encargado = esEncargado(usuario);
  const visibles = encargado ? menus : menus.filter((m) => m.disponible_ahora);
  if (!visibles.length) {
    return (
      <div className="vacio panel-menus-vacio">
        <div className="panel-menus-vacio-icono">🍽</div>
        {menus.length
          ? 'Ahora no se ofrece ningún menú (fuera de su franja horaria).'
          : 'No hay menús configurados. Un encargado puede crearlos en Gestión → Menús.'}
      </div>
    );
  }
  return (
    <div className="panel-menus">
      {visibles.map((m) => (
        <button key={m.id} className={`tarjeta-menu ${m.disponible_ahora ? '' : 'fuera-franja'}`} onClick={() => onPulsar(m)}>
          <span className="tarjeta-menu-cab">
            <span className="tarjeta-menu-nombre">🍽 {cantidad > 1 ? `${cantidad} × ` : ''}{m.nombre}</span>
            <span className="tarjeta-menu-precio">{euros(cantidad * m.precio)}{cantidad > 1 ? <small> ({euros(m.precio)} c/u)</small> : ''}</span>
          </span>
          <span className="tarjeta-menu-grupos">
            {(m.grupos || []).map((g) => g.nombre).join(' · ') || 'Sin grupos'}
          </span>
          <span className="tarjeta-menu-franja">
            {m.disponible_ahora
              ? `Se ofrece ahora · ${textoFranja(m)}`
              : `⚠ Fuera de franja (${textoFranja(m)}) · tocar para forzar como encargado`}
          </span>
        </button>
      ))}
    </div>
  );
}

// Cambiar una unidad ya enviada por otro plato: en un menú, solo del
// mismo grupo y mandando el suplemento; en carta, solo de la misma familia
// y al precio actual. La diferencia en cuenta se ve antes de confirmar.
function ModalCambioPlato({ linea, datos, onConfirmar, onCerrar }) {
  const { catalogo } = useApp();
  const ui = useUI();
  const [elegidoId, setElegidoId] = useState(null);
  const [mods, setMods] = useState([]);
  const [precioLibre, setPrecioLibre] = useState('');
  const [enviando, setEnviando] = useState(false);
  const elegido = datos.opciones.find((o) => o.producto_id === elegidoId) || null;
  const esMenu = datos.tipo === 'menu';
  const grupos = elegido && !esMenu
    ? catalogo.grupos_modificadores.filter((g) => (elegido.grupos_modificadores || []).includes(g.id))
    : [];
  const faltaObligatorio = grupos.find((g) => g.obligatorio && !mods.some((m) => m.grupo_id === g.id));
  const precioNuevo = !elegido ? null
    : esMenu ? elegido.suplemento
    : (elegido.precio_libre
      ? (precioLibre === '' ? null : aCentimos(precioLibre))
      : elegido.precio) + mods.reduce((s, m) => s + m.precio, 0);
  const diferencia = precioNuevo === null
    ? null
    : Math.round((precioNuevo - linea.precio_unitario) * (datos.linea.cantidad_cambiable || 1));
  const textoDiferencia = (d) => (d === 0
    ? 'sin diferencia en cuenta'
    : `${d > 0 ? '+' : '−'}${euros(Math.abs(d))} en cuenta`);

  const elegir = (o) => {
    setElegidoId(o.producto_id);
    setMods([]);
    setPrecioLibre('');
  };
  const alternarMod = (g, m) => {
    setMods((sel) => {
      if (sel.some((x) => x.id === m.id)) return sel.filter((x) => x.id !== m.id);
      const sinGrupo = g.multiple ? sel : sel.filter((x) => x.grupo_id !== g.id);
      return [...sinGrupo, m];
    });
  };
  const conflicto = elegido ? conflictoAlergia({
    nombre: elegido.nombre_corto || elegido.nombre, notas: linea.notas,
    notas_rapidas: linea.notas_rapidas || [], modificadores: mods,
    alergenos: elegido.alergenos || [],
  }) : null;
  const confirmar = async () => {
    if (!elegido || enviando) return;
    if (faltaObligatorio) return ui.aviso(`Elige una opción de "${faltaObligatorio.nombre}"`, 'error');
    if (precioNuevo === null) return ui.aviso('Introduce el precio del plato nuevo', 'error');
    if (conflicto) {
      const ok = await ui.confirmar(`Aviso de alergia: ${conflicto.mensaje}. ¿Cambiarlo igualmente? Quedará registrado quién lo confirmó.`,
        { titulo: '⚠ Aviso de alergia', si: 'Cambiar igualmente', peligro: true });
      if (!ok) return;
    }
    setEnviando(true);
    try {
      await onConfirmar({
        producto_id: elegido.producto_id,
        ...(mods.length ? { modificadores: mods.map((m) => m.id) } : {}),
        ...(elegido.precio_libre && !esMenu ? { precio: aCentimos(precioLibre) } : {}),
        ...(conflicto ? { confirmar_alergia: true } : {}),
      });
    } finally {
      setEnviando(false);
    }
  };

  return (
    <Modal
      titulo="↔ Cambiar plato ya enviado"
      onCerrar={enviando ? undefined : onCerrar}
      ancho={880}
      clase="modal-menu modal-cambio"
      pie={(
        <>
          <span className="pie-total menu-total-vivo">
            {elegido && diferencia !== null
              ? <><small>{linea.nombre} → {elegido.nombre_corto || elegido.nombre}</small> {textoDiferencia(diferencia)}</>
              : <small>Elige el plato nuevo</small>}
          </span>
          <button className="btn btn-grande" disabled={enviando} onClick={onCerrar}>Cancelar</button>
          <button className="btn btn-grande btn-primario"
            disabled={!elegido || enviando || !!faltaObligatorio || precioNuevo === null}
            onClick={confirmar}>
            {enviando ? 'Cambiando…' : '✓ Confirmar cambio'}
          </button>
        </>
      )}
    >
      <div className="cambio-resumen" role="alert">
        <span>
          <b>Sale:</b> {cantidad(datos.linea.cantidad_cambiable || 1)}× {linea.nombre}
          {linea.cantidad > (datos.linea.cantidad_cambiable || 1)
            ? ` (solo una unidad de ${cantidad(linea.cantidad)}; las demás no se tocan)`
            : ''}
        </span>
        <span>
          {esMenu
            ? `${linea.menu_grupo_nombre || datos.grupo?.nombre || 'Grupo'} del menú ${linea.menu_nombre || ''} · precio cerrado intacto, solo cambia el suplemento`
            : `Familia ${datos.familia?.nombre || ''} · el plato nuevo entra al precio actual de carta`}
          {' · '}En cocina: <b>{ETIQUETA_COCINA[linea.estado_cocina] || linea.estado_cocina}</b>
        </span>
        <span>Cocina verá el cambio en su tarjeta y saldrá una comanda <b>CAMBIO</b>.</span>
      </div>
      <h3 className="menu-paso-titulo">
        Entra en su lugar
        <span className="etiqueta suave">
          {esMenu ? `solo platos de ${datos.grupo?.nombre || 'este grupo'}` : `solo platos de ${datos.familia?.nombre || 'esta familia'}`}
        </span>
      </h3>
      <div className="menu-platos">
        {datos.opciones.map((o) => {
          const agotado = !o.disponible || !o.activo;
          const deshabilitado = agotado || o.actual;
          return (
            <button
              key={o.producto_id}
              disabled={deshabilitado || enviando}
              className={`menu-plato ${elegidoId === o.producto_id ? 'activo' : ''} ${agotado ? 'agotado' : ''} ${o.actual ? 'actual' : ''}`}
              onClick={() => elegir(o)}
            >
              <span className="menu-plato-nombre">{o.nombre_corto || o.nombre}
                <small className={`producto-alergenos ${o.alergenos?.length ? '' : 'sin-declarar'}`}>{textoAlergenos(o)}</small>
              </span>
              {o.actual
                ? <span className="menu-plato-precio">Actual</span>
                : agotado
                  ? <span className="producto-etiqueta-agotado">Agotado</span>
                  : (
                    <span className={`menu-plato-precio ${o.diferencia ? 'con-suplemento' : ''}`}>
                      {esMenu
                        ? (o.suplemento ? `+${euros(o.suplemento)} suplemento` : 'incluido')
                        : (o.precio_libre ? 'Precio libre' : euros(o.precio))}
                      <small className="cambio-diferencia">{textoDiferencia(o.diferencia)}</small>
                    </span>
                  )}
            </button>
          );
        })}
        {datos.opciones.length === 0 && <div className="vacio">No hay platos sustitutos configurados</div>}
      </div>
      {!!elegido?.precio_libre && !esMenu && (
        <label className="cambio-precio-libre">
          Precio del plato nuevo (€)
          <input className="campo" inputMode="decimal" value={precioLibre}
            onChange={(e) => setPrecioLibre(e.target.value)} placeholder="0,00" />
        </label>
      )}
      {grupos.map((g) => (
        <div key={g.id} className="grupo-mods">
          <h3>{g.nombre} {g.obligatorio ? <span className="etiqueta">obligatorio</span> : null} {!g.multiple && <span className="etiqueta suave">elige uno</span>}</h3>
          <div className="mods">
            {catalogo.modificadores.filter((m) => m.grupo_id === g.id).map((m) => (
              <button key={m.id} className={`mod ${mods.some((x) => x.id === m.id) ? 'activo' : ''}`}
                onClick={() => alternarMod(g, m)}>
                {m.nombre}{m.precio ? <small>+{euros(m.precio)}</small> : null}
              </button>
            ))}
          </div>
        </div>
      ))}
      {conflicto && <div className="menu-error" role="alert">⚠ Aviso de alergia: {conflicto.mensaje}. Solo se cambia confirmándolo, y queda registrado.</div>}
      {(linea.notas || (linea.notas_rapidas || []).length > 0) && (
        <p className="texto-suave">Se conservan en el plato nuevo: {[...(linea.notas_rapidas || []).map((c) => NOMBRE_NOTA[c] || c), linea.notas].filter(Boolean).join(' · ')}</p>
      )}
    </Modal>
  );
}

function ModalModificadores({ producto, onAceptar, onCerrar }) {
  const { catalogo } = useApp();
  const grupos = catalogo.grupos_modificadores.filter((g) => producto.grupos_modificadores.includes(g.id));
  const [elegidos, setElegidos] = useState([]);
  const [notas, setNotas] = useState('');
  const [notasRapidas, setNotasRapidas] = useState([]);
  const ui = useUI();
  const conflicto = conflictoAlergia({
    nombre: producto.nombre_corto || producto.nombre, notas,
    notas_rapidas: notasRapidas, modificadores: elegidos,
    alergenos: producto.alergenos || [],
  });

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
    onAceptar(elegidos, notas || null, notasRapidas);
  };

  const extra = elegidos.reduce((s, m) => s + m.precio, 0);

  return (
    <Modal titulo={producto.nombre} onCerrar={onCerrar} ancho={720}
      pie={<>
        <span className="pie-total">{euros(producto.precio + extra)}</span>
        <button className="btn" onClick={onCerrar}>Cancelar</button>
        <button className="btn btn-primario" onClick={aceptar}>Añadir</button>
      </>}>
      <p className={`ficha-alergenos ${producto.alergenos?.length ? '' : 'sin-declarar'}`}>
        Alérgenos: <b>{textoAlergenos(producto)}</b>
      </p>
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
        <h3>Notas rápidas</h3>
        <div className="chips">
          {NOTAS_RAPIDAS_DEF.map((n) => {
            const activa = notasRapidas.includes(n.codigo);
            return (
              <button key={n.codigo} className={`chip ${activa ? 'activo' : ''} ${n.codigo === 'alergia' || n.codigo === 'sin_gluten' ? 'chip-alergia' : ''}`}
                aria-pressed={activa}
                onClick={() => setNotasRapidas(activa ? notasRapidas.filter((c) => c !== n.codigo) : [...notasRapidas, n.codigo])}>
                {n.nombre}
              </button>
            );
          })}
        </div>
      </div>
      {conflicto && <div className="menu-error" role="alert">⚠ Aviso de alergia: {conflicto.mensaje}. Al enviar habrá que confirmarlo y quedará registrado.</div>}
      <div className="grupo-mods">
        <h3>Nota para cocina</h3>
        <input className="campo" value={notas} onChange={(e) => setNotas(e.target.value)} placeholder="Opcional" />
        <div className="chips">{['Para llevar', 'Templado', 'Rápido'].map((n) => <button key={n} className="chip" onClick={() => setNotas(notas ? `${notas}, ${n}` : n)}>{n}</button>)}</div>
      </div>
    </Modal>
  );
}

// Selección de líneas y cantidades (dividir cuenta / traspasar).
// Un menú es una sola unidad: elegirlo (por su grupo) lo mueve/cobra
// entero con su total (base + suplementos); no hay cantidades parciales.
function ModalSeleccionLineas({ pedido, titulo, boton, soloEnteras, onAceptar, onCerrar }) {
  const sueltas = pedido.lineas.filter((l) => !l.menu_instancia && l.estado !== 'anulado');
  const menus = [...agruparMenus(pedido.lineas).values()].filter((g) => g.activas.length);
  const items = [
    ...sueltas.map((l) => ({ clave: `l${l.id}`, orden: l.id, linea: l })),
    ...menus.map((g) => ({ clave: `m${g.instancia}`, orden: g.orden, grupo: g })),
  ].sort((a, b) => a.orden - b.orden);
  const [cant, setCant] = useState({});
  const ajustar = (l, d) => setCant((c) => ({ ...c, [`l${l.id}`]: Math.max(0, Math.min(l.cantidad, (c[`l${l.id}`] || 0) + d)) }));
  const alternar = (clave, cantidadEntera) => setCant((c) => ({ ...c, [clave]: c[clave] ? 0 : cantidadEntera }));
  const elegidos = items.filter((it) => cant[it.clave] > 0);
  // Mismo redondeo que el servidor al separar: descuento sobre el subtotal.
  const subtotal = elegidos.reduce((s, it) => s + (it.grupo
    ? it.grupo.total
    : Math.round(it.linea.precio_unitario * cant[it.clave])), 0);
  const total = subtotal - Math.round((subtotal * pedido.descuento_pct) / 100);
  const aceptar = () => onAceptar(elegidos.map((it) => (it.grupo
    // Basta mandar una línea activa de la instancia: el servidor mueve
    // el menú entero. Se prefiere la base; si estuviera anulada, una
    // elección activa.
    ? { id: (it.grupo.base?.estado !== 'anulado' ? it.grupo.base : it.grupo.activas[0]).id, cantidad: 1 }
    : { id: it.linea.id, cantidad: cant[it.clave] })), total);
  return (
    <Modal titulo={titulo} onCerrar={onCerrar} ancho={640}
      pie={<>
        <span className="pie-total">{soloEnteras ? `${elegidos.length} productos` : euros(total)}</span>
        <button className="btn" onClick={() => setCant(Object.fromEntries(items.map((it) => [it.clave, it.grupo ? 1 : it.linea.cantidad])))}>Todo</button>
        <button className="btn btn-primario" disabled={!elegidos.length} onClick={aceptar}>{boton}</button>
      </>}>
      <div className="lista-seleccion">
        {items.map(({ clave, linea: l, grupo: g }) => (g ? (
          <div key={clave} className={`fila-sel fila-sel-menu ${cant[clave] ? 'activa' : ''}`}>
            <span className="fila-sel-nombre">
              🍽 {g.nombre} <span className="etiqueta etiqueta-menu">Menú entero</span>
              <small>{resumenElecciones(g)}</small>
              <small>{euros(g.total)} · se {soloEnteras ? 'traspasa' : 'cobra'} entero, no se puede partir</small>
            </span>
            <button className={`btn ${cant[clave] ? 'btn-primario' : ''}`} onClick={() => alternar(clave, 1)}>
              {cant[clave] ? '✓ Elegido' : 'Elegir'}
            </button>
          </div>
        ) : (
          <div key={clave} className={`fila-sel ${cant[clave] ? 'activa' : ''}`}>
            <span className="fila-sel-nombre">{l.nombre}<small>{cantidad(l.cantidad)} × {euros(l.precio_unitario)}</small></span>
            {soloEnteras ? (
              <button className={`btn ${cant[clave] ? 'btn-primario' : ''}`} onClick={() => alternar(clave, l.cantidad)}>
                {cant[clave] ? '✓ Elegido' : 'Elegir'}
              </button>
            ) : (
              <span className="paso">
                <button className="btn" onClick={() => ajustar(l, -1)}>−</button>
                <b>{cantidad(cant[clave] || 0)}</b>
                <button className="btn" onClick={() => ajustar(l, 1)}>＋</button>
              </span>
            )}
          </div>
        )))}
        {items.length === 0 && <div className="vacio">No hay productos que elegir</div>}
      </div>
    </Modal>
  );
}
