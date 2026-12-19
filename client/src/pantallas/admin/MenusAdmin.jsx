import { useState } from 'react';
import { get, post, put, del } from '../../api';
import { useApp } from '../../App';
import { Modal, useUI } from '../../componentes/ui';
import { useDatos, euros, eurosSin, aCentimos } from '../../util';
import { DIAS_MENU, textoFranja } from '../Menus';

// Gestión → Menús (encargado): lista con franja y estado, editor completo
// (precio/IVA/días/horas/orden, grupos por tiempo obligatorio u opcional
// y productos incluidos con suplemento), duplicar y desactivar.

const TIEMPOS = [
  { valor: 0, texto: 'Bebidas' },
  { valor: 1, texto: '1º' },
  { valor: 2, texto: '2º' },
  { valor: 3, texto: 'Postre' },
];
const GRUPOS_DEFECTO = [
  { nombre: 'Bebida', tiempo: 0, obligatorio: 0 },
  { nombre: 'Primero', tiempo: 1, obligatorio: 1 },
  { nombre: 'Segundo', tiempo: 2, obligatorio: 1 },
  { nombre: 'Postre', tiempo: 3, obligatorio: 0 },
];

const grupoVacio = (g = {}) => ({
  nombre: g.nombre || '', tiempo: g.tiempo ?? 1, obligatorio: g.obligatorio ? 1 : 0,
  productos: (g.productos || []).map((p) => ({
    producto_id: p.producto_id, nombre: p.nombre, suplemento: eurosSin(p.suplemento || 0),
  })),
});

export default function MenusAdmin() {
  const ui = useUI();
  const [menus, recargar] = useDatos(() => get('/menus?todos=1'), [], ['catalogo']);
  const [editando, setEditando] = useState(null); // menú en edición (o nuevo)
  const [verInactivos, setVerInactivos] = useState(true);

  if (!menus) return <div className="cargando">Cargando menús…</div>;
  const visibles = menus.filter((m) => verInactivos || m.activo);

  const nuevo = () => setEditando({
    id: null, nombre: '', precio: '14,50', impuesto_pct: 10, activo: 1,
    dias: [1, 2, 3, 4, 5], todoElDia: false, hora_desde: '13:00', hora_hasta: '16:00', orden: 0, precios_zona: {},
    grupos: GRUPOS_DEFECTO.map(grupoVacio),
  });

  const abrir = (m) => setEditando({
    id: m.id, nombre: m.nombre, precio: eurosSin(m.precio), impuesto_pct: m.impuesto_pct,
    activo: m.activo ? 1 : 0,
    dias: String(m.dias || '').split(',').map(Number).filter((d) => d >= 1 && d <= 7),
    todoElDia: !m.hora_desde || !m.hora_hasta,
    hora_desde: m.hora_desde || '13:00', hora_hasta: m.hora_hasta || '16:00',
    orden: m.orden || 0,
    precios_zona: Object.fromEntries(Object.entries(m.precios_zona || {}).map(([z, v]) => [z, eurosSin(v)])),
    grupos: (m.grupos || []).map(grupoVacio),
  });

  const duplicar = async (m) => {
    try {
      const copia = await post(`/menus/${m.id}/duplicar`);
      ui.aviso(`«${copia.nombre}» creado desactivado: edítalo y actívalo cuando esté listo`, 'ok', 6000);
      await recargar();
      abrir(copia);
    } catch (e) { ui.error(e); }
  };

  return (
    <div className="mant">
      <div className="mant-cab">
        <h2>Menús del día</h2>
        <label className="check">
          <input type="checkbox" checked={verInactivos} onChange={(e) => setVerInactivos(e.target.checked)} />
          Ver desactivados
        </label>
        <button className="btn btn-primario" onClick={nuevo}>＋ Nuevo menú</button>
      </div>
      <p className="texto-suave menus-admin-ayuda">
        Precio cerrado con elecciones por grupo (bebida, 1º, 2º, postre), suplemento opcional por plato
        y franja de días y horas en que se ofrece. Fuera de franja solo lo fuerza un encargado y queda en auditoría.
      </p>
      <div className="tabla-scroll">
        <table className="tabla">
          <thead>
            <tr><th>Nombre</th><th className="num">Precio</th><th>Franja</th><th>Grupos</th><th>Estado</th><th className="num">Orden</th><th /></tr>
          </thead>
          <tbody>
            {visibles.map((m) => (
              <tr key={m.id} onClick={() => abrir(m)} className={m.activo ? '' : 'anulado'}>
                <td>🍽 {m.nombre}</td>
                <td className="num">{euros(m.precio)}</td>
                <td>{textoFranja(m)}</td>
                <td>{(m.grupos || []).map((g) => `${g.nombre} (${g.productos.length})`).join(' · ') || '—'}</td>
                <td>{!m.activo ? 'Desactivado' : m.disponible_ahora ? '✓ Se ofrece ahora' : 'Fuera de franja'}</td>
                <td className="num">{m.orden}</td>
                <td>
                  <button className="btn btn-peq" onClick={(e) => { e.stopPropagation(); duplicar(m); }}>⧉ Duplicar</button>
                </td>
              </tr>
            ))}
            {visibles.length === 0 && (
              <tr><td colSpan={7} className="vacio">No hay menús. Crea el primero con «＋ Nuevo menú».</td></tr>
            )}
          </tbody>
        </table>
      </div>
      {editando && (
        <EditorMenu
          menu={editando}
          onCerrar={() => setEditando(null)}
          onGuardado={async () => { setEditando(null); await recargar(); }}
          onDuplicar={editando.id ? () => duplicar(editando) : null}
        />
      )}
    </div>
  );
}

