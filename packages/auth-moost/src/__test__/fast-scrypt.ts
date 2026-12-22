/** A cheap password cost for specs: the default one is slow on purpose. */
export const FAST_SCRYPT = { scryptN: 1024, scryptR: 1, scryptP: 1, keyLength: 32 };
