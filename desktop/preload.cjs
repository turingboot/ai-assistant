const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('assistant', Object.freeze({
  state: () => ipcRenderer.invoke('desktop:state'),
  save: settings => ipcRenderer.invoke('desktop:save', settings),
  importCatalog: () => ipcRenderer.invoke('desktop:catalog:import'),
  start: () => ipcRenderer.invoke('desktop:start'),
  cancelBrowserDownload: () => ipcRenderer.invoke('desktop:browser:cancel'),
  stop: () => ipcRenderer.invoke('desktop:stop'),
  restart: () => ipcRenderer.invoke('desktop:restart'),
  checkUpdate: () => ipcRenderer.invoke('desktop:update:check'),
  downloadUpdate: () => ipcRenderer.invoke('desktop:update:download'),
  cancelUpdate: () => ipcRenderer.invoke('desktop:update:cancel'),
  installUpdate: () => ipcRenderer.invoke('desktop:update:install'),
  openAdmin: () => ipcRenderer.invoke('desktop:admin'),
  openLogs: () => ipcRenderer.invoke('desktop:logs'),
  copyDiagnostics: () => ipcRenderer.invoke('desktop:diagnostics'),
  copyCredentials: () => ipcRenderer.invoke('desktop:credentials'),
  onStatus: callback => { ipcRenderer.on('desktop:status', (_event, state) => callback(state)); },
}));
