import { useState } from 'react';
import { get, post, put, del } from '../../api';
import { Modal, useUI } from '../../componentes/ui';
import { useDatos, euros, eurosSin, aCentimos } from '../../util';

export const PALETA = ['#1c7ed6', '#2f9e44', '#e8590c', '#c2255c', '#845ef7', '#f08c00', '#0c8599', '#5c940d', '#d6336c', '#495057', '#7048e8', '#e03131'];

// Campo de formulario según su tipo
export function Campo({ def, valor, onCambio, datos }) {
  const { tipo = 'texto', etiqueta, opciones, ayuda } = def;
  let control;
  if (tipo === 'bool') {
    control = (
      <button type="button" className={`interruptor ${valor ? 'on' : ''}`} onClick={() => onCambio(valor ? 0 : 1)}>
        <span />{valor ? 'Sí' : 'No'}
      </button>
    );
  } else if (tipo === 'color') {
    control = (
      <div className="paleta">
        {PALETA.map((c) => <button type="button" key={c} className={`color ${valor === c ? 'activo' : ''}`} style={{ background: c }} onClick={() => onCambio(c)} />)}
        <input type="color" value={valor || '#4f7cff'} onChange={(e) => onCambio(e.target.value)} />
        {def.opcional && <button type="button" className="btn btn-peq" onClick={() => onCambio(null)}>Ninguno</button>}
      </div>
    );
  } else if (tipo === 'select') {
    const ops = typeof opciones === 'function' ? opciones(datos) : opciones;
    control = (
      <select className="campo" value={valor ?? ''} onChange={(e) => onCambio(e.target.value === '' ? null : isNaN(e.target.value) ? e.target.value : Number(e.target.value))}>
        {def.opcional !== false && <option value="">—</option>}
        {ops.map((o) => <option key={o.valor} value={o.valor}>{o.texto}</option>)}
      </select>
    );
  } else if (tipo === 'multi') {
    const ops = typeof opciones === 'function' ? opciones(datos) : opciones;
    const sel = valor || [];
    control = (
      <div className="chips">
        {ops.map((o) => (
          <button type="button" key={o.valor} className={`chip ${sel.includes(o.valor) ? 'activo' : ''}`}
            onClick={() => onCambio(sel.includes(o.valor) ? sel.filter((x) => x !== o.valor) : [...sel, o.valor])}>{o.texto}</button>
        ))}
      </div>
    );
  } else if (tipo === 'euros') {
    control = <input className="campo" inputMode="decimal" value={valor} onChange={(e) => onCambio(e.target.value)} />;
  } else if (tipo === 'numero') {
    control = <input className="campo" type="number" step="any" value={valor ?? ''} onChange={(e) => onCambio(e.target.value === '' ? null : Number(e.target.value))} />;
  } else if (tipo === 'area') {
    control = <textarea className="campo" rows={3} value={valor ?? ''} onChange={(e) => onCambio(e.target.value)} />;
  } else {
    control = <input className="campo" type={tipo === 'pin' ? 'password' : 'text'} inputMode={tipo === 'pin' ? 'numeric' : undefined}
      value={valor ?? ''} onChange={(e) => onCambio(e.target.value)} placeholder={def.placeholder} />;
  }
  return (
    <label className="form-campo">
      <span className="form-etiqueta">{etiqueta}</span>
      {control}
      {ayuda && <small className="texto-suave">{ayuda}</small>}
    </label>
  );
}