function EditorMenu({ menu: inicial, onCerrar, onGuardado, onDuplicar }) {
  const { catalogo } = useApp();
  const ui = useUI();
  const [d, setD] = useState(inicial);
  const [guardando, setGuardando] = useState(false);
  const set = (cambios) => setD((x) => ({ ...x, ...cambios }));
  const setGrupo = (i, cambios) => setD((x) => ({
    ...x, grupos: x.grupos.map((g, j) => (j === i ? { ...g, ...cambios } : g)),
  }));

  const moverGrupo = (i, delta) => {
    const j = i + delta;
    if (j < 0 || j >= d.grupos.length) return;
    const grupos = [...d.grupos];
    [grupos[i], grupos[j]] = [grupos[j], grupos[i]];
    set({ grupos });
  };

  const validar = () => {
    if (!d.nombre.trim()) return 'Ponle un nombre al menú';
    if (!(aCentimos(d.precio) >= 0) || d.precio === '') return 'El precio debe ser 0 € o más';
    if (!d.dias.length) return 'Elige al menos un día de la semana';
    if (!d.todoElDia && (!d.hora_desde || !d.hora_hasta)) return 'Indica hora de inicio y de fin, o marca «todo el día»';
    if (!d.todoElDia && d.hora_desde === d.hora_hasta) return 'La hora de inicio y la de fin no pueden ser la misma';
    if (!d.grupos.length) return 'El menú necesita al menos un grupo (bebida, primero, segundo, postre…)';
    for (const g of d.grupos) {
      if (!g.nombre.trim()) return 'Todos los grupos necesitan nombre';
      if (!g.productos.length) return `El grupo «${g.nombre}» necesita al menos un producto`;
    }
    return '';
  };

  const guardar = async () => {
    const problema = validar();
    if (problema) return ui.aviso(problema, 'error');
    const cuerpo = {
      nombre: d.nombre.trim(),
      precio: aCentimos(d.precio),
      impuesto_pct: Number(d.impuesto_pct) || 0,
      activo: d.activo ? 1 : 0,
      dias: [...d.dias].sort((a, b) => a - b),
      hora_desde: d.todoElDia ? null : d.hora_desde,
      hora_hasta: d.todoElDia ? null : d.hora_hasta,
      orden: Number(d.orden) || 0,
      precios_zona: Object.fromEntries((catalogo.zonas || []).map((z) => [
        z.id, d.precios_zona?.[z.id] === '' || d.precios_zona?.[z.id] == null ? null : aCentimos(d.precios_zona[z.id]),
      ])),
      grupos: d.grupos.map((g, i) => ({
        nombre: g.nombre.trim(), tiempo: Number(g.tiempo), obligatorio: g.obligatorio ? 1 : 0, orden: i,
        productos: g.productos.map((p, j) => ({
          producto_id: p.producto_id, suplemento: Math.max(0, aCentimos(p.suplemento || 0)), orden: j,
        })),
      })),
    };
    setGuardando(true);
    try {
      if (d.id) await put(`/menus/${d.id}`, cuerpo);
      else await post('/menus', cuerpo);
      ui.aviso('Menú guardado', 'ok');
      onGuardado();
    } catch (e) {
      ui.error(e);
    } finally {
      setGuardando(false);
    }
  };

  const desactivar = async () => {
    if (!(await ui.confirmar('Se desactivará y dejará de ofrecerse en el TPV. El histórico se conserva y podrás reactivarlo.', { titulo: 'Desactivar menú', si: 'Desactivar', peligro: true }))) return;
    try {
      await del(`/menus/${d.id}`);
      ui.aviso('Menú desactivado', 'ok');
      onGuardado();
    } catch (e) { ui.error(e); }
  };

  return (
    <Modal titulo={d.id ? `Editar menú: ${inicial.nombre}` : 'Nuevo menú'} onCerrar={onCerrar} ancho={940} clase="modal-editor-menu"
      pie={(
        <>
          {d.id && d.activo === 1 && <button className="btn btn-peligro" onClick={desactivar}>Desactivar</button>}
          {d.id && d.activo === 0 && <button className="btn" onClick={() => set({ activo: 1 })}>Reactivar (al guardar)</button>}
          {onDuplicar && <button className="btn" onClick={onDuplicar}>⧉ Duplicar</button>}
          <span style={{ flex: 1 }} />
          <button className="btn" onClick={onCerrar}>Cancelar</button>
          <button className="btn btn-primario" disabled={guardando} onClick={guardar}>{guardando ? 'Guardando…' : 'Guardar menú'}</button>
        </>
      )}>
      <div className="editor-menu">
        <div className="editor-menu-fila">
          <label className="form-campo editor-menu-nombre">
            <span className="form-etiqueta">Nombre</span>
            <input className="campo" value={d.nombre} placeholder="Menú del día"
              onChange={(e) => set({ nombre: e.target.value })} />
          </label>
          <label className="form-campo">
            <span className="form-etiqueta">Precio cerrado (€, IVA incluido)</span>
            <input className="campo" inputMode="decimal" value={d.precio}
              onChange={(e) => set({ precio: e.target.value })} />
          </label>
          <label className="form-campo">
            <span className="form-etiqueta">IVA del menú</span>
            <select className="campo" value={d.impuesto_pct} onChange={(e) => set({ impuesto_pct: Number(e.target.value) })}>
              {[...new Set([d.impuesto_pct, ...(catalogo.impuestos || []).map((i) => i.porcentaje)])]
                .sort((a, b) => a - b)
                .map((pct) => <option key={pct} value={pct}>{pct} %</option>)}
            </select>
          </label>
          <label className="form-campo editor-menu-orden">
            <span className="form-etiqueta">Orden</span>
            <input className="campo" type="number" value={d.orden}
              onChange={(e) => set({ orden: e.target.value })} />
          </label>
          <div className="form-campo">
            <span className="form-etiqueta">Activo</span>
            <button type="button" className={`interruptor ${d.activo ? 'on' : ''}`}
              onClick={() => set({ activo: d.activo ? 0 : 1 })}>
              <span />{d.activo ? 'Sí' : 'No'}
            </button>
          </div>
        </div>

        <div className="editor-menu-fila">
          <div className="form-campo">
            <span className="form-etiqueta">Días en que se ofrece</span>
            <div className="chips editor-menu-dias">
              {DIAS_MENU.map((dia, i) => (
                <button key={dia} type="button"
                  className={`chip ${d.dias.includes(i + 1) ? 'activo' : ''}`}
                  onClick={() => set({ dias: d.dias.includes(i + 1) ? d.dias.filter((x) => x !== i + 1) : [...d.dias, i + 1] })}>
                  {dia}
                </button>
              ))}
              <button type="button" className="chip" onClick={() => set({ dias: [1, 2, 3, 4, 5] })}>L–V</button>
              <button type="button" className="chip" onClick={() => set({ dias: [1, 2, 3, 4, 5, 6, 7] })}>Todos</button>
            </div>
          </div>
          <div className="form-campo">
            <span className="form-etiqueta">Franja horaria</span>
            <div className="editor-menu-horas">
              <button type="button" className={`interruptor ${d.todoElDia ? 'on' : ''}`}
                onClick={() => set({ todoElDia: !d.todoElDia })}>
                <span />Todo el día
              </button>
              {!d.todoElDia && (
                <>
                  <input className="campo editor-menu-hora" type="time" value={d.hora_desde}
                    onChange={(e) => set({ hora_desde: e.target.value })} aria-label="Hora desde" />
                  <span className="texto-suave">a</span>
                  <input className="campo editor-menu-hora" type="time" value={d.hora_hasta}
                    onChange={(e) => set({ hora_hasta: e.target.value })} aria-label="Hora hasta" />
                </>
              )}
            </div>
            <small className="texto-suave">La hora de fin no se incluye (13:00–16:00 deja de ofrecerse a las 16:00).</small>
          </div>
        </div>

        <div className="editor-menu-fila">
          {(catalogo.zonas || []).map((z) => (
            <label key={z.id} className="form-campo">
              <span className="form-etiqueta">Precio en {z.nombre} (€)</span>
              <input className="campo" inputMode="decimal" placeholder="Vacío = recargo de zona"
                value={d.precios_zona?.[z.id] ?? ''}
                onChange={(e) => set({ precios_zona: { ...(d.precios_zona || {}), [z.id]: e.target.value } })} />
            </label>
          ))}
        </div>
        <small className="texto-suave">Precio propio del menú por zona; vacío aplica el recargo de la zona. Los suplementos no cambian.</small>

        <h3 className="editor-menu-titulo">Grupos del menú (una elección por grupo)</h3>
        {d.grupos.map((g, i) => (
          <GrupoEditor key={i} grupo={g} indice={i} total={d.grupos.length}
            onCambio={(cambios) => setGrupo(i, cambios)}
            onMover={(delta) => moverGrupo(i, delta)}
            onQuitar={() => set({ grupos: d.grupos.filter((_, j) => j !== i) })} />
        ))}
        <button className="btn" onClick={() => set({ grupos: [...d.grupos, grupoVacio({ nombre: '', tiempo: 1, obligatorio: 1 })] })}>
          ＋ Añadir grupo
        </button>
      </div>
    </Modal>
  );
}

