/**
 * Mesh layer: composition of src/packet + src/crypto into what firmware `mesh::Mesh` /
 * `mesh::Dispatcher` / `BaseChatMesh` do (docs/M2-CONTRACTS.md §3).
 *
 *  - ./router.ts   `Mesh` — per-node receive pipeline, dedup, flood/direct relay, send* (Dispatcher + Mesh)
 *  - ./seen.ts     `SeenTable` — SimpleMeshTables dedup ring
 *  - ./builders.ts `create*` — firmware `Mesh::create*` packet builders
 *  - ./chat.ts     BaseChatMesh helpers: self advert, DMs + expected ACK, ACK hashes, channel posts,
 *                  requests/responses, anonymous login/requests, TRACE packets
 *  - ./open.ts     openers: decrypt/verify a held packet into typed content (tests, inspectors, models)
 *  - ./channels.ts `resolveChannel`
 */

export {
  createAck,
  createAdvert,
  createAnonDatagram,
  createControlData,
  createDatagram,
  createGroupDatagram,
  createMultiAck,
  createPathReturn,
  createRawData,
  createTrace,
} from './builders.js';
export { resolveChannel } from './channels.js';
export {
  ackCrc,
  type ChannelRef,
  type ComposeAnonRequestInput,
  type ComposeGroupTextInput,
  type ComposeRequestInput,
  composeAnonLogin,
  composeAnonRequest,
  composeGroupData,
  composeGroupText,
  composeRequest,
  composeResponse,
  composeTextMessage,
  composeTracePacket,
  createSelfAdvert,
  type PeerAddress,
  plainTextAck,
  signedTextAck,
} from './chat.js';
export {
  MAX_SEARCH_RESULTS,
  type OpenedAck,
  type OpenedAdvert,
  type OpenedAnonRequest,
  type OpenedGroup,
  type OpenedPacket,
  type OpenedPeerDatagram,
  type OpenKeys,
  openAck,
  openAdvert,
  openAnonRequest,
  openGroupDatagram,
  openPacket,
  openPeerDatagram,
  openTrace,
  type PeerCandidate,
  type PeerSource,
  searchPeers,
} from './open.js';
export { clonePacket, Mesh, parsePathRecv, snrToTraceByte } from './router.js';
export { DEFAULT_SEEN_CAPACITY, SeenTable } from './seen.js';
export type * from './types.js';
