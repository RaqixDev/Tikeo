import { useState } from 'react';
import { get, post } from '../api';
import { useApp } from '../App';
import { Modal, Teclado, useUI } from '../componentes/ui';
import { euros, aCentimos, useDatos, esEncargado } from '../util';

export default function Caja() {
  const { usuario } = useApp();
  const ui = useUI();
  const [caja, recargar] = useDatos(() => get('/caja'), [], ['caja', 'pedido']);
  const [vista, setVista] = useState('actual');
  const [cierre, setCierre] = useState(false);
  const [fondo, setFondo] = useState('');

  if (caja === null) return <div className="cargando">Cargando…</div>;

  const abrir = async () => {
    try {
      await post('/caja/abrir', { fondo_inicial: aCentimos(fondo || 0) });
      ui.aviso('Caja abierta', 'ok');
      setFondo('');
      recargar();
    } catch (e) { ui.error(e); }
  };

  const movimiento = async (tipo) => {
    const v = await ui.pedirNumero({ titulo: tipo === 'entrada' ? 'Entrada de efectivo' : 'Salida de efectivo', mensaje: 'Importe', decimales: true, sufijo: '€' });
    if (!v) return;
    const motivo = await ui.pedirTexto({ titulo: 'Motivo', sugerencias: tipo === 'entrada' ? ['Cambio', 'Aportación'] : ['Pago proveedor', 'Retirada a banco', 'Compras'] });
    if (motivo === undefined) return;
    try {
      await post('/caja/movimientos', { tipo, importe: aCentimos(v), motivo });
      ui.aviso('Movimiento registrado', 'ok');
      recargar();
    } catch (e) { ui.error(e); }
  };

  const cajon = async () => {
    try {
      const r = await post('/cajon');
      ui.aviso(r.impreso ? 'Cajón abierto' : r.error ? `${r.error}. La apertura queda en la cola de impresión.` : 'No hay impresora de tickets con cajón configurada', r.impreso ? 'ok' : 'error', 6000);
    } catch (e) { ui.error(e); }
  };

  const informeX = async () => {
    try {
      const r = await get(`/caja/turnos/${caja.id}/informe`);
      ui.verTicket(r.texto, 'Informe X (parcial)');
    } catch (e) { ui.error(e); }
  };

  return (
    <div className="pagina">
      <div className="pagina-cab">
        <h1>Caja</h1>
        {esEncargado(usuario) && (
          <div className="pestanas">
            <button className={`pestana ${vista === 'actual' ? 'activa' : ''}`} onClick={() => setVista('actual')}>Turno actual</button>
            <button className={`pestana ${vista === 'historial' ? 'activa' : ''}`} onClick={() => setVista('historial')}>Cierres anteriores</button>
          </div>
        )}
      </div>

      {vista === 'historial' ? <Historial /> : !caja ? (
        <div className="caja-cerrada">
          <h2>La caja está cerrada</h2>
          <p className="texto-suave">Introduce el fondo de efectivo con el que empiezas el turno.</p>
          <div className="visor">{fondo || '0'}<span className="visor-sufijo">€</span></div>
          <Teclado valor={fondo} onCambio={setFondo} decimales onAceptar={abrir} />
          <button className="btn btn-primario btn-xl" onClick={abrir}>Abrir caja</button>
        </div>
      ) : (
        <div className="caja">
          <div className="caja-acciones">
            <div className="texto-suave">Turno {caja.id} abierto el {caja.abierto_en}</div>
            <button className="btn btn-grande" onClick={() => movimiento('entrada')}>⬇ Entrada de efectivo</button>
            <button className="btn btn-grande" onClick={() => movimiento('salida')}>⬆ Salida de efectivo</button>
            <button className="btn btn-grande" onClick={cajon}>🗄 Abrir cajón</button>
            <button className="btn btn-grande" onClick={informeX}>🧾 Informe X</button>
            {esEncargado(usuario) && <button className="btn btn-grande btn-peligro" onClick={() => setCierre(true)}>🔒 Cerrar caja (Z)</button>}
          </div>
          <Informe inf={caja.informe} />
        </div>
      )}
      {cierre && <ModalCierre caja={caja} onCerrar={(hecho) => { setCierre(false); if (hecho) recargar(); }} />}
    </div>
  );
}

export function Informe({ inf }) {
  return (
    <div className="informe">
      <div className="kpis">
        <div className="kpi"><span>Ventas netas</span><b>{euros(inf.ventas_total)}</b></div>
        <div className="kpi"><span>Tickets</span><b>{inf.tickets}</b></div>
        <div className="kpi"><span>Ticket medio</span><b>{euros(inf.ticket_medio)}</b></div>
        <div className="kpi"><span>Comensales</span><b>{inf.comensales}</b></div>
        <div className="kpi destacado"><span>Efectivo en caja</span><b>{euros(inf.efectivo_esperado)}</b></div>
      </div>
      <div className="informe-cols">
        <Tabla titulo="Formas de pago" filas={inf.por_metodo.map((m) => [`${m.nombre} (${m.n})`, euros(m.total)])} />
        <Tabla titulo="Efectivo" filas={[
          ['Fondo inicial', euros(inf.fondo_inicial)],
          ['Ventas en efectivo', euros(inf.efectivo_ventas)],
          ['Entradas', euros(inf.entradas)],
          ['Salidas', `−${euros(inf.salidas)}`],
          ['Esperado en caja', euros(inf.efectivo_esperado)],
          ...(inf.efectivo_contado != null ? [['Contado', euros(inf.efectivo_contado)], ['Descuadre', euros(inf.descuadre)]] : []),
        ]} />
        <Tabla titulo="Familias" filas={inf.por_familia.map((f) => [`${f.nombre} (${f.unidades})`, euros(f.total)])} />
        <Tabla titulo="Impuestos" filas={inf.por_impuesto.map((i) => [`IVA ${i.pct}% · base ${euros(i.base)}`, euros(i.cuota)])} />
        <Tabla titulo="Por camarero" filas={inf.por_usuario.map((u) => [`${u.nombre} (${u.n})`, euros(u.total)])} />
        <Tabla titulo="Más vendidos" filas={inf.por_producto.slice(0, 10).map((p) => [`${p.unidades} × ${p.nombre}`, euros(p.total)])} />
        {inf.movimientos.length > 0 && (
          <Tabla titulo="Movimientos de caja" filas={inf.movimientos.map((m) => [`${m.tipo === 'entrada' ? '⬇' : '⬆'} ${m.motivo || ''} (${m.usuario_nombre})`, euros(m.importe)])} />
        )}
        <Tabla titulo="Otros" filas={[
          ['Descuentos', euros(inf.descuentos)],
          ['Devoluciones', `${inf.devoluciones.n} · ${euros(inf.devoluciones.total)}`],
          ['Anulaciones', inf.anulaciones],
        ]} />
      </div>
    </div>
  );
}

