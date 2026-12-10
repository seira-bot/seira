const VERSION = /^\d{1,4}(?:\.\d{1,4}){1,3}(?:[-+][0-9A-Za-z][0-9A-Za-z.-]{0,31})?$/;
const PLATFORM =
  /^(?:linux|darwin|macos|win32|windows|android|ios|ipados|freebsd|openbsd|web)(?: (?:x64|x86|ia32|arm64|arm|armv7l|riscv64|ppc64|s390x))?(?:, (?:desktop app|mobile app|web app|cli|server|cloud))?$/i;

const UNKNOWN = "unknown";

/** A structured field goes to GitHub only when it has the exact shape of a value that the app sends. Any other value becomes "unknown". */
export const publicVersion = (value: string) => (VERSION.test(value.trim()) ? value.trim() : UNKNOWN);

export const publicPlatform = (value: string) => (PLATFORM.test(value.trim()) ? value.trim() : UNKNOWN);
