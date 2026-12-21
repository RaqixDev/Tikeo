import { useEffect, useState } from 'react';
import { get, post, descargar } from '../api';
import { useApp } from '../App';
import { useUI } from '../componentes/ui';
import { useDatos, euros, esAdmin } from '../util';

const tamano = (bytes) => {
  if (bytes == null) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
};
const antiguedad = (horas) =>
  horas == null ? '—' : horas < 1 ? 'hace menos de 1 h' : horas < 48 ? `hace ${Math.round(horas)} h` : `hace ${Math.round(horas / 24)} días`;

const textoActualizacion = (a) => {
  switch (a.fase) {
    case 'desactivada': return 'desactivadas en desarrollo; en el TPV instalado se comprueban solas.';
    case 'al_dia': return `al día (${a.version_actual})${a.comprobado_en ? ` · comprobado ${a.comprobado_en}` : ''}.`;
    case 'comprobando': return 'comprobando si hay versión nueva…';
    case 'descargando': return `descargando la ${a.version_nueva} en segundo plano (${a.progreso ?? 0}%).`;
    case 'descargada': return `versión ${a.version_nueva} descargada, esperando «Reiniciar e instalar».`;
    case 'instalando': return `instalando la ${a.version_nueva}…`;
    case 'error': return `última comprobación fallida${a.comprobado_en ? ` (${a.comprobado_en})` : ''}: ${a.error || 'sin detalle'}. Se reintentará sola.`;
    default: return 'sin comprobar todavía.';
  }
};

function Semaforo({ estado, titulo, detalle }) {
  return (
    <div className={`semaforo semaforo-${estado}`}>
      <span className="semaforo-punto" />
      <div>
        <b>{titulo}</b>
        <div className="texto-suave pequeno">{detalle}</div>
      </div>
    </div>
  );
}

