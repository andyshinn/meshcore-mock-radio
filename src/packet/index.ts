/**
 * On-air packet codec (structural only — no encryption; see src/crypto and src/mesh).
 */
export { PacketFormatError } from './errors.js';
export * from './packet.js';
export * from './path.js';
export * from './payloads/index.js';
export * from './plain/index.js';
export { cString, isValidUtf8TextAndPadding, stripTrailingZeros, validUtf8PrefixLength } from './text.js';
