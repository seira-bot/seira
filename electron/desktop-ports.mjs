const STANDARD_PORTS = Object.freeze([8799, 18799, 28799]);
const STORE_PORTS = Object.freeze([38799, 48799, 58799]);
export const ALL_DESKTOP_PORTS = Object.freeze([...STANDARD_PORTS, ...STORE_PORTS]);

/** The desktop app serves its own page on the first of these that is free; each has its own page storage. */
export const DESKTOP_PORTS = process.mas ? STORE_PORTS : STANDARD_PORTS;
