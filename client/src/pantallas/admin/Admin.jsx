import { useState, useEffect } from 'react';
import { get, put, post } from '../../api';
import { useApp } from '../../App';
import { useUI } from '../../componentes/ui';
import { useDatos, euros, esAdmin } from '../../util';
import Mantenimiento, { Campo, colorPunto, si } from './Mantenimiento';
import MenusAdmin from './MenusAdmin';
import Informes from './Informes';
import EditorSala from './EditorSala';
import { PanelImpresion } from '../Impresion';
import { PanelSistema, PanelCopias } from '../Sistema';

const OPCIONES_TIEMPO = [
  { valor: 0, texto: 'Bebidas' },
  { valor: 1, texto: '1º' },
  { valor: 2, texto: '2º' },
  { valor: 3, texto: 'Postre' },
];
const nombreTiempo = (t) => OPCIONES_TIEMPO.find((o) => o.valor === t)?.texto || '1º';

export default function Admin() {
  const { usuario } = useApp();
  const secciones = [
    ['productos', 'Productos', '🍽'],
    ['menus', 'Menús', '🍱'],
    ['familias', 'Familias', '🗂'],
    ['modificadores', 'Modificadores', '⚙'],
    ['sala', 'Sala y mesas', '▦'],
    ...(esAdmin(usuario) ? [
      ['usuarios', 'Usuarios', '👤'],
      ['impresoras', 'Impresoras', '🖨'],
      ['pagos', 'Formas de pago', '💳'],
      ['impuestos', 'Impuestos', '%'],
      ['empresa', 'Empresa y ticket', '🏪'],
      ['terminales', 'Terminales y red', '📶'],
      ['copias', 'Copias de seguridad', '💾'],
    ] : []),
    ['informes', 'Informes', '📊'],
    ['sistema', 'Estado del sistema', '🩺'],
    ['impresion', 'Cola de impresión', '🖨'],
    ['registro', 'Registro de acciones', '📋'],
  ];
  const [sec, setSec] = useState('productos');
  return (
    <div className="admin">
      <nav className="admin-menu">
        {secciones.map(([k, t, i]) => (
          <button key={k} className={`admin-item ${sec === k ? 'activo' : ''}`} onClick={() => setSec(k)}><span>{i}</span>{t}</button>
        ))}
      </nav>
      <div className="admin-cuerpo">
        {sec === 'productos' && <Productos />}
        {sec === 'menus' && <MenusAdmin />}
        {sec === 'familias' && <Familias />}
        {sec === 'modificadores' && <Modificadores />}
        {sec === 'sala' && <EditorSala />}
        {sec === 'usuarios' && <Usuarios />}
        {sec === 'impresoras' && <Impresoras />}
        {sec === 'pagos' && <FormasPago />}
        {sec === 'impuestos' && <Impuestos />}
        {sec === 'empresa' && <Empresa />}
        {sec === 'terminales' && <Terminales />}
        {sec === 'copias' && <PanelCopias />}
        {sec === 'informes' && <Informes />}
        {sec === 'sistema' && <PanelSistema />}
        {sec === 'impresion' && <PanelImpresion />}
        {sec === 'registro' && <Registro />}
      </div>
    </div>
  );
}

function useImpresoras() {
  const [imp] = useDatos(() => get('/impresoras'), [], ['config']);
  return (imp || []).map((i) => ({ valor: i.id, texto: i.nombre }));
}

