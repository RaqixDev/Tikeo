import { useEffect, useRef, useState } from 'react';
import { get, post } from '../api';
import { useUI } from '../componentes/ui';
import { cantidad, duracion, useDatos, useEvento, useReloj } from '../util';

// Umbrales de aviso por antigüedad de la comanda, en minutos.
const UMBRAL_AMBAR_MIN = 10;
const UMBRAL_ROJO_MIN = 20;
const CLAVE_SONIDO = 'tikeo.kds.sonido';
const CLAVE_ESTACION = 'tikeo.kds.estacion';

const SIGUIENTE = { pendiente: 'en_preparacion', en_preparacion: 'listo', listo: 'servido' };
const ANTERIOR = { en_preparacion: 'pendiente', listo: 'en_preparacion', servido: 'listo' };
const ETIQUETA_ESTADO = {
  pendiente: 'Pendiente',
  en_preparacion: 'En preparación',
  listo: 'Listo',
  servido: 'Servido',
  anulado: 'Anulada',
};
const ICONO_ESTADO = { pendiente: '○', en_preparacion: '◐', listo: '✓', servido: '✔', anulado: '✕' };

// Pitido corto con WebAudio, sin archivos externos. Si el navegador lo
// bloquea por no haber habido interacción, no pasa nada: se ignora.
function pitar(ctxRef) {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!ctxRef.current) ctxRef.current = new Ctx();
    const ctx = ctxRef.current;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const osc = ctx.createOscillator();
    const ganancia = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = 880;
    ganancia.gain.setValueAtTime(0.12, ctx.currentTime);
    ganancia.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
    osc.connect(ganancia).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.35);
  } catch { /* sin sonido, la pantalla sigue funcionando */ }
}

