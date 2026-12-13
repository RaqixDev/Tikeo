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
                  "codigo_barras", "precio_libre", "disponible", "orden", "activo", "grupos_modificadores": [1, 3] }],
  "grupos_modificadores": [{ "id", "nombre", "obligatorio", "multiple", "orden", "activo" }],
  "modificadores": [{ "id", "grupo_id", "nombre", "precio", "orden", "activo" }],
  "impuestos": [...], "metodos_pago": [{ "id", "nombre", "tipo": "efectivo|tarjeta|otro" }]
}
```

Estrategia recomendada para el comandero:

1. Descargar el catálogo completo al iniciar sesión y guardar `generado_en`.
2. Al recibir el evento `catalogo` por WebSocket, pedir `?desde=<generado_en>` y fusionar los cambios.

`disponible: 0` es un producto **agotado (86)**: sigue en el catálogo para poder pintarlo atenuado,
pero no se puede pedir. Añadirlo a un pedido (o aumentar la cantidad de una línea suya) responde
**409** `conflicto` con un mensaje tipo «Producto agotado: Lubina del día». Cambiar `disponible`
es `PUT /api/productos/:id` con `{ "disponible": 0 }` y requiere rol encargado.

## Sala

```http
GET /api/sala
→ { zonas: [{ id, nombre, mesas: [{ id, nombre, capacidad, forma, pos_x, pos_y, ancho, alto,
                                      pedido_id, total, comensales, abierto_en, cuenta_impresa,
                                      pendientes, pagado, usuario_nombre, version }] }],
    sin_mesa: [{ pedido_id, nombre, total, abierto_en, usuario_nombre }] }
```

`pedido_id = null` → mesa libre. `pos_x`, `pos_y`, `ancho` y `alto` son porcentajes del plano.

## Pedidos (cuentas)

Una mesa solo puede tener **una** cuenta abierta. Si se intenta abrir otra, se devuelve la existente.

```http
POST  /api/pedidos                { mesa_id, comensales }   o   { nombre: "Para llevar" }  (venta sin mesa)
GET   /api/pedidos/:id            → pedido completo (ver abajo)
PATCH /api/pedidos/:id            { comensales?, nombre?, notas?, descuento_pct?, version? }
POST  /api/pedidos/:id/lineas     { lineas: [{ producto_id, cantidad, modificadores: [ids], notas, precio?, tiempo? }] }
                                   (precio solo en productos de precio libre; línea libre: { nombre, precio, impuesto_pct, tiempo? })
PATCH /api/pedidos/:id/lineas/:l  { cantidad?, notas?, precio?, tiempo? }   (solo líneas pendientes)
DELETE /api/pedidos/:id/lineas/:l?motivo=...   pendiente → se borra; enviada → se anula (encargado)
POST  /api/pedidos/:id/enviar     marca lo pendiente como enviado e imprime las comandas
                                   { tiempos: [0, 1] } envía solo esos tiempos; { tiempo: 2 } solo ese
POST  /api/pedidos/:id/marchar    { tiempo: 2 }  marcha ese tiempo: envía solo sus líneas pendientes
                                   e imprime su comanda; si no hay nada, { marchadas: 0, mensaje } sin imprimir
POST  /api/pedidos/:id/mover      { mesa_id }            mueve, o junta si la mesa destino está ocupada
                                  { mesa_id, lineas: [ids] }  traspasa solo esas líneas
POST  /api/pedidos/:id/cuenta     marca "cuenta pedida" e imprime la proforma
POST  /api/pedidos/:id/cobrar     ver más abajo
POST  /api/pedidos/:id/anular     { motivo }
GET   /api/pedidos/:id/ticket     → { texto }   texto del ticket (o de la proforma)
```

El pedido completo:

```json
{ "id": 12, "mesa_id": 3, "mesa_nombre": "3", "estado": "abierto|cobrado|anulado", "comensales": 2,
  "subtotal": 3590, "descuento_pct": 0, "descuento": 0, "total": 3590, "pagado": 0, "pendiente": 3590,
  "version": 7, "usuario_nombre": "Laura", "abierto_en": "...", "serie": null, "numero": null,
  "lineas": [{ "id", "producto_id", "nombre", "cantidad", "precio_unitario", "impuesto_pct",
               "modificadores": [{ "id", "nombre", "precio" }], "notas",
               "tiempo": 0, "estado": "pendiente|enviado|anulado", "usuario_nombre",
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
El evento WebSocket `comanda` incluye `tiempos` y `marcha`.

### Cocina (KDS)

Pantalla de cocina/barra: convive con la comanda impresa, no la sustituye.
Cualquier usuario autenticado puede verla y avanzar estados; no hace falta encargado.

```http
GET  /api/cocina                          → { generado_en, estaciones, comandas }
GET  /api/cocina?impresora_id=3           → solo esa estación (cocina, barra…)
POST /api/cocina/lineas/:id/estado        { estado_cocina: "en_preparacion" }
POST /api/cocina/tarjeta/estado           { pedido_id, tiempo, impresora_id, estado_cocina: "listo" | "servido" }
```

`comandas` son tarjetas agrupadas por **pedido + tiempo + estación** (`impresora_id`, `null` =
sin estación), ordenadas por antigüedad: `{ id, pedido_id, mesa_id, mesa_nombre, nombre, comensales,
usuario_nombre, tiempo, tiempo_nombre, tiempo_etiqueta, impresora_id, impresora_nombre,
enviado_en, marchado_en, minutos, estado_cocina, anulada, lineas: [{ id, nombre, cantidad,
modificadores, notas, tiempo, estado, estado_cocina, anulada, anulado_motivo, enviado_en,
marchado_en, preparando_en, listo_en, servido_en }] }`. `estaciones` son las impresoras de
comandas activas (las que no son de tickets), para el selector de pantalla.

Solo aparecen líneas ya enviadas a cocina y aún no servidas. El estado de preparación avanza
`pendiente` → `en_preparacion` → `listo` → `servido`, con sus marcas de tiempo; por línea se
puede retroceder un paso si cocina se equivoca, pero saltar pasos responde **409** (para eso está
el botón de tarjeta, que marca todo listo o servido de golpe) y un estado desconocido **400**.
Al servirse todo, la tarjeta desaparece. Una línea anulada después de enviarla —o una cuenta
anulada con líneas enviadas— se sigue viendo como aviso, con `anulada: true` y su motivo, durante
2 horas. Cada cambio emite el evento WebSocket `cocina` y queda en auditoría.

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

## Tiempo real (WebSocket)

Conexión: `ws://<IP>:3001/ws?token=<token>`. El servidor manda un ping cada 30 s.
Si la conexión se cae, el cliente debe reconectar.

Cada mensaje tiene la forma `{ "tipo": "...", "datos": {...}, "ts": 1765389600000 }`:

| tipo | datos | Qué hacer |
|------|-------|-----------|
| `sala` | `{}` | Recargar `GET /api/sala` |
| `pedido` | `{ id, mesa_id, estado, version }` | Si tienes ese pedido abierto y la `version` es distinta, recargarlo. Si `estado` no es `abierto`, cerrarlo |
| `catalogo` | `{ tabla, id }` | Sincronizar el catálogo |
| `caja` | `{ turno_id }` | Recargar el estado de la caja |
| `comanda` | `{ pedido_id, mesa_id, tiempos, marcha }` | Se ha enviado/marchado una comanda a cocina |
| `cocina` | `{ pedido_id, linea_id?, estado_cocina?, anulada? }` | Recargar `GET /api/cocina` (KDS) |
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
