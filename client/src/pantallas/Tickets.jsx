import { useState } from 'react';
import { get, post } from '../api';
import { useApp } from '../App';
import { Modal, useUI } from '../componentes/ui';
import { euros, cantidad, useDatos, esEncargado } from '../util';

const hoy = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export default function Tickets() {
  const { usuario } = useApp();
  const ui = useUI();
  const [fecha, setFecha] = useState(hoy());
  const [filtro, setFiltro] = useState('');
  const [lista, recargar] = useDatos(
    () => get(`/pedidos?estado=cerrado&desde=${fecha} 00:00:00&hasta=${fecha} 23:59:59&limite=1000`),
    [fecha],
    ['pedido']
  );
  const [detalle, setDetalle] = useState(null);

  const abrir = async (t) => {
    try {
      const [p, tk] = await Promise.all([get(`/pedidos/${t.id}`), get(`/pedidos/${t.id}/ticket`)]);
      setDetalle({ pedido: p, texto: tk.texto, fila: t });
    } catch (e) { ui.error(e); }
  };

  const reimprimir = async () => {
    try {
      const r = await post(`/pedidos/${detalle.pedido.id}/reimprimir`);
      ui.aviso(r.impreso ? 'Ticket impreso' : r.error ? `${r.error}. Queda en la cola de impresión.` : 'No hay impresora de tickets configurada', r.impreso ? 'ok' : 'error', 6000);
    } catch (e) { ui.error(e); }
  };

  const devolver = async () => {
    const motivo = await ui.pedirTexto({ titulo: 'Devolución', mensaje: `Se emitirá un ticket rectificativo por ${euros(detalle.pedido.total)}. Motivo:`, sugerencias: ['Error en el cobro', 'Reclamación del cliente', 'Producto defectuoso'] });
    if (motivo === undefined) return;
    try {
      const r = await post(`/pedidos/${detalle.pedido.id}/rectificar`, { motivo });
      setDetalle(null);
      ui.aviso(`Devolución registrada: ${r.pedido.serie}-${r.pedido.numero}`, 'ok');
      ui.verTicket(r.texto_ticket, 'Ticket rectificativo');
      recargar();
    } catch (e) { ui.error(e); }
  };

  const filas = (lista || []).filter((t) => {
    if (!filtro) return true;
    const q = filtro.toLowerCase();
    return `${t.serie}-${t.numero} ${t.mesa_nombre || ''} ${t.nombre || ''} ${t.usuario_nombre || ''} ${t.metodos || ''}`.toLowerCase().includes(q);
  });
  const total = filas.filter((t) => t.estado === 'cobrado').reduce((s, t) => s + t.total, 0);

  return (
    <div className="pagina">
      <div className="pagina-cab">
        <h1>Tickets</h1>
        <div className="filtros">
          <button className="btn" onClick={() => setFecha(desplazar(fecha, -1))}>‹</button>
          <input type="date" className="campo campo-fecha" value={fecha} onChange={(e) => setFecha(e.target.value)} />
          <button className="btn" onClick={() => setFecha(desplazar(fecha, 1))}>›</button>
          <input className="campo" placeholder="Buscar nº, mesa, camarero…" value={filtro} onChange={(e) => setFiltro(e.target.value)} />
          <span className="total-dia">{filas.length} tickets · <b>{euros(total)}</b></span>
        </div>
      </div>
      <div className="tabla-scroll">
        <table className="tabla">
          <thead><tr><th>Nº</th><th>Hora</th><th>Mesa / venta</th><th>Camarero</th><th>Pago</th><th className="num">Total</th><th>Estado</th></tr></thead>
          <tbody>
            {filas.map((t) => (
              <tr key={t.id} onClick={() => abrir(t)} className={t.estado === 'anulado' ? 'anulado' : ''}>
                <td>{t.numero ? `${t.serie}-${t.numero}` : '—'}</td>
                <td>{t.cerrado_en?.slice(11, 16)}</td>
                <td>{t.mesa_nombre ? `Mesa ${t.mesa_nombre}` : t.nombre}</td>
                <td>{t.usuario_nombre}</td>
                <td>{t.metodos}</td>
                <td className="num">{euros(t.total)}</td>
                <td>
                  {t.estado === 'anulado' && <span className="etiqueta">anulada</span>}
                  {t.rectifica_pedido_id && <span className="etiqueta">rectificativo</span>}
                  {t.rectificado ? <span className="etiqueta">devuelto</span> : null}
                </td>
              </tr>
            ))}
            {filas.length === 0 && <tr><td colSpan={7} className="vacio">No hay tickets este día</td></tr>}
          </tbody>
        </table>
      </div>
      {detalle && (
        <Modal titulo={detalle.pedido.numero ? `Ticket ${detalle.pedido.serie}-${detalle.pedido.numero}` : 'Cuenta anulada'} onCerrar={() => setDetalle(null)} ancho={860}
          pie={<>
            {detalle.pedido.estado === 'cobrado' && !detalle.pedido.rectifica_pedido_id && !detalle.fila.rectificado && esEncargado(usuario) &&
              <button className="btn btn-peligro" onClick={devolver}>↩ Devolución</button>}
            {detalle.pedido.estado === 'cobrado' && <button className="btn" onClick={reimprimir}>🖨 Reimprimir</button>}
            <button className="btn btn-primario" onClick={() => setDetalle(null)}>Cerrar</button>
          </>}>
          <div className="detalle-ticket">
            <pre className="papel">{detalle.texto}</pre>
            <div>
              <h3>Líneas</h3>
              {detalle.pedido.lineas.map((l) => (
                <div key={l.id} className={`fila-tabla ${l.estado === 'anulado' ? 'tachado' : ''}`}>
                  <span>{cantidad(l.cantidad)} × {l.nombre}{l.estado === 'anulado' ? ` (anulado${l.anulado_motivo ? ': ' + l.anulado_motivo : ''})` : ''}<br /><small className="texto-suave">{l.usuario_nombre} · {l.creado_en.slice(11, 16)}</small></span>
                  <b>{euros(Math.round(l.precio_unitario * l.cantidad))}</b>
                </div>
              ))}
              {detalle.pedido.anulado_motivo && <p className="texto-suave">Motivo: {detalle.pedido.anulado_motivo}</p>}
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

function desplazar(fecha, dias) {
  const d = new Date(fecha + 'T12:00:00');
  d.setDate(d.getDate() + dias);
  return d.toISOString().slice(0, 10);
}
