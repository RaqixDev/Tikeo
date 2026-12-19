import { useRef, useState, useEffect } from 'react';
import { get, post, put, del } from '../../api';
import { useUI } from '../../componentes/ui';
import { Campo } from './Mantenimiento';
import { euros, aCentimos } from '../../util';

const FORMAS = [{ valor: 'cuadrada', texto: 'Cuadrada' }, { valor: 'redonda', texto: 'Redonda' }, { valor: 'rectangular', texto: 'Rectangular' }];

export default function EditorSala() {
  const ui = useUI();
  const [zonas, setZonas] = useState(null);
  const [mesas, setMesas] = useState([]);
  const [zonaId, setZonaId] = useState(null);
  const [sel, setSel] = useState(null);
  const [recargo, setRecargo] = useState(null); // { tipo, valor } en edición de la zona
  const plano = useRef();
  const arrastre = useRef(null);

  const cargar = async () => {
    const [z, m] = await Promise.all([get('/zonas'), get('/mesas')]);
    setZonas(z);
    setMesas(m);
    if (!zonaId && z[0]) setZonaId(z[0].id);
  };
  useEffect(() => { cargar().catch(ui.error); }, []);

  if (!zonas) return <div className="cargando">Cargando…</div>;
  const zona = zonas.find((z) => z.id === zonaId);
  const recargoActual = recargo && recargo.zonaId === zonaId ? recargo
    : zona ? { zonaId, tipo: zona.recargo_tipo || 'ninguno',
        valor: zona.recargo_tipo === 'importe' ? (zona.recargo_valor / 100).toFixed(2).replace('.', ',')
          : String(zona.recargo_valor || '') } : null;
  const guardarRecargo = async () => {
    try {
      const valor = recargoActual.tipo === 'ninguno' ? 0
        : recargoActual.tipo === 'importe' ? aCentimos(recargoActual.valor)
        : Number(String(recargoActual.valor).replace(',', '.')) || 0;
      await put(`/zonas/${zona.id}`, { recargo_tipo: recargoActual.tipo, recargo_valor: valor });
      setRecargo(null);
      await cargar();
      ui.aviso(valor ? `Recargo de ${zona.nombre} guardado` : `${zona.nombre} sin recargo`, 'ok');
    } catch (e) { ui.error(e); }
  };
  const mesasZona = mesas.filter((m) => m.zona_id === zonaId);
  const mesaSel = mesas.find((m) => m.id === sel);

  const nuevaZona = async () => {
    const nombre = await ui.pedirTexto({ titulo: 'Nueva zona', sugerencias: ['Salón', 'Terraza', 'Barra', 'Comedor', 'Reservado'] });
    if (!nombre) return;
    try {
      const z = await post('/zonas', { nombre, orden: zonas.length + 1 });
      await cargar();
      setZonaId(z.id);
    } catch (e) { ui.error(e); }
  };

  const renombrarZona = async () => {
    const nombre = await ui.pedirTexto({ titulo: 'Renombrar zona', inicial: zona.nombre });
    if (!nombre) return;
    try { await put(`/zonas/${zona.id}`, { nombre }); cargar(); } catch (e) { ui.error(e); }
  };

  const borrarZona = async () => {
    if (!(await ui.confirmar(`¿Eliminar la zona «${zona.nombre}» y sus mesas?`, { peligro: true, si: 'Eliminar' }))) return;
    try {
      for (const m of mesasZona) await del(`/mesas/${m.id}`);
      await del(`/zonas/${zona.id}`);
      setZonaId(null);
      cargar();
    } catch (e) { ui.error(e); }
  };

  const nuevaMesa = async () => {
    const n = mesas.length + 1;
    try {
      const m = await post('/mesas', { zona_id: zonaId, nombre: String(n), capacidad: 4, forma: 'cuadrada', pos_x: 5 + (mesasZona.length % 6) * 15, pos_y: 5 + Math.floor(mesasZona.length / 6) * 22, ancho: 12, alto: 16 });
      await cargar();
      setSel(m.id);
    } catch (e) { ui.error(e); }
  };

  const guardarMesa = async (cambios) => {
    setMesas((ms) => ms.map((m) => (m.id === sel ? { ...m, ...cambios } : m)));
  };

  const persistirMesa = async () => {
    try {
      const { nombre, capacidad, forma, ancho, alto, pos_x, pos_y } = mesaSel;
      await put(`/mesas/${mesaSel.id}`, { nombre, capacidad, forma, ancho, alto, pos_x, pos_y });
      ui.aviso('Mesa guardada', 'ok');
    } catch (e) { ui.error(e); }
  };

  const borrarMesa = async () => {
    try {
      await del(`/mesas/${sel}`);
      setSel(null);
      cargar();
    } catch (e) { ui.error(e); }
  };

  // --- arrastrar mesas ---
  const inicio = (e, m) => {
    e.preventDefault();
    setSel(m.id);
    const r = plano.current.getBoundingClientRect();
    arrastre.current = { id: m.id, dx: e.clientX - (r.left + (m.pos_x / 100) * r.width), dy: e.clientY - (r.top + (m.pos_y / 100) * r.height), movido: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const mover = (e) => {
    const a = arrastre.current;
    if (!a) return;
    const r = plano.current.getBoundingClientRect();
    const m = mesas.find((x) => x.id === a.id);
    const x = Math.max(0, Math.min(100 - m.ancho, ((e.clientX - a.dx - r.left) / r.width) * 100));
    const y = Math.max(0, Math.min(100 - m.alto, ((e.clientY - a.dy - r.top) / r.height) * 100));
    a.movido = true;
    setMesas((ms) => ms.map((mm) => (mm.id === a.id ? { ...mm, pos_x: Math.round(x * 2) / 2, pos_y: Math.round(y * 2) / 2 } : mm)));
  };
  const fin = async () => {
    const a = arrastre.current;
    arrastre.current = null;
    if (!a?.movido) return;
    const m = mesas.find((x) => x.id === a.id);
    try { await put(`/mesas/${m.id}`, { pos_x: m.pos_x, pos_y: m.pos_y }); } catch (e) { ui.error(e); }
  };

  return (
    <div className="editor-sala">
      <div className="editor-principal">
        <div className="mant-cab">
          <h2>Sala y mesas</h2>
          <div className="pestanas">
            {zonas.map((z) => <button key={z.id} className={`pestana ${z.id === zonaId ? 'activa' : ''}`} onClick={() => { setZonaId(z.id); setSel(null); }}>{z.nombre}</button>)}
            <button className="pestana" onClick={nuevaZona}>＋ Zona</button>
          </div>
        </div>
        {zona ? (
          <>
            <div className="plano plano-editor" ref={plano} onPointerMove={mover} onPointerUp={fin} onPointerDown={(e) => e.target === plano.current && setSel(null)}>
              {mesasZona.map((m) => (
                <div key={m.id} className={`mesa mesa-${m.forma} mesa-libre ${sel === m.id ? 'seleccionada' : ''}`}
                  style={{ left: `${m.pos_x}%`, top: `${m.pos_y}%`, width: `${m.ancho}%`, height: `${m.alto}%`, touchAction: 'none' }}
                  onPointerDown={(e) => inicio(e, m)}>
                  <span className="mesa-nombre">{m.nombre}</span>
                  <span className="mesa-info texto-suave">{m.capacidad} pax</span>
                </div>
              ))}
            </div>
            <p className="texto-suave">Arrastra las mesas para colocarlas. Toca una mesa para editarla.</p>
          </>
        ) : <div className="vacio">Crea una zona para empezar</div>}
      </div>
      <aside className="editor-lateral">
        {zona && <>
          <button className="btn btn-primario btn-bloque" onClick={nuevaMesa}>＋ Añadir mesa</button>
          <button className="btn btn-bloque" onClick={renombrarZona}>Renombrar zona</button>
          <button className="btn btn-bloque btn-peligro" onClick={borrarZona}>Eliminar zona</button>
          <div className="tarjeta form">
            <h3>Precios en {zona.nombre}</h3>
            <Campo def={{ etiqueta: 'Recargo de zona', tipo: 'select', opcional: false, opciones: [
              { valor: 'ninguno', texto: 'Sin recargo' },
              { valor: 'porcentaje', texto: 'Porcentaje (%)' },
              { valor: 'importe', texto: 'Importe por artículo (€)' },
            ], ayuda: 'Vale para toda la carta y los menús. Un producto o menú con precio propio en esta zona manda sobre el recargo. Las cuentas abiertas no se mueven.' }}
              valor={recargoActual.tipo} onCambio={(v) => setRecargo({ ...recargoActual, tipo: v })} />
            {recargoActual.tipo !== 'ninguno' && (
              <Campo def={{ etiqueta: recargoActual.tipo === 'porcentaje' ? 'Recargo (%)' : 'Recargo por artículo (€)' }}
                valor={recargoActual.valor} onCambio={(v) => setRecargo({ ...recargoActual, valor: v })} />
            )}
            <button className="btn btn-primario btn-bloque" onClick={guardarRecargo}>Guardar recargo</button>
          </div>
        </>}
        {mesaSel && (
          <div className="tarjeta form">
            <h3>Mesa {mesaSel.nombre}</h3>
            <Campo def={{ etiqueta: 'Nombre' }} valor={mesaSel.nombre} onCambio={(v) => guardarMesa({ nombre: v })} />
            <Campo def={{ etiqueta: 'Comensales', tipo: 'numero' }} valor={mesaSel.capacidad} onCambio={(v) => guardarMesa({ capacidad: v })} />
            <Campo def={{ etiqueta: 'Forma', tipo: 'select', opciones: FORMAS, opcional: false }} valor={mesaSel.forma} onCambio={(v) => guardarMesa({ forma: v })} />
            <Campo def={{ etiqueta: 'Ancho (%)', tipo: 'numero' }} valor={mesaSel.ancho} onCambio={(v) => guardarMesa({ ancho: v })} />
            <Campo def={{ etiqueta: 'Alto (%)', tipo: 'numero' }} valor={mesaSel.alto} onCambio={(v) => guardarMesa({ alto: v })} />
            <button className="btn btn-primario btn-bloque" onClick={persistirMesa}>Guardar mesa</button>
            <button className="btn btn-peligro btn-bloque" onClick={borrarMesa}>Eliminar mesa</button>
          </div>
        )}
      </aside>
    </div>
  );
}
