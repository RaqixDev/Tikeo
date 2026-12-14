import { useState } from 'react';
import { get, post } from '../api';
import { Modal, useUI } from '../componentes/ui';
import { euros } from '../util';

// Menú del día (0.3a), parte cliente: asistente táctil de pedido y
// utilidades para tratar la instancia de un menú como grupo inseparable
// en la comanda, al dividir y al traspasar.

export const DIAS_MENU = ['L', 'M', 'X', 'J', 'V', 'S', 'D']; // lunes=1 .. domingo=7

// "L–V 13:00–16:00", "Todos los días", "S-D 12:00–16:00"…
export function textoFranja(menu) {
  const dias = String(menu?.dias || '').split(',').map(Number).filter((d) => d >= 1 && d <= 7);
  let textoDias;
  if (dias.length === 7) textoDias = 'Todos los días';
  else if (dias.join(',') === '1,2,3,4,5') textoDias = 'L–V';
  else if (dias.join(',') === '6,7') textoDias = 'S–D';
  else textoDias = dias.map((d) => DIAS_MENU[d - 1]).join('-');
  return menu?.hora_desde && menu?.hora_hasta
    ? `${textoDias} ${menu.hora_desde}–${menu.hora_hasta}`
    : `${textoDias} · todo el día`;
}

// Agrupa las líneas de un pedido por instancia de menú. Cada grupo:
// { instancia, nombre, base, elecciones, lineas, total, pendientes,
//   algunaEnviada, activas } con el total = base + suplementos de las
// elecciones no anuladas (lo mismo que suma el servidor).
export function agruparMenus(lineas) {
  const grupos = new Map();
  for (const l of lineas || []) {
    if (!l.menu_instancia) continue;
    if (!grupos.has(l.menu_instancia)) {
      grupos.set(l.menu_instancia, {
        instancia: l.menu_instancia,
        nombre: l.menu_nombre || l.nombre,
        base: null,
        elecciones: [],
        lineas: [],
      });
    }
    const g = grupos.get(l.menu_instancia);
    g.lineas.push(l);
    if (l.menu_es_base) g.base = l;
    else g.elecciones.push(l);
  }
  for (const g of grupos.values()) {
    g.elecciones.sort((a, b) => (a.tiempo ?? 1) - (b.tiempo ?? 1) || a.id - b.id);
    g.total = g.lineas
      .filter((l) => l.estado !== 'anulado')
      .reduce((s, l) => s + Math.round(l.precio_unitario * l.cantidad), 0);
    g.pendientes = g.elecciones.filter((l) => l.estado === 'pendiente').length;
    g.algunaEnviada = g.elecciones.some((l) => l.enviado_en || l.estado === 'enviado');
    g.activas = g.lineas.filter((l) => l.estado !== 'anulado');
    // Tiempo en el que se pinta el grupo dentro de la comanda: el de su
    // primera elección activa (bebida si la hay), o el de la base.
    const primera = g.elecciones.find((l) => l.estado !== 'anulado');
    g.tiempo = primera ? (primera.tiempo ?? 1) : (g.base?.tiempo ?? 1);
    g.orden = Math.min(...g.lineas.map((l) => l.id));
  }
  return grupos;
}

// Resumen corto de elecciones activas: "Agua · Ensalada · Paella · Flan".
export function resumenElecciones(grupo) {
  const activas = grupo.elecciones.filter((l) => l.estado !== 'anulado');
  return activas.length ? activas.map((l) => l.nombre).join(' · ') : 'Sin elecciones';
}

