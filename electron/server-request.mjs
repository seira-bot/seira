/**
 * The only way the main process sends the desktop owner capability to the server port. A request goes out
 * only while the service is ready, only to a path on the server's loopback address, and never follows a redirect.
 */
export function createServerRequest({ ready, port, headers, fetch: fetchImpl = globalThis.fetch }) {
  return function request(path, init = {}) {
    if (!ready()) return Promise.reject(new Error("The server is not ready"));
    if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) {
      return Promise.reject(new Error("A server request needs a path that starts with one slash"));
    }
    let owner;
    try {
      owner = headers();
    } catch (error) {
      return Promise.reject(error);
    }
    return fetchImpl(`http://127.0.0.1:${port()}${path}`, {
      credentials: "omit",
      ...init,
      headers: { ...init.headers, ...owner },
      redirect: "error",
    });
  };
}
