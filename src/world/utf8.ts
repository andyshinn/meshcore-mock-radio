/**
 * Re-export of the shared `isValidUtf8TextAndPadding` (fw-1.19: helpers-UTF8Helpers.h:56-100), which lives in
 * src/packet/text.ts next to the other firmware text helpers. Kept so the remote node models can import it from here.
 */
export { isValidUtf8TextAndPadding } from '../packet/text.js';
