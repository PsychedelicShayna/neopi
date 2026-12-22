// Always null on disk. Standalone binary builds replace this module in memory
// with the target's manifest and the zstd frame of its one addon (scripts/embed-native.ts).

/**
 * @typedef {Object} EmbeddedAddonFile
 * @property {string} filename
 * @property {number} size Decompressed `.node` size in bytes.
 * @property {string} hash SHA-256 (hex) of the decompressed addon, for extraction identity and fallback verification.
 * @property {string} zstdPath Embedded zstd frame holding the addon bytes.
 */

/**
 * @typedef {Object} EmbeddedAddon
 * @property {string} platformTag
 * @property {string} version
 * @property {EmbeddedAddonFile} file
 */

/** @type {EmbeddedAddon|null} */
export const embeddedAddon = null;
