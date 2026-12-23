const originOf = (url) => { try { return new URL(url).origin; } catch { return null; } };

/** Which page an ipc event comes from, for a feature that listens to the page in the main window. */
export function pageSender(getMainWindow) {
  const page = () => { const win = getMainWindow(); return win && !win.isDestroyed() ? win : null; };
  const contentsOf = () => page()?.webContents ?? null;
  const fromMainFrame = (event) => {
    const contents = contentsOf(), frame = event.senderFrame;
    return Boolean(contents && frame && event.sender === contents && frame === contents.mainFrame);
  };
  /** The window's own page, in its main frame, on the origin the window shows: never a frame inside it or a page on its way elsewhere. */
  const askingOrigin = (event) => {
    if (!fromMainFrame(event)) return null;
    const contents = event.sender, origin = originOf(event.senderFrame.url);
    return origin && !contents.isLoadingMainFrame() && originOf(contents.getURL()) === origin ? origin : null;
  };
  /** Wraps an ipc handler so that it throws for every other sender. */
  const fromPage = (channel, handler) => (event, ...args) => {
    if (!fromMainFrame(event)) throw new Error(`${channel} is only available in this app's window`);
    return handler(...args);
  };
  return { page, contentsOf, askingOrigin, fromPage };
}
