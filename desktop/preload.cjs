const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('assistant', Object.freeze({
  state: () => ipcRenderer.invoke('desktop:state'),
  save: settings => ipcRenderer.invoke('desktop:save', settings),
  start: () => ipcRenderer.invoke('desktop:start'),
  stop: () => ipcRenderer.invoke('desktop:stop'),
  openAdmin: () => ipcRenderer.invoke('desktop:admin'),
  openLogs: () => ipcRenderer.invoke('desktop:logs'),
  copyCredentials: () => ipcRenderer.invoke('desktop:credentials'),
  onStatus: callback => { ipcRenderer.on('desktop:status', (_event, state) => callback(state)); },
}));
