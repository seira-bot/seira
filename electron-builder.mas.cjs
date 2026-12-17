const path = require("node:path");

const licenses = [
  ["LICENSE", "Seira-LICENSE.txt"],
  ["NOTICE", "Seira-NOTICE.txt"],
  ["third_party/hpke-js/core-LICENSE.txt", "hpke-core-LICENSE.txt"],
  ["third_party/hpke-js/common-LICENSE.txt", "hpke-common-LICENSE.txt"],
  ["third_party/models-dev/LICENSE", "models-dev-LICENSE.txt"],
  ["dist-native/mas-opencode/NOTICES.txt", "opencode-SDK-NOTICES.txt"],
  ["third_party/opencode/LICENSE", "opencode-LICENSE.txt"],
  ["third_party/t3-code/LICENSE", "t3-code-LICENSE.txt"],
];

module.exports = function masConfig({ env = process.env } = {}) {
  const { MAS_APP_VERSION: version, MAS_BUILD_NUMBER: build, MAS_PROVISIONING_PROFILE: profile } = env;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Set MAS_APP_VERSION to a three-part version.");
  if (!/^[1-9]\d*(?:\.\d+){0,2}$/.test(build)) throw new Error("Set MAS_BUILD_NUMBER to a positive build number.");
  if (!path.isAbsolute(profile ?? "")) throw new Error("Set MAS_PROVISIONING_PROFILE to an absolute path.");

  const productName = "Seira Desktop";
  return {
    appId: "bot.seira.desktop",
    productName,
    extraMetadata: { productName, version },
    buildVersion: build,
    directories: { buildResources: "build", output: "release" },
    artifactName: "Seira-Desktop-${version}-${arch}.${ext}",
    afterPack: "./scripts/after-pack-mas.mjs",
    publish: null,
    forceCodeSigning: true,
    npmRebuild: false,
    asar: true,
    electronFuses: {
      runAsNode: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      onlyLoadAppFromAsar: true,
    },
    files: [
      "electron/*.{mjs,cjs,json}",
      "!electron/*.test.*",
      "!electron/*.node-test.*",
      "!electron/*.test.fixture.*",
      "!electron/build-speech-helper.mjs",
      "!electron/crash-report.json",
      "electron/splash/line.js",
      "electron/resources/app-icon.png",
      "electron/resources/splash-*",
      "electron/vendor/ssh2.cjs",
      "src/locales/*.json",
      "!src/locales/source-hashes.json",
      "!**/node_modules/**",
      "package.json",
    ],
    extraResources: [
      ...licenses.map(([from, name]) => ({ from, to: "licenses/" + name })),
      { from: "dist-native/mas-opencode/opencode.mjs", to: "ai/opencode.mjs" },
      { from: "dist", to: "ui", filter: ["**/*", "!**/*.map"] },
      { from: "dist-server", to: "server", filter: ["**/*.js", "**/*.json", "desktop-entry.mjs", "!prepare-cloudflared.js", "!tunnel-guardian.js"] },
      { from: "dist-companion", to: "companion", filter: ["**/*.js", "package.json"] },
      { from: "skills", to: "skills", filter: ["**/*.{md,json,yaml,html,mjs}"] },
    ],
    mac: {
      target: [{ target: "mas", arch: ["universal"] }],
      icon: "build/icon.icns",
      category: "public.app-category.productivity",
      notarize: false,
      extendInfo: {
        NSLocalNetworkUsageDescription: "Seira Desktop uses your local network so your phone can find and connect to this Mac when you enable Same Wi-Fi.",
        NSBonjourServices: ["_seira._tcp"],
      },
    },
    mas: {
      provisioningProfile: profile,
      entitlements: "build/entitlements.mas.plist",
      entitlementsInherit: "build/entitlements.mas.inherit.plist",
      entitlementsLoginHelper: "build/entitlements.mas.login.plist",
      preAutoEntitlements: true,
      strictVerify: true,
    },
  };
};
