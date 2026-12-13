// Arranca solo el servidor (sin ventana), p.ej. para desarrollo o para un PC servidor sin pantalla.
// Uso: node server/standalone.js   (variables: TIKEO_PUERTO, TIKEO_DB)
const path = require('node:path');
const { crearServidor } = require('./index');

const raiz = path.join(__dirname, '..');
crearServidor({
  ficheroDb: process.env.TIKEO_DB || path.join(raiz, 'data', 'tikeo.db'),
  puerto: Number(process.env.TIKEO_PUERTO) || 3001,
  carpetaCliente: path.join(raiz, 'client', 'dist'),
  carpetaBackups: path.join(raiz, 'data', 'backups'),
  carpetaDatos: path.join(raiz, 'data'),
}).then((s) => {
  const parar = () => s.cerrar().then(() => process.exit(0));
  process.on('SIGINT', parar);
  process.on('SIGTERM', parar);
});
