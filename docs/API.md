# API de Tikeo (v1)

Referencia para programar terminales que se conectan al TPV, en especial los **comanderos Android**.

El TPV Windows hace de servidor. Cualquier dispositivo de la misma red WiFi accede a:

```
http://<IP-del-TPV>:3001/api/...
ws://<IP-del-TPV>:3001/ws?token=...
```

La IP aparece en la pantalla de acceso del TPV y en **Gestión → Terminales y red**.
`GET /api/info` (sin autenticar) sirve para comprobar que la IP es correcta.

## Convenciones

- JSON en peticiones y respuestas (`Content-Type: application/json`).
- **Importes en céntimos** (enteros). `1250` = 12,50 €. Los precios llevan el IVA incluido.
- Fechas en hora local, con el formato `YYYY-MM-DD HH:MM:SS`.
- Los errores devuelven `{ "error": "mensaje para el usuario", "codigo": "..." }` con este código HTTP:

| HTTP | codigo | Significado |
|------|--------|-------------|
| 400 | `peticion_invalida` | Datos incorrectos (el mensaje explica cuál) |
| 401 | `no_autorizado` | Falta el token, o ha caducado → volver al login |
| 403 | `prohibido` | El rol del usuario no permite la acción |
| 404 | `no_encontrado` | |
| 409 | `conflicto` | Estado incompatible (cuenta ya cerrada, modificada desde otro terminal…) |
| 409 | `turno_cerrado` | Hay que abrir la caja antes de cobrar |
| 429 | `demasiados_intentos` | Login bloqueado temporalmente por PIN incorrectos (ver `Retry-After`) |

## Autenticación

```http
GET  /api/auth/usuarios          → [{ id, nombre, color, rol }]   (sin token, para la pantalla de acceso)
POST /api/auth/login
     { "pin": "1111", "usuario_id": 2,
       "dispositivo_id": 7,                 // el que devolvió el primer login; se guarda en el terminal
       "dispositivo_nombre": "Comandero 1", // solo en el primer login
       "dispositivo_tipo": "comandero" }
   → { token, dispositivo_id, usuario: { id, nombre, rol, color } }
POST /api/auth/logout
GET  /api/auth/yo
```

`usuario_id` es opcional: sin él, se busca al usuario por su PIN.
En el resto de llamadas hay que enviar la cabecera `Authorization: Bearer <token>`.
La sesión caduca tras 30 días sin uso.
Si el administrador desactiva el terminal en **Terminales y red**, el login responde 403.
Freno a intentos: tras 5 PIN incorrectos en 10 minutos para el mismo usuario desde la misma IP
(o desde la misma IP si no se envía `usuario_id`), el login responde **429** `demasiados_intentos`
durante 5 minutos, con cabecera `Retry-After` en segundos. Un acceso correcto limpia el contador.

Roles: `camarero` < `encargado` < `admin`. Un camarero puede tomar pedidos, enviarlos a cocina y cobrar.
Anular productos ya enviados, aplicar descuentos, cambiar precios, hacer devoluciones y cerrar la caja requieren un encargado.

## Catálogo (sincronización)

```http
GET /api/catalogo                         → catálogo completo (solo los elementos activos)
GET /api/catalogo?desde=2026-12-10 18:00:00 → solo lo cambiado desde esa fecha, incluidos los desactivados (activo = 0)
```

Respuesta:

```json
{
  "generado_en": "2026-12-10 19:00:00",
  "familias": [{ "id", "nombre", "color", "orden", "impresora_id", "tiempo_defecto", "activa" }],
  "productos": [{ "id", "familia_id", "nombre", "nombre_corto", "precio", "impuesto_id", "color",
                  "codigo_barras", "precio_libre", "disponible", "orden", "activo", "grupos_modificadores": [1, 3],
                  "precios_zona": { "2": 280 } }],
  "grupos_modificadores": [{ "id", "nombre", "obligatorio", "multiple", "orden", "activo" }],
  "modificadores": [{ "id", "grupo_id", "nombre", "precio", "orden", "activo" }],
  "impuestos": [...], "metodos_pago": [{ "id", "nombre", "tipo": "efectivo|tarjeta|otro" }],
  "zonas": [{ "id", "nombre", "orden", "activa", "recargo_tipo": "ninguno|porcentaje|importe", "recargo_valor" }],
  "menus": [{ "id", "nombre", "precio", "precios_zona": { "2": 1500 }, "impuesto_pct", "dias", "hora_desde", "hora_hasta",
              "disponible_ahora", "grupos": [{ "id", "nombre", "tiempo", "obligatorio",
              "productos": [{ "producto_id", "nombre", "precio", "disponible", "suplemento" }] }] }]
}
```

Estrategia recomendada para el comandero:

1. Descargar el catálogo completo al iniciar sesión y guardar `generado_en`.
2. Al recibir el evento `catalogo` por WebSocket, pedir `?desde=<generado_en>` y fusionar los cambios.

`disponible: 0` es un producto **agotado (86)**: sigue en el catálogo para poder pintarlo atenuado,
pero no se puede pedir. Añadirlo a un pedido (o aumentar la cantidad de una línea suya) responde
**409** `conflicto` con un mensaje tipo «Producto agotado: Lubina del día». Cambiar `disponible`
es `PUT /api/productos/:id` con `{ "disponible": 0 }` y requiere rol encargado.

**Precios por zona:** `zonas[].recargo_tipo/recargo_valor` es el recargo de la
zona (`porcentaje`: p. ej. `10` = +10 %; `importe`: céntimos por artículo).
`precios_zona` de un producto o menú es su precio propio por zona
(`{ zona_id: céntimos }`) y manda sobre el recargo; sin precio propio se
aplica el recargo y sin recargo, el precio normal. El servidor cobra el
precio de la zona de la mesa al añadir la línea (snapshot en
`precio_unitario`); la venta directa va a precio normal y el precio libre
(`precio_manual: 1` en la línea) manda sobre la zona. Se configura con
`PUT /api/zonas/:id { recargo_tipo, recargo_valor }`,
`PUT /api/productos/:id { precios_zona: { "2": 280 } }` (null quita el
precio propio) y `PUT /api/menus/:id { precios_zona: {...} }`, encargado.

