const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("siteCopy", {
  act: (action) => ipcRenderer.invoke("site-copy:act", action),
  onView: (draw) => { ipcRenderer.on("site-copy:view", (_event, view) => draw(view)); },
  onTheme: (paint) => { ipcRenderer.on("site-copy:theme", (_event, theme) => paint(theme)); },
});