function Productos() {
  const { catalogo } = useApp();
  const impresoras = useImpresoras();
  const [familia, setFamilia] = useState('');
  const fam = (id) => catalogo.familias.find((f) => f.id === id);
  return (
    <>
      <div className="filtro-familias chips">
        <button className={`chip ${familia === '' ? 'activo' : ''}`} onClick={() => setFamilia('')}>Todas</button>
        {catalogo.familias.map((f) => (
          <button key={f.id} className={`chip ${familia === f.id ? 'activo' : ''}`} onClick={() => setFamilia(f.id)}>{colorPunto(f.color)} {f.nombre}</button>
        ))}
      </div>
      <Mantenimiento
        tabla="productos" titulo="Productos" eventos={['catalogo']}
        filtro={familia === '' ? null : (p) => p.familia_id === familia}
        ordenar={(a, b) => {
          const fa = catalogo.familias.findIndex((f) => f.id === a.familia_id);
          const fb = catalogo.familias.findIndex((f) => f.id === b.familia_id);
          return fa - fb || a.orden - b.orden || a.nombre.localeCompare(b.nombre);
        }}
        nuevo={{ precio: 0, familia_id: familia || catalogo.familias[0]?.id, impuesto_id: catalogo.impuestos[0]?.id, orden: 0, activo: 1, precio_libre: 0, disponible: 1, grupos_modificadores: [] }}
        columnas={[
          { titulo: '', valor: (p) => colorPunto(p.color || fam(p.familia_id)?.color) },
          { titulo: 'Nombre', valor: (p) => p.nombre },
          { titulo: 'Familia', valor: (p) => fam(p.familia_id)?.nombre || '—' },
          { titulo: 'Precio', num: true, valor: (p) => (p.precio_libre ? 'Libre' : euros(p.precio)) },
          { titulo: 'IVA', valor: (p) => catalogo.impuestos.find((i) => i.id === p.impuesto_id)?.nombre || '—' },
          { titulo: 'Modif.', valor: (p) => p.grupos_modificadores.length || '' },
          { titulo: 'Disponible', valor: (p) => (p.disponible ? 'Sí' : 'Agotado') },
          { titulo: 'Orden', num: true, valor: (p) => p.orden },
        ]}
        campos={[
          { campo: 'nombre', etiqueta: 'Nombre' },
          { campo: 'nombre_corto', etiqueta: 'Nombre corto (botón y comanda)', ayuda: 'Opcional' },
          { campo: 'familia_id', etiqueta: 'Familia', tipo: 'select', opciones: catalogo.familias.map((f) => ({ valor: f.id, texto: f.nombre })) },
          { campo: 'precio', etiqueta: 'Precio de venta (IVA incluido, €)', tipo: 'euros' },
          ...(catalogo.zonas || []).map((z) => ({
            campo: `precio_zona_${z.id}`, etiqueta: `Precio en ${z.nombre} (€)`, tipo: 'euros', opcional: true,
            ayuda: z.recargo_tipo === 'porcentaje' && z.recargo_valor
              ? `Vacío = precio normal con recargo de zona (${z.recargo_valor > 0 ? '+' : ''}${z.recargo_valor} %)`
              : z.recargo_tipo === 'importe' && z.recargo_valor
                ? `Vacío = precio normal con recargo de zona (${z.recargo_valor > 0 ? '+' : ''}${euros(z.recargo_valor)})`
                : 'Vacío = precio normal',
          })),
          { campo: 'precio_libre', etiqueta: 'Pedir precio al vender', tipo: 'bool' },
          { campo: 'disponible', etiqueta: 'Disponible para vender', tipo: 'bool', ayuda: 'Desmárcalo cuando se acabe (86): seguirá en carta, pero no se podrá pedir' },
          { campo: 'impuesto_id', etiqueta: 'Impuesto', tipo: 'select', opciones: catalogo.impuestos.map((i) => ({ valor: i.id, texto: i.nombre })) },
          { campo: 'grupos_modificadores', etiqueta: 'Modificadores', tipo: 'multi', opciones: catalogo.grupos_modificadores.map((g) => ({ valor: g.id, texto: g.nombre })) },
          { campo: 'impresora_id', etiqueta: 'Imprimir comanda en', tipo: 'select', opciones: impresoras, ayuda: 'Vacío = la de su familia' },
          { campo: 'color', etiqueta: 'Color del botón', tipo: 'color', opcional: true },
          { campo: 'codigo_barras', etiqueta: 'Código de barras' },
          { campo: 'orden', etiqueta: 'Orden', tipo: 'numero' },
        ]}
      />
    </>
  );
}

