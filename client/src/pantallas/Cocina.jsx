import { useEffect, useRef, useState } from 'react';
import { get, post } from '../api';
import { useUI } from '../componentes/ui';
import { cantidad, duracion, useDatos, useEvento, useReloj } from '../util';
import { NOMBRE_NOTA, nombresAlergenos } from '../alergenos';

// Umbrales de aviso por antigüedad de la comanda, en minutos.
const UMBRAL_AMBAR_MIN = 10;
const UMBRAL_ROJO_MIN = 20;
const CLAVE_SONIDO = 'tikeo.kds.sonido';
const CLAVE_ESTACION = 'tikeo.kds.estacion';

const SIGUIENTE = { pendiente: 'en_preparacion', en_preparacion: 'listo', listo: 'servido' };
const ANTERIOR = { en_preparacion: 'pendiente', listo: 'en_preparacion', servido: 'listo' };
const ETIQUETA_ESTADO = {
  pendiente: 'Pendiente',
  en_preparacion: 'Preparando',
  listo: 'Listo',
  servido: 'Servido',
  anulado: 'Anulado',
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
  const [vista, setVista] = useState('en_cocina'); // en_cocina | terminadas
  const [sonido, setSonido] = useState(() => localStorage.getItem(CLAVE_SONIDO) === '1');
  const [ocupado, setOcupado] = useState(null);
  const sonidoRef = useRef(sonido);
  sonidoRef.current = sonido;
  const audioRef = useRef(null);
  useReloj(15000); // los minutos de cada tarjeta se actualizan solos

  const parametros = new URLSearchParams({ vista });
  if (estacionId) parametros.set('impresora_id', estacionId);
  const ruta = `/cocina?${parametros}`;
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

  // Tocar una línea de la tarjeta avanza TODAS las líneas reales del grupo
  // visual («2× Croquetas» son dos líneas de dos menús): una sola llamada
  // atómica, para que nunca quede medio grupo avanzado.
  const idsDe = (linea) => linea.linea_ids && linea.linea_ids.length ? linea.linea_ids : [linea.id];
  const claveDe = (linea) => `linea-${idsDe(linea).join('-')}`;

  const avanzarLinea = (linea) => {
    const destino = SIGUIENTE[linea.estado_cocina];
    if (!destino || linea.anulada) return;
    actuar(claveDe(linea), () => post('/cocina/lineas/estado', {
      linea_ids: idsDe(linea), estado_cocina: destino,
    }));
  };

  const retrocederLinea = (e, linea) => {
    e.stopPropagation();
    const destino = ANTERIOR[linea.estado_cocina];
    if (!destino || linea.anulada) return;
    actuar(claveDe(linea), async () => {
      await post('/cocina/lineas/estado', { linea_ids: idsDe(linea), estado_cocina: destino });
      // Al deshacer un servido, la mesa vuelve a En cocina: enseñarla allí.
      if (vista === 'terminadas') setVista('en_cocina');
    });
  };

  // Botones de tarjeta: marcan todas las líneas activas visibles de la
  // mesa en el filtro actual (en «Todas», la mesa entera; con estación
  // elegida, solo las líneas de esa estación).
  const marcarTarjeta = (tarjeta, estado, reabrir = false) =>
    actuar(`tarjeta-${tarjeta.id}`, async () => {
      await post('/cocina/tarjeta/estado', {
        pedido_id: tarjeta.pedido_id,
        ...(estacionId ? { impresora_id: Number(estacionId) } : {}),
        estado_cocina: estado,
        ...(reabrir ? { reabrir: true } : {}),
      });
      if (reabrir && vista === 'terminadas') setVista('en_cocina');
    });

  // Botón por sección: marca listo solo ese tiempo de la mesa, para
  // despachar por marchas sin tocar el resto de la tarjeta.
  const marcarSeccion = (tarjeta, seccion, reabrir = false) =>
    actuar(`seccion-${tarjeta.id}-${seccion.tiempo}`, async () => {
      await post('/cocina/tarjeta/estado', {
        pedido_id: tarjeta.pedido_id,
        tiempo: seccion.tiempo,
        ...(estacionId ? { impresora_id: Number(estacionId) } : {}),
        estado_cocina: 'listo',
        ...(reabrir ? { reabrir: true } : {}),
      });
      if (reabrir && vista === 'terminadas') setVista('en_cocina');
    });

  if (!datos) return <div className="cargando">Cargando cocina…</div>;
  const { estaciones, comandas } = datos;
  const contadores = datos.contadores || {
    en_cocina: vista === 'en_cocina' ? comandas.length : 0,
    terminadas: vista === 'terminadas' ? comandas.length : 0,
  };
  const terminadas = vista === 'terminadas';

  return (
    <div className="pagina kds">
      <div className="pagina-cab">
        <h1>🍳 Cocina</h1>
        <span className="kds-contador">
          {terminadas
            ? `${contadores.terminadas} ${contadores.terminadas === 1 ? 'mesa terminada' : 'mesas terminadas'}`
            : `${contadores.en_cocina} ${contadores.en_cocina === 1 ? 'mesa' : 'mesas'} en cocina`}
        </span>
        <div className="pestanas kds-vistas" role="tablist" aria-label="Vista de cocina">
          <button
            role="tab" aria-selected={!terminadas}
            className={`pestana ${!terminadas ? 'activa' : ''}`}
            onClick={() => setVista('en_cocina')}
          >
            En cocina <span className="insignia">{contadores.en_cocina}</span>
          </button>
          <button
            role="tab" aria-selected={terminadas}
            className={`pestana ${terminadas ? 'activa' : ''}`}
            onClick={() => setVista('terminadas')}
          >
            Terminadas <span className="insignia">{contadores.terminadas}</span>
          </button>
        </div>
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
          {terminadas ? 'Sin mesas terminadas hoy' : 'Sin comandas pendientes'}
        </div>
      ) : (
        <div className={`kds-rejilla ${comandas.length > 4 ? 'compacta' : ''}`}>
          {comandas.map((t) => {
            const activas = t.lineas.filter((l) => !l.anulada);
            const todoListo = activas.length > 0 && activas.every((l) => l.estado_cocina === 'listo' || l.estado_cocina === 'servido');
            const progreso = t.progreso || {
              // Respaldo si la API no trae progreso: platos reales, sumando
              // cantidades, no filas agrupadas.
              listas: activas
                .filter((l) => l.estado_cocina === 'listo' || l.estado_cocina === 'servido')
                .reduce((n, l) => n + (Number(l.cantidad) || 0), 0),
              total: activas.reduce((n, l) => n + (Number(l.cantidad) || 0), 0),
            };
            const secciones = t.secciones && t.secciones.length
              ? t.secciones
              : [0, 1, 2, 3]
                .map((tiempo) => ({
                  tiempo,
                  tiempo_etiqueta: ['Bebidas', '1º', '2º', 'Postre'][tiempo],
                  lineas: t.lineas.filter((l) => l.tiempo === tiempo),
                }))
                .filter((sec) => sec.lineas.length);
            // Altura de la tarjeta según lo pintado: grupos, no líneas reales.
            const filasPintadas = secciones.reduce(
              (n, sec) => n + (sec.grupos ? sec.grupos.length : sec.lineas.length), 0);
            const todoServido = activas.length > 0
              && activas.every((l) => l.estado_cocina === 'servido');
            const claseAntiguedad = terminadas ? 'terminada'
              : t.anulada ? 'anulada'
              : t.minutos >= UMBRAL_ROJO_MIN ? 'tarde'
              : t.minutos >= UMBRAL_AMBAR_MIN ? 'aviso' : '';
            return (
              <article
                key={t.id}
                className={`kds-tarjeta ${claseAntiguedad} estado-${t.estado_cocina} ${filasPintadas > 11 ? 'larga' : ''}`}
              >
                <header className="kds-cab">
                  <div className="kds-mesa">
                    {t.mesa_nombre ? `Mesa ${t.mesa_nombre}` : t.nombre || 'Venta directa'}
                    <small>
                      {progreso.total > 0 && <>{progreso.listas}/{progreso.total} listos · </>}
                      {t.comensales > 0 && <>👤{t.comensales} · </>}
                      {t.usuario_nombre}
                      {t.pendientes_envio > 0 && <> · ⏳ {t.pendientes_envio} sin enviar</>}
                    </small>
                  </div>
                  {terminadas && t.terminado_en ? (
                    <div className="kds-minutos kds-hora" title={`Terminada a las ${t.terminado_en.slice(11, 16)}`}>
                      ✔ {t.terminado_en.slice(11, 16)}
                    </div>
                  ) : (
                    <div className="kds-minutos" title={`Enviada ${duracion(t.marchado_en || t.enviado_en)}`}>
                      {t.minutos} min
                    </div>
                  )}
                </header>

                {t.pedido_anulado && <div className="kds-anulacion">⚠ Cuenta anulada</div>}

                <div className="kds-lineas">
                  {secciones.map((sec) => {
                    const secActivas = sec.lineas.filter((l) => !l.anulada);
                    const secLista = secActivas.length > 0
                      && secActivas.every((l) => l.estado_cocina === 'listo' || l.estado_cocina === 'servido');
                    const secServida = secActivas.length > 0
                      && secActivas.every((l) => l.estado_cocina === 'servido');
                    return (
                      <section key={sec.tiempo} className={`kds-seccion tiempo-${sec.tiempo}`}>
                        <div className="kds-seccion-cab">
                          <span className="kds-seccion-titulo">{sec.tiempo_etiqueta}</span>
                          {secServida ? (
                            <button
                              className="kds-seccion-btn kds-seccion-reabrir"
                              disabled={!!ocupado}
                              onClick={() => marcarSeccion(t, sec, true)}
                              title={`Reabrir ${sec.tiempo_etiqueta}: vuelve a listo en cocina`}
                            >
                              ↩ Reabrir {sec.tiempo_etiqueta}
                            </button>
                          ) : secActivas.length > 0 && !secLista ? (
                            <button
                              className="kds-seccion-btn"
                              disabled={!!ocupado}
                              onClick={() => marcarSeccion(t, sec)}
                              title={`Marcar ${sec.tiempo_etiqueta} listo`}
                            >
                              ✓ {sec.tiempo_etiqueta} listo
                            </button>
                          ) : secLista ? (
                            <span className="kds-seccion-ok">✓ Listo</span>
                          ) : null}
                        </div>
                        {(sec.grupos || sec.lineas).map((l) => (
                          <div
                            key={idsDe(l).join('-')}
                            role="button"
                            tabIndex={l.anulada ? -1 : 0}
                            className={`kds-linea estado-${l.anulada ? 'anulado' : l.estado_cocina} ${l.alergia ? 'kds-alergia' : ''} ${ocupado === claveDe(l) ? 'ocupada' : ''}`}
                            onClick={() => avanzarLinea(l)}
                            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); avanzarLinea(l); } }}
                            title={l.anulada ? 'Línea anulada' : `Tocar para pasar a ${ETIQUETA_ESTADO[SIGUIENTE[l.estado_cocina]] || ''}`}
                          >
                            <span className="kds-cant">{cantidad(l.cantidad)}×</span>
                            <span className="kds-nombre">
                              {l.nombre}
                              {l.cambio && (
                                <small className="kds-cambio">
                                  ↔ Cambio: era {l.cambio.de_nombre}
                                </small>
                              )}
                              {l.modificadores.length > 0 && (
                                <small>{l.modificadores.map((m) => m.nombre).join(' · ')}</small>
                              )}
                              {l.alergia && (
                                <small className="kds-alergia-nota">
                                  ⚠ {(l.notas_rapidas || []).includes('sin_gluten') && !(l.notas_rapidas || []).includes('alergia') ? 'SIN GLUTEN' : 'ALERGIA'}
                                  {l.alergenos?.length ? ` · declara ${nombresAlergenos(l.alergenos).join(', ')}` : ''}
                                </small>
                              )}
                              {(l.notas_rapidas || []).filter((c) => c !== 'alergia' && c !== 'sin_gluten').length > 0 && (
                                <small className="kds-nota">📝 {(l.notas_rapidas || []).filter((c) => c !== 'alergia' && c !== 'sin_gluten').map((c) => NOMBRE_NOTA[c] || c).join(' · ')}</small>
                              )}
                              {l.notas && <small className={l.alergia ? 'kds-alergia-nota' : 'kds-nota'}>📝 {l.notas}</small>}
                              {l.anulada && (
                                <small className="kds-motivo">Anulada{l.anulado_motivo ? `: ${l.anulado_motivo}` : ''}</small>
                              )}
                            </span>
                            <span className="kds-estado">
                              {ICONO_ESTADO[l.anulada ? 'anulado' : l.estado_cocina]}{' '}
                              {ETIQUETA_ESTADO[l.anulada ? 'anulado' : l.estado_cocina]}
                            </span>
                            {!l.anulada && ANTERIOR[l.estado_cocina] ? (
                              <button
                                className="kds-retroceder"
                                aria-label="Volver un paso atrás"
                                title="Volver un paso atrás"
                                onClick={(e) => retrocederLinea(e, l)}
                              >
                                ↩
                              </button>
                            ) : (
                              <span className="kds-retroceder-hueco" aria-hidden="true" />
                            )}
                          </div>
                        ))}
                      </section>
                    );
                  })}
                </div>

                {activas.length > 0 && (
                  <footer className="kds-pie">
                    {terminadas || todoServido ? (
                      <button
                        className="btn btn-grande kds-btn-reabrir"
                        disabled={!!ocupado}
                        onClick={() => marcarTarjeta(t, 'listo', true)}
                        title="Devuelve la mesa a En cocina en estado listo"
                      >
                        ↩ Reabrir mesa
                      </button>
                    ) : (
                      <>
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
                      </>
                    )}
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