// Asistente táctil por pasos: un paso por grupo del menú (bebida, 1º, 2º,
// postre… según su configuración) y un resumen final. Si el servidor
// rechaza al confirmar (p. ej. un plato se agotó mientras se componía),
// el asistente sigue abierto con las elecciones intactas y el error a la
// vista, refrescando la disponibilidad de los platos.
export function AsistenteMenu({ menu: menuInicial, forzar = false, pedidoId, onCerrar, onAnadido }) {
  const ui = useUI();
  const [menu, setMenu] = useState(menuInicial);
  const [paso, setPaso] = useState(0); // 0..grupos.length-1 elecciones; grupos.length = resumen
  const [elecciones, setElecciones] = useState({}); // grupo_id -> producto_id | null (sin)
  const [notas, setNotas] = useState({}); // grupo_id -> texto
  const [error, setError] = useState('');
  const [enviando, setEnviando] = useState(false);

  const grupos = [...(menu.grupos || [])].sort((a, b) => a.orden - b.orden || a.tiempo - b.tiempo);
  const enResumen = paso >= grupos.length;
  const grupo = grupos[paso];
  const productoDe = (g) => g.productos.find((p) => p.producto_id === elecciones[g.id]);
  const total = menu.precio + grupos.reduce((s, g) => s + (productoDe(g)?.suplemento || 0), 0);
  const faltaObligatorio = grupos.some((g) => g.obligatorio && !elecciones[g.id]);

  const elegir = (g, productoId) => {
    setElecciones((e) => ({ ...e, [g.id]: productoId }));
    setError('');
    setPaso((p) => Math.min(p + 1, grupos.length));
  };

  const notaGrupo = async (g) => {
    const n = await ui.pedirTexto({
      titulo: `Nota: ${productoDe(g)?.nombre || g.nombre}`,
      inicial: notas[g.id] || '',
      sugerencias: ['Sin sal', 'Poco hecho', 'Muy hecho', 'Alergia', 'Para compartir'],
    });
    if (n !== undefined) setNotas((x) => ({ ...x, [g.id]: n }));
  };

  const confirmar = async () => {
    if (enviando || faltaObligatorio) return;
    setEnviando(true);
    setError('');
    try {
      const r = await post(`/pedidos/${pedidoId}/menus`, {
        menu_id: menu.id,
        elecciones: grupos.map((g) => ({
          grupo_id: g.id,
          producto_id: elecciones[g.id] ?? null,
          ...(notas[g.id] ? { notas: notas[g.id] } : {}),
        })),
        ...(forzar ? { forzar: true } : {}),
      });
      onAnadido(r);
    } catch (e) {
      // No se pierde nada de lo elegido: se enseña el error y se refresca
      // el menú para que el plato agotado salga tachado al volver atrás.
      setError(e.message || 'No se ha podido añadir el menú');
      try {
        const fresco = await get(`/menus/${menu.id}`);
        if (fresco?.grupos) setMenu(fresco);
      } catch { /* se queda el menú que ya teníamos */ }
    } finally {
      setEnviando(false);
    }
  };

  return (
    <Modal
      titulo={`${menu.nombre} · ${euros(menu.precio)}`}
      onCerrar={enviando ? undefined : onCerrar}
      ancho={880}
      clase="modal-menu"
      pie={(
        <>
          <span className="pie-total menu-total-vivo">
            <small>Total menú</small> {euros(total)}
          </span>
          {paso > 0 && (
            <button className="btn btn-grande" disabled={enviando} onClick={() => setPaso(paso - 1)}>‹ Atrás</button>
          )}
          <button className="btn btn-grande" disabled={enviando} onClick={onCerrar}>Cancelar</button>
          {!enResumen ? (
            <button
              className="btn btn-grande btn-primario"
              disabled={!!grupo?.obligatorio && !elecciones[grupo.id]}
              onClick={() => {
                if (!grupo.obligatorio && elecciones[grupo.id] === undefined)
                  setElecciones((e) => ({ ...e, [grupo.id]: null }));
                setPaso(paso + 1);
              }}
            >
              {grupo && !grupo.obligatorio && !elecciones[grupo.id] ? `Sin ${grupo.nombre.toLowerCase()} ›` : 'Siguiente ›'}
            </button>
          ) : (
            <button className="btn btn-grande btn-primario" disabled={enviando || faltaObligatorio} onClick={confirmar}>
              {enviando ? 'Añadiendo…' : `✓ Añadir menú · ${euros(total)}`}
            </button>
          )}
        </>
      )}
    >
      {forzar && (
        <div className="menu-aviso-forzar" role="alert">
          ⚠ Fuera de franja ({textoFranja(menu)}): lo fuerzas como encargado y quedará registrado en auditoría.
        </div>
      )}
      {error && <div className="menu-error" role="alert">⚠ {error} Revisa las elecciones: no se ha añadido nada.</div>}

      <div className="menu-progreso" aria-label="Pasos del menú">
        {grupos.map((g, i) => {
          const elegido = productoDe(g);
          const sin = elecciones[g.id] === null;
          return (
            <button
              key={g.id}
              className={`menu-paso ${i === paso ? 'actual' : ''} ${elegido || sin ? 'hecho' : ''}`}
              disabled={i > paso && !elegido && !sin}
              onClick={() => setPaso(i)}
            >
              <b>{i + 1}. {g.nombre}</b>
              <small>{elegido ? elegido.nombre : sin ? `Sin ${g.nombre.toLowerCase()}` : g.obligatorio ? 'obligatorio' : 'opcional'}</small>
            </button>
          );
        })}
        <button
          className={`menu-paso ${enResumen ? 'actual' : ''}`}
          disabled={faltaObligatorio}
          onClick={() => setPaso(grupos.length)}
        >
          <b>{grupos.length + 1}. Resumen</b>
          <small>{euros(total)}</small>
        </button>
      </div>

      {!enResumen && grupo && (
        <>
          <h3 className="menu-paso-titulo">
            Elige {grupo.nombre.toLowerCase()}
            {grupo.obligatorio
              ? <span className="etiqueta">obligatorio</span>
              : <span className="etiqueta suave">opcional · sin descuento si no lo quieres</span>}
          </h3>
          <div className="menu-platos">
            {!grupo.obligatorio && (
              <button
                className={`menu-plato menu-plato-sin ${elecciones[grupo.id] === null ? 'activo' : ''}`}
                onClick={() => elegir(grupo, null)}
              >
                <span className="menu-plato-nombre">Sin {grupo.nombre.toLowerCase()}</span>
                <span className="menu-plato-precio">sin descuento</span>
              </button>
            )}
            {grupo.productos.map((p) => {
              const agotado = !p.disponible || !p.activo;
              return (
                <button
                  key={p.producto_id}
                  disabled={agotado}
                  className={`menu-plato ${elecciones[grupo.id] === p.producto_id ? 'activo' : ''} ${agotado ? 'agotado' : ''}`}
                  onClick={() => elegir(grupo, p.producto_id)}
                >
                  <span className="menu-plato-nombre">{p.nombre_corto || p.nombre}</span>
                  {agotado
                    ? <span className="producto-etiqueta-agotado">Agotado</span>
                    : <span className={`menu-plato-precio ${p.suplemento ? 'con-suplemento' : ''}`}>
                        {p.suplemento ? `+${euros(p.suplemento)}` : 'incluido'}
                      </span>}
                </button>
              );
            })}
            {grupo.productos.length === 0 && <div className="vacio">Este grupo no tiene platos configurados</div>}
          </div>
        </>
      )}

      {enResumen && (
        <>
          <h3 className="menu-paso-titulo">Resumen del menú</h3>
          <div className="menu-resumen">
            {grupos.map((g) => {
              const p = productoDe(g);
              return (
                <div key={g.id} className="menu-resumen-fila">
                  <span className="menu-resumen-grupo">{g.nombre}</span>
                  <span className="menu-resumen-plato">
                    {p ? p.nombre : <em>Sin {g.nombre.toLowerCase()} (sin descuento)</em>}
                    {notas[g.id] && <small className="linea-nota">✎ {notas[g.id]}</small>}
                  </span>
                  <span className="menu-resumen-suplemento">{p?.suplemento ? `+${euros(p.suplemento)}` : ''}</span>
                  {p && <button className="btn btn-peq" onClick={() => notaGrupo(g)}>✎ Nota</button>}
                  <button className="btn btn-peq" onClick={() => setPaso(grupos.indexOf(g))}>Cambiar</button>
                </div>
              );
            })}
            <div className="menu-resumen-fila menu-resumen-total">
              <span className="menu-resumen-grupo">Total</span>
              <span className="menu-resumen-plato">{menu.nombre} {euros(menu.precio)}{total > menu.precio ? ` + suplementos ${euros(total - menu.precio)}` : ''}</span>
              <span className="menu-resumen-suplemento">{euros(total)}</span>
            </div>
          </div>
          {faltaObligatorio && <p className="texto-suave">Falta elegir algún plato obligatorio.</p>}
        </>
      )}
    </Modal>
  );
}