function Tabla({ titulo, filas }) {
  return (
    <div className="tarjeta">
      <h3>{titulo}</h3>
      {filas.length === 0 && <div className="texto-suave">Sin datos</div>}
      {filas.map(([a, b], i) => <div key={i} className="fila-tabla"><span>{a}</span><b>{b}</b></div>)}
    </div>
  );
}

function ModalCierre({ caja, onCerrar }) {
  const ui = useUI();
  const [contado, setContado] = useState('');
  const [resultado, setResultado] = useState(null);
  const esperado = caja.informe.efectivo_esperado;
  const dif = aCentimos(contado || 0) - esperado;

  const cerrar = async (imprimir) => {
    if (contado === '' && !(await ui.confirmar('No has indicado el efectivo contado. ¿Cerrar con 0 €?'))) return;
    try {
      const r = await post('/caja/cerrar', { efectivo_contado: aCentimos(contado || 0), imprimir });
      setResultado(r);
    } catch (e) { ui.error(e); }
  };

  if (resultado) {
    return (
      <Modal titulo="Caja cerrada" onCerrar={() => onCerrar(true)} ancho={480} pie={<button className="btn btn-primario" onClick={() => onCerrar(true)}>Aceptar</button>}>
        <pre className="papel">{resultado.texto}</pre>
      </Modal>
    );
  }

  return (
    <Modal titulo="Cierre de caja (Z)" onCerrar={() => onCerrar(false)} ancho={460}
      pie={<>
        <button className="btn" onClick={() => onCerrar(false)}>Cancelar</button>
        <button className="btn" onClick={() => cerrar(false)}>Cerrar</button>
        <button className="btn btn-peligro" onClick={() => cerrar(true)}>Cerrar e imprimir</button>
      </>}>
      <div className="fila-tabla"><span>Efectivo esperado</span><b>{euros(esperado)}</b></div>
      <p className="texto-suave">Cuenta el efectivo del cajón e introdúcelo:</p>
      <div className="visor">{contado || '0'}<span className="visor-sufijo">€</span></div>
      {contado !== '' && <div className={`descuadre ${dif === 0 ? 'ok' : 'ko'}`}>{dif === 0 ? 'Cuadra' : `Descuadre: ${euros(dif)}`}</div>}
      <Teclado valor={contado} onCambio={setContado} decimales />
    </Modal>
  );
}

function Historial() {
  const ui = useUI();
  const [turnos] = useDatos(() => get('/caja/turnos'), []);
  const [detalle, setDetalle] = useState(null);
  if (!turnos) return <div className="cargando">Cargando…</div>;
  const ver = async (t) => {
    try { setDetalle({ turno: t, ...(await get(`/caja/turnos/${t.id}/informe`)) }); } catch (e) { ui.error(e); }
  };
  return (
    <div className="tabla-scroll">
      <table className="tabla">
        <thead><tr><th>Turno</th><th>Apertura</th><th>Cierre</th><th>Abrió</th><th>Cerró</th><th className="num">Ventas</th><th className="num">Descuadre</th><th /></tr></thead>
        <tbody>
          {turnos.map((t) => (
            <tr key={t.id} onClick={() => ver(t)}>
              <td>{t.id}</td><td>{t.abierto_en}</td><td>{t.cerrado_en || <span className="etiqueta">abierto</span>}</td>
              <td>{t.abierto_por_nombre}</td><td>{t.cerrado_por_nombre || ''}</td>
              <td className="num">{euros(t.ventas)}</td>
              <td className="num">{t.cerrado_en ? euros(t.efectivo_contado - t.efectivo_esperado) : ''}</td>
              <td><button className="btn btn-peq">Ver</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      {detalle && (
        <Modal titulo={`Turno ${detalle.turno.id}`} onCerrar={() => setDetalle(null)} ancho={1000}
          pie={<>
            <button className="btn" onClick={() => post(`/caja/turnos/${detalle.turno.id}/imprimir`).then((r) => ui.aviso(r.impreso ? 'Impreso' : r.error ? `${r.error}. Queda en la cola de impresión.` : 'Sin impresora configurada', r.impreso ? 'ok' : 'error', 6000)).catch(ui.error)}>🖨 Imprimir</button>
            <button className="btn btn-primario" onClick={() => setDetalle(null)}>Cerrar</button>
          </>}>
          <Informe inf={detalle.informe} />
        </Modal>
      )}
    </div>
  );
}
