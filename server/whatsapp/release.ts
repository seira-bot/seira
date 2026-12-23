import { z } from "zod";

import manifestFile from "./release-manifest.json" with { type: "json" };

/** Where every build is published. A pinned address must start with this. */
export const WHATSAPP_RELEASE_PREFIX = "https://github.com/seira-bot/seira/releases/download/";

/** GitHub answers a release download with a redirect to one of the last two hosts. */
export const WHATSAPP_RELEASE_HOSTS = ["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"] as const;

export const WHATSAPP_MAX_BUILD_BYTES = 200 * 1024 * 1024;

/** The systems that a build can exist for, named `<platform>-<cpu>`, with `-musl` for a Linux without glibc. */
export const WHATSAPP_TARGETS = [
  "linux-x64", "linux-arm64", "linux-x64-musl", "linux-arm64-musl",
  "darwin-x64", "darwin-arm64",
  "win32-x64", "win32-arm64",
] as const;
export type WhatsAppTarget = (typeof WHATSAPP_TARGETS)[number];

const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
// The version names a folder: it starts with a digit and holds no slash, so it can never leave its parent folder.
const version = z.string().regex(/^[0-9][0-9A-Za-z._+-]{0,63}$/u);
const target = z.enum(WHATSAPP_TARGETS);

const pinnedUrl = z.string().refine((value) => {
  if (!value.startsWith(WHATSAPP_RELEASE_PREFIX) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.href === value && !url.search && !url.hash;
}, "The address must be a file of a Seira release.");

const build = z.strictObject({
  /** The program itself, not an archive. */
  url: pinnedUrl,
  sha256,
  /** The exact size. A longer download stops here. */
  bytes: z.number().int().positive().max(WHATSAPP_MAX_BUILD_BYTES),
});

/**
 * The format of `release-manifest.json`, which ships inside Seira and is the only place that names a build.
 * - `version`: the version of every entry in `builds`, or null while nothing is published.
 * - `builds`: per target, the build to install. A target that is missing is not supported.
 * - `previous`: per target, earlier builds. A copy that is already installed may run until it is updated, but these
 *   are never installed again.
 */
export const whatsappReleaseSchema = z.strictObject({
  format: z.literal(1),
  version: version.nullable(),
  builds: z.partialRecord(target, build),
  previous: z.partialRecord(target, z.array(z.strictObject({ version, sha256 })).max(20)),
}).refine((release) => (release.version === null) === (Object.keys(release.builds).length === 0), "A version and its builds come together.")
  .refine((release) => Object.values(release.previous).every((list) => {
    const names = list.map((entry) => entry.version);
    return new Set(names).size === names.length && !names.includes(release.version ?? "");
  }), "A version may be listed once.");

export type WhatsAppRelease = z.infer<typeof whatsappReleaseSchema>;

export const NO_WHATSAPP_RELEASE: WhatsAppRelease = { format: 1, version: null, builds: {}, previous: {} };

/** A manifest that breaks the format pins nothing: WhatsApp is then not offered, and the server still starts. */
export function parseWhatsAppRelease(value: unknown): WhatsAppRelease {
  const parsed = whatsappReleaseSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  console.warn("whatsapp install: the release manifest is not valid");
  return NO_WHATSAPP_RELEASE;
}

export const shippedWhatsAppRelease = (): WhatsAppRelease => parseWhatsAppRelease(manifestFile);
