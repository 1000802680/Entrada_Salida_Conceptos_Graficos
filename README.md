# Control de asistencia con QR

Aplicación web inicial para administrar trabajadores, generar QR individuales y registrar una entrada y una salida por persona al día. La interfaz y la API se publican juntas en Cloudflare Workers; los datos se guardan en una hoja privada de Google Sheets.

## Requisitos

- Node.js 20 o posterior y una cuenta de Cloudflare.
- Un proyecto de Google Cloud con Google Sheets API habilitada.
- Una cuenta de servicio de Google con acceso de **Editor** a la hoja.

## Preparar Google Sheets

Crea una hoja de cálculo y copia su ID desde la URL (`/spreadsheets/d/ID/edit`). Compártela con el correo de la cuenta de servicio. No la hagas pública.

Antes de usar la aplicación, crea cuatro pestañas con estos nombres y encabezados exactos en la fila 1:

| Pestaña | Encabezados |
| --- | --- |
| `Users` | `id`, `entityId`, `entityName`, `name`, `email`, `passwordHash`, `salt`, `role`, `createdAt`, `active`, `cedula`, `canScan` |
| `Workers` | `id`, `entityId`, `name`, `cedula`, `qrToken`, `createdAt`, `active` |
| `Events` | `id`, `entityId`, `workerId`, `workerName`, `cedula`, `type`, `occurredAt`, `operatorId`, `operatorName`, `localDate` |
| `Entities` | `id`, `name`, `createdAt` |

La fila de encabezados cuenta como la primera fila. Protege el acceso a esta hoja: contiene información personal y de asistencia.

## Configuración local

```powershell
npm install
npx wrangler login
Copy-Item .dev.vars.example .dev.vars
# Edita .dev.vars y reemplaza los valores de ejemplo por tus secretos.
npm run dev
```

Al pegar `GOOGLE_PRIVATE_KEY`, incluye el bloque completo de la clave privada PEM. `SESSION_SECRET` debe ser una cadena larga, aleatoria y exclusiva de este despliegue. No guardes estas claves en GitHub ni en archivos versionados.

Abre la dirección local de Wrangler. En **Crear entidad y administrador**, usa el valor de `BOOTSTRAP_SETUP_KEY` junto con los datos de la entidad y su cuenta administradora. Esa clave protege la creación del primer administrador; mantenla privada y cámbiala o elimínala después de la configuración inicial. El administrador luego crea cuentas de operador desde el panel.

## Publicar

Sube el proyecto a GitHub y conecta ese repositorio desde Cloudflare Workers & Pages, o publica desde la terminal:

```powershell
npm run deploy
```

Configura los mismos cinco secretos en el entorno de producción desde Cloudflare. `wrangler.jsonc` incluye la carpeta `public` como interfaz estática y `src/worker.js` como API.

Puedes agregarlos desde la terminal con `npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_EMAIL`, repitiendo el comando para `GOOGLE_PRIVATE_KEY`, `GOOGLE_SHEET_ID`, `SESSION_SECRET` y `BOOTSTRAP_SETUP_KEY`. No publiques `.dev.vars` en GitHub.

## Funcionamiento de la primera versión

- El administrador configura la entidad y registra su cédula. Después, cada persona puede crear su propia cuenta con nombre, cédula y contraseña, sin correo electrónico. El sistema vincula la cuenta con un trabajador existente o crea el registro de trabajador y genera un QR personal.
- Al registrarse, cada trabajador solo puede consultar e imprimir su QR. Desde **Usuarios**, el administrador puede guardar o corregir la cédula y elegir si esa cuenta también puede escanear códigos QR. El permiso de escaneo se puede retirar desde el mismo lugar.
- El administrador conserva el acceso a todas las pestañas. Las cuentas autorizadas para escanear solo pueden registrar asistencia; no pueden consultar el listado de trabajadores, los eventos ni los reportes.
- Cada trabajador recibe un QR aleatorio. El QR no contiene la cédula; el servidor relaciona el código con el registro privado.
- El operador escanea el QR o ingresa el código desde el panel.
- El primer escaneo del día registra entrada y el segundo salida. Un tercer registro se rechaza; entradas sin salida quedan visibles como incompletas.
- Los horarios se guardan en UTC y se presentan en hora de Colombia (`America/Bogota`). El reporte calcula duración entre entrada y salida, sin descontar pausas.
- El CSV del reporte se puede abrir en Excel o Google Sheets.

## Alcance y siguientes mejoras

Esta base asume una entidad por instalación, autorregistro de trabajadores, autorización administrativa para escanear, una entrada y una salida por fecha de Colombia, conexión a internet para escanear y una hoja de Google Sheets administrada por la entidad. En la pestaña `Users`, la aplicación añade los encabezados `cedula` y `canScan` en K1:L1 si todavía no existen. Las escrituras de Google Sheets no son transaccionales: solicitudes simultáneas pueden duplicar registros, y dos configuraciones iniciales simultáneas podrían crear más de un administrador. Para garantizar exclusión mutua en esos flujos, se debe migrar la escritura principal a Cloudflare D1 (o añadir un coordinador durable) y usar Sheets como exportación o sincronización. Los turnos nocturnos, pausas, edición con auditoría y funcionamiento sin conexión requieren definir reglas antes de ampliar el modelo.

