# Tikeo

TPV táctil para restaurantes: mesas, comandas, cobros y caja.

La primera versión es la aplicación para el TPV Windows. La base de datos y la API están preparadas para que más adelante se conecten **comanderos Android por WiFi**.

## Funciones

- **Sala**: zonas (salón, terraza…) con un plano editable de mesas. Cada mesa muestra su estado: libre, ocupada, cuenta pedida o con productos sin enviar a cocina. También indica el importe, los comensales y el tiempo que lleva abierta.
- **Cuentas de barra**: en **Barra**, una cuenta por cliente o grupo sin teclear nada al abrirla: **＋ Nueva cuenta** crea «Barra 7» con el número libre más bajo (al cobrarse, el número se reutiliza) y un color derivado del número, siempre el mismo para ese número. Las tarjetas van por antigüedad con total, consumiciones y minutos (ámbar desde ~35 min, rojo desde ~50). A la derecha, la cuenta seleccionada: consumiciones agrupadas («3× Caña») con botón **−** para corregir una consumición (pendiente se borra; si ya salió a cocina y aún no está lista, se anula esa unidad y cocina recibe el aviso), **favoritos dinámicos** de un toque (lo más vendido recientemente, ponderando la recencia; sin ventas, la carta en su orden; solo nombre y precio, con marca «→ cocina» en lo que sale solo), la **carta por familias** para el resto, **Efectivo exacto** y **Tarjeta** en un toque, **Pasar a una mesa** (con la previsualización de precios por zona y juntando si la mesa está ocupada) y **Partir al cobrar** por productos. El **apodo** es opcional («Barra 7 · Los de la gorra») y sale en ticket, comanda y cocina. Si existe una zona llamada **Barra**, sus precios por zona mandan en las cuentas de barra y el informe por fechas las agrupa como Barra. **Las raciones salen solas a cocina al tocarlas**: un producto cuya estación sea de cocina (la suya o la de su familia; se marca en Gestión → Impresoras, y la estación «Cocina» ya viene marcada) se envía en el toque, con su comanda y su tarjeta de la cuenta en la pantalla de cocina; las bebidas quedan pendientes en la cuenta y no se arrastran. Para menús, descuentos, notas o anular algo ya listo está la **cuenta completa**, a un toque, que vuelve a Barra al salir. Las cuentas de barra no salen en «Ventas sin mesa» de Sala, pero su importe sí cuenta en el total abierto.
- **Comandas**: familias de colores, búsqueda por nombre o código de barras, multiplicador ×2…×5, modificadores (obligatorios u opcionales, con suplemento), notas para cocina, productos de precio libre y productos «varios». Un encargado puede marcar un producto **agotado (86)** con el botón 86 de la pantalla de pedido o en Gestión → Productos: sigue visible en carta, atenuado, pero ningún terminal puede pedirlo hasta reactivarlo.
- **Cocina**: «Enviar» imprime una comanda en cada impresora (cocina, barra…) según la familia o el producto.
- **Pantalla de cocina (KDS)**: en **Cocina**, **una sola tarjeta por mesa** con todos sus platos, ordenadas por antigüedad, con minutos en pantalla que avisan en ámbar a los 10 minutos y en rojo a los 20. Dentro de la tarjeta las líneas se agrupan por tiempo con encabezados **Bebidas, 1º, 2º y Postre**, así la paella del 2º se ve en la misma tarjeta que los entrantes; la cabecera muestra comensales, camarero y progreso (por ejemplo 3/8 listos). Dentro de cada sección los platos iguales se agrupan en una sola línea con la cantidad sumada (p. ej. «2× Croquetas caseras» de dos menús, sin etiqueta de menú que alargue la tarjeta; si el estado difiere no se mezclan). Tocando una línea —o un grupo— avanza pendiente → en preparación → listo → servido todas sus líneas a la vez (y la flecha ↩, siempre visible en su columna fija aunque el nombre del plato sea largo, retrocede un paso si cocina se equivoca); cada sección tiene su botón «✓ 1º listo» para despachar por marchas y los botones «Todo listo» y «Servido» despachan la mesa entera visible en el filtro actual. Con el selector de estación (cocina, barra…) cada mesa sigue teniendo una tarjeta, solo con las líneas de esa estación. Una línea anulada después de enviarla se sigue viendo en rojo con su motivo durante 2 horas. Hay pestañas **En cocina** y **Terminadas**: al servirse una mesa pasa a Terminadas, donde se puede consultar durante las últimas 12 horas —con su hora de terminación— y **reabrirla** entera, por sección o plato a plato si alguien tocó «Servido» por error; al reabrir vuelve a En cocina en estado listo. La cabecera cuenta las mesas en cocina y las terminadas, cada tarjeta tiene su altura natural con los productos siempre visibles y, si hay muchas, desplaza la rejilla entera con el dedo (con más de cuatro tarjetas la densidad se compacta sin perder legibilidad; solo una mesa con más de 11 filas pintadas desplaza dentro de su tarjeta). Actualización en tiempo real y sonido opcional al llegar una comanda. Convive con la comanda impresa: no la sustituye.
- **Marchas y tiempos**: cada línea entra en un tiempo (bebidas, 1º, 2º o postre), por defecto el de su familia (configurable en Gestión → Familias) o el elegido en el selector de la pantalla de pedido. Se pueden enviar bebidas y primeros al principio y **marchar** después los segundos y el postre con sus botones; la comanda de cada marcha sale agrupada y con el tiempo en grande. Una línea pendiente se puede mover de tiempo; una ya enviada, no.
- **Menú del día**: precio cerrado con elecciones por grupo —bebida, 1º, 2º y postre—, suplementos por plato y franja de días y horas (p. ej. L–V 13:00–16:00). En la pantalla de pedido, el botón destacado **🍽 Menús** junto a las familias abre las tarjetas de menú que se ofrecen ahora (el camarero no ve los de fuera de franja; el encargado los ve marcados y puede forzarlos con confirmación, y queda en auditoría) y un **asistente táctil por pasos grandes** —bebida → 1º → 2º → postre— con progreso, atrás, platos agotados tachados, suplementos visibles, «sin bebida/postre» sin descuento en los grupos opcionales, total del menú en vivo y resumen final con notas por elección. El selector de cantidad **×2..×5** de la pantalla de pedido también manda en menús: con ×2 el asistente compone dos menús a la vez y espera **dos elecciones en cada sección** (bebidas, primeros, segundos, postres; puede repetirse el mismo plato) antes de continuar, enseñando el progreso («Bebida 1 de 2») y las elecciones ya tecleadas para poder quitarlas; en las secciones opcionales se puede seguir con menos, y el resumen va persona a persona con el total conjunto. Dentro del asistente, el selector «¿Cuántos menús?» tiene botones rápidos ×1..×5 y un contador −/+ para subir hasta **20 menús** (p. ej. una mesa de ocho: ocho elecciones por sección), conservando las elecciones ya tecleadas que quepan al cambiar la cantidad. Al confirmar se crean todas las instancias atómicamente: si un plato se agotó, no se crea ninguna. Si un plato se agota mientras se compone, al confirmar se rechaza nombrándolo sin crear medio menú y sin perder las elecciones. En la comanda el menú es **una línea de grupo desplegable** con su total (precio cerrado + suplementos) y el estado de cada elección; se quita entero antes de enviar y no admite cambios de cantidad ni tiempo (el precio cerrado y los suplementos sí se pueden cambiar en la mesa, ver «Precio libre»). Se configura en **Gestión → Menús** (encargado): nombre, precio, IVA, días, horas, orden, grupos por tiempo obligatorio u opcional, productos incluidos con su suplemento, duplicar para crear el de fin de semana y desactivar. Por dentro es un grupo inseparable: la línea base lleva el precio cerrado y su IVA, cada elección va a su tiempo e impresora/KDS (en la comanda impresa marcada «(Menú)»; en cocina se pinta como un plato más y se agrupa con los iguales) y suma solo su suplemento con el IVA del plato, así que cuenta, ticket, caja e informes cuadran al céntimo sin doble conteo (la familia «Menús» lleva el precio cerrado y las elecciones cuentan unidades). Dividir la cuenta o traspasar mueve el menú entero; anular una elección enviada exige encargado como siempre. La carta de demostración trae un «Menú del día» de 14,50 €. Al actualizar una base de datos ya existente que conserva la carta de demostración, ese menú de ejemplo se siembra automáticamente una sola vez; si ya hay menús propios (o el de ejemplo se desactivó o se borraron todos) no vuelve a aparecer, y si la carta es real y faltan los productos de demostración no se inventa ninguno: se crea desde Gestión → Menús.
- **Cambiar un plato ya enviado**: si un cliente cambia su postre antes de que se lo sirvan, en la pantalla de pedido se selecciona la línea enviada (o la elección dentro del menú desplegado) y se toca **↔ Cambiar plato**. Se cambia **una unidad** —si hay 4 flanes, quedan 3 flanes y entra 1 tarta— eligiendo entre los sustitutos del **mismo grupo del menú** (solo cambia el suplemento; el precio cerrado no se toca) o de la **misma familia** en carta (al precio actual), con la diferencia en cuenta visible antes de confirmar y los agotados bloqueados. En pendiente o en preparación puede hacerlo el camarero; si el plato ya está **listo** exige encargado y confirmación, y si ya está **servido** no se puede cambiar. Cocina lo ve al instante en su tarjeta, con el plato nuevo en pendiente y el aviso «Cambio: era Flan casero» bajo el plato nuevo durante 2 horas, y sale una **comanda CAMBIO** impresa por la cola a su estación con el plato que sale y el que entra. Todo queda en el registro de acciones.
- **Gestión de cuentas**: mover y juntar mesas, traspasar productos, dividir la cuenta por productos o a partes iguales, descuentos, anulaciones con motivo y proforma («cuenta»).
- **Cobro**: efectivo con cálculo del cambio y botones de billetes, tarjeta, Bizum u otras formas de pago, pago mixto y pagos a cuenta.
- **Tickets**: facturas simplificadas con numeración correlativa por serie y desglose de IVA. Historial por día, reimpresión y devoluciones mediante ticket rectificativo.
- **Caja**: apertura con fondo, entradas y salidas de efectivo, informe X y cierre Z con arqueo. El informe desglosa las ventas por forma de pago, familia, IVA, camarero y producto.
- **Precio libre en la mesa**: tocando cualquier artículo de la cuenta —pendiente o ya enviado a cocina— el botón **€ Precio** cambia su precio por unidad (IVA incluido) sin tocar la carta: pendiente lo puede hacer el camarero y ya enviado exige encargado. En un menú se cambia el precio cerrado con **€ Precio menú** o el suplemento de una elección con **€ Suplemento**. Total, descuento, IVA, ticket e informes se recalculan y cuadran; cada cambio queda en el registro de acciones con precio anterior y nuevo. El importe actual se abre seleccionado: la primera tecla lo sustituye entero, sin borrar a mano. Una cuenta ya cobrada no se toca.
- **Precios por zona**: en **Gestión → Sala y mesas** cada zona puede llevar un recargo rápido («Terraza +10 %» o +0,30 € por artículo) y en la ficha de cada producto y menú un precio propio por zona, que manda sobre el recargo. En el comandero la ficha sigue enseñando solo nombre y precio, pero ya es el precio de esa mesa; la venta directa va a precio normal y el precio libre puesto a mano manda sobre la zona. La línea guarda su precio copia: cambiar el recargo no mueve cuentas abiertas. Al mover o juntar mesas, lo sin enviar se recalcula a la zona destino enseñando el total nuevo antes de confirmar; lo ya enviado a cocina no se recalca. Si con los precios de la zona destino la cuenta quedaría por debajo de lo ya cobrado a cuenta, se avisa ya en esa previsualización (con los importes) y no se mueve nada hasta devolver la diferencia o poner precio libre a las líneas; igual si se intentan traspasar solo unas líneas de una cuenta con pagos a cuenta. El informe por fechas añade ventas por zona.
- **Informes por fechas** en **Gestión → Informes** (encargado): hoy, ayer, semana, mes, trimestre o fechas a mano, con ventas brutas y netas, descuentos, rectificativos, ticket medio, IVA por tipo (base y cuota), formas de pago (incluido el pago mixto), anulaciones y ventas por familia y producto. Exporta dos CSV para Excel/gestoría —resumen del periodo y detalle de tickets— y cada exportación queda en el registro de acciones. Los menús cuentan una vez por su precio cerrado y el descuento se reparte entre líneas, así todo cuadra al céntimo con los tickets.
- **Usuarios** con PIN y tres roles (camarero, encargado, administrador), y un **registro de acciones** sensibles. Tras 5 PIN incorrectos en 10 minutos, el acceso de ese usuario desde ese terminal queda bloqueado 5 minutos.
- **Impresoras**: térmicas ESC/POS en red (IP:9100, con apertura de cajón) o cualquier impresora instalada en Windows.
- **Cola de impresión**: comandas, tickets, cuentas, informes X/Z, apertura de cajón y páginas de prueba son trabajos guardados en la base de datos. Si una impresora está sin papel, apagada o ha cambiado de IP, el trabajo no se pierde: el TPV muestra un aviso fijo con la impresora y la mesa afectadas, y se reintenta solo con espera creciente (5 s, 15 s, 30 s, 60 s y después cada 60 s), también tras reiniciar el servidor. Cobrar o enviar a cocina no se bloquea esperando a una impresora muerta. En **Gestión → Cola de impresión** (o tocando el aviso) se ven los trabajos recientes con estado, intentos y último error, se puede reintentar a mano y un encargado puede cancelar. Ojo: si el papel salió pero falló la confirmación, un reintento puede duplicarlo; por eso el panel muestra intentos y error antes de reimprimir. Desde el pedido, «Más acciones → Reimprimir comanda» reencola lo ya enviado a cocina, marcado como *** REIMPRESIÓN ***.
- **Copia de seguridad** automática diaria (se conservan las últimas 30) y manual en **Gestión → Copias de seguridad** (solo administrador), donde cada copia se lista con fecha, tamaño y resumen leído sin tocar los datos vivos: negocio, versión de esquema, productos, mesas, usuarios, último ticket y último cierre Z. Una copia corrupta se marca como no válida y no se puede restaurar.
- **Restauración segura**: restaurar nunca sustituye la base de datos con Tikeo en marcha. Al pedirla se valida la copia, se guarda automáticamente una copia de los datos actuales (`tikeo-antes-de-restaurar-…`) y queda preparada para el próximo arranque; se puede cancelar antes de reiniciar. Al volver a abrir Tikeo se aplica antes de abrir la base de datos, copiando a un temporal y renombrando, y si la copia fallara la validación se descarta y se sigue con los datos actuales.
- **Estado del sistema** en **Gestión → Estado del sistema**: semáforos de copia de seguridad (reciente o vieja), impresión con errores y caja abierta o cerrada; versión, hora e IP/puerto para comanderos, tamaño de la base de datos, impresoras y terminales recientes. El administrador puede ver los **logs** recientes (fichero rotativo en `logs/`, sin PIN ni tokens) y descargar un **diagnóstico** en JSON sin datos sensibles para soporte.

