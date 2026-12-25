// The one thing the UI cannot do as a plain web page: bring its hidden window back when a notification is clicked.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('crew', { show: () => ipcRenderer.send('show') });