function Familias() {
  const impresoras = useImpresoras();
  return (
    <Mantenimiento
      tabla="familias" titulo="Familias" eventos={['catalogo']}
      nuevo={{ color: '#1c7ed6', orden: 0, activa: 1, tiempo_defecto: 1 }}
      columnas={[
        { titulo: '', valor: (f) => colorPunto(f.color) },
        { titulo: 'Nombre', valor: (f) => f.nombre },
        { titulo: 'Impresora', valor: (f) => impresoras.find((i) => i.valor === f.impresora_id)?.texto || '—' },
        { titulo: 'Tiempo', valor: (f) => nombreTiempo(f.tiempo_defecto ?? 1) },
        { titulo: 'Orden', num: true, valor: (f) => f.orden },
      ]}
      campos={[
        { campo: 'nombre', etiqueta: 'Nombre' },
        { campo: 'color', etiqueta: 'Color', tipo: 'color' },
        { campo: 'impresora_id', etiqueta: 'Imprimir comandas en', tipo: 'select', opciones: impresoras },
        { campo: 'tiempo_defecto', etiqueta: 'Tiempo por defecto', tipo: 'select', opciones: OPCIONES_TIEMPO, opcional: false, ayuda: 'En qué tiempo entra un producto de esta familia si el camarero no elige otro' },
        { campo: 'orden', etiqueta: 'Orden', tipo: 'numero' },
      ]}
    />
  );
}

function Modificadores() {
  const { catalogo } = useApp();
  const grupos = catalogo.grupos_modificadores.map((g) => ({ valor: g.id, texto: g.nombre }));
  return (
    <div className="dos-columnas">
      <Mantenimiento
        tabla="grupos_modificadores" titulo="Grupos" eventos={['catalogo']}
        nuevo={{ obligatorio: 0, multiple: 1, orden: 0, activo: 1 }}
        columnas={[
          { titulo: 'Nombre', valor: (g) => g.nombre },
          { titulo: 'Oblig.', valor: (g) => si(g.obligatorio) },
          { titulo: 'Varios', valor: (g) => si(g.multiple) },
        ]}
        campos={[
          { campo: 'nombre', etiqueta: 'Nombre', placeholder: 'Ej.: Punto de la carne' },
          { campo: 'obligatorio', etiqueta: 'Obligatorio elegir', tipo: 'bool' },
          { campo: 'multiple', etiqueta: 'Permite elegir varias opciones', tipo: 'bool' },
          { campo: 'orden', etiqueta: 'Orden', tipo: 'numero' },
        ]}
      />
      <Mantenimiento
        tabla="modificadores" titulo="Opciones" eventos={['catalogo']}
        nuevo={{ precio: 0, orden: 0, activo: 1, grupo_id: grupos[0]?.valor }}
        ordenar={(a, b) => a.grupo_id - b.grupo_id || a.orden - b.orden}
        columnas={[
          { titulo: 'Grupo', valor: (m) => grupos.find((g) => g.valor === m.grupo_id)?.texto || '—' },
          { titulo: 'Opción', valor: (m) => m.nombre },
          { titulo: 'Suplemento', num: true, valor: (m) => (m.precio ? euros(m.precio) : '') },
        ]}
        campos={[
          { campo: 'grupo_id', etiqueta: 'Grupo', tipo: 'select', opciones: grupos, opcional: false },
          { campo: 'nombre', etiqueta: 'Nombre' },
          { campo: 'precio', etiqueta: 'Suplemento (€)', tipo: 'euros' },
          { campo: 'orden', etiqueta: 'Orden', tipo: 'numero' },
        ]}
      />
    </div>
  );
}

const ROLES = [{ valor: 'camarero', texto: 'Camarero' }, { valor: 'encargado', texto: 'Encargado' }, { valor: 'admin', texto: 'Administrador' }];