## Arquitectura

```
┌──────────────── TPV Windows (Electron) ────────────────┐
│  Interfaz táctil (React)  ◄──HTTP/WS──►  Servidor Node  │
│                                          Express + ws   │
│                                          SQLite (WAL)   │
└──────────────────────────────▲──────────────────────────┘
                               │ WiFi: http://IP:3001/api + ws://IP:3001/ws
                ┌──────────────┴──────────────┐
         Comanderos Android            Tablets/otros PCs (navegador)
```

- **El servidor va dentro del TPV.** Es el único proceso que escribe en la base de datos. Todos los terminales, incluida la pantalla del propio TPV, usan la misma API REST, así que no hay conflictos de escritura.
- **Tiempo real**: cada cambio se notifica por WebSocket. Si un comandero añade algo a una mesa, el TPV lo ve al instante, y al revés.
- **Base de datos**: SQLite mediante el módulo `node:sqlite` integrado en Node/Electron, sin dependencias nativas que compilar. Los importes se guardan en céntimos. Las tablas del catálogo llevan `actualizado_en`, para que un comandero descargue solo los cambios. Los pedidos llevan `version`, para detectar ediciones simultáneas. Las migraciones están versionadas en [server/db/schema.js](server/db/schema.js).
- **La interfaz es web**: cualquier tablet o PC de la red puede abrir `http://IP-del-TPV:3001` en el navegador y usarla como TPV secundario o comandero provisional.

