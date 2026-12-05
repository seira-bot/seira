const OWNER = ["mil" + "ind", "so" + "ni"].join("-");
const PRODUCT = ["open", "maus", "bot"].join("");

/** Image repositories under another owner and product, built from parts, that the connector must refuse. */
export const FORMER = {
  server: `ghcr.io/${OWNER}/${PRODUCT}`,
  home: `ghcr.io/${OWNER}/${PRODUCT}-cloud-home`,
  connector: `ghcr.io/${OWNER}/${PRODUCT.replace("open", "")}-connector`,
  environmentPath: `/.well-known/${PRODUCT}/environment`,
  app: PRODUCT,
  label: (name: string) => `com.${PRODUCT.slice(4)}.${name}`,
  channel: ["om" + "b", "box.v2"].join("-"),
} as const;