`menus` trae los menús del día activos con sus grupos (ver «Menús del día»); en una descarga
incremental trae solo los cambiados desde `desde`, incluidos los desactivados (`activo: 0`).

## Sala

```http
GET /api/sala
→ { zonas: [{ id, nombre, mesas: [{ id, nombre, capacidad, forma, pos_x, pos_y, ancho, alto,
                                      pedido_id, total, comensales, abierto_en, cuenta_impresa,
                                      pendientes, pagado, usuario_nombre, version }] }],
    sin_mesa: [{ pedido_id, nombre, total, abierto_en, usuario_nombre }],
    barra: { grupos, total } }
```

`pedido_id = null` → mesa libre. `pos_x`, `pos_y`, `ancho` y `alto` son porcentajes del plano.
`sin_mesa` trae las ventas sin mesa **excepto las cuentas de barra** (tienen su
pantalla, ver abajo); `barra` resume esas cuentas para que su importe cuente en
el total abierto de sala.

## Barra (cuentas)

Una cuenta por cliente o grupo: un pedido sin mesa con `barra_numero` («Barra 7»). No
hay tabla nueva; cobrar, pasar a mesa y partir reutilizan las rutas de
`/api/pedidos` tal cual. Añadir y corregir tienen ruta propia: lo de cocina
sale solo al tocarlo y su corrección avisa a cocina.

```http
GET  /api/barra            → { grupos: [{ pedido_id, id, numero, barra_numero, nombre, apodo,
                                          color, total, pagado, pendiente, consumiciones,
                                          pendientes, abierto_en, usuario_nombre, version }],
                               zona: { id, nombre, recargo_tipo, recargo_valor } | null,
                               total_abierto, siguiente_numero }
POST /api/barra/grupos     { apodo? }  → 201 pedido completo (sin teclear: número libre
                               más bajo y color derivado del número; el apodo es opcional)
GET  /api/barra/favoritos?limite=9
                           → [{ producto_id, nombre, nombre_corto, familia_id, precio,
                                precio_normal, a_cocina, origen: "ventas"|"carta",
                                unidades_recientes, peso_reciente }]
POST /api/barra/grupos/:id/lineas   { lineas: [...] }
                           → pedido completo + auto_envio_cocina:
                             { enviadas, linea_ids, comandas }
POST /api/barra/grupos/:id/quitar   { linea_id }
                           → pedido completo + correccion: { anulada, comanda }
```

- Las cuentas van **ordenadas por antigüedad**. `color` se deriva del número
  (mismo número, mismo color, también cuando el número se reutiliza tras
  cobrar o pasar a mesa; un índice único impide dos cuentas abiertas con el
  mismo número). `consumiciones` suma cantidades sin contar la línea base de
  un menú. El cliente pinta los minutos desde `abierto_en` (ámbar ~35, rojo ~50).
- El **apodo** se guarda en `pedidos.nombre` como «Barra 7 · Los de la gorra»,
  para que ticket, comanda, KDS e informes lo enseñen sin cambios. Se cambia
  con `PATCH /api/pedidos/:id { apodo }` (vacío lo quita); un `nombre` con el
  prefijo completo también vale y no lo duplica.
- Si existe una zona activa llamada **Barra**, manda en los precios de las
  cuentas (recargo y precio propio, como en una mesa de esa zona) y el informe
  por zona las agrupa como Barra. Sin zona Barra, precio normal y
  `zona_nombre: "Barra"` para el informe. Al **pasar/juntar a una mesa**
  (`POST /pedidos/:id/mover`) se limpia `barra_numero` y el número queda libre;
  la previsualización recalcula lo sin enviar a la zona destino como siempre.
- **Favoritos dinámicos**: lo más vendido en los últimos 30 días ponderando la
  recencia (vida media 48 h: una unidad de hoy pesa como dos de hace dos días);
  cuentan líneas de cuentas abiertas y cobradas, no anuladas ni rectificativos.
  Si no hay ventas suficientes se rellena con la carta en su orden
  (`origen: "carta"`). Nunca entran agotados, desactivados, precio libre ni
  productos con modificadores obligatorios: un favorito es un toque y dentro.
  `precio` ya es el de la zona Barra si existe. `limite` por defecto 9, máximo 24.
- **Auto-envío a cocina**: al añadir desde Barra, las líneas cuyo producto
  va a una estación de cocina (`impresoras.es_cocina = 1`, la estación del
  producto o la de su familia; la llamada «Cocina» se marca sola al migrar
  y el resto se marca en Gestión → Impresoras) se envían en el toque:
  comanda impresa en esa estación y tarjeta de la cuenta en el KDS. Las
  bebidas (estación Barra) y lo sin estación quedan pendientes, y una
  ración pendiente de antes no se arrastra: solo sale lo tocado. El
  catálogo y los favoritos traen `a_cocina` por producto para pintarlo.
- Corregir una consumición es quitar **una unidad** con
  `POST /barra/grupos/:id/quitar`: pendiente se borra o baja la cantidad;
  si ya salió a cocina y aún no está lista, se anula esa unidad (auditoría,
  aviso de anulación en la tarjeta KDS de la cuenta y comanda de anulación
  impresa), y lo puede hacer el camarero. Listo o servido ya no se toca
  desde Barra: encargado desde la cuenta completa, como siempre. Cobrar
  exacto/tarjeta y partir al cobrar son `POST /pedidos/:id/cobrar` (con
  `lineas` para partir).

## Pedidos (cuentas)