function Usuarios() {
  return (
    <Mantenimiento
      tabla="usuarios" titulo="Usuarios" eventos={['usuarios']}
      nuevo={{ rol: 'camarero', color: '#2f9e44', activo: 1 }}
      columnas={[
        { titulo: '', valor: (u) => colorPunto(u.color) },
        { titulo: 'Nombre', valor: (u) => u.nombre },
        { titulo: 'Rol', valor: (u) => ROLES.find((r) => r.valor === u.rol)?.texto },
      ]}
      campos={[
        { campo: 'nombre', etiqueta: 'Nombre' },
        { campo: 'rol', etiqueta: 'Rol', tipo: 'select', opciones: ROLES, opcional: false,
          ayuda: 'Camarero: pedidos y cobros. Encargado: además anulaciones, descuentos, catálogo y cierre de caja. Administrador: todo.' },
        { campo: 'pin', etiqueta: 'PIN (4 a 8 dígitos)', tipo: 'pin', ayuda: 'Déjalo vacío para no cambiarlo' },
        { campo: 'color', etiqueta: 'Color', tipo: 'color' },
      ]}
    />
  );
}

function Impresoras() {
  const TIPOS = [{ valor: 'red', texto: 'Térmica en red (ESC/POS)' }, { valor: 'windows', texto: 'Impresora de Windows' }, { valor: 'ninguna', texto: 'Ninguna (solo pantalla)' }];
  const [sistema, setSistema] = useState([]);
  useEffect(() => { window.tikeo?.listarImpresoras?.().then(setSistema).catch(() => {}); }, []);
  return (
    <Mantenimiento
      tabla="impresoras" titulo="Impresoras" eventos={['config']}
      nuevo={{ tipo: 'red', direccion: '192.168.1.100:9100', ancho_caracteres: 42, es_tickets: 0, es_cocina: 0, activa: 1 }}
      columnas={[
        { titulo: 'Nombre', valor: (i) => i.nombre },
        { titulo: 'Tipo', valor: (i) => TIPOS.find((t) => t.valor === i.tipo)?.texto },
        { titulo: 'Dirección', valor: (i) => i.direccion },
        { titulo: 'Tickets', valor: (i) => si(i.es_tickets) },
        { titulo: 'Cocina', valor: (i) => si(i.es_cocina) },
      ]}
      campos={[
        { campo: 'nombre', etiqueta: 'Nombre', placeholder: 'Cocina, Barra, Tickets…' },
        { campo: 'tipo', etiqueta: 'Tipo', tipo: 'select', opciones: TIPOS, opcional: false },
        { campo: 'direccion', etiqueta: 'IP:puerto', placeholder: '192.168.1.100:9100', si: (d) => d.tipo === 'red' },
        { campo: 'direccion', etiqueta: 'Impresora de Windows', tipo: 'select', si: (d) => d.tipo === 'windows',
          opciones: sistema.map((s) => ({ valor: s.name, texto: s.displayName || s.name })),
          ayuda: sistema.length ? '' : 'La lista solo está disponible en la app de escritorio' },
        { campo: 'ancho_caracteres', etiqueta: 'Caracteres por línea', tipo: 'numero', ayuda: '80 mm ≈ 42-48 · 58 mm ≈ 32' },
        { campo: 'es_tickets', etiqueta: 'Usar para tickets de cliente y cajón', tipo: 'bool' },
        { campo: 'es_cocina', etiqueta: 'Estación de cocina: desde Barra, sus productos salen solos a cocina al tocarlos', tipo: 'bool',
          ayuda: 'Marca Cocina (y plancha o cocina fría si las tienes). No marques Barra: las bebidas no salen solas.' },
      ]}
      extraFila={(ed) => ed.id ? <BotonPrueba id={ed.id} /> : null}
    />
  );
}

function BotonPrueba({ id }) {
  const ui = useUI();
  const probar = async () => {
    try {
      const r = await post(`/impresoras/${id}/prueba`);
      ui.aviso(r.impreso ? 'Página de prueba impresa' : r.error ? `${r.error}. Queda en la cola de impresión.` : 'Impresora sin salida configurada', r.impreso ? 'ok' : 'error', 6000);
    } catch (e) { ui.error(e); }
  };
  return <button type="button" className="btn" onClick={probar}>🖨 Imprimir prueba (guarda antes los cambios)</button>;
}

