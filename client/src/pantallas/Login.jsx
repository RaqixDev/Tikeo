import { useEffect, useState } from 'react';
import { get, login } from '../api';
import { Teclado, useUI } from '../componentes/ui';

export default function Login({ onEntrar }) {
  const ui = useUI();
  const [usuarios, setUsuarios] = useState([]);
  const [info, setInfo] = useState(null);
  const [elegido, setElegido] = useState(null);
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [sinServidor, setSinServidor] = useState(false);

  const cargar = () =>
    Promise.all([get('/auth/usuarios'), get('/info')])
      .then(([u, i]) => { setUsuarios(u); setInfo(i); setSinServidor(false); })
      .catch(() => setSinServidor(true));

  useEffect(() => { cargar(); }, []);
  useEffect(() => {
    if (!sinServidor) return;
    const t = setInterval(cargar, 3000);
    return () => clearInterval(t);
  }, [sinServidor]);

  const entrar = async (p = pin) => {
    if (!p) return;
    try {
      const s = await login(elegido?.id, p);
      onEntrar(s);
    } catch (e) {
      setError(e.message);
      setPin('');
      if (e.estado !== 401) ui.error(e);
    }
  };

  const cambiar = (v) => {
    setError('');
    setPin(v);
    // Entrada automática al llegar a 4 dígitos (los PIN son de 4 a 8)
    if (elegido && v.length === 4) entrar(v);
  };

  return (
    <div className="login">
      <div className="login-panel">
        <div className="login-marca">
          <div className="logo">Tikeo</div>
          <div className="texto-suave">{info?.negocio || 'TPV'}</div>
        </div>
        {sinServidor && <div className="aviso aviso-error">No se puede conectar con el servidor. Reintentando…</div>}
        <div className="login-cuerpo">
          <div className="login-usuarios">
            {usuarios.map((u) => (
              <button key={u.id} className={`usuario-tile ${elegido?.id === u.id ? 'activo' : ''}`} onClick={() => { setElegido(u); setPin(''); setError(''); }}>
                <span className="avatar grande" style={{ background: u.color }}>{u.nombre[0]}</span>
                <span>{u.nombre}</span>
              </button>
            ))}
          </div>
          <div className="login-pin">
            <div className="texto-suave">{elegido ? `PIN de ${elegido.nombre}` : 'Elige tu usuario o teclea tu PIN'}</div>
            <div className={`pin-puntos ${error ? 'error' : ''}`}>
              {Array.from({ length: Math.max(4, pin.length) }).map((_, i) => <span key={i} className={i < pin.length ? 'lleno' : ''} />)}
            </div>
            <div className="error-texto">{error || ' '}</div>
            <Teclado valor={pin} onCambio={cambiar} onAceptar={() => entrar()}
              extra={<button className="tecla tecla-ok" onClick={() => entrar()}>Entrar</button>} />
          </div>
        </div>
        {info && <div className="login-pie texto-suave">Comanderos: {info.ips.map((ip) => `http://${ip}:${info.puerto}`).join('  ·  ') || 'sin red'}</div>}
      </div>
    </div>
  );
}