export default function Cocina() {
  const ui = useUI();
  const [estacionId, setEstacionId] = useState(() => localStorage.getItem(CLAVE_ESTACION) || '');
  const [sonido, setSonido] = useState(() => localStorage.getItem(CLAVE_SONIDO) === '1');
  const [ocupado, setOcupado] = useState(null);
  const [resaltada, setResaltada] = useState(null);
  const tarjetasRef = useRef(new Map());
  const resaltadoRef = useRef(null);
  const sonidoRef = useRef(sonido);
  sonidoRef.current = sonido;
  const audioRef = useRef(null);
  useReloj(15000); // los minutos de cada tarjeta se actualizan solos

  const ruta = estacionId ? `/cocina?impresora_id=${estacionId}` : '/cocina';
  const [datos, recargar] = useDatos(() => get(ruta), [ruta], ['comanda', 'cocina', 'pedido', 'sala']);

  // Recarga de seguridad por si se pierde un evento en tiempo real.
  useEffect(() => {
    const t = setInterval(() => recargar().catch(() => {}), 30000);
    return () => clearInterval(t);
  }, [recargar]);

  useEvento(['comanda'], () => { if (sonidoRef.current) pitar(audioRef); });

  const elegirEstacion = (id) => {
    setEstacionId(id);
    if (id) localStorage.setItem(CLAVE_ESTACION, id);
    else localStorage.removeItem(CLAVE_ESTACION);
  };

  const alternarSonido = () => {
    const nuevo = !sonido;
    setSonido(nuevo);
    localStorage.setItem(CLAVE_SONIDO, nuevo ? '1' : '0');
    if (nuevo) pitar(audioRef); // este toque ya es la interacción que pide el navegador
  };

  const actuar = async (clave, fn) => {
    if (ocupado) return;
    setOcupado(clave);
    try {
      await fn();
      await recargar();
    } catch (e) {
      ui.error(e);
      recargar().catch(() => {});
    } finally {
      setOcupado(null);
    }
  };

  const avanzarLinea = (linea) => {
    const destino = SIGUIENTE[linea.estado_cocina];
    if (!destino || linea.anulada) return;
    actuar(`linea-${linea.id}`, () => post(`/cocina/lineas/${linea.id}/estado`, { estado_cocina: destino }));
  };

  const retrocederLinea = (e, linea) => {
    e.stopPropagation();
    const destino = ANTERIOR[linea.estado_cocina];
    if (!destino || linea.anulada) return;
    actuar(`linea-${linea.id}`, () => post(`/cocina/lineas/${linea.id}/estado`, { estado_cocina: destino }));
  };

  // Lleva la vista a otra tarjeta de la misma mesa y la resalta un momento,
  // para que un 2º (la paella) no quede perdido bajo la tarjeta del 1º.
  const irATarjeta = (id) => {
    const el = tarjetasRef.current.get(id);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setResaltada(id);
    clearTimeout(resaltadoRef.current);
    resaltadoRef.current = setTimeout(() => setResaltada(null), 2000);
  };

  const marcarTarjeta = (tarjeta, estado) =>
    actuar(`tarjeta-${tarjeta.id}`, () => post('/cocina/tarjeta/estado', {
      pedido_id: tarjeta.pedido_id,
      tiempo: tarjeta.tiempo,
      impresora_id: tarjeta.impresora_id,
      estado_cocina: estado,
    }));

  if (!datos) return <div className="cargando">Cargando cocina…</div>;
  const { estaciones, comandas } = datos;

  return (
    <div className="pagina kds">
      <div className="pagina-cab">
        <h1>🍳 Cocina</h1>
        <span className="kds-contador">
          {comandas.length} {comandas.length === 1 ? 'tarjeta' : 'tarjetas'} en cocina
        </span>
        <div className="pestanas">
          <button className={`pestana ${!estacionId ? 'activa' : ''}`} onClick={() => elegirEstacion('')}>
            Todas
          </button>
          {estaciones.map((e) => (
            <button
              key={e.id}
              className={`pestana ${String(e.id) === String(estacionId) ? 'activa' : ''}`}
              onClick={() => elegirEstacion(String(e.id))}
            >
              {e.nombre}
            </button>
          ))}
        </div>
        <button className="btn" onClick={alternarSonido} title="Sonido al llegar una comanda nueva">
          {sonido ? '🔔 Sonido activado' : '🔕 Activar sonido'}
        </button>
      </div>

      {comandas.length === 0 ? (
        <div className="vacio kds-vacio">
          <div className="kds-vacio-icono">✓</div>
          Sin comandas pendientes
        </div>
      ) : (
        <div className={`kds-rejilla ${comandas.length > 4 ? 'compacta' : ''}`}>
          {comandas.map((t) => {
            const activas = t.lineas.filter((l) => !l.anulada);
            const todoListo = activas.length > 0 && activas.every((l) => l.estado_cocina === 'listo' || l.estado_cocina === 'servido');
            const otras = comandas.filter((o) => o.pedido_id === t.pedido_id && o.id !== t.id
              && o.lineas.some((l) => !l.anulada));
            const claseAntiguedad = t.anulada ? 'anulada'
              : t.minutos >= UMBRAL_ROJO_MIN ? 'tarde'
              : t.minutos >= UMBRAL_AMBAR_MIN ? 'aviso' : '';
            return (
              <article
                key={t.id}
                ref={(el) => { if (el) tarjetasRef.current.set(t.id, el); else tarjetasRef.current.delete(t.id); }}
                className={`kds-tarjeta ${claseAntiguedad} estado-${t.estado_cocina} ${t.lineas.length > 8 ? 'larga' : ''} ${resaltada === t.id ? 'resaltada' : ''}`}
              >
                <header className="kds-cab">
                  <div className="kds-mesa">
                    {t.mesa_nombre ? `Mesa ${t.mesa_nombre}` : t.nombre || 'Venta directa'}
                    <small>
                      {t.tiempo_etiqueta} · {t.impresora_nombre}
                      {t.comensales > 0 && <> · 👤{t.comensales}</>}
                      {t.usuario_nombre && <> · {t.usuario_nombre}</>}
                    </small>
                  </div>
                  <div className="kds-minutos" title={`Enviada ${duracion(t.marchado_en || t.enviado_en)}`}>
                    {t.minutos} min
                  </div>
                </header>

                {t.pedido_anulado && <div className="kds-anulacion">⚠ Cuenta anulada</div>}

                {otras.map((o) => (
                  <button key={o.id} className="kds-otros" onClick={() => irATarjeta(o.id)}>
                    👉 También en cocina: {o.tiempo_etiqueta} ·{' '}
                    {o.lineas.filter((l) => !l.anulada)
                      .map((l) => `${cantidad(l.cantidad)}× ${l.nombre}`).join(', ')}
                  </button>
                ))}

                <div className="kds-lineas">
                  {t.lineas.map((l) => (
                    <div
                      key={l.id}
                      role="button"
                      tabIndex={l.anulada ? -1 : 0}
                      className={`kds-linea estado-${l.anulada ? 'anulado' : l.estado_cocina} ${ocupado === `linea-${l.id}` ? 'ocupada' : ''}`}
                      onClick={() => avanzarLinea(l)}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); avanzarLinea(l); } }}
                      title={l.anulada ? 'Línea anulada' : `Tocar para pasar a ${ETIQUETA_ESTADO[SIGUIENTE[l.estado_cocina]] || ''}`}
                    >
                      <span className="kds-cant">{cantidad(l.cantidad)}×</span>
                      <span className="kds-nombre">
                        {l.nombre}
                        {l.modificadores.length > 0 && (
                          <small>{l.modificadores.map((m) => m.nombre).join(' · ')}</small>
                        )}
                        {l.notas && <small className="kds-nota">📝 {l.notas}</small>}
                        {l.anulada && (
                          <small className="kds-motivo">Anulada{l.anulado_motivo ? `: ${l.anulado_motivo}` : ''}</small>
                        )}
                      </span>
                      <span className="kds-estado">
                        {ICONO_ESTADO[l.anulada ? 'anulado' : l.estado_cocina]}{' '}
                        {ETIQUETA_ESTADO[l.anulada ? 'anulado' : l.estado_cocina]}
                      </span>
                      {!l.anulada && ANTERIOR[l.estado_cocina] && (
                        <button
                          className="kds-retroceder"
                          aria-label="Volver un paso atrás"
                          title="Volver un paso atrás"
                          onClick={(e) => retrocederLinea(e, l)}
                        >
                          ↩
                        </button>
                      )}
                    </div>
                  ))}
                </div>

                {activas.length > 0 && (
                  <footer className="kds-pie">
                    {!todoListo && (
                      <button
                        className="btn btn-grande kds-btn-listo"
                        disabled={!!ocupado}
                        onClick={() => marcarTarjeta(t, 'listo')}
                      >
                        ✓ Todo listo
                      </button>
                    )}
                    <button
                      className={`btn btn-grande ${todoListo ? 'btn-primario' : ''}`}
                      disabled={!!ocupado}
                      onClick={() => marcarTarjeta(t, 'servido')}
                    >
                      Servido
                    </button>
                  </footer>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