function FormasPago() {
  const TIPOS = [{ valor: 'efectivo', texto: 'Efectivo' }, { valor: 'tarjeta', texto: 'Tarjeta' }, { valor: 'otro', texto: 'Otro' }];
  return (
    <Mantenimiento
      tabla="metodos_pago" titulo="Formas de pago" eventos={['catalogo']}
      nuevo={{ tipo: 'otro', abre_cajon: 0, orden: 0, activo: 1 }}
      columnas={[
        { titulo: 'Nombre', valor: (m) => m.nombre },
        { titulo: 'Tipo', valor: (m) => TIPOS.find((t) => t.valor === m.tipo)?.texto },
        { titulo: 'Abre cajón', valor: (m) => si(m.abre_cajon) },
      ]}
      campos={[
        { campo: 'nombre', etiqueta: 'Nombre' },
        { campo: 'tipo', etiqueta: 'Tipo', tipo: 'select', opciones: TIPOS, opcional: false, ayuda: 'El tipo efectivo calcula el cambio y cuenta en el arqueo' },
        { campo: 'abre_cajon', etiqueta: 'Abre el cajón', tipo: 'bool' },
        { campo: 'orden', etiqueta: 'Orden', tipo: 'numero' },
      ]}
    />
  );
}

function Impuestos() {
  return (
    <Mantenimiento
      tabla="impuestos" titulo="Impuestos" eventos={['catalogo']}
      nuevo={{ porcentaje: 10, activo: 1 }}
      columnas={[{ titulo: 'Nombre', valor: (i) => i.nombre }, { titulo: '%', num: true, valor: (i) => i.porcentaje }]}
      campos={[{ campo: 'nombre', etiqueta: 'Nombre' }, { campo: 'porcentaje', etiqueta: 'Porcentaje', tipo: 'numero' }]}
    />
  );
}

function Empresa() {
  const ui = useUI();
  const [cfg, setCfg] = useState(null);
  useEffect(() => { get('/config').then(setCfg).catch(ui.error); }, []);
  if (!cfg) return <div className="cargando">Cargando…</div>;
  const campos = [
    { campo: 'negocio_nombre', etiqueta: 'Nombre comercial' },
    { campo: 'negocio_razon_social', etiqueta: 'Razón social' },
    { campo: 'negocio_nif', etiqueta: 'NIF / CIF' },
    { campo: 'negocio_direccion', etiqueta: 'Dirección', tipo: 'area' },
    { campo: 'negocio_telefono', etiqueta: 'Teléfono' },
    { campo: 'ticket_cabecera', etiqueta: 'Texto de cabecera del ticket', tipo: 'area' },
    { campo: 'ticket_pie', etiqueta: 'Texto de pie del ticket', tipo: 'area' },
    { campo: 'ticket_serie', etiqueta: 'Serie de tickets', ayuda: 'Las devoluciones usan la misma serie con «R»' },
    { campo: 'pedir_comensales', etiqueta: 'Pedir nº de comensales al abrir mesa', tipo: 'bool' },
    { campo: 'enviar_cocina_al_salir', etiqueta: 'Enviar a cocina al volver a la sala', tipo: 'bool' },
    { campo: 'imprimir_ticket_al_cobrar', etiqueta: 'Imprimir ticket automáticamente al cobrar', tipo: 'bool' },
  ];
  const BOOLS = ['pedir_comensales', 'enviar_cocina_al_salir', 'imprimir_ticket_al_cobrar'];
  const guardar = async () => {
    try {
      const d = { ...cfg };
      for (const b of BOOLS) d[b] = d[b] === 1 || d[b] === '1' ? '1' : '0';
      setCfg(await put('/config', d));
      ui.aviso('Configuración guardada', 'ok');
    } catch (e) { ui.error(e); }
  };
  return (
    <div className="mant">
      <div className="mant-cab"><h2>Empresa y ticket</h2><button className="btn btn-primario" onClick={guardar}>Guardar</button></div>
      <div className="form form-ancho">
        {campos.map((c) => (
          <Campo key={c.campo} def={c} datos={cfg}
            valor={BOOLS.includes(c.campo) ? (cfg[c.campo] === '1' || cfg[c.campo] === 1 ? 1 : 0) : cfg[c.campo] ?? ''}
            onCambio={(v) => setCfg({ ...cfg, [c.campo]: v })} />
        ))}
      </div>
    </div>
  );
}