Una mesa solo puede tener **una** cuenta abierta. Si se intenta abrir otra, se devuelve la existente.

```http
POST  /api/pedidos                { mesa_id, comensales }   o   { nombre: "Para llevar" }  (venta sin mesa)
GET   /api/pedidos/:id            → pedido completo (ver abajo)
PATCH /api/pedidos/:id            { comensales?, nombre?, notas?, descuento_pct?, version? }
POST  /api/pedidos/:id/lineas     { lineas: [{ producto_id, cantidad, modificadores: [ids], notas, precio?, tiempo? }] }
                                   (precio solo en productos de precio libre; línea libre: { nombre, precio, impuesto_pct, tiempo? })
POST  /api/pedidos/:id/menus      { menu_id, elecciones: [{ grupo_id, producto_id|null, notas? }], forzar? }
                                   o { menu_id, instancias: [{ elecciones: [...] }, ...], forzar? }
                                   añade uno o varios menús del día enteros (ver «Menús del día»)
PATCH /api/pedidos/:id/lineas/:l  { cantidad?, notas?, precio?, tiempo? }   (cantidad/tiempo: solo pendientes;
                                   precio: cualquier artículo de cuenta abierta, por unidad, IVA incluido;
                                   pendiente lo puede el camarero, ya enviado exige encargado —403—;
                                   en menú, la base es el precio cerrado y la elección su suplemento;
                                   cuenta cobrada/cerrada o línea anulada → 409; auditado cambio_precio)
GET  /api/pedidos/:id/lineas/:l/cambio  sustitutos para cambiar un plato ya enviado
POST /api/pedidos/:id/lineas/:l/cambio  { producto_id, confirmar_listo? }  cambia una unidad ya enviada
DELETE /api/pedidos/:id/lineas/:l?motivo=...   pendiente → se borra; enviada → se anula (encargado)
POST  /api/pedidos/:id/enviar     marca lo pendiente como enviado e imprime las comandas
                                   { tiempos: [0, 1] } envía solo esos tiempos; { tiempo: 2 } solo ese
POST  /api/pedidos/:id/marchar    { tiempo: 2 }  marcha ese tiempo: envía solo sus líneas pendientes
                                   e imprime su comanda; si no hay nada, { marchadas: 0, mensaje } sin imprimir
POST  /api/pedidos/:id/mover/previsualizar { mesa_id, lineas? }
                                  → { zona_destino, cambios: [{linea_id, nombre, antes, despues}],
                                      total_antes, total_despues } sin mover nada
                                  409 si con los precios de la zona destino el total quedaría por
                                  debajo de lo ya cobrado a cuenta (mover responde igual), y también
                                  409 si es un traspaso parcial (lineas) de una cuenta con pagos a
                                  cuenta, con el mismo mensaje que mover: la previsualización valida
                                  igual que confirmar, antes de que el usuario confirme
POST  /api/pedidos/:id/mover      { mesa_id }            mueve, o junta si la mesa destino está ocupada
                                  { mesa_id, lineas: [ids] }  traspasa solo esas líneas
                                  (al cambiar de zona, lo sin enviar se recalcula al precio de la
                                  zona destino; lo enviado y el precio libre conservan su precio)
POST  /api/pedidos/:id/cuenta     marca "cuenta pedida" e imprime la proforma
POST  /api/pedidos/:id/cobrar     ver más abajo
POST  /api/pedidos/:id/anular     { motivo }
GET   /api/pedidos/:id/ticket     → { texto }   texto del ticket (o de la proforma)
```

El pedido completo:

```json
{ "id": 12, "mesa_id": 3, "mesa_nombre": "3", "barra_numero": null, "apodo": "solo cuentas de barra",
  "color": "solo cuentas de barra", "estado": "abierto|cobrado|anulado", "comensales": 2,
  "subtotal": 3590, "descuento_pct": 0, "descuento": 0, "total": 3590, "pagado": 0, "pendiente": 3590,
  "version": 7, "usuario_nombre": "Laura", "abierto_en": "...", "serie": null, "numero": null,
  "lineas": [{ "id", "producto_id", "nombre", "cantidad", "precio_unitario", "impuesto_pct",
               "modificadores": [{ "id", "nombre", "precio" }], "notas",
               "tiempo": 0, "estado": "pendiente|enviado|anulado", "usuario_nombre",
               "menu_instancia", "menu_id", "menu_nombre", "menu_grupo_nombre", "menu_grupo_id", "menu_es_base", "suplemento",
               "cambio_de_producto_id", "cambio_de_nombre", "cambio_en", "cambio_estado_anterior",
               "creado_en", "enviado_en", "marchado_en", "estado_cocina", "preparando_en", "listo_en", "servido_en" }],
  "pagos": [{ "metodo_nombre", "metodo_tipo", "importe", "entregado", "cambio" }] }
```

`precio_unitario` ya incluye los suplementos de los modificadores.

### Concurrencia

Cada cambio incrementa `version`. Las operaciones delicadas (`PATCH /pedidos/:id`, `cobrar`) aceptan `version`:
si no coincide con la actual, devuelven 409 y el terminal debe recargar el pedido.
Añadir líneas no necesita `version`: es seguro aunque dos terminales añadan a la vez.

### Tiempos y marchas

Cada línea lleva un `tiempo`: **0** bebidas/barra inmediata, **1** primero, **2** segundo, **3** postre.
Al añadirla sin `tiempo`, hereda el `tiempo_defecto` de la familia del producto (1 si no tiene familia);
con `tiempo` explícito manda ese valor. Otro valor responde **400**. La línea guarda su tiempo como
copia: cambiar la familia después no altera líneas ya creadas, y una línea pendiente se puede mover
de tiempo con `PATCH .../lineas/:l { tiempo }`; una ya enviada, no (**409**).

