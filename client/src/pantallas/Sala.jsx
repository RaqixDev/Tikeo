import { useState } from 'react';
import { get, post } from '../api';
import { useApp } from '../App';
import { useUI } from '../componentes/ui';
import { euros, useDatos, useReloj, duracion, minutosDesde } from '../util';

const ZONA_KEY = 'tikeo.zona';

// Tiempo corto para que quepa en la mesa sin recortarse: «31 min», «1h13», «2d 3h».
const duracionCorta = (fecha) => {
  const m = minutosDesde(fecha);
  if (m < 60) return `${m} min`;
  if (m < 1440) return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
  return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
};

export function PlanoMesas({ zona, onMesa, seleccionId, compacto }) {
  useReloj(30000);
  return (
    <div className={`plano ${compacto ? 'compacto' : ''}`}>
      {zona.mesas.map((m) => {
        const ocupada = !!m.pedido_id;
        const estado = !ocupada ? 'libre' : m.cuenta_impresa ? 'cuenta' : 'ocupada';
        return (
          <button
            key={m.id}
            className={`mesa mesa-${m.forma} mesa-${estado} ${seleccionId === m.id ? 'seleccionada' : ''}`}
            style={{ left: `${m.pos_x}%`, top: `${m.pos_y}%`, width: `${m.ancho}%`, height: `${m.alto}%` }}
            onClick={() => onMesa(m)}
          >
            <span className="mesa-nombre">{m.nombre}</span>
            {ocupada ? (
              <>
                <span className="mesa-total">{euros(m.total)}</span>
                {!compacto && (
                  <span className="mesa-info">
                    {m.comensales > 0 && <>👤{m.comensales} · </>}
                    <span className={minutosDesde(m.abierto_en) > 90 ? 'alerta' : ''}>{duracionCorta(m.abierto_en)}</span>
                  </span>
                )}
                {m.pendientes > 0 && <span className="mesa-pend" title="Productos sin enviar a cocina">{m.pendientes}</span>}
              </>
            ) : (
              !compacto && <span className="mesa-info texto-suave">{m.capacidad} pax</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export default function Sala() {
  const { config, ir } = useApp();
  const ui = useUI();
  const [sala] = useDatos(() => get('/sala'), [], ['sala', 'pedido', 'barra']);
  const [zonaId, setZonaId] = useState(() => Number(localStorage.getItem(ZONA_KEY)) || null);

  if (!sala) return <div className="cargando">Cargando sala…</div>;
  const zona = sala.zonas.find((z) => z.id === zonaId) || sala.zonas[0];

  const elegirZona = (id) => {
    setZonaId(id);
    localStorage.setItem(ZONA_KEY, id);
  };

  const abrirMesa = async (m) => {
    if (m.pedido_id) return ir('pedido', { pedidoId: m.pedido_id });
    let comensales = 0;
    if (config.pedir_comensales === '1') {
      const v = await ui.pedirNumero({ titulo: `Mesa ${m.nombre}`, mensaje: '¿Cuántos comensales?', inicial: '' });
      if (v === undefined) return;
      comensales = Number(v) || 0;
    }
    try {
      const p = await post('/pedidos', { mesa_id: m.id, comensales });
      ir('pedido', { pedidoId: p.id });
    } catch (e) { ui.error(e); }
  };

  const ventaDirecta = async () => {
    const nombre = await ui.pedirTexto({ titulo: 'Venta directa', mensaje: 'Nombre o referencia (opcional)', sugerencias: ['Barra', 'Para llevar', 'Recogida'] });
    if (nombre === undefined) return;
    try {
      const p = await post('/pedidos', { nombre: nombre || 'Venta directa' });
      ir('pedido', { pedidoId: p.id });
    } catch (e) { ui.error(e); }
  };

  const ocupadas = sala.zonas.flatMap((z) => z.mesas).filter((m) => m.pedido_id);
  // Los grupos de barra no salen en «Ventas sin mesa», pero su importe sí
  // cuenta en el total abierto.
  const barra = sala.barra || { grupos: 0, total: 0 };
  const totalAbierto = ocupadas.reduce((s, m) => s + m.total, 0)
    + sala.sin_mesa.reduce((s, p) => s + p.total, 0) + barra.total;

  return (
    <div className="sala">
      <div className="sala-principal">
        <div className="pestanas">
          {sala.zonas.map((z) => {
            const n = z.mesas.filter((m) => m.pedido_id).length;
            return (
              <button key={z.id} className={`pestana ${z.id === zona?.id ? 'activa' : ''}`} onClick={() => elegirZona(z.id)}>
                {z.nombre}{n > 0 && <span className="insignia">{n}</span>}
              </button>
            );
          })}
        </div>
        {zona ? <PlanoMesas zona={zona} onMesa={abrirMesa} /> : <div className="vacio">No hay zonas. Créalas en Gestión → Sala.</div>}
        <div className="leyenda">
          <span><i className="ley libre" />Libre</span>
          <span><i className="ley ocupada" />Ocupada</span>
          <span><i className="ley cuenta" />Cuenta pedida</span>
          <span><i className="ley pend" />Sin enviar a cocina</span>
        </div>
      </div>
      <aside className="sala-lateral">
        <button className="btn btn-primario btn-xl" onClick={ventaDirecta}>＋ Venta directa</button>
        <div className="resumen-sala">
          <div><span className="texto-suave">Mesas ocupadas</span><b>{ocupadas.length}</b></div>
          <div><span className="texto-suave">Comensales</span><b>{ocupadas.reduce((s, m) => s + (m.comensales || 0), 0)}</b></div>
          <div><span className="texto-suave">Cuentas en barra</span><b>{barra.grupos}</b></div>
          <div><span className="texto-suave">Abierto</span><b>{euros(totalAbierto)}</b></div>
        </div>
        <button className="btn btn-bloque" onClick={() => ir('barra')}>
          🍺 Barra{barra.grupos ? ` · ${barra.grupos} ${barra.grupos === 1 ? 'cuenta' : 'cuentas'} · ${euros(barra.total)}` : ''}
        </button>
        <h3>Ventas sin mesa</h3>
        <div className="lista-cuentas">
          {sala.sin_mesa.length === 0 && <div className="texto-suave">Ninguna</div>}
          {sala.sin_mesa.map((p) => (
            <button key={p.pedido_id} className="cuenta-item" onClick={() => ir('pedido', { pedidoId: p.pedido_id })}>
              <span>{p.nombre || 'Venta directa'}<small>{p.usuario_nombre} · {duracion(p.abierto_en)}</small></span>
              <b>{euros(p.total)}</b>
            </button>
          ))}
        </div>
      </aside>
    </div>
  );
}

// Selector de mesa en un modal (mover / juntar cuentas)
export function SelectorMesa({ excluirId, onElegir }) {
  const [sala] = useDatos(() => get('/sala'), [], ['sala']);
  const [zonaId, setZonaId] = useState(null);
  if (!sala) return <div className="cargando">Cargando…</div>;
  const zona = sala.zonas.find((z) => z.id === zonaId) || sala.zonas[0];
  return (
    <div>
      <div className="pestanas">
        {sala.zonas.map((z) => (
          <button key={z.id} className={`pestana ${z.id === zona?.id ? 'activa' : ''}`} onClick={() => setZonaId(z.id)}>{z.nombre}</button>
        ))}
      </div>
      {zona && <PlanoMesas zona={{ ...zona, mesas: zona.mesas.filter((m) => m.id !== excluirId) }} onMesa={onElegir} compacto />}
    </div>
  );
}
