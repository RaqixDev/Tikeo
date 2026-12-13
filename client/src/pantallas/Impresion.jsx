import { useEffect } from 'react';
import { get, post } from '../api';
import { useApp } from '../App';
import { useUI } from '../componentes/ui';
import { useDatos, duracion, esEncargado } from '../util';

const ETIQUETAS_TIPO = {
  comanda: 'Comanda', ticket: 'Ticket', cuenta: 'Cuenta',
  informe: 'Informe de caja', cajon: 'Cajón', prueba: 'Página de prueba',
};
const ETIQUETAS_ESTADO = {
  pendiente: 'Pendiente', enviado: 'Impreso', error: 'Error', cancelado: 'Cancelado',
};

// Aviso fijo bajo la barra superior: aparece si hay trabajos en error o
// pendientes desde hace más de un minuto, en cualquier pantalla.
export function AvisoImpresion({ ir }) {
  const [datos, recargar] = useDatos(() => get('/impresion/trabajos?limite=20'), [], ['impresion']);
  useEffect(() => {
    const t = setInterval(recargar, 30000); // recarga de seguridad
    return () => clearInterval(t);
  }, [recargar]);
  const resumen = datos?.resumen;
  if (!resumen) return null;
  const antiguo = resumen.mas_antiguo_en &&
    Date.now() - new Date(resumen.mas_antiguo_en.replace(' ', 'T')).getTime() > 60000;
  if (!resumen.errores && !(resumen.pendientes && antiguo)) return null;
  const problema = datos.trabajos.find((t) => t.estado === 'error') ||
    datos.trabajos.find((t) => t.estado === 'pendiente');
  return (
    <div className="aviso-impresion" role="alert">
      <span>
        🖨 <b>Impresora con problemas:</b>{' '}
        {resumen.errores ? `${resumen.errores} trabajo(s) en error` : `${resumen.pendientes} trabajo(s) pendientes`}
        {problema ? ` · ${problema.impresora_nombre}${problema.descripcion ? ` · ${problema.descripcion}` : ''} · desde hace ${duracion(problema.creado_en)}` : ''}
        . Se reintenta solo.
      </span>
      <button className="btn btn-peq" onClick={() => ir('impresion')}>Ver cola</button>
    </div>
  );
}

export default function Impresion() {
  return (
    <div className="pantalla-impresion">
      <PanelImpresion />
    </div>
  );
}

// Panel de la cola: trabajos recientes con estado, intentos y último error.
// Reintentar puede hacerlo cualquiera; cancelar exige encargado (lo impone
// también el servidor). Ojo al reintentar: si el papel salió pero falló la
// confirmación, puede salir duplicado.
export function PanelImpresion() {
  const { usuario } = useApp();
  const ui = useUI();
  const [datos, recargar] = useDatos(() => get('/impresion/trabajos?limite=100'), [], ['impresion']);
  useEffect(() => {
    const t = setInterval(recargar, 30000);
    return () => clearInterval(t);
  }, [recargar]);

  if (!datos) return <div className="cargando">Cargando cola de impresión…</div>;
  const { resumen, trabajos } = datos;

  const reintentar = async (t) => {
    try {
      const r = await post(`/impresion/trabajos/${t.id}/reintentar`);
      ui.aviso(r.impreso ? `Impreso en ${t.impresora_nombre}` : r.error || 'Sigue sin imprimir: queda en la cola',
        r.impreso ? 'ok' : 'error', 6000);
    } catch (e) { ui.error(e); }
    recargar();
  };

  const cancelar = async (t) => {
    if (!(await ui.confirmar(
      `¿Cancelar este trabajo de ${ETIQUETAS_TIPO[t.tipo] || t.tipo} para ${t.impresora_nombre}? No se imprimirá.`,
      { si: 'Cancelar trabajo', peligro: true }))) return;
    try {
      await post(`/impresion/trabajos/${t.id}/cancelar`);
      ui.aviso('Trabajo cancelado', 'ok');
    } catch (e) { ui.error(e); }
    recargar();
  };

  return (
    <div className="mant">
      <div className="mant-cab">
        <h2>Cola de impresión</h2>
        <span className="texto-suave">
          {resumen.errores ? `${resumen.errores} en error · ` : ''}
          {resumen.pendientes ? `${resumen.pendientes} pendientes` : 'Sin trabajos pendientes'}
        </span>
        <button className="btn" onClick={recargar}>↻ Actualizar</button>
      </div>
      <p className="texto-suave aviso-duplicado">
        Si una impresora falla, el trabajo se reintenta solo con espera creciente.
        Antes de reintentar a mano mira los intentos y el error: si el papel ya salió
        pero falló la confirmación, la reimpresión puede duplicarlo.
      </p>
      <div className="tabla-scroll">
        <table className="tabla tabla-impresion">
          <thead>
            <tr>
              <th>Estado</th><th>Trabajo</th><th>Impresora</th><th>Creado</th>
              <th>Intentos</th><th>Último error / próximo intento</th><th></th>
            </tr>
          </thead>
          <tbody>
            {trabajos.map((t) => (
              <tr key={t.id} className={t.estado === 'cancelado' ? 'anulado' : ''}>
                <td><span className={`estado-impresion estado-${t.estado}`}>{ETIQUETAS_ESTADO[t.estado] || t.estado}</span></td>
                <td>
                  <b>{ETIQUETAS_TIPO[t.tipo] || t.tipo}</b>
                  {t.descripcion ? <div className="texto-suave">{t.descripcion}</div> : null}
                  {t.texto ? (
                    <details className="texto-trabajo">
                      <summary>Ver texto</summary>
                      <pre>{t.texto}</pre>
                    </details>
                  ) : null}
                </td>
                <td>{t.impresora_nombre}<div className="texto-suave">{t.direccion || t.tipo_impresora}</div></td>
                <td>{t.creado_en}<div className="texto-suave">hace {duracion(t.creado_en)}</div></td>
                <td>{t.intentos}</td>
                <td>
                  {t.ultimo_error ? <span className="error-impresion">{t.ultimo_error}</span> : '—'}
                  {t.estado === 'error' && t.proximo_intento_en
                    ? <div className="texto-suave">Próximo intento: {t.proximo_intento_en.slice(0, 19)}</div> : null}
                  {t.estado === 'enviado' && t.enviado_en
                    ? <div className="texto-suave">Impreso: {t.enviado_en}</div> : null}
                </td>
                <td className="acciones-impresion">
                  {(t.estado === 'pendiente' || t.estado === 'error') && (
                    <button className="btn btn-peq" onClick={() => reintentar(t)}>↻ Reintentar</button>
                  )}
                  {(t.estado === 'pendiente' || t.estado === 'error') && esEncargado(usuario) && (
                    <button className="btn btn-peq btn-peligro" onClick={() => cancelar(t)}>Cancelar</button>
                  )}
                </td>
              </tr>
            ))}
            {trabajos.length === 0 && (
              <tr><td colSpan={7} className="vacio">Todavía no hay trabajos de impresión</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
