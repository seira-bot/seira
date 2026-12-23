const AVATAR_PX = 64, AVATAR_WAIT_MS = 1_500;

/**
 * Bot pictures as data URLs, for a window that has no network of its own. `find(url)` gives the picture of a path on the
 * page's origin, or null while it loads; `onLoaded` runs when one arrives. `reset(origin)` starts over for another page.
 * `keep`: never fewer than one view can show, or each arrival drops a picture that the next draw fetches again.
 */
export function createAvatarPictures({ fetch, nativeImage, onLoaded, keep = 32 }) {
  let pageOrigin = null;
  const pictures = new Map(), loading = new Set();
  return {
    reset(origin) {
      if (origin === pageOrigin) return;
      pageOrigin = origin;
      pictures.clear();
      loading.clear();
    },
    find(url) {
      if (!url || !pageOrigin) return null;
      const href = new URL(url, pageOrigin).href;
      if (pictures.has(href)) {
        const found = pictures.get(href);
        pictures.delete(href);
        pictures.set(href, found);
        return found;
      }
      if (!loading.has(href)) {
        loading.add(href);
        const origin = pageOrigin;
        void (async () => {
          let picture = null;
          try {
            const answer = await fetch(href, { signal: AbortSignal.timeout(AVATAR_WAIT_MS) });
            const image = answer.ok ? nativeImage.createFromBuffer(Buffer.from(await answer.arrayBuffer())) : null;
            if (image && !image.isEmpty()) picture = image.resize({ width: AVATAR_PX, height: AVATAR_PX, quality: "best" }).toDataURL();
          } catch { picture = null; }
          loading.delete(href);
          if (origin !== pageOrigin) return;
          pictures.set(href, picture);
          while (pictures.size > keep) pictures.delete(pictures.keys().next().value);
          if (picture) onLoaded();
        })();
      }
      return null;
    },
  };
}
