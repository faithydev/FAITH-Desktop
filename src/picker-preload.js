'use strict';
// The screen picker's only bridge: it receives the list of screens and windows and sends back one choice.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('picker', {
  onSources: (cb) => ipcRenderer.on('picker:sources', (_event, items) => cb(items)),
  choose: (id) => ipcRenderer.send('picker:choose', id),
});
