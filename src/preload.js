'use strict';
// The FAITH page's only bridge to Windows: whether the window is on screen and active, a taskbar
// flash for attention, and a way back from the tray.
const { contextBridge, ipcRenderer } = require('electron');

let foreground = true;
ipcRenderer.on('app:foreground', (_event, value) => { foreground = value === true; });

contextBridge.exposeInMainWorld('faithDesktop', {
  foreground: () => foreground,
  attention: () => ipcRenderer.send('app:attention'),
  show: () => ipcRenderer.send('app:show'),
});
