import { useState } from 'react';
import { post } from '../api';
import { useApp } from '../App';
import { Modal, Teclado, useUI } from '../componentes/ui';
import { euros, eurosSin, aCentimos } from '../util';

// Abre la caja si está cerrada (pidiendo el fondo inicial) y devuelve true si se puede seguir.
export async function asegurarCaja(ui) {
  const fondo = await ui.pedirNumero({ titulo: 'Abrir caja', mensaje: 'La caja está cerrada. Introduce el fondo inicial de efectivo:', decimales: true, sufijo: '€' });
  if (fondo === undefined) return false;
  await post('/caja/abrir', { fondo_inicial: aCentimos(fondo || 0) });
  ui.aviso('Caja abierta', 'ok');
  return true;
}

// pedido: el pedido completo. lineas: opcional [{id, cantidad}] para cobrar solo una parte.
export default function Cobro({ pedido, lineas, totalParcial, onCerrar, onCobrado }) {
  const { catalogo, config } = useApp();
  const ui = useUI();
  const pendienteInicial = lineas ? totalParcial : pedido.pendiente;
  const [pendiente, setPendiente] = useState(pendienteInicial);
  const [importe, setImporte] = useState('');      // importe a aplicar (pago parcial)
  const [entregado, setEntregado] = useState('');  // efectivo entregado
  const [campo, setCampo] = useState('entregado');
  const [resultado, setResultado] = useState(null);
  const [ocupado, setOcupado] = useState(false);
  const [version, setVersion] = useState(pedido.version);
  // Tras un pago parcial de productos seleccionados, el resto se cobra sobre el ticket ya separado.
  const [objetivo, setObjetivo] = useState({ id: pedido.id, lineas });

  const importeC = importe ? Math.min(aCentimos(importe), pendiente) : pendiente;
  const entregadoC = entregado ? aCentimos(entregado) : null;
  const metodos = catalogo.metodos_pago;

  const cobrar = async (metodo, entregadoForzado) => {
    if (ocupado) return;
    const ent = entregadoForzado ?? entregadoC;
    if (metodo.tipo === 'efectivo' && ent != null && ent < importeC && !importe) {
      // Entrega insuficiente: se toma como pago parcial en efectivo
      if (!(await ui.confirmar(`El cliente entrega ${euros(ent)}, menos de lo pendiente. ¿Registrar como pago parcial?`))) return;
    }
    setOcupado(true);
    const cuerpo = {
      version,
      lineas: objetivo.lineas,
      imprimir: config.imprimir_ticket_al_cobrar === '1',
      pagos: [{ metodo_pago_id: metodo.id, importe: importeC, entregado: metodo.tipo === 'efectivo' ? (ent ?? importeC) : undefined }],
    };
    try {
      let r;
      try {
        r = await post(`/pedidos/${objetivo.id}/cobrar`, cuerpo);
      } catch (e) {
        if (e.codigo !== 'turno_cerrado') throw e;
        if (!(await asegurarCaja(ui))) return;
        r = await post(`/pedidos/${objetivo.id}/cobrar`, cuerpo);
      }
      const pago = r.pedido.pagos[r.pedido.pagos.length - 1];
      setVersion(r.pedido.version);
      if (r.cerrado) {
        setResultado({ ...r, cambio: pago?.cambio || 0 });
        onCobrado?.(r, false);
      } else {
        setObjetivo({ id: r.pedido.id, lineas: undefined });
        setPendiente(r.pedido.pendiente);
        setImporte('');
        setEntregado('');
        ui.aviso(`Cobrados ${euros(pago.importe)} con ${pago.metodo_nombre}. Quedan ${euros(r.pedido.pendiente)}`, 'ok');
        onCobrado?.(r, true);
      }
    } catch (e) {
      ui.error(e);
    } finally {
      setOcupado(false);
    }
  };

  const dividir = async () => {
    const n = await ui.pedirNumero({ titulo: 'Dividir a partes iguales', mensaje: '¿Entre cuántas personas?' });
    if (!n || Number(n) < 2) return;
    setImporte(eurosSin(Math.ceil(pendiente / Number(n))));
    setCampo('importe');
  };

  const imprimir = async () => {
    try {
      const r = await post(`/pedidos/${resultado.pedido.id}/reimprimir`);
      if (r.impreso) ui.aviso('Ticket enviado a la impresora', 'ok');
      else if (r.error) ui.aviso(`${r.error}. El ticket queda en la cola de impresión.`, 'error', 6000);
      else ui.verTicket(r.texto, 'Ticket (sin impresora configurada)');
    } catch (e) { ui.error(e); }
  };

  if (resultado) {
    return (
      <Modal titulo="Cobro completado" onCerrar={() => onCerrar(true)} ancho={520}
        pie={<>
          <button className="btn" onClick={() => ui.verTicket(resultado.texto_ticket)}>Ver ticket</button>
          <button className="btn" onClick={imprimir}>🖨 Imprimir ticket</button>
          <button className="btn btn-primario" onClick={() => onCerrar(true)}>Terminar</button>
        </>}>
        <div className="cobro-ok">
          <div className="texto-suave">Ticket {resultado.pedido.serie}-{resultado.pedido.numero}</div>
          <div className="cobro-ok-total">{euros(resultado.pedido.total)}</div>
          {resultado.cambio > 0 && (
            <div className="cobro-cambio">Cambio<b>{euros(resultado.cambio)}</b></div>
          )}
        </div>
      </Modal>
    );
  }

  const billetes = [500, 1000, 2000, 5000].filter((b) => b >= importeC || b >= 2000).slice(0, 4);

  return (
    <Modal titulo={lineas ? 'Cobrar productos seleccionados' : 'Cobrar'} onCerrar={() => onCerrar(false)} ancho={860} clase="modal-cobro">
      <div className="cobro">
        <div className="cobro-izq">
          <div className="cobro-total">
            <span>{pedido.pagado > 0 || pendiente !== pendienteInicial ? 'Pendiente' : 'Total'}</span>
            <b>{euros(pendiente)}</b>
          </div>
          <button className={`cobro-campo ${campo === 'importe' ? 'activo' : ''}`} onClick={() => setCampo('importe')}>
            <span>A cobrar ahora</span><b>{importe ? euros(importeC) : `${euros(pendiente)} (todo)`}</b>
          </button>
          <button className={`cobro-campo ${campo === 'entregado' ? 'activo' : ''}`} onClick={() => setCampo('entregado')}>
            <span>Entregado (efectivo)</span><b>{entregado ? euros(entregadoC) : '—'}</b>
          </button>
          {entregadoC != null && entregadoC >= importeC && (
            <div className="cobro-cambio-prev">Cambio: <b>{euros(entregadoC - importeC)}</b></div>
          )}
          <Teclado key={campo} seleccionarAlAbrir valor={campo === 'importe' ? importe : entregado} onCambio={campo === 'importe' ? setImporte : setEntregado} decimales />
        </div>
        <div className="cobro-der">
          <h3>Efectivo rápido</h3>
          <div className="billetes">
            <button className="btn btn-billete" disabled={ocupado} onClick={() => cobrar(metodos.find((m) => m.tipo === 'efectivo'), importeC)}>Exacto</button>
            {billetes.map((b) => (
              <button key={b} className="btn btn-billete" disabled={ocupado || !metodos.some((m) => m.tipo === 'efectivo')}
                onClick={() => cobrar(metodos.find((m) => m.tipo === 'efectivo'), b)}>{b / 100} €</button>
            ))}
          </div>
          <h3>Forma de pago</h3>
          <div className="metodos">
            {metodos.map((m) => (
              <button key={m.id} className={`btn btn-metodo metodo-${m.tipo}`} disabled={ocupado} onClick={() => cobrar(m)}>
                <span className="metodo-icono">{m.tipo === 'efectivo' ? '💶' : m.tipo === 'tarjeta' ? '💳' : '📱'}</span>
                {m.nombre}
              </button>
            ))}
          </div>
          {!lineas && <button className="btn btn-bloque" onClick={dividir}>➗ Dividir a partes iguales</button>}
          <p className="texto-suave pequeno">
            Pago mixto: indica en «A cobrar ahora» la parte que paga con un método y pulsa ese método; después cobra el resto con otro.
          </p>
        </div>
      </div>
    </Modal>
  );
}
