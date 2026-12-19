import { useEffect, useState } from 'react';
import { get, descargar } from '../../api';
import { useUI } from '../../componentes/ui';
import { euros, cantidad } from '../../util';

// Informes por fechas (0.3b): ventas e IVA de un periodo para la gestoría.
// Vive en Gestión, fuera del servicio: el comandero no se toca.

const iso = (f) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${f.getFullYear()}-${p(f.getMonth() + 1)}-${p(f.getDate())}`;
};
const sumaDias = (f, dias) => { const d = new Date(f); d.setDate(d.getDate() + dias); return d; };

function atajos() {
  const hoy = new Date();
  const lunes = sumaDias(hoy, -((hoy.getDay() + 6) % 7));
  const mes = new Date(hoy.getFullYear(), hoy.getMonth(), 1);
  const trimestre = new Date(hoy.getFullYear(), Math.floor(hoy.getMonth() / 3) * 3, 1);
  return [
    ['Hoy', iso(hoy), iso(hoy)],
    ['Ayer', iso(sumaDias(hoy, -1)), iso(sumaDias(hoy, -1))],
    ['Esta semana', iso(lunes), iso(hoy)],
    ['Este mes', iso(mes), iso(hoy)],
    ['Trimestre', iso(trimestre), iso(hoy)],
  ];
}

export default function Informes() {
  const ui = useUI();
  const [desde, setDesde] = useState(() => iso(new Date(new Date().getFullYear(), new Date().getMonth(), 1)));
  const [hasta, setHasta] = useState(() => iso(new Date()));
  const [inf, setInf] = useState(null);
  const [cargando, setCargando] = useState(false);

  const cargar = async (d = desde, h = hasta) => {
    setCargando(true);
    try {
      setInf(await get(`/informes/periodo?desde=${d}&hasta=${h}`));
    } catch (e) {
      ui.error(e);
    } finally {
      setCargando(false);
    }
  };
  useEffect(() => { cargar(); }, []);

  const aplicarAtajo = (d, h) => { setDesde(d); setHasta(h); cargar(d, h); };
  const exportar = async (tipo) => {
    try {
      await descargar(`/informes/periodo/${tipo}.csv?desde=${desde}&hasta=${hasta}`,
        tipo === 'resumen' ? `tikeo-informe-${desde}-a-${hasta}.csv` : `tikeo-tickets-${desde}-a-${hasta}.csv`);
      ui.aviso('CSV descargado (se abre en Excel)', 'ok');
    } catch (e) { ui.error(e); }
  };

  return (
    <div className="informes">
      <div className="mant-cab">
        <h2>Informes por fechas</h2>
        <div className="informes-exportar">
          <button className="btn" onClick={() => exportar('resumen')}>⬇ CSV resumen</button>
          <button className="btn" onClick={() => exportar('tickets')}>⬇ CSV tickets</button>
        </div>
      </div>

      <div className="informes-periodo tarjeta">
        <div className="chips">
          {atajos().map(([nombre, d, h]) => (
            <button key={nombre} className={`chip ${desde === d && hasta === h ? 'activo' : ''}`}
              onClick={() => aplicarAtajo(d, h)}>{nombre}</button>
          ))}
        </div>
        <div className="informes-fechas">
          <label>Desde <input type="date" value={desde} max={hasta} onChange={(e) => setDesde(e.target.value)} /></label>
          <label>Hasta <input type="date" value={hasta} min={desde} onChange={(e) => setHasta(e.target.value)} /></label>
          <button className="btn btn-primario" disabled={cargando} onClick={() => cargar()}>
            {cargando ? 'Calculando…' : 'Ver informe'}
          </button>
        </div>
      </div>

      {!inf ? <div className="cargando">Cargando…</div> : (
        <>
          <div className="informes-kpis">
            <Kpi titulo="Ventas netas" valor={euros(inf.ventas_netas)} grande />
            <Kpi titulo="Ventas brutas" valor={euros(inf.ventas_brutas)} />
            <Kpi titulo="Descuentos" valor={euros(-inf.descuentos)} />
            <Kpi titulo={`Rectificativos (${inf.rectificativos.n})`} valor={euros(inf.rectificativos.total)} />
            <Kpi titulo="Tickets" valor={inf.tickets} />
            <Kpi titulo="Ticket medio" valor={euros(inf.ticket_medio)} />
            <Kpi titulo="Comensales" valor={inf.comensales} />
            <Kpi texto titulo="Anulaciones" valor={`${inf.anulaciones.cuentas} ${inf.anulaciones.cuentas === 1 ? 'cuenta' : 'cuentas'} · ${inf.anulaciones.lineas} ${inf.anulaciones.lineas === 1 ? 'línea' : 'líneas'}`} />
          </div>

          <div className="informes-tablas">
            <Tabla titulo="IVA por tipo" columnas={['Tipo', 'Base', 'Cuota', 'Total']}
              filas={inf.por_impuesto.map((i) => [`${cantidad(i.pct)} %`, euros(i.base), euros(i.cuota), euros(i.total)])} />
            <Tabla titulo="Formas de pago" columnas={['Forma de pago', 'Cobros', 'Importe']}
              filas={[
                ...inf.por_metodo.map((m) => [m.nombre, m.n, euros(m.total)]),
                ...(inf.mixtos.n ? [[`De ellos, pago mixto`, inf.mixtos.n, euros(inf.mixtos.total)]] : []),
              ]} />
            <Tabla titulo="Ventas por zona" columnas={['Zona', 'Tickets', 'Importe']}
              filas={(inf.por_zona || []).map((z) => [z.nombre, z.tickets, euros(z.total)])} />
            <Tabla titulo="Ventas por familia" columnas={['Familia', 'Unidades', 'Importe']}
              filas={inf.por_familia.map((f) => [f.nombre, cantidad(f.unidades), euros(f.total)])} />
          </div>

          <Tabla titulo="Ventas por producto" columnas={['Producto', 'Unidades', 'Importe']}
            filas={inf.por_producto.map((p) => [p.nombre, cantidad(p.unidades), euros(p.total)])} />
          <p className="texto-suave">
            Los menús cuentan una vez por su precio cerrado (familia «Menús»); cada elección suma
            unidades en su familia y solo su suplemento, sin doble conteo.
          </p>
        </>
      )}
    </div>
  );
}

function Kpi({ titulo, valor, grande, texto }) {
  return (
    <div className={`tarjeta informes-kpi ${grande ? 'grande' : ''} ${texto ? 'texto' : ''}`}>
      <span>{titulo}</span>
      <b>{valor}</b>
    </div>
  );
}

function Tabla({ titulo, columnas, filas }) {
  return (
    <div className="tarjeta informes-tabla">
      <h3>{titulo}</h3>
      {filas.length ? (
        <table className="tabla">
          <thead><tr>{columnas.map((c, i) => <th key={c} className={i ? 'num' : ''}>{c}</th>)}</tr></thead>
          <tbody>
            {filas.map((f, i) => (
              <tr key={i}>{f.map((v, j) => <td key={j} className={j ? 'num' : ''}>{v}</td>)}</tr>
            ))}
          </tbody>
        </table>
      ) : <p className="texto-suave">Sin ventas en el periodo.</p>}
    </div>
  );
}
