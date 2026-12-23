const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("strip", {
  open: (botId) => ipcRenderer.invoke("desk-strip-window:open", botId),
  hide: () => ipcRenderer.invoke("desk-strip-window:hide"),
});
