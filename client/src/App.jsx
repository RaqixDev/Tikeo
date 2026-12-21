import { useEffect, useState, createContext, useContext, useCallback, useRef } from 'react';
import { getSesion, logout, onSesionCaducada, conectarTiempoReal, desconectarTiempoReal, onConexion, get } from './api';
import { useEvento, esEncargado } from './util';
import { useUI } from './componentes/ui';
import Login from './pantallas/Login';
import Sala from './pantallas/Sala';
import Barra from './pantallas/Barra';
import Cocina from './pantallas/Cocina';
import Pedido from './pantallas/Pedido';
import Caja from './pantallas/Caja';
import Tickets from './pantallas/Tickets';
import Impresion, { AvisoImpresion } from './pantallas/Impresion';
import { AvisoActualizacion } from './componentes/Actualizacion';
import Admin from './pantallas/admin/Admin';

const CtxApp = createContext(null);
export const useApp = () => useContext(CtxApp);

export default function App() {
  const ui = useUI();
  const [sesion, setSesion] = useState(getSesion());
  const [pantalla, setPantalla] = useState({ nombre: 'sala' });
  const [catalogo, setCatalogo] = useState(null);
  const [config, setConfig] = useState({});
  const [conectado, setConectado] = useState(false);

  // Si el token guardado ya no vale (p. ej. tras reinstalar), se vuelve al login sin avisar.
  // Solo se avisa si la sesión caduca mientras se estaba trabajando.
  const trabajando = useRef(false);
  useEffect(() => onSesionCaducada(() => {
    if (trabajando.current) ui.aviso('La sesión ha caducado', 'error');
    trabajando.current = false;
    setSesion(null);
    setCatalogo(null);
  }), []);
  useEffect(() => onConexion(setConectado), []);

  const cargarCatalogo = useCallback(async () => {
    const [cat, cfg] = await Promise.all([get('/catalogo'), get('/config')]);
    setCatalogo(cat);
    setConfig(cfg);
    trabajando.current = true;
  }, []);

  useEffect(() => {
    if (!sesion) return;
    conectarTiempoReal();
    cargarCatalogo().catch((e) => e.estado !== 401 && ui.error(e));
    return () => desconectarTiempoReal();
  }, [sesion]);

  useEvento(['catalogo', 'config'], () => sesion && cargarCatalogo().catch(() => {}));
  useEvento(['aviso'], (m) => ui.aviso(m.datos.mensaje, 'error', 6000));

  const salir = async () => {
    await logout();
    setSesion(null);
    setPantalla({ nombre: 'sala' });
  };

  if (!sesion) return <Login onEntrar={(s) => { setSesion(s); setPantalla({ nombre: 'sala' }); }} />;
  if (!catalogo) return <div className="cargando">Cargando…</div>;

  const usuario = sesion.usuario;
  const ir = (nombre, datos = {}) => setPantalla({ nombre, ...datos });
  const ctx = { usuario, catalogo, config, ir, recargarCatalogo: cargarCatalogo };

  const nav = [
    ['sala', 'Sala', '▦'],
    ['barra', 'Barra', '🍺'],
    ['cocina', 'Cocina', '🍳'],
    ['tickets', 'Tickets', '🧾'],
    ['caja', 'Caja', '€'],
    ...(esEncargado(usuario) ? [['admin', 'Gestión', '⚙']] : []),
  ];

  return (
    <CtxApp.Provider value={ctx}>
      <div className="app">
        <header className="barra">
          <div className="marca">Tikeo<span>{config.negocio_nombre}</span></div>
          <nav>
            {nav.map(([n, t, i]) => (
              <button key={n} className={`nav-btn ${pantalla.nombre === n || (pantalla.nombre === 'pedido' && n === (pantalla.volverA || 'sala')) ? 'activo' : ''}`} onClick={() => ir(n)}>
                <span className="nav-icono">{i}</span>{t}
              </button>
            ))}
          </nav>
          <div className="barra-der">
            <span className={`punto ${conectado ? 'ok' : 'ko'}`} title={conectado ? 'Conectado' : 'Sin conexión en tiempo real'} />
            <Reloj />
            <button className="usuario-btn" onClick={salir} title="Cerrar sesión">
              <span className="avatar" style={{ background: usuario.color }}>{usuario.nombre[0]}</span>
              {usuario.nombre}
              <span className="texto-suave">⏻</span>
            </button>
          </div>
        </header>
        <AvisoActualizacion />
        <AvisoImpresion ir={ir} />
        <main className="contenido">
          {pantalla.nombre === 'sala' && <Sala />}
          {pantalla.nombre === 'barra' && <Barra />}
          {pantalla.nombre === 'cocina' && <Cocina />}
          {pantalla.nombre === 'impresion' && <Impresion />}
          {pantalla.nombre === 'pedido' && <Pedido key={pantalla.pedidoId} pedidoId={pantalla.pedidoId} volverA={pantalla.volverA || 'sala'} />}
          {pantalla.nombre === 'caja' && <Caja />}
          {pantalla.nombre === 'tickets' && <Tickets />}
          {pantalla.nombre === 'admin' && <Admin />}
        </main>
      </div>
    </CtxApp.Provider>
  );
}

function Reloj() {
  const [t, setT] = useState(new Date());
  useEffect(() => {
    const i = setInterval(() => setT(new Date()), 10000);
    return () => clearInterval(i);
  }, []);
  return <span className="reloj">{t.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })}</span>;
}