Flujo típico: se pide todo al principio, se hace `POST /enviar { "tiempos": [0, 1] }` para bebidas y
primeros, y cuando la mesa está lista `POST /marchar { "tiempo": 2 }` y luego `{ "tiempo": 3 }`.
Marchar/enviar marca `enviado_en` y `marchado_en` solo en las líneas de esos tiempos e imprime una
comanda por impresora agrupada por tiempo, con el tiempo en grande (`*** MARCHA 2º ***` al marchar).
Sin parámetros, `/enviar` sigue enviando todo lo pendiente, como antes. La respuesta trae
`{ enviadas, comandas, tiempos, pedido }` (`marchar` añade `tiempo` y `marchadas`); si no hay nada
pendiente de ese tiempo, `enviadas`/`marchadas` es 0, `comandas` va vacío y `mensaje` lo explica.
El evento WebSocket `comanda` incluye `tiempos` y `marcha`. Cada elemento de `comandas` trae
`impresora`, `impresora_id`, `texto`, `impreso` y, si la impresora es real, `trabajo_id`,
`estado_impresion` e `intentos` de la cola de impresión (ver abajo); `error` si el primer
intento falló. Sin impresora real (tipo `ninguna`, inactiva o sin configurar) no se encola
nada y la respuesta lleva `sin_impresora: true`.

### Menús del día

Un menú es un **precio cerrado con elecciones por grupo**: bebida (tiempo 0), primero (1),
segundo (2) y postre (3), cada grupo obligatorio u opcional, con un suplemento opcional por
plato. Se ofrece solo en su franja: `dias` es una lista con lunes=1 … domingo=7
(`"1,2,3,4,5"` = lunes a viernes) y `hora_desde`/`hora_hasta` en `HH:MM` (la hora de fin es
excluida: 13:00–16:00 deja de ofrecerse a las 16:00; sin horas, todo el día; una franja con
fin menor que el inicio cruza la medianoche y pasada las 00:00 manda el día anterior).

```http
GET    /api/menus                  menús activos con grupos y disponible_ahora (cualquier rol)
GET    /api/menus?todos=1          también los desactivados (encargado)
GET    /api/menus/:id              un menú con sus grupos
POST   /api/menus                  crear (encargado) → 201
PUT    /api/menus/:id              editar (encargado): campos sueltos; si viene grupos, los sustituye
DELETE /api/menus/:id              desactivar, borrado lógico (encargado)
POST   /api/menus/:id/duplicar     copia con « (copia)», nace desactivada (encargado) → 201
POST   /api/pedidos/:id/menus      { menu_id, elecciones: [{ grupo_id, producto_id|null, notas? }], forzar? }
```

Un menú, tal como lo devuelven `GET /api/menus` y el catálogo:

```json
{ "id": 1, "nombre": "Menú del día", "precio": 1450, "impuesto_pct": 10, "activo": 1,
  "dias": "1,2,3,4,5", "hora_desde": "13:00", "hora_hasta": "16:00", "orden": 0,
  "disponible_ahora": true, "actualizado_en": "...",
  "grupos": [{ "id": 2, "menu_id": 1, "nombre": "Segundo", "tiempo": 2, "obligatorio": 1, "orden": 2,
    "productos": [{ "producto_id": 21, "nombre": "Lubina a la plancha", "nombre_corto": null,
                    "precio": 1950, "disponible": 1, "activo": 1, "impuesto_pct": 10,
                    "suplemento": 200, "orden": 1 }] }] }
```

Al crear/editar, `precio` y `suplemento` van en céntimos (≥ 0), `impuesto_pct` es el IVA del
menú (10 por defecto), `dias` acepta `"1,2,3,4,5"` o `[1,2,3,4,5]`, las horas van juntas o
ninguna, y cada grupo necesita al menos un producto existente (sin repetir dentro del grupo).
Datos inválidos responden **400**. Crear, editar, desactivar y duplicar emite el evento
WebSocket `catalogo` con `{ tabla: "menus", id }`.

**Pedir menús** (`POST /api/pedidos/:id/menus`) devuelve el pedido completo más
`menu_instancias` (los identificadores que agrupan las líneas de cada menú creado) y
`menu_instancia` con la primera, por compatibilidad. Con `elecciones` se pide un menú;
con `instancias` se piden varios del mismo menú en **una sola operación atómica** (el
selector ×2..×5 de la pantalla de pedido: dos personas, dos elecciones por sección,
pudiendo repetir plato). Si cualquier instancia es inválida o trae un plato agotado, no
se crea ninguna. Entre 1 y 20 instancias; mandar `elecciones` e `instancias` a la vez
responde **400**.

- Una elección por grupo. Grupo obligatorio sin elección (o con `producto_id: null`) → **400**.
  Grupo opcional con `producto_id: null` o ausente → sin esa elección y **sin descontar precio**
  («sin postre»). Producto que no pertenece al grupo, o grupo de otro menú → **400**.
- Plato **agotado (86)** o desactivado → **409** nombrando el plato, y no se crea ninguna línea
  de ninguna instancia (nada de medios menús). Menú desactivado → **409**; menú inexistente → **404**.
- **Fuera de franja**: un camarero recibe **409** («no se ofrece ahora»). Un encargado puede
  forzarlo con `"forzar": true`; queda en auditoría con acción `menu_forzado`. Un camarero que
  intente forzar recibe **403**. Dentro de franja puede pedirlo cualquiera.

Por dentro, el menú pedido es una **instancia inseparable de líneas** (todas con el mismo
`menu_instancia`, `menu_id` y `menu_nombre`, como copia de cómo se pidió):

- **Línea base** (`menu_es_base: 1`): `producto_id: null`, nombre y precio cerrado del menú,
  IVA del menú, cantidad 1, tiempo 1, sin impresora y ya `enviado`/`servido`, para que no
  aparezca en cocina ni cuente como pendiente de enviar.