function GrupoEditor({ grupo, indice, total, onCambio, onMover, onQuitar }) {
  const { catalogo } = useApp();
  const [busqueda, setBusqueda] = useState('');
  const incluidos = new Set(grupo.productos.map((p) => p.producto_id));
  const resultados = busqueda.trim()
    ? catalogo.productos
      .filter((p) => p.nombre.toLowerCase().includes(busqueda.trim().toLowerCase()) && !incluidos.has(p.id))
      .slice(0, 24)
    : [];
  const familiaDe = (id) => catalogo.familias.find((f) => f.id === id)?.nombre;

  const anadirProducto = (p) => {
    onCambio({ productos: [...grupo.productos, { producto_id: p.id, nombre: p.nombre, suplemento: '0,00' }] });
    setBusqueda('');
  };
  const setProducto = (j, cambios) => onCambio({
    productos: grupo.productos.map((p, k) => (k === j ? { ...p, ...cambios } : p)),
  });

  return (
    <section className="editor-grupo">
      <div className="editor-grupo-cab">
        <input className="campo editor-grupo-nombre" value={grupo.nombre} placeholder="Nombre del grupo (Bebida, Primero…)"
          onChange={(e) => onCambio({ nombre: e.target.value })} aria-label="Nombre del grupo" />
        <label className="editor-grupo-campo">
          Tiempo
          <select className="campo" value={grupo.tiempo} onChange={(e) => onCambio({ tiempo: Number(e.target.value) })}>
            {TIEMPOS.map((t) => <option key={t.valor} value={t.valor}>{t.texto}</option>)}
          </select>
        </label>
        <button type="button" className={`interruptor ${grupo.obligatorio ? 'on' : ''}`}
          onClick={() => onCambio({ obligatorio: grupo.obligatorio ? 0 : 1 })}
          title="Obligatorio: hay que elegir un plato. Opcional: se puede pedir «sin» este grupo, sin descuento.">
          <span />{grupo.obligatorio ? 'Obligatorio' : 'Opcional'}
        </button>
        <span style={{ flex: 1 }} />
        <button className="btn btn-peq" disabled={indice === 0} onClick={() => onMover(-1)} title="Subir grupo">↑</button>
        <button className="btn btn-peq" disabled={indice === total - 1} onClick={() => onMover(1)} title="Bajar grupo">↓</button>
        <button className="btn btn-peq btn-peligro" onClick={onQuitar}>Quitar grupo</button>
      </div>

      {grupo.productos.length === 0 && (
        <p className="texto-suave editor-grupo-vacio">Sin productos todavía: busca abajo y toca para incluirlos.</p>
      )}
      <div className="editor-grupo-productos">
        {grupo.productos.map((p, j) => (
          <div key={p.producto_id} className="editor-grupo-producto">
            <span className="editor-grupo-producto-nombre">{p.nombre}</span>
            <label className="editor-grupo-suplemento">
              Suplemento €
              <input className="campo" inputMode="decimal" value={p.suplemento}
                onChange={(e) => setProducto(j, { suplemento: e.target.value })}
                aria-label={`Suplemento de ${p.nombre}`} />
            </label>
            <button className="btn btn-peq" title="Quitar del grupo"
              onClick={() => onCambio({ productos: grupo.productos.filter((_, k) => k !== j) })}>✕</button>
          </div>
        ))}
      </div>

      <div className="editor-grupo-buscar">
        <input className="campo" placeholder="🔍 Buscar producto de la carta para incluirlo…"
          value={busqueda} onChange={(e) => setBusqueda(e.target.value)} />
        {busqueda.trim() && (
          <div className="editor-grupo-resultados">
            {resultados.map((p) => (
              <button key={p.id} className="chip" onClick={() => anadirProducto(p)}>
                ＋ {p.nombre}{familiaDe(p.familia_id) ? ` · ${familiaDe(p.familia_id)}` : ''}{p.disponible ? '' : ' (agotado)'}
              </button>
            ))}
            {resultados.length === 0 && <span className="texto-suave">Ningún producto coincide (o ya está incluido).</span>}
          </div>
        )}
      </div>
    </section>
  );
}
