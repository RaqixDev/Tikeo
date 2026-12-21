// Notificaciones en tiempo real por WebSocket (/ws?token=...).
// Mensajes: { tipo: 'pedido'|'sala'|'barra'|'catalogo'|'caja'|'comanda'|'cocina'|'impresion'|'config'|'usuarios'|'aviso', datos, ts }
// Los clientes (TPV y comanderos) reaccionan recargando lo que tengan en pantalla.
const { WebSocketServer } = require('ws');

class Eventos {
  constructor() {
    this.wss = null;
    this.pendientes = new Map();
  }

  conectar(httpServer, validarToken) {
    this.wss = new WebSocketServer({ server: httpServer, path: '/ws' });
    this.wss.on('connection', (ws, req) => {
      const token = new URL(req.url, 'http://x').searchParams.get('token');
      const sesion = validarToken(token);
      if (!sesion) return ws.close(4001, 'no_autorizado');
      ws.vivo = true;
      ws.on('pong', () => (ws.vivo = true));
      ws.send(JSON.stringify({ tipo: 'hola', datos: { usuario: sesion.nombre }, ts: Date.now() }));
    });
    this.latido = setInterval(() => {
      for (const ws of this.wss.clients) {
        if (!ws.vivo) { ws.terminate(); continue; }
        ws.vivo = false;
        ws.ping();
      }
    }, 30000);
  }

  // Agrupa ráfagas de eventos iguales (p.ej. 'sala') en 50 ms.
  emitir(tipo, datos = {}) {
    if (!this.wss) return;
    const clave = tipo === 'pedido' ? `pedido:${datos.id}` : tipo;
    if (tipo === 'aviso' || tipo === 'comanda' || tipo === 'impresion') return this.enviar(tipo, datos);
    clearTimeout(this.pendientes.get(clave));
    this.pendientes.set(clave, setTimeout(() => {
      this.pendientes.delete(clave);
      this.enviar(tipo, datos);
    }, 50));
  }

  enviar(tipo, datos) {
    const msg = JSON.stringify({ tipo, datos, ts: Date.now() });
    for (const ws of this.wss.clients) if (ws.readyState === 1) ws.send(msg);
  }

  cerrar() {
    clearInterval(this.latido);
    for (const t of this.pendientes.values()) clearTimeout(t);
    if (this.wss) for (const ws of this.wss.clients) ws.terminate();
    this.wss?.close();
  }
}

module.exports = { Eventos };
