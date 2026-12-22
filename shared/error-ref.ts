export const ERROR_REF_PREFIX = "ref_";
/** Crockford base32: no I, L, O or U, so a reference read from a screenshot is not mistyped. */
export const ERROR_REF_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const ERROR_REF_LENGTH = 8;
export const ERROR_REF_FORMAT = new RegExp(`^${ERROR_REF_PREFIX}[${ERROR_REF_ALPHABET}]{${ERROR_REF_LENGTH}}$`);