- **Una línea por elección**: producto real, `precio_unitario` = suplemento (también en
  `suplemento`), IVA del plato, `menu_grupo_nombre`, tiempo del grupo e impresora del
  producto/familia. Se envía y se marcha como cualquier línea; en la comanda impresa sale
  marcada «(Menú)»; en el KDS la elección se pinta como un plato más, sin etiqueta de
  menú, y se agrupa con los iguales de su sección.

Así el total es precio cerrado + suplementos al céntimo, el desglose de IVA pone la base al
IVA del menú y cada suplemento al IVA de su plato, y cambiar mañana el menú o la carta no
altera lo ya pedido. En la cuenta y el ticket sale **una línea de menú** con el total
(base + suplementos) y las elecciones debajo en menor, con su suplemento si lo tiene.

Reglas de la instancia:

- **No se modifica**: cambiar cantidad, precio o tiempo de una línea de menú responde **409**
  (se elimina el menú entero antes de enviarlo y se vuelve a pedir). Las notas de una
  elección sí se pueden cambiar mientras no se haya enviado.
- **Eliminar**: antes de enviar cualquier elección, eliminar cualquier línea de la instancia
  borra el menú entero. Con elecciones enviadas, una elección enviada se anula como siempre
  (encargado y motivo) y la base permanece con su precio; una elección aún pendiente se puede
  quitar sola sin tocar el precio. La base no se puede anular suelta mientras queden
  elecciones activas (**409**); sin ellas, quitarla exige encargado si algo llegó a enviarse.
- **Dividir y traspasar**: en `cobrar` con `lineas` y en `mover` con `lineas`, seleccionar una
  elección (o la base) mueve la instancia entera; una cantidad parcial de una línea de menú
  responde **400**. El ticket rectificativo copia la instancia entera en negativo.
- **Informes sin doble conteo**: en caja, la base suma en la familia «Menús» por su precio
  cerrado y en `por_producto` como el menú; cada elección suma unidades en su familia y en
  `por_producto`, pero solo su suplemento.

### Cambiar un plato ya enviado a cocina

Un cliente cambia su postre antes de que se lo sirvan: la línea ya enviada
se puede cambiar por otro plato **sin anular y volver a pedir**. Se cambia
**una unidad**: si la línea trae cantidad 4, o en cocina se ve agrupada
con otras iguales de otros menús, las demás no se tocan.

```http
GET  /api/pedidos/:id/lineas/:l/cambio   → sustitutos ofrecidos y si se puede
POST /api/pedidos/:id/lineas/:l/cambio   { producto_id, modificadores?, precio?,
                                           notas?, confirmar_listo?, version? }
                                         → { pedido, cambio, comandas }
```

`GET .../cambio` devuelve `{ linea, tipo: "menu"|"carta", grupo, familia,
estado_cocina, requiere_encargado, requiere_confirmacion, puede_cambiar,
motivo, opciones }`. Cada opción trae `producto_id`, `nombre`,
`nombre_corto`, `precio`, `suplemento`, `precio_unitario_nuevo`,
`diferencia_unitaria`, `diferencia` (para la unidad que se cambia, en
céntimos), `disponible`, `activo`, `precio_libre`, `grupos_modificadores`
y `actual` en el plato que ya está puesto.

- **Elección de menú**: solo sustitutos del **mismo grupo** del menú
  (postre por postre). Manda el suplemento del plato nuevo: la cuenta se
  recalcula con la diferencia de suplemento y el **precio cerrado no se
  toca**. Producto de otro grupo → **400**.
- **Plato de carta**: solo sustitutos de la **misma familia**, al precio
  actual de carta (con sus modificadores, obligatorios incluidos, y
  `precio` si es de precio libre). Otra familia → **400**.
- **Por estado de cocina**: `pendiente` y `en_preparacion` puede cambiarlos
  el camarero. `listo` exige **encargado** (**403** si no) y
  `confirmar_listo: true` (**409** sin confirmar, porque cocina ya lo
  hizo). `servido`, anulado o aún sin enviar → **409**. La línea base de
  un menú no se cambia: se cambia una de sus elecciones.
- **Agotado (86)** o desactivado → **409** nombrando el plato. Todo se
  valida y se escribe en **una transacción**: si el sustituto se agotó o
  el estado cambió entre medias (o la `version` del pedido no coincide),
  error claro y la cuenta queda como estaba.
- La unidad cambiada entra en cocina como **pendiente** en su sección, con
  copia (snapshot) de nombre, precio/suplemento e IVA del plato nuevo; la
  nota de la línea se conserva salvo que se mande `notas`. En la tarjeta
  KDS lleva el aviso `cambio: { de_nombre, de_producto_id, en,
  estado_anterior }` («Cambio: era Flan casero» bajo el plato nuevo) durante **2 horas**, sin
  agruparse con los iguales mientras dure el aviso.
- Se imprime una **comanda CAMBIO** por la cola de impresión a la estación
  del plato nuevo (y también a la antigua si el sustituto va a otra
  estación), con mesa, tiempo, plato que sale y plato que entra; si el
  anterior ya estaba listo, el papel lo avisa. Impresora `ninguna` o sin
  impresora: no se encola nada y `comandas` lo refleja con
  `sin_impresora: true` o vacío.
- Queda en **auditoría** con acción `cambio_plato`: quién, mesa, plato
  anterior y nuevo, estado en que estaba, diferencia de importe y totales
  antes/después. Se emiten los eventos `pedido`, `cocina` (con
  `cambio: true`) y `comanda`.

La respuesta `cambio` trae `{ linea_id, linea_original_id, pedido_id,
mesa_nombre, cantidad, tiempo, es_menu, grupo_nombre, familia_nombre,
estado_anterior, anterior, nuevo, diferencia_importe, total_antes,
total_despues, usuario_nombre, cambio_en }`.

### Cocina (KDS)

Pantalla de cocina/barra: convive con la comanda impresa, no la sustituye.
Cualquier usuario autenticado puede verla y avanzar estados; no hace falta encargado.