function Terminales() {
  const ui = useUI();
  const [info] = useDatos(() => get('/info'), []);
  const backup = async () => {
    try {
      const r = await post('/backup');
      ui.aviso(`Copia guardada: ${r.nombre}`, 'ok', 8000);
    } catch (e) { ui.error(e); }
  };
  return (
    <>
      <div className="tarjeta info-red">
        <h3>Conexión de comanderos</h3>
        <p>Los comanderos y otros terminales se conectan por WiFi a esta dirección (deben estar en la misma red):</p>
        {info?.ips.map((ip) => <div key={ip} className="direccion">http://{ip}:{info.puerto}</div>)}
        <p className="texto-suave">También puedes abrir esa dirección en el navegador de una tablet para usarla como TPV secundario.
          Si no conecta, permite «Tikeo» en el Firewall de Windows para redes privadas.</p>
        <button className="btn" onClick={backup}>💾 Hacer copia de seguridad ahora</button>
      </div>
      <Mantenimiento
        tabla="dispositivos" titulo="Terminales registrados" eventos={['config']}
        nuevo={{ tipo: 'comandero', activo: 1 }}
        columnas={[
          { titulo: 'Nombre', valor: (d) => d.nombre },
          { titulo: 'Tipo', valor: (d) => d.tipo },
          { titulo: 'Último acceso', valor: (d) => d.ultimo_acceso || '—' },
          { titulo: 'IP', valor: (d) => d.ultima_ip || '' },
        ]}
        campos={[
          { campo: 'nombre', etiqueta: 'Nombre' },
          { campo: 'tipo', etiqueta: 'Tipo', tipo: 'select', opcional: false, opciones: [{ valor: 'tpv', texto: 'TPV' }, { valor: 'comandero', texto: 'Comandero' }, { valor: 'otro', texto: 'Otro' }] },
        ]}
      />
    </>
  );
}

function Registro() {
  const [filas] = useDatos(() => get('/auditoria'), []);
  const NOMBRES = {
    anular_linea: 'Anulación de producto', anular_pedido: 'Anulación de cuenta', descuento: 'Descuento', cambio_precio: 'Cambio de precio',
    cobro: 'Cobro', mover: 'Mover / juntar', rectificar: 'Devolución', abrir_cajon: 'Apertura de cajón', caja_entrada: 'Entrada de caja', caja_salida: 'Salida de caja',
    reimprimir_comanda: 'Reimpresión de comanda', impresion_reintentar: 'Reintento de impresión', impresion_cancelar: 'Cancelación de impresión',
    backup: 'Copia de seguridad', restaurar_preparada: 'Restauración preparada', restaurar_cancelada: 'Restauración cancelada',
    menu_forzado: 'Menú forzado fuera de franja', cambio_plato: 'Cambio de plato', exportar_informe: 'Exportación de informe',
  };
  if (!filas) return <div className="cargando">Cargando…</div>;
  return (
    <div className="mant">
      <div className="mant-cab"><h2>Registro de acciones</h2></div>
      <div className="tabla-scroll">
        <table className="tabla">
          <thead><tr><th>Fecha</th><th>Usuario</th><th>Acción</th><th>Detalle</th></tr></thead>
          <tbody>
            {filas.map((f) => (
              <tr key={f.id}><td>{f.creado_en}</td><td>{f.usuario_nombre}</td><td>{NOMBRES[f.accion] || f.accion}</td>
                <td className="detalle-json">{f.entidad ? `${f.entidad} #${f.entidad_id} ` : ''}{f.detalle && f.detalle !== 'null' ? f.detalle : ''}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