// Lista + formulario genérico para una tabla del CRUD.
export default function Mantenimiento({ tabla, titulo, columnas, campos, nuevo = {}, filtro, eventos = [], extraFila, ordenar }) {
  const ui = useUI();
  const [filas, recargar] = useDatos(() => get(`/${tabla}?todos=1`), [tabla], eventos);
  const [editando, setEditando] = useState(null);
  const [busqueda, setBusqueda] = useState('');
  const [verInactivos, setVerInactivos] = useState(false);

  const campoActivo = filas?.[0] && 'activa' in filas[0] ? 'activa' : 'activo';

  const abrir = (fila) => {
    const datos = { ...nuevo, ...(fila || {}) };
    for (const c of campos) if (c.tipo === 'euros') datos[c.campo] = datos[c.campo] == null ? (c.opcional ? '' : eurosSin(0)) : eurosSin(datos[c.campo]);
    setEditando({ id: fila?.id, datos });
  };

  const guardar = async () => {
    const d = { ...editando.datos };
    for (const c of campos) if (c.tipo === 'euros') d[c.campo] = c.opcional && (d[c.campo] === '' || d[c.campo] == null) ? null : aCentimos(d[c.campo]);
    try {
      if (editando.id) await put(`/${tabla}/${editando.id}`, d);
      else await post(`/${tabla}`, d);
      ui.aviso('Guardado', 'ok');
      setEditando(null);
      recargar();
    } catch (e) { ui.error(e); }
  };

  const eliminar = async () => {
    if (!(await ui.confirmar('Se desactivará y dejará de aparecer en el TPV. El histórico se conserva.', { titulo: 'Desactivar', si: 'Desactivar', peligro: true }))) return;
    try {
      await del(`/${tabla}/${editando.id}`);
      setEditando(null);
      recargar();
    } catch (e) { ui.error(e); }
  };

  if (!filas) return <div className="cargando">Cargando…</div>;
  let visibles = filas.filter((f) => verInactivos || f[campoActivo] !== 0);
  if (filtro) visibles = visibles.filter(filtro);
  if (busqueda) visibles = visibles.filter((f) => JSON.stringify(f).toLowerCase().includes(busqueda.toLowerCase()));
  if (ordenar) visibles = [...visibles].sort(ordenar);

  return (
    <div className="mant">
      <div className="mant-cab">
        <h2>{titulo}</h2>
        <input className="campo" placeholder="Buscar…" value={busqueda} onChange={(e) => setBusqueda(e.target.value)} />
        <label className="check"><input type="checkbox" checked={verInactivos} onChange={(e) => setVerInactivos(e.target.checked)} /> Ver desactivados</label>
        <button className="btn btn-primario" onClick={() => abrir(null)}>＋ Nuevo</button>
      </div>
      <div className="tabla-scroll">
        <table className="tabla">
          <thead><tr>{columnas.map((c) => <th key={c.titulo} className={c.num ? 'num' : ''}>{c.titulo}</th>)}</tr></thead>
          <tbody>
            {visibles.map((f) => (
              <tr key={f.id} onClick={() => abrir(f)} className={f[campoActivo] === 0 ? 'anulado' : ''}>
                {columnas.map((c) => <td key={c.titulo} className={c.num ? 'num' : ''}>{c.valor(f)}</td>)}
              </tr>
            ))}
            {visibles.length === 0 && <tr><td colSpan={columnas.length} className="vacio">Sin registros</td></tr>}
          </tbody>
        </table>
      </div>
      {editando && (
        <Modal titulo={editando.id ? `Editar: ${editando.datos.nombre || ''}` : `Nuevo (${titulo.toLowerCase()})`} onCerrar={() => setEditando(null)} ancho={640}
          pie={<>
            {editando.id && editando.datos[campoActivo] !== 0 && <button className="btn btn-peligro" onClick={eliminar}>Desactivar</button>}
            {editando.id && editando.datos[campoActivo] === 0 && (
              <button className="btn" onClick={() => setEditando({ ...editando, datos: { ...editando.datos, [campoActivo]: 1 } })}>Reactivar</button>
            )}
            <span style={{ flex: 1 }} />
            <button className="btn" onClick={() => setEditando(null)}>Cancelar</button>
            <button className="btn btn-primario" onClick={guardar}>Guardar</button>
          </>}>
          <div className="form">
            {campos.filter((c) => !c.si || c.si(editando.datos)).map((c) => (
              <Campo key={c.campo} def={c} valor={editando.datos[c.campo]} datos={editando.datos}
                onCambio={(v) => setEditando((e) => ({ ...e, datos: { ...e.datos, [c.campo]: v } }))} />
            ))}
            {extraFila && extraFila(editando)}
          </div>
        </Modal>
      )}
    </div>
  );
}

export const colorPunto = (c) => <span className="punto-color" style={{ background: c || 'transparent' }} />;
export const si = (v) => (v ? '✓' : '');
export { euros };
