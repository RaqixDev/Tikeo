import { useEffect, useState } from 'react';
import { useUI } from './ui';

// Aviso de actualización dentro de Tikeo. Solo aparece en el TPV principal
// (app instalada) cuando la versión nueva ya está descargada. Nunca
// reinicia solo: instala únicamente si el usuario toca el botón, y puede
// posponerlo («Ahora no») para hacerlo fuera de servicio; el aviso vuelve
// en el siguiente arranque o comprobación.
export function AvisoActualizacion() {
  const ui = useUI();
  const [estado, setEstado] = useState(null);
  const [pospuesto, setPospuesto] = useState(false);
  const [instalando, setInstalando] = useState(false);

  useEffect(() => {
    if (!window.tikeo?.estadoActualizacion) return undefined;
    window.tikeo.estadoActualizacion().then(setEstado).catch(() => {});
    return window.tikeo.onActualizacion?.((e) => { setEstado(e); setPospuesto(false); });
  }, []);

  if (!estado || estado.fase !== 'descargada' || pospuesto) return null;

  const instalar = async () => {
    const ok = await ui.confirmar(
      `Tikeo se cerrará, instalará la versión ${estado.version_nueva} y volverá a abrir. ` +
      'Antes se hará una copia de seguridad de los datos. Hazlo fuera de servicio, sin mesas a medias.',
      { titulo: 'Reiniciar e instalar', si: 'Reiniciar e instalar' },
    );
    if (!ok) return;
    setInstalando(true);
    try {
      const r = await window.tikeo.instalarActualizacion();
      if (!r?.ok) {
        setInstalando(false);
        ui.aviso(r?.error || 'No se pudo instalar la actualización', 'error', 8000);
      }
    } catch (e) {
      setInstalando(false);
      ui.error(e);
    }
  };

  return (
    <div className="aviso-actualizacion" role="alert">
      <span>
        ⬇ <b>Nueva versión {estado.version_nueva} descargada.</b>{' '}
        {estado.error
          ? estado.error
          : 'Puedes instalarla cuando cierres el servicio; Tikeo no se reiniciará solo.'}
      </span>
      <button className="btn btn-peq" onClick={() => setPospuesto(true)} disabled={instalando}>
        Ahora no
      </button>
      <button className="btn btn-peq btn-primario" onClick={instalar} disabled={instalando}>
        {instalando ? 'Instalando…' : 'Reiniciar e instalar'}
      </button>
    </div>
  );
}
