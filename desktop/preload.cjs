// What the UI cannot do as a plain web page: bring its hidden window back when a notification is clicked, and update the app.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('crew', {
  show: () => ipcRenderer.send('show'),
  updates: {
    get: () => ipcRenderer.invoke('updates:get'),
    onChange: (fn) => {
      const listener = (_e, state) => fn(state);
      ipcRenderer.on('updates:state', listener);
      return () => ipcRenderer.off('updates:state', listener);
    },
    check: () => ipcRenderer.send('updates:check'),
    apply: () => ipcRenderer.send('updates:apply'),
  },
});