```http
GET  /api/cocina                          → { generado_en, vista, estaciones, contadores, comandas }
GET  /api/cocina?impresora_id=3           → una tarjeta por mesa, solo líneas de esa estación
GET  /api/cocina?vista=terminadas         → mesas terminadas de las últimas 12 horas
POST /api/cocina/lineas/:id/estado        { estado_cocina: "en_preparacion" }
POST /api/cocina/lineas/estado            { linea_ids: [12, 13], estado_cocina: "listo" }
POST /api/cocina/tarjeta/estado           { pedido_id, estado_cocina: "listo" | "servido" }
POST /api/cocina/tarjeta/estado           { pedido_id, tiempo?, impresora_id?, estado_cocina, reabrir? }
```

`comandas` son tarjetas agrupadas por **pedido/mesa: una sola tarjeta por mesa** con todos
sus platos, ordenadas por antigüedad de la primera línea activa sin servir. Con filtro de
estación la tarjeta sigue siendo una por mesa, pero solo trae las líneas de esa estación.
Cada tarjeta: `{ id, pedido_id, mesa_id, mesa_nombre, nombre, comensales, usuario_nombre,
impresora_id, impresora_nombre, enviado_en, marchado_en, minutos, estado_cocina, anulada,
terminada, terminado_en, pendientes_envio, progreso: { listas, total }, lineas: [{ id, nombre, cantidad, modificadores, notas, tiempo,
tiempo_nombre, tiempo_etiqueta, impresora_id, impresora_nombre, estado, estado_cocina,
menu_instancia, menu_id, menu_nombre, menu_grupo_nombre,
anulada, anulado_motivo, cambio, cambio_de_nombre, cambio_en, enviado_en, marchado_en, preparando_en, listo_en, servido_en }],
secciones: [{ tiempo, tiempo_nombre, tiempo_etiqueta, lineas, grupos }] }`. Las líneas van ordenadas
por tiempo (bebidas, 1º, 2º, postre) y `secciones` las agrupa bajo su encabezado, solo con
los tiempos que tengan líneas. Dentro de cada sección, `grupos` es lo que se pinta en la
tarjeta: las líneas iguales (mismo plato, modificadores, nota y estación) y en el mismo
estado se agrupan en una sola con la cantidad sumada («2× Croquetas caseras», aunque vengan
de dos menús), con `linea_ids` y `lineas_agrupadas`; si el estado difiere no se mezclan y
las anuladas nunca se mezclan con las activas. Es solo visual/operativo: `lineas` sigue
trayendo las líneas reales y `progreso` cuenta platos reales sumando cantidades, no grupos
ni líneas (2 croquetas + 2 patatas + 4 lubinas son 8 aunque se pinten 3 filas). En la tarjeta no
se marca qué platos vienen de un menú. `impresora_id`/`impresora_nombre` de la tarjeta reflejan el
filtro aplicado (`null` en «Todas»). `estaciones` son las impresoras de comandas activas
(las que no son de tickets), para el selector de pantalla.

La vista por defecto (`vista=en_cocina`) trae las mesas con algo sin servir o sin
enviar; los platos ya servidos de una mesa que sigue en cocina se quedan visibles en su
tarjeta para poder retrocederlos. `vista=terminadas` (también `terminadas=1`) trae las
mesas cuyas líneas activas visibles están todas servidas y sin líneas pendientes de
enviar, terminadas en las **últimas 12 horas** —para que un servicio que cruza la
medianoche no las pierda al cambiar el día—, ordenadas de más reciente a más antigua,
con `terminado_en` (hora del último servido). Con filtro de estación, una mesa consta
terminada si están servidas las líneas de esa estación, y solo se muestran esas.
`contadores: { en_cocina, terminadas }` cuenta ambas vistas con el filtro aplicado.
Una vista desconocida responde **400**. El estado de preparación avanza
`pendiente` → `en_preparacion` → `listo` → `servido`, con sus marcas de tiempo; por línea se
puede retroceder un paso si cocina se equivoca, pero saltar pasos responde **409** (para eso
están los botones de tarjeta/sección, que marcan listo o servido de golpe) y un estado
desconocido **400**. `POST /api/cocina/lineas/estado` con `{ linea_ids, estado_cocina }`
avanza o retrocede un paso varias líneas a la vez de forma **atómica** (el toque sobre un
grupo «2× …» de la tarjeta): si una sola línea no puede moverse responde 409 y no se mueve
ninguna; `linea_ids` debe traer de 1 a 100 ids. Responde
`{ actualizadas, estado_cocina, lineas }`, con auditoría por línea y evento `cocina` por
pedido afectado. `POST /api/cocina/tarjeta/estado` sin `tiempo` ni `impresora_id` marca
la mesa completa; con `tiempo` marca solo esa sección, y con `impresora_id` solo las líneas
de esa estación (lo visible en el filtro). Compatibilidad: la llamada antigua
`{ pedido_id, tiempo, impresora_id }` sigue marcando esa sección en esa estación, y
`impresora_id: null` explícito sigue siendo «sin estación». Al servirse todo lo visible, la
tarjeta pasa de En cocina a Terminadas. **Reabrir**: pasar a `listo` una mesa o sección ya
servida la devuelve a En cocina en estado listo —con `reabrir: true` solo retroceden las
líneas servidas; sin esa marca, si todo lo acotado está servido se entiende reapertura y
si hay mezcla `listo` solo avanza lo no servido—. La respuesta lleva `reapertura: true`
cuando se ha reabierto algo, y la reapertura queda en auditoría (`cocina_reabrir`, además
del `cocina_estado` de cada línea). Retroceder un solo plato servido a `listo` con
`POST /api/cocina/lineas/:id/estado` también reabre su mesa. Una línea anulada después de enviarla —o una cuenta anulada con líneas
enviadas— se sigue viendo como aviso, con `anulada: true` y su motivo, durante 2 horas. Cada
cambio emite el evento WebSocket `cocina` y queda en auditoría.

