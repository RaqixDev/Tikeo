// Puente seguro entre la interfaz y Electron (solo lo imprescindible).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tikeo', {
  escritorio: true,
  listarImpresoras: () => ipcRenderer.invoke('impresoras'),
  info: () => ipcRenderer.invoke('info'),
});
