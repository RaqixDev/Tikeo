import { useState } from 'react';
import { get, post } from '../api';
import { Modal, useUI } from '../componentes/ui';
import { euros } from '../util';
import { NOTAS_RAPIDAS, NOMBRE_NOTA, textoAlergenos, conflictoAlergia } from '../alergenos';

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
// postre… según su configuración) y un resumen final. Con cantidad > 1
// compone varios menús a la vez (de 1 a 20, el máximo de la API): en cada
// sección hay que teclear tantas elecciones como menús
// (puede repetirse el mismo plato) antes de continuar; en las opcionales
// se puede seguir con menos, contando «sin …» como elección. El orden en
// que se teclea asigna cada elección a una persona en el resumen.
// Si el servidor rechaza al confirmar (p. ej. un plato se agotó mientras
// se componía), el asistente sigue abierto con las elecciones intactas y
// el error a la vista, refrescando la disponibilidad de los platos.
export function AsistenteMenu({ menu: menuInicial, cantidad: cantidadInicial = 1, forzar = false, pedidoId, onCerrar, onAnadido }) {
  const ui = useUI();
  const [menu, setMenu] = useState(menuInicial);
  // Cantidad de menús a componer: viene del selector ×N de la pantalla de
  // pedido, pero también se puede cambiar aquí dentro sin salir, así el
  // asistente nunca depende de en qué orden se tecleó el ×N fuera.
  const [cantidad, setCantidad] = useState(() => Math.min(20, Math.max(1, cantidadInicial || 1)));
  const [paso, setPaso] = useState(0); // 0..grupos.length-1 elecciones; grupos.length = resumen
  const [elecciones, setElecciones] = useState({}); // grupo_id -> [producto_id|null, ...] en orden tecleado
  const [notas, setNotas] = useState({}); // `${grupo_id}:${persona}` -> texto
  const [notasRapidas, setNotasRapidas] = useState({}); // `${grupo_id}:${persona}` -> [codigos]
  const [error, setError] = useState('');
  const [enviando, setEnviando] = useState(false);

  const grupos = [...(menu.grupos || [])].sort((a, b) => a.orden - b.orden || a.tiempo - b.tiempo);
  const enResumen = paso >= grupos.length;
  const grupo = grupos[paso];
  const listaDe = (g) => elecciones[g.id] || [];
  const productoEn = (g, i) => g.productos.find((p) => p.producto_id === listaDe(g)[i]);
  const suplementos = grupos.reduce(
    (s, g) => s + listaDe(g).reduce((a, pid) => a + (g.productos.find((p) => p.producto_id === pid)?.suplemento || 0), 0),
    0,
  );
  const total = cantidad * menu.precio + suplementos;
  const completo = (g) => listaDe(g).length >= cantidad;
  const faltaObligatorio = grupos.some((g) => g.obligatorio && !completo(g));
  const vecesElegido = (g, productoId) => listaDe(g).filter((x) => x === productoId).length;

  const elegir = (g, productoId) => {
    if (cantidad > 1 && listaDe(g).length >= cantidad) return;
    // Con un solo menú, tocar otro plato sustituye la elección.
    const nueva = cantidad === 1 ? [productoId] : [...listaDe(g), productoId];
    setElecciones((e) => ({ ...e, [g.id]: nueva }));
    setError('');
    // Al completar la sección se avanza solo; si falta alguna, se queda
    // esperando la siguiente elección de la misma sección.
    if (nueva.length >= cantidad) setPaso((p) => Math.min(p + 1, grupos.length));
  };

  const quitarEleccion = (g, indice) => {
    setElecciones((e) => ({ ...e, [g.id]: listaDe(g).filter((_, i) => i !== indice) }));
    const desplazar = (n) => {
      const copia = { ...n };
      for (let i = indice; i < cantidad; i++) {
        if (copia[`${g.id}:${i + 1}`]) copia[`${g.id}:${i}`] = copia[`${g.id}:${i + 1}`];
        else delete copia[`${g.id}:${i}`];
      }
      return copia;
    };
    setNotas(desplazar);
    setNotasRapidas(desplazar);
    setError('');
  };

  // Cambiar cuántos menús se componen sin salir del asistente: conserva
  // las elecciones ya tecleadas que quepan en la nueva cantidad (y sus
  // notas), descarta las que sobren al bajar y, si al subir falta alguna
  // sección obligatoria, salta a la primera incompleta.
  const cambiarCantidad = (valor) => {
    const n = Math.min(20, Math.max(1, valor));
    if (enviando || n === cantidad) return;
    setCantidad(n);
    setElecciones((e) => Object.fromEntries(
      Object.entries(e).map(([gid, lista]) => [gid, lista.slice(0, n)]),
    ));
    setNotas((x) => Object.fromEntries(
      Object.entries(x).filter(([clave]) => Number(clave.split(':')[1]) < n),
    ));
    setNotasRapidas((x) => Object.fromEntries(
      Object.entries(x).filter(([clave]) => Number(clave.split(':')[1]) < n),
    ));
    setError('');
    if (enResumen) {
      const incompleto = grupos.findIndex((g) => g.obligatorio && listaDe(g).length < n);
      if (incompleto >= 0) setPaso(incompleto);
    }
  };

  const notaEleccion = async (g, i) => {
    const clave = `${g.id}:${i}`;
    const n = await ui.pedirTexto({
      titulo: `Nota: ${productoEn(g, i)?.nombre || g.nombre}${cantidad > 1 ? ` · Persona ${i + 1}` : ''}`,
      inicial: notas[clave] || '',
      sugerencias: ['Sin sal', 'Poco hecho', 'Muy hecho', 'Sin gluten', 'Alergia', 'Para compartir', 'Marchar ya'],
    });
    if (n !== undefined) setNotas((x) => ({ ...x, [clave]: n }));
  };

  const confirmar = async () => {
    if (enviando || faltaObligatorio) return;
    setEnviando(true);
    setError('');
    try {
      const instancias = Array.from({ length: cantidad }, (_, persona) => ({
        elecciones: grupos.map((g) => ({
          grupo_id: g.id,
          producto_id: listaDe(g)[persona] ?? null,
          ...(notas[`${g.id}:${persona}`] ? { notas: notas[`${g.id}:${persona}`] } : {}),
          ...(notasRapidas[`${g.id}:${persona}`]?.length ? { notas_rapidas: notasRapidas[`${g.id}:${persona}`] } : {}),
        })),
      }));
      const r = await post(`/pedidos/${pedidoId}/menus`, {
        menu_id: menu.id,
        ...(cantidad === 1 ? { elecciones: instancias[0].elecciones } : { instancias }),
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

  const elegidasGrupo = grupo ? listaDe(grupo).length : 0;
  const puedeSeguir = !grupo || !grupo.obligatorio || completo(grupo);

  return (
    <Modal
      titulo={cantidad > 1
        ? `${cantidad} × ${menu.nombre} · ${euros(menu.precio)} cada uno`
        : `${menu.nombre} · ${euros(menu.precio)}`}
      onCerrar={enviando ? undefined : onCerrar}
      ancho={880}
      clase="modal-menu"
      pie={(
        <>
          <span className="pie-total menu-total-vivo">
            <small>{cantidad > 1 ? `Total ${cantidad} menús` : 'Total menú'}</small> {euros(total)}
          </span>
          {paso > 0 && (
            <button className="btn btn-grande" disabled={enviando} onClick={() => setPaso(paso - 1)}>‹ Atrás</button>
          )}
          <button className="btn btn-grande" disabled={enviando} onClick={onCerrar}>Cancelar</button>
          {!enResumen ? (
            <button
              className="btn btn-grande btn-primario"
              disabled={!puedeSeguir}
              onClick={() => setPaso(paso + 1)}
            >
              {grupo && !grupo.obligatorio && elegidasGrupo < cantidad
                ? (elegidasGrupo === 0
                  ? `Sin ${grupo.nombre.toLowerCase()} ›`
                  : `Continuar con ${elegidasGrupo} de ${cantidad} ›`)
                : 'Siguiente ›'}
            </button>
          ) : (
            <button className="btn btn-grande btn-primario" disabled={enviando || faltaObligatorio} onClick={confirmar}>
              {enviando ? 'Añadiendo…' : cantidad > 1 ? `✓ Añadir ${cantidad} menús · ${euros(total)}` : `✓ Añadir menú · ${euros(total)}`}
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

      <div className="menu-cantidad" aria-label="Cantidad de menús">
        <span className="menu-cantidad-titulo">¿Cuántos menús?</span>
        <div className="menu-cantidad-opciones">
          {[1, 2, 3, 4, 5].map((n) => (
            <button
              key={n}
              className={`btn btn-mult ${cantidad === n ? 'activo' : ''}`}
              aria-pressed={cantidad === n}
              disabled={enviando}
              onClick={() => cambiarCantidad(n)}
            >×{n}</button>
          ))}
          <div className="menu-cantidad-contador" aria-label="Más de cinco menús">
            <button
              className="btn menu-cantidad-paso"
              aria-label="Un menú menos"
              disabled={enviando || cantidad <= 1}
              onClick={() => cambiarCantidad(cantidad - 1)}
            >−</button>
            <span className="menu-cantidad-numero" aria-live="polite" aria-label={`${cantidad} menús`}>{cantidad}</span>
            <button
              className="btn menu-cantidad-paso"
              aria-label="Un menú más"
              disabled={enviando || cantidad >= 20}
              onClick={() => cambiarCantidad(cantidad + 1)}
            >+</button>
          </div>
        </div>
        <span className="menu-cantidad-ayuda">
          {cantidad > 1
            ? `En cada sección hay que teclear ${cantidad} elecciones`
            : 'Toca ×2..×5 o sube con + hasta 20 si son muchas personas'}
        </span>
      </div>

      <div className="menu-progreso" aria-label="Pasos del menú">
        {grupos.map((g, i) => {
          const lista = listaDe(g);
          const nombres = lista.map((pid) => (pid === null
            ? `Sin ${g.nombre.toLowerCase()}`
            : g.productos.find((p) => p.producto_id === pid)?.nombre)).filter(Boolean);
          const hecho = g.obligatorio ? completo(g) : lista.length > 0;
          return (
            <button
              key={g.id}
              className={`menu-paso ${i === paso ? 'actual' : ''} ${hecho ? 'hecho' : ''}`}
              disabled={i > paso && !lista.length}
              onClick={() => setPaso(i)}
            >
              <b>{i + 1}. {g.nombre}{cantidad > 1 ? ` · ${lista.length}/${cantidad}` : ''}</b>
              <small>{nombres.length ? nombres.join(' · ') : g.obligatorio ? 'obligatorio' : 'opcional'}</small>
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
            {cantidad > 1
              ? <>Elige {cantidad} × {grupo.nombre.toLowerCase()} <span className="menu-cuenta">{grupo.nombre} {Math.min(elegidasGrupo + 1, cantidad)} de {cantidad}</span></>
              : <>Elige {grupo.nombre.toLowerCase()}</>}
            {grupo.obligatorio
              ? <span className="etiqueta">obligatorio</span>
              : <span className="etiqueta suave">opcional · sin descuento si no lo quieres</span>}
          </h3>
          {cantidad > 1 && (
            <div className={`menu-elegidas ${cantidad > 5 ? 'muchas' : ''}`} aria-label={`Elecciones de ${grupo.nombre}`}>
              {Array.from({ length: cantidad }, (_, i) => {
                const pid = listaDe(grupo)[i];
                const p = productoEn(grupo, i);
                return (
                  <span key={i} className={`menu-elegida ${i < elegidasGrupo ? 'hecha' : i === elegidasGrupo ? 'siguiente' : ''}`}>
                    <b>{i + 1}</b>
                    {i < elegidasGrupo
                      ? <>{pid === null ? `Sin ${grupo.nombre.toLowerCase()}` : p?.nombre}
                          {p?.suplemento ? ` (+${euros(p.suplemento)})` : ''}
                          <button className="menu-elegida-quitar" aria-label={`Quitar elección ${i + 1} de ${grupo.nombre}`}
                            onClick={() => quitarEleccion(grupo, i)}>✕</button></>
                      : i === elegidasGrupo ? 'elige ahora…' : 'pendiente'}
                  </span>
                );
              })}
            </div>
          )}
          <div className="menu-platos">
            {!grupo.obligatorio && (
              <button
                className={`menu-plato menu-plato-sin ${vecesElegido(grupo, null) ? 'activo' : ''}`}
                disabled={cantidad > 1 && completo(grupo)}
                onClick={() => elegir(grupo, null)}
              >
                <span className="menu-plato-nombre">
                  Sin {grupo.nombre.toLowerCase()}
                  {vecesElegido(grupo, null) > 0 && <span className="menu-plato-veces">×{vecesElegido(grupo, null)}</span>}
                </span>
                <span className="menu-plato-precio">sin descuento</span>
              </button>
            )}
            {grupo.productos.map((p) => {
              const agotado = !p.disponible || !p.activo;
              const veces = vecesElegido(grupo, p.producto_id);
              return (
                <button
                  key={p.producto_id}
                  disabled={agotado || (cantidad > 1 && completo(grupo))}
                  className={`menu-plato ${veces ? 'activo' : ''} ${agotado ? 'agotado' : ''}`}
                  onClick={() => elegir(grupo, p.producto_id)}
                >
                  <span className="menu-plato-nombre">
                    {p.nombre_corto || p.nombre}
                    {veces > 0 && <span className="menu-plato-veces">×{veces}</span>}
                    <small className={`producto-alergenos ${p.alergenos?.length ? '' : 'sin-declarar'}`}>{textoAlergenos(p)}</small>
                  </span>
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
          {cantidad === 1 && listaDe(grupo).length > 0 && (
            <p className="texto-suave">Toca otro plato para cambiar la elección, o sigue con «Siguiente».</p>
          )}
        </>
      )}

      {enResumen && (
        <>
          <h3 className="menu-paso-titulo">{cantidad > 1 ? `Resumen de los ${cantidad} menús` : 'Resumen del menú'}</h3>
          {Array.from({ length: cantidad }, (_, persona) => (
            <div key={persona} className="menu-resumen">
              {cantidad > 1 && <h4 className="menu-resumen-persona">Persona {persona + 1}</h4>}
              {grupos.map((g) => {
                const p = productoEn(g, persona);
                return (
                  <div key={g.id} className="menu-resumen-fila">
                    <span className="menu-resumen-grupo">{g.nombre}</span>
                    <span className="menu-resumen-plato">
                      {p ? p.nombre : <em>Sin {g.nombre.toLowerCase()} (sin descuento)</em>}
                      {p && <small className={`producto-alergenos ${p.alergenos?.length ? '' : 'sin-declarar'}`}>{textoAlergenos(p)}</small>}
                      {(notasRapidas[`${g.id}:${persona}`] || []).length > 0 && (
                        <small className="linea-nota">✎ {(notasRapidas[`${g.id}:${persona}`] || []).map((c) => NOMBRE_NOTA[c] || c).join(' · ')}</small>
                      )}
                      {notas[`${g.id}:${persona}`] && <small className="linea-nota">✎ {notas[`${g.id}:${persona}`]}</small>}
                      {p && (() => {
                        const c = conflictoAlergia({
                          nombre: p.nombre, notas: notas[`${g.id}:${persona}`],
                          notas_rapidas: notasRapidas[`${g.id}:${persona}`] || [],
                          alergenos: p.alergenos || [],
                        });
                        return c ? <small className="linea-alergia">⚠ {c.mensaje}. Al enviar habrá que confirmarlo.</small> : null;
                      })()}
                      {p && (
                        <span className="chips menu-notas-rapidas">
                          {NOTAS_RAPIDAS.map((n) => {
                            const clave = `${g.id}:${persona}`;
                            const activa = (notasRapidas[clave] || []).includes(n.codigo);
                            return (
                              <button key={n.codigo} type="button"
                                className={`chip ${activa ? 'activo' : ''} ${n.codigo === 'alergia' || n.codigo === 'sin_gluten' ? 'chip-alergia' : ''}`}
                                aria-pressed={activa}
                                onClick={() => setNotasRapidas((x) => ({
                                  ...x,
                                  [clave]: activa
                                    ? (x[clave] || []).filter((c) => c !== n.codigo)
                                    : [...(x[clave] || []), n.codigo],
                                }))}>{n.nombre}</button>
                            );
                          })}
                        </span>
                      )}
                    </span>
                    <span className="menu-resumen-suplemento">{p?.suplemento ? `+${euros(p.suplemento)}` : ''}</span>
                    {p && <button className="btn btn-peq" onClick={() => notaEleccion(g, persona)}>✎ Nota</button>}
                    <button className="btn btn-peq" onClick={() => setPaso(grupos.indexOf(g))}>Cambiar</button>
                  </div>
                );
              })}
            </div>
          ))}
          <div className="menu-resumen">
            <div className="menu-resumen-fila menu-resumen-total">
              <span className="menu-resumen-grupo">Total</span>
              <span className="menu-resumen-plato">
                {cantidad > 1 ? `${cantidad} × ${menu.nombre} ${euros(menu.precio)}` : `${menu.nombre} ${euros(menu.precio)}`}
                {suplementos ? ` + suplementos ${euros(suplementos)}` : ''}
              </span>
              <span className="menu-resumen-suplemento">{euros(total)}</span>
            </div>
          </div>
          {faltaObligatorio && <p className="texto-suave">Falta completar alguna sección obligatoria.</p>}
        </>
      )}
    </Modal>
  );
}
