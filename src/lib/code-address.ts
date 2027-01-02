const ADDRESS = /^https?:\/\/[^\s<>"`{}|\\^\p{Cc}\p{Cf}]+$/iu;
const SECOND_ADDRESS = /[,;、，；]https?:\/\//i;

/** The web address a code span holds when it holds nothing else, or null. */
export function codeAddress(text: string): string | null {
  const address = text.trim();
  if (!ADDRESS.test(address) || SECOND_ADDRESS.test(address)) return null;
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  // A sign-in in the address, a wildcard or a host of dots is written to be read or copied, not opened.
  if (url.username || url.password || url.hostname.includes("*") || !/[\p{L}\p{N}]/u.test(url.hostname)) return null;
  return address;
}
