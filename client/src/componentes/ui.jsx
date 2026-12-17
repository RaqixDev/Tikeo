import { createContext, useContext, useState, useCallback, useRef, useEffect } from 'react';

const Ctx = createContext(null);
export const useUI = () => useContext(Ctx);

export function Modal({ titulo, onCerrar, children, ancho = 520, pie, clase = '' }) {
  useEffect(() => {
    const tecla = (e) => e.key === 'Escape' && onCerrar?.();
    window.addEventListener('keydown', tecla);
    return () => window.removeEventListener('keydown', tecla);
  }, [onCerrar]);
  return (
    <div className="modal-fondo" onPointerDown={(e) => e.target === e.currentTarget && onCerrar?.()}>
      <div className={`modal ${clase}`} style={{ width: ancho }}>
        {titulo && (
          <div className="modal-cab">
            <h2>{titulo}</h2>
            {onCerrar && <button className="btn-icono" onClick={onCerrar} aria-label="Cerrar">✕</button>}
          </div>
        )}
        <div className="modal-cuerpo">{children}</div>
        {pie && <div className="modal-pie">{pie}</div>}
      </div>
    </div>
  );
}

// Teclado numérico táctil. `valor` es texto; admite coma decimal si `decimales`.
// Con `seleccionarAlAbrir`, un valor ya presente nace seleccionado: la primera
// tecla numérica o la coma lo sustituye entero, sin tener que borrarlo a mano.
export function Teclado({ valor, onCambio, decimales = false, onAceptar, extra, seleccionarAlAbrir = false, seleccionado: selProp, onSeleccion }) {
  const [selInterno, setSelInterno] = useState(seleccionarAlAbrir && valor !== '');
  const seleccionado = selProp ?? selInterno;
  const marcarSeleccion = (v) => { setSelInterno(v); onSeleccion?.(v); };
  const pulsar = (t) => {
    if (seleccionado) {
      if (/^[0-9]$/.test(t)) { marcarSeleccion(false); return onCambio(t); }
      if (t === ',' && decimales) { marcarSeleccion(false); return onCambio('0,'); }
      if (t === '⌫' || t === 'C') { marcarSeleccion(false); return onCambio(''); }
    }
    if (t === '⌫') return onCambio(valor.slice(0, -1));
    if (t === 'C') return onCambio('');
    if (t === ',') {
      if (!decimales || valor.includes(',')) return;
      return onCambio((valor || '0') + ',');
    }
    if (decimales && valor.includes(',') && valor.split(',')[1].length >= 2) return;
    if (valor.length >= 9) return;
    onCambio(valor === '0' ? t : valor + t);
  };
  useEffect(() => {
    const tecla = (e) => {
      if (/^[0-9]$/.test(e.key)) pulsar(e.key);
      else if (e.key === 'Backspace') pulsar('⌫');
      else if (e.key === ',' || e.key === '.') pulsar(',');
      else if (e.key === 'Enter' && onAceptar) onAceptar();
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', tecla);
    return () => window.removeEventListener('keydown', tecla);
  });
  const teclas = ['7', '8', '9', '4', '5', '6', '1', '2', '3', decimales ? ',' : 'C', '0', '⌫'];
  return (
    <div className="teclado">
      {teclas.map((t) => (
        <button key={t} className={`tecla ${t === '⌫' || t === 'C' ? 'tecla-sec' : ''}`} onClick={() => pulsar(t)}>{t}</button>
      ))}
      {extra}
    </div>
  );
}

function DialogoNumero({ titulo, mensaje, inicial = '', decimales, sufijo, onFin }) {
  const [v, setV] = useState(String(inicial));
  const [seleccionado, setSeleccionado] = useState(String(inicial) !== '');
  const aceptar = () => onFin(v === '' ? null : v);
  return (
    <Modal titulo={titulo} onCerrar={() => onFin(undefined)} ancho={380}
      pie={<>
        <button className="btn" onClick={() => onFin(undefined)}>Cancelar</button>
        <button className="btn btn-primario" onClick={aceptar}>Aceptar</button>
      </>}>
      {mensaje && <p className="texto-suave">{mensaje}</p>}
      <div className={`visor ${seleccionado ? 'visor-seleccionado' : ''}`}><span className="visor-valor">{v || '0'}</span>{sufijo && <span className="visor-sufijo">{sufijo}</span>}</div>
      <Teclado valor={v} onCambio={setV} decimales={decimales} onAceptar={aceptar} seleccionado={seleccionado} onSeleccion={setSeleccionado} />
    </Modal>
  );
}

function DialogoTexto({ titulo, mensaje, inicial = '', sugerencias = [], multilinea, onFin }) {
  const [v, setV] = useState(inicial);
  const ref = useRef();
  useEffect(() => ref.current?.focus(), []);
  return (
    <Modal titulo={titulo} onCerrar={() => onFin(undefined)} ancho={520}
      pie={<>
        <button className="btn" onClick={() => onFin(undefined)}>Cancelar</button>
        <button className="btn btn-primario" onClick={() => onFin(v)}>Aceptar</button>
      </>}>
      {mensaje && <p className="texto-suave">{mensaje}</p>}
      {multilinea
        ? <textarea ref={ref} className="campo" rows={4} value={v} onChange={(e) => setV(e.target.value)} />
        : <input ref={ref} className="campo" value={v} onChange={(e) => setV(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && onFin(v)} />}
      {sugerencias.length > 0 && (
        <div className="chips">
          {sugerencias.map((s) => (
            <button key={s} className="chip" onClick={() => setV(v ? `${v}, ${s}` : s)}>{s}</button>
          ))}
        </div>
      )}
    </Modal>
  );
}

export function VistaTicket({ texto, titulo = 'Ticket', onCerrar, acciones }) {
  return (
    <Modal titulo={titulo} onCerrar={onCerrar} ancho={480}
      pie={<>{acciones}<button className="btn btn-primario" onClick={onCerrar}>Cerrar</button></>}>
      <pre className="papel">{texto}</pre>
    </Modal>
  );
}

export function ProveedorUI({ children }) {
  const [avisos, setAvisos] = useState([]);
  const [dialogo, setDialogo] = useState(null);

  const aviso = useCallback((mensaje, tipo = 'info', ms = 3500) => {
    const id = Math.random();
    setAvisos((a) => [...a, { id, mensaje, tipo }]);
    setTimeout(() => setAvisos((a) => a.filter((x) => x.id !== id)), ms);
  }, []);

  const error = useCallback((e) => aviso(e?.message || String(e), 'error', 5000), [aviso]);

  const abrir = (tipo, props) => new Promise((resolve) => setDialogo({ tipo, props, resolve }));
  const cerrar = (r) => { dialogo?.resolve(r); setDialogo(null); };

  const ui = {
    aviso,
    error,
    confirmar: (mensaje, { titulo = 'Confirmar', si = 'Sí', peligro = false } = {}) => abrir('confirmar', { mensaje, titulo, si, peligro }),
    pedirNumero: (props) => abrir('numero', props),
    pedirTexto: (props) => abrir('texto', props),
    verTicket: (texto, titulo) => abrir('ticket', { texto, titulo }),
  };

  return (
    <Ctx.Provider value={ui}>
      {children}
      {dialogo?.tipo === 'confirmar' && (
        <Modal titulo={dialogo.props.titulo} onCerrar={() => cerrar(false)} ancho={440}
          pie={<>
            <button className="btn" onClick={() => cerrar(false)}>Cancelar</button>
            <button className={`btn ${dialogo.props.peligro ? 'btn-peligro' : 'btn-primario'}`} onClick={() => cerrar(true)}>{dialogo.props.si}</button>
          </>}>
          <p className="texto-grande">{dialogo.props.mensaje}</p>
        </Modal>
      )}
      {dialogo?.tipo === 'numero' && <DialogoNumero {...dialogo.props} onFin={cerrar} />}
      {dialogo?.tipo === 'texto' && <DialogoTexto {...dialogo.props} onFin={cerrar} />}
      {dialogo?.tipo === 'ticket' && <VistaTicket {...dialogo.props} onCerrar={() => cerrar()} />}
      <div className="avisos">
        {avisos.map((a) => <div key={a.id} className={`aviso aviso-${a.tipo}`}>{a.mensaje}</div>)}
      </div>
    </Ctx.Provider>
  );
}