### Cola de impresión

Toda impresión (comanda, ticket, cuenta, informe X/Z, apertura de cajón y página de prueba)
es un **trabajo persistente** con copia del destino (nombre, tipo, dirección y ancho) y del
texto. Se hace un primer intento dentro de la operación —la respuesta sigue diciendo
`impreso: true|false`— y, si la impresora no responde, el trabajo queda en `error` y se
reintenta solo con espera creciente: **5 s, 15 s, 30 s, 60 s y después cada 60 s**. Al
arrancar el servidor se reanudan los trabajos pendientes o en error de la sesión anterior.
Cobrar o enviar a cocina nunca se bloquea minutos por una impresora muerta: la operación
termina y el TPV avisa.

Semántica «al menos una vez»: si la impresora imprimió pero falló la confirmación, un
reintento puede duplicar el papel. Antes de reintentar a mano conviene mirar `intentos` y
`ultimo_error`.

```http
GET  /api/impresion/trabajos                 → { generado_en, resumen, trabajos }
GET  /api/impresion/trabajos?estado=error    → solo ese estado (pendiente|enviado|error|cancelado)
POST /api/impresion/trabajos/:id/reintentar  → reintenta ya; { impreso, error?, trabajo_id, estado_impresion, intentos, trabajo }
POST /api/impresion/trabajos/:id/cancelar    (encargado) → no se imprimirá
POST /api/pedidos/:id/reimprimir-comanda     { tiempo? } → { reimpresas, comandas, pedido }
```

`resumen` es `{ pendientes, errores, mas_antiguo_en }`, para el aviso fijo del TPV. Cada
trabajo trae `id, impresora_id, impresora_nombre, tipo_impresora, direccion, ancho_caracteres,
tipo` (`comanda|ticket|cuenta|informe|cajon|prueba`), `pedido_id, mesa_nombre, descripcion,
texto, opciones, estado, intentos, ultimo_error, creado_en, ultimo_intento_en,
proximo_intento_en, enviado_en, cancelado_en, usuario_id, usuario_nombre`. Un estado no
válido en el filtro responde **400**; reintentar un trabajo ya impreso o cancelado, **409**;
cancelar exige encargado (**403** para un camarero). Reintento manual, cancelación y
reimpresión de comanda quedan en auditoría.

`reimprimir-comanda` encola trabajos **nuevos** con lo ya enviado a cocina, agrupado por
estación (y solo ese `tiempo` si se indica), con `*** REIMPRESIÓN ***` en el papel para que
cocina no lo prepare dos veces sin darse cuenta. Si aún no se envió nada, `reimpresas` es 0
y `mensaje` lo explica. Las respuestas de cuenta, ticket al cobrar (`impresion`), reimprimir
ticket, informe, cajón y prueba llevan los mismos campos `impreso`, `error`, `trabajo_id`,
`estado_impresion` e `intentos`. Cada cambio de un trabajo emite el evento WebSocket
`impresion` con `{ accion, trabajo }` (`encolado|enviado|error|reintentar|cancelado`); al
primer fallo se emite además un `aviso`.

### Copias de seguridad, restauración y sistema

Copias, restauración, logs y diagnóstico requieren **admin**; el estado
general, **encargado** o admin.

```http
POST /api/backup                            (admin) → { ok, nombre, fichero, fecha, tamano_bytes, resumen }
GET  /api/backups                           (admin) → { copias, restauracion_pendiente }
POST /api/backups/restaurar                 (admin) { fichero, confirmar: true }
POST /api/backups/restaurar/cancelar        (admin) → cancela la restauración pendiente
GET  /api/sistema                           (encargado) → estado del sistema
GET  /api/sistema/logs?limite=100           (admin) → { lineas }
GET  /api/sistema/diagnostico               (admin) → JSON descargable sin PIN, hash ni tokens
```

Cada copia se lista con `nombre, fecha, antiguedad_horas, tamano_bytes,
automatica, previa_a_restaurar, valida, error, resumen`. El `resumen` se lee
abriendo la copia en solo lectura, sin tocar la base de datos viva:
`negocio, version_esquema, migraciones, productos, mesas, usuarios,
ultimo_ticket, ultimo_cierre_z`. Una copia que no sea SQLite de Tikeo, esté
corrupta, tenga un esquema más nuevo que esta versión o no tenga ningún
administrador activo se marca `valida: false` y no se puede restaurar.

**Restaurar no es en caliente.** `POST /api/backups/restaurar` exige
`confirmar: true` y solo acepta nombres de fichero `.db` de la carpeta de
copias (nada de rutas). Valida la copia, guarda automáticamente una copia de
los datos actuales (`tikeo-antes-de-restaurar-…`) y deja la restauración
preparada: responde `requiere_reinicio: true` y se aplica al siguiente
arranque, antes de abrir la base de datos, copiando a un temporal y
renombrando sobre ella. Hasta reiniciar se sigue trabajando con los datos
actuales y se puede cancelar con `/backups/restaurar/cancelar`. Si al
arrancar la copia ya no valida, se descarta y se sigue con los datos actuales.

`GET /api/sistema` devuelve versión de app/API/esquema y migraciones, hora y
arranque del servidor, IP y puerto para comanderos, tamaño de la base de
datos, último backup y su antigüedad, restauración pendiente, resumen de la
cola de impresión, impresoras, dispositivos recientes y si la caja está
abierta. Los logs son un fichero rotativo en la carpeta de datos
(`logs/tikeo.log`, con `tikeo.log.1` al rotar) y nunca registran PIN, tokens
ni contraseñas. Copia manual, restauración preparada y cancelación quedan en
auditoría.

### Cobro