// Estado del sistema: semáforos de backup, impresión y caja, datos para
// comanderos, diagnóstico descargable y logs recientes (admin).
export function PanelSistema() {
  const { usuario } = useApp();
  const ui = useUI();
  const [datos, recargar] = useDatos(() => get('/sistema'), [], ['impresion', 'caja']);
  const [logs, setLogs] = useState(null);
  useEffect(() => {
    const t = setInterval(recargar, 30000);
    return () => clearInterval(t);
  }, [recargar]);

  if (!datos) return <div className="cargando">Cargando estado del sistema…</div>;
  const b = datos.ultimo_backup;
  const imp = datos.impresion || { pendientes: 0, errores: 0 };

  const verLogs = async () => {
    try { setLogs((await get('/sistema/logs?limite=100')).lineas); } catch (e) { ui.error(e); }
  };
  const bajarDiagnostico = async () => {
    try {
      await descargar('/sistema/diagnostico', 'tikeo-diagnostico.json');
      ui.aviso('Diagnóstico descargado', 'ok');
    } catch (e) { ui.error(e); }
  };

  return (
    <div className="mant">
      <div className="mant-cab">
        <h2>Estado del sistema</h2>
        <span className="texto-suave">Tikeo {datos.version_app || '—'} · API v{datos.version_api} · esquema v{datos.version_esquema}</span>
        <button className="btn" onClick={recargar}>↻ Actualizar</button>
        {esAdmin(usuario) && <button className="btn" onClick={bajarDiagnostico}>⬇ Descargar diagnóstico</button>}
        {esAdmin(usuario) && <button className="btn" onClick={verLogs}>Ver logs</button>}
      </div>

      {datos.restauracion_pendiente && (
        <div className="aviso-restauracion" role="alert">
          ⏳ <b>Restauración pendiente:</b> al reiniciar Tikeo se restaurará la copia{' '}
          {datos.restauracion_pendiente.fichero}. Puedes cancelarla en Copias de seguridad antes de reiniciar.
        </div>
      )}

      <div className="semaforos">
        <Semaforo
          estado={!b ? 'ko' : b.antiguedad_horas <= 26 ? 'ok' : b.antiguedad_horas <= 72 ? 'aviso' : 'ko'}
          titulo="Copia de seguridad"
          detalle={b ? `Última ${antiguedad(b.antiguedad_horas)} (${b.fecha}) · ${b.total_copias} copia(s)` : 'Sin copias todavía'}
        />
        <Semaforo
          estado={imp.errores ? 'ko' : imp.pendientes ? 'aviso' : 'ok'}
          titulo="Impresión"
          detalle={imp.errores ? `${imp.errores} trabajo(s) en error` : imp.pendientes ? `${imp.pendientes} pendiente(s)` : 'Sin trabajos pendientes'}
        />
        <Semaforo
          estado={datos.caja.abierta ? 'ok' : 'aviso'}
          titulo="Caja"
          detalle={datos.caja.abierta ? `Abierta desde ${datos.caja.abierto_en} · fondo ${euros(datos.caja.fondo_inicial)}` : 'Cerrada'}
        />
      </div>

      <div className="dos-columnas">
        <div className="tarjeta">
          <h3>Servidor y comanderos</h3>
          <p className="texto-suave">Hora del servidor: {datos.hora_servidor} · arrancado {datos.arrancado_en}</p>
          {datos.ips.map((ip) => <div key={ip} className="direccion">http://{ip}:{datos.puerto}</div>)}
          {!datos.ips.length && <p className="texto-suave">Sin IP de red local detectada.</p>}
          <p className="texto-suave">
            Base de datos: {datos.fichero_db} ({tamano(datos.tamano_db_bytes)})
            {datos.carpeta_datos ? ` · carpeta ${datos.carpeta_datos}` : ''}
          </p>
          <p className="texto-suave">Migraciones aplicadas: {datos.migraciones.map((m) => `v${m.version}`).join(', ')}</p>
          {datos.actualizacion && (
            <p className="texto-suave">
              Actualizaciones: {textoActualizacion(datos.actualizacion)}
            </p>
          )}
        </div>
        <div className="tarjeta">
          <h3>Impresoras</h3>
          {datos.impresoras.map((i) => (
            <p key={i.id}>
              {i.activa ? '🟢' : '⚪'} <b>{i.nombre}</b>{' '}
              <span className="texto-suave">{i.tipo}{i.direccion ? ` · ${i.direccion}` : ''}{i.es_tickets ? ' · tickets' : ''}{i.es_cocina ? ' · cocina' : ''}</span>
            </p>
          ))}
          {!datos.impresoras.length && <p className="texto-suave">Sin impresoras configuradas.</p>}
          <h3>Terminales recientes</h3>
          {datos.dispositivos_recientes.map((d) => (
            <p key={d.id}>
              <b>{d.nombre}</b>{' '}
              <span className="texto-suave">{d.tipo} · {d.ultimo_acceso || 'nunca'}{d.ultima_ip ? ` · ${d.ultima_ip}` : ''}</span>
            </p>
          ))}
        </div>
      </div>

      {logs && (
        <div className="tarjeta">
          <h3>Logs recientes</h3>
          <pre className="logs-sistema">{logs.join('\n') || 'Sin líneas de log todavía.'}</pre>
        </div>
      )}
    </div>
  );
}

// Copias de seguridad (solo admin): listar con resumen, hacer copia ahora y
// preparar una restauración, que se aplica al reiniciar Tikeo.
export function PanelCopias() {
  const ui = useUI();
  const [datos, recargar] = useDatos(() => get('/backups'), []);
  const [ocupado, setOcupado] = useState(false);

  if (!datos) return <div className="cargando">Cargando copias de seguridad…</div>;
  const pendiente = datos.restauracion_pendiente;

  const hacerCopia = async () => {
    setOcupado(true);
    try {
      const r = await post('/backup');
      ui.aviso(`Copia guardada: ${r.nombre}`, 'ok', 6000);
    } catch (e) { ui.error(e); }
    setOcupado(false);
    recargar();
  };

  const restaurar = async (copia) => {
    const ok = await ui.confirmar(
      `¿Restaurar la copia ${copia.nombre} del ${copia.fecha}? ` +
      'Antes se guardará automáticamente una copia de los datos actuales. ' +
      'La restauración se aplicará al cerrar y volver a abrir Tikeo; hasta entonces se sigue trabajando con los datos de ahora, ' +
      'y todo lo que se haga después de reiniciar sustituirá a lo actual.',
      { titulo: 'Restaurar copia de seguridad', si: 'Preparar restauración', peligro: true });
    if (!ok) return;
    setOcupado(true);
    try {
      const r = await post('/backups/restaurar', { fichero: copia.nombre, confirmar: true });
      ui.aviso(`${r.mensaje} Copia previa: ${r.copia_previa}`, 'ok', 10000);
    } catch (e) { ui.error(e); }
    setOcupado(false);
    recargar();
  };

  const cancelar = async () => {
    try {
      await post('/backups/restaurar/cancelar');
      ui.aviso('Restauración cancelada: al reiniciar se seguirán usando los datos actuales', 'ok', 6000);
    } catch (e) { ui.error(e); }
    recargar();
  };

  return (
    <div className="mant">
      <div className="mant-cab">
        <h2>Copias de seguridad</h2>
        <span className="texto-suave">{datos.copias.length} copia(s)</span>
        <button className="btn" onClick={recargar}>↻ Actualizar</button>
        <button className="btn btn-primario" disabled={ocupado} onClick={hacerCopia}>💾 Hacer copia ahora</button>
      </div>
      <p className="texto-suave">
        Además de la copia automática diaria, haz una manual antes de cambios importantes.
        Restaurar no toca nada hasta reiniciar Tikeo, y antes se guarda una copia de lo actual.
      </p>

      {pendiente && (
        <div className="aviso-restauracion" role="alert">
          <span>
            ⏳ <b>Restauración pendiente:</b> al reiniciar se restaurará {pendiente.fichero}
            {pendiente.copia_previa ? ` (copia previa de lo actual: ${pendiente.copia_previa})` : ''}.
          </span>
          <button className="btn btn-peq btn-peligro" onClick={cancelar}>Cancelar restauración</button>
        </div>
      )}

      <div className="tabla-scroll">
        <table className="tabla">
          <thead>
            <tr><th>Copia</th><th>Fecha</th><th>Tamaño</th><th>Contenido</th><th /></tr>
          </thead>
          <tbody>
            {datos.copias.map((c) => (
              <tr key={c.nombre}>
                <td>
                  <b>{c.nombre}</b>
                  {c.automatica && <span className="etiqueta">automática</span>}
                  {c.previa_a_restaurar && <span className="etiqueta">antes de restaurar</span>}
                  {!c.valida && <div className="error-texto pequeno">No válida: {c.error}</div>}
                </td>
                <td>{c.fecha}<div className="texto-suave pequeno">{antiguedad(c.antiguedad_horas)}</div></td>
                <td>{tamano(c.tamano_bytes)}</td>
                <td className="texto-suave">
                  {c.resumen ? (
                    <>
                      {c.resumen.negocio || 'Sin nombre'} · esquema v{c.resumen.version_esquema} ·{' '}
                      {c.resumen.productos} productos · {c.resumen.mesas} mesas · {c.resumen.usuarios} usuarios
                      <div className="pequeno">
                        Último ticket: {c.resumen.ultimo_ticket
                          ? `${c.resumen.ultimo_ticket.serie}-${c.resumen.ultimo_ticket.numero} (${c.resumen.ultimo_ticket.cerrado_en})`
                          : 'ninguno'}
                        {' · '}Último cierre Z: {c.resumen.ultimo_cierre_z?.cerrado_en || 'ninguno'}
                      </div>
                    </>
                  ) : '—'}
                </td>
                <td>
                  <button className="btn btn-peq" disabled={!c.valida || ocupado} onClick={() => restaurar(c)}>
                    Restaurar
                  </button>
                </td>
              </tr>
            ))}
            {!datos.copias.length && (
              <tr><td colSpan={5} className="texto-suave">Todavía no hay copias. Pulsa «Hacer copia ahora».</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