La referencia completa de la API para los comanderos está en [docs/API.md](docs/API.md).

## Uso

Requisitos: Node.js 22 o superior (probado con Node 26).

```bash
npm install
npm start          # compila la interfaz y abre la app de escritorio
npm run dev        # desarrollo: Vite con recarga en caliente + Electron
npm run server     # solo el servidor, sin ventana (http://localhost:3001)
npm test           # tests de la API (también corren en GitHub Actions con Node 22 y 24)
npm run dist       # genera el instalador de Windows en release/
```

**Usuarios de ejemplo** (se crean la primera vez, junto con una carta de demostración):

| Usuario | PIN | Rol |
|---|---|---|
| Administrador | 1234 | admin |
| Marta | 3333 | encargado |
| Laura | 1111 | camarero |
| Carlos | 2222 | camarero |

Cambia o desactiva estos usuarios en **Gestión → Usuarios** antes de usar Tikeo en un local real.

### Datos y configuración del puesto

Están en `%APPDATA%\tikeo\`:

- `tikeo.db`: la base de datos.
- `backups\`: las copias de seguridad.
- `logs\`: registro rotativo del servidor (`tikeo.log`).
- `tikeo.config.json`: el puerto (`3001` por defecto), si se abre a pantalla completa y la carpeta de datos.

Teclas: **F11** activa o desactiva la pantalla completa. **Ctrl+Shift+I** abre las herramientas de desarrollo.

La primera vez que arranca, Windows pregunta si permite a Tikeo usar la red. Acéptalo para **redes privadas**, o los comanderos no podrán conectarse.

## Instalar en el TPV y actualizaciones automáticas

### Instalar por primera vez

1. En el TPV, abre la página de versiones: https://github.com/RaqixDev/Tikeo/releases
2. Descarga el instalador de la última versión, `Tikeo-Setup-X.Y.Z.exe`.
3. Ejecútalo. Como el instalador **todavía no lleva firma de código**, Windows SmartScreen puede enseñar una pantalla azul de «Windows protegió su PC». No es un virus: es que Windows no conoce al editor. Toca **«Más información»** y después **«Ejecutar de todas formas»**.
4. Sigue el asistente (se instala solo para tu usuario de Windows, sin pedir contraseña de administrador) y deja marcado el acceso directo **«Tikeo TPV»** en el escritorio.
5. Al abrirlo por primera vez, Windows preguntará si permites a Tikeo usar la red: acéptalo para **redes privadas**, o los comanderos no podrán conectarse.
6. Entra con el usuario Administrador (PIN 1234) y cambia o desactiva los usuarios de ejemplo en **Gestión → Usuarios** antes de usarlo en el local.

### Dónde quedan los datos

Los datos **no** van dentro de la carpeta del programa, así que actualizar o reinstalar no los borra. Están en `%APPDATA%\tikeo\`:

- `tikeo.db`: la base de datos (mesas, carta, tickets, caja…).
- `backups\`: copias de seguridad, incluida la que se hace sola antes de cada actualización.
- `logs\`: registro del servidor y de las actualizaciones.
- `tikeo.config.json`: puerto y pantalla completa del puesto.

### Cómo llegan las actualizaciones

No hay que hacer pull ni abrir VS Code en el TPV:

1. Tikeo instalado comprueba solo si hay versión nueva al arrancar y cada 4 horas, mirando las Releases de GitHub.
2. Si la hay, la **descarga en segundo plano** sin interrumpir el servicio.
3. Cuando está descargada aparece un aviso dentro de Tikeo: **«Nueva versión X descargada»**, con botones **«Ahora no»** y **«Reiniciar e instalar»**.
4. Tikeo **nunca se reinicia ni se instala solo** en mitad del servicio. Cuando cierres, toca «Reiniciar e instalar»: antes se hace una copia de seguridad automática (`backups\tikeo-antes-de-actualizar-a-X.Y.Z-fecha.db`), se instala la versión nueva y Tikeo vuelve a abrir solo.
5. Si el TPV no tiene internet o GitHub no responde, no pasa nada ni sale ningún aviso molesto: queda anotado en los logs y en **Gestión → Estado del sistema**, y se reintenta en la siguiente comprobación.

Para que el TPV reciba una versión nueva, esa versión tiene que estar publicada como Release (siguiente apartado). La primera instalación siempre es a mano con el instalador; a partir de ahí, todo llega solo.

### Publicar una versión nueva (para quien programa)

1. Sube la versión en `package.json` (p. ej. de `0.3.0` a `0.3.1`) y sincroniza el lockfile con `npm install --package-lock-only`.
2. Fusiona el cambio a `main` como siempre.
3. Crea y sube una etiqueta con la misma versión: `git tag v0.3.1 && git push origin v0.3.1`.
4. GitHub Actions (workflow **Publicar instalador**) compila en un runner Windows el instalador NSIS x64 y crea la Release `v0.3.1` con `Tikeo-Setup-0.3.1.exe`, `latest.yml` y el `.blockmap`, que es lo que el TPV necesita para detectar y descargar la actualización.
5. Los TPV instalados la detectarán en su siguiente comprobación.

Ojo: la etiqueta y `package.json` deben decir la misma versión; si no coinciden, el workflow falla a propósito y no publica nada.


## Estructura

```
electron/        app de escritorio: arranque, ventana, impresión en Windows, copias, autoactualización
server/          API REST + WebSocket
  db/            esquema, migraciones y datos iniciales
  services/      lógica de pedidos, cuentas de barra, menús del día, caja, cocina, impresión (cola persistente) y sistema (copias/restauración/estado)
  crud.js        mantenimiento genérico de tablas
client/src/      interfaz táctil (React)
  pantallas/     Login, Sala, Barra, Cocina (KDS), Pedido, Cobro, Caja, Tickets, Impresion, Sistema, admin/
docs/API.md      contrato de la API para comanderos
test/            tests de integración de la API
```

## Pendiente / próximos pasos

- **Comandero Android**: usará la API y los eventos documentados en `docs/API.md`.
- **Verifactu (AEAT)**: el software de facturación tendrá que cumplir el Reglamento de Verifactu. Hoy los tickets ya se numeran de forma correlativa, no se pueden modificar una vez cobrados y se corrigen con rectificativos. Falta el encadenamiento con huella (hash), el código QR y el envío de registros a la AEAT.
- Reservas, inventario y escandallos.