```http
POST /api/pedidos/:id/cobrar
{ "pagos": [ { "metodo_pago_id": 2, "importe": 1000 },        // 10 € con tarjeta
             { "metodo_pago_id": 1, "entregado": 5000 } ],    // el resto en efectivo; entrega 50 €
  "lineas": [{ "id": 31, "cantidad": 1 }],   // opcional: cobrar solo estas líneas (dividir cuenta)
  "imprimir": true,                          // opcional: imprimir el ticket
  "version": 7 }
→ { pedido, cerrado: true|false, texto_ticket, impresion }
```

- Si un pago no indica `importe`, cubre lo que queda pendiente.
- En efectivo, `cambio = entregado - importe`.
- Si los pagos no cubren el total, la cuenta sigue abierta con un **pago a cuenta**. Así se divide a partes iguales.
- Con `lineas`, esas líneas pasan a un ticket nuevo que es el que se cobra. La cuenta original sigue abierta con el resto.
- Al cerrarse, el pedido recibe `serie` y `numero` correlativos (factura simplificada) y ya no se puede modificar.
- Sin caja abierta → 409 `turno_cerrado`.

## Caja

```http
GET  /api/caja                 → turno abierto con su informe en vivo, o null
POST /api/caja/abrir           { fondo_inicial }
POST /api/caja/movimientos     { tipo: "entrada|salida", importe, motivo }
POST /api/caja/cerrar          { efectivo_contado, imprimir }   (encargado) → informe Z
GET  /api/caja/turnos          historial de turnos (encargado)
GET  /api/caja/turnos/:id/informe
```

El informe desglosa `por_metodo`, `por_familia`, `por_producto`, `por_impuesto` y
`por_usuario`. Los menús del día no duplican: la familia «Menús» lleva el precio cerrado y
las elecciones cuentan unidades con solo su suplemento (ver «Menús del día»).

## Informes por fechas

```http
GET  /api/informes/periodo?desde=2026-11-01&hasta=2026-11-30
GET  /api/informes/periodo/resumen.csv?desde=2026-11-01&hasta=2026-11-30
GET  /api/informes/periodo/tickets.csv?desde=2026-11-01&hasta=2026-11-30
```

Solo encargado/admin. El periodo es inclusivo en días naturales locales y se
aplica a la fecha de cobro (`cerrado_en`); fechas inválidas o `desde` posterior
a `hasta` → 400. El informe trae `ventas_brutas` (antes de descuentos),
`descuentos`, `rectificativos {n,total}`, `ventas_netas`, `tickets`,
`ticket_medio`, `comensales`, `por_metodo`, `mixtos {n,total}` (tickets con
más de una forma de pago), `por_impuesto` (base y cuota por tipo),
`por_zona` (zona de venta de cada ticket; venta directa aparte, suma las ventas netas), `por_familia`, `por_producto` y `anulaciones {cuentas, importe_cuentas,
lineas}`. Todo en céntimos y cuadrando con los tickets: el descuento de cada
cuenta se reparte entre sus líneas por resto mayor y los menús cuentan una
vez por su precio cerrado (cada elección solo suma unidades y su suplemento).

Los CSV van en formato Excel español (punto y coma, coma decimal, BOM):
`resumen.csv` con el resumen, IVA, formas de pago, zonas, familias y productos;
`tickets.csv` con una fila por ticket/rectificativo (número, fecha, mesa/alias,
zona, subtotal, descuento, total, base y cuota de IVA, formas de pago y usuario).
Cada descarga se audita como `exportar_informe` con el periodo y el tipo.

## Tiempo real (WebSocket)

Conexión: `ws://<IP>:3001/ws?token=<token>`. El servidor manda un ping cada 30 s.
Si la conexión se cae, el cliente debe reconectar.

Cada mensaje tiene la forma `{ "tipo": "...", "datos": {...}, "ts": 1765389600000 }`:

| tipo | datos | Qué hacer |
|------|-------|-----------|
| `sala` | `{}` | Recargar `GET /api/sala` |
| `barra` | `{}` | Recargar `GET /api/barra` y favoritos (cuentas, consumiciones y cobros) |
| `pedido` | `{ id, mesa_id, barra_numero, estado, version }` | Si tienes ese pedido abierto y la `version` es distinta, recargarlo. Si `estado` no es `abierto`, cerrarlo |
| `catalogo` | `{ tabla, id }` | Sincronizar el catálogo |
| `caja` | `{ turno_id }` | Recargar el estado de la caja |
| `comanda` | `{ pedido_id, mesa_id, tiempos, marcha, cambio? }` | Se ha enviado/marchado una comanda a cocina (o un cambio de plato) |
| `cocina` | `{ pedido_id, linea_id?, estado_cocina?, anulada?, cambio? }` | Recargar `GET /api/cocina` (KDS) |
| `impresion` | `{ accion, trabajo }` | Actualizar el aviso y el panel de la cola de impresión |
| `config`, `usuarios` | | Recargar si hace falta |
| `aviso` | `{ mensaje }` | Mostrarlo (p. ej. una impresora no responde) |

## Mantenimiento (CRUD)

Para las tablas `familias`, `productos`, `grupos_modificadores`, `modificadores`, `impuestos`, `zonas`, `mesas`, `metodos_pago`, `impresoras`, `usuarios` y `dispositivos`:

```http
GET    /api/<tabla>            elementos activos (?todos=1 incluye los desactivados)
GET    /api/<tabla>/:id
POST   /api/<tabla>            crear
PUT    /api/<tabla>/:id        modificar (solo los campos enviados)
DELETE /api/<tabla>/:id        desactivar (borrado lógico: el histórico se conserva)
```

Los productos aceptan `grupos_modificadores: [ids]`. Los usuarios aceptan `pin`, que nunca se devuelve.
Los menús del día no usan este CRUD genérico: tienen sus rutas propias en `/api/menus`
(ver «Menús del día»).
