// Puente seguro entre la interfaz y Electron (solo lo imprescindible).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tikeo', {
  escritorio: true,
  listarImpresoras: () => ipcRenderer.invoke('impresoras'),
  info: () => ipcRenderer.invoke('info'),
  // Autoactualización: estado, aviso en vivo e instalar solo a petición
  // del usuario (botón «Reiniciar e instalar» del aviso en Tikeo).
  estadoActualizacion: () => ipcRenderer.invoke('actualizacion-estado'),
  instalarActualizacion: () => ipcRenderer.invoke('actualizacion-instalar'),
  onActualizacion: (fn) => {
    const oyente = (_e, estado) => fn(estado);
    ipcRenderer.on('actualizacion', oyente);
    return () => ipcRenderer.removeListener('actualizacion', oyente);
  },
});
