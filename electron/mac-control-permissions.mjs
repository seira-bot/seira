import { posix as path } from "node:path";

/** Accessibility and Screen Recording for computer control. `ask: false` only reads the grants; `ask: true` lets macOS
 * show its permission dialog, so only a person turning computer control on asks. Electron: the `false` argument of
 * isTrustedAccessibilityClient is "do not prompt", and getMediaAccessStatus("screen") never prompts. */
export function macControlPermissions({ ask, sdk, systemPreferences, onRead }) {
  if (ask) return sdk.requestMacOSPermissions();
  const accessibility = systemPreferences.isTrustedAccessibilityClient(false);
  const screenRecordingStatus = systemPreferences.getMediaAccessStatus("screen");
  try {
    onRead?.({ accessibility, screenRecordingStatus });
  } catch {
    // Electron can fail to read the home path. A diagnostic failure must not select a different driver.
  }
  return { accessibility, screenRecording: screenRecordingStatus === "granted" };
}

export function macControlBundleLocation(executable, home) {
  const contents = path.dirname(path.dirname(executable));
  const bundle = path.dirname(contents);
  const name = path.basename(bundle);
  if (path.basename(contents) !== "Contents" || !name.endsWith(".app")) {
    return { bundleLocation: "unbundled", bundleName: "unbundled" };
  }

  let bundleLocation = "other";
  if (bundle.startsWith("/Applications/")) {
    bundleLocation = "system-applications";
  } else if (bundle.startsWith(path.join(home, "Applications") + "/")) {
    bundleLocation = "user-applications";
  } else if (/^\/(?:private\/)?var\/folders\/.+\/AppTranslocation\//.test(bundle)) {
    bundleLocation = "translocated";
  }
  // A custom bundle name can include private text just like its parent path.
  const bundleName = name === "Seira.app" || name === "Electron.app" ? name : "custom";
  return { bundleLocation, bundleName };
}
