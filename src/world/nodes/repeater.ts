/**
 * RepeaterNode (DESIGN §4.6, §5). M2: relay only. M3 adds remote admin (login/ACL, requests, CLI) at the
 * extension points marked `M3`.
 *
 * SKELETON — owned by the world implementer (docs/M2-CONTRACTS.md §2.5).
 */
import { ADV_TYPE, PAYLOAD_TYPE, ROUTE_TYPE } from '../../constants/packet.js';
import type { AdvertRecv, InboundPacket, PeerMatch } from '../../mesh/types.js';
import { calculatePacketHash, isRouteFlood, type Packet, pathHashCount } from '../../packet/packet.js';
import { toHex } from '../../util/bytes.js';
import { BaseNode } from '../node.js';
import type { OnAirEntry, RepeaterEvents, RepeaterOptions, WorldPort } from '../types.js';

/** fw: simple_repeater-MyMesh.cpp:906-908. */
export const REPEATER_DEFAULTS = {
  floodMax: 64,
  floodMaxUnscoped: 64,
  floodMaxAdvert: 8,
  /** fw: simple_repeater-MyMesh.cpp:33 ADMIN_PASSWORD. */
  password: 'password',
} as const;

// ---- M3 extension points (types fixed now so M3 is additive) ---------------------------------

/** M3: a logged-in client (fw: helpers-ClientACL.h ClientInfo). */
export interface RepeaterClient {
  publicKey: Uint8Array;
  /** PERM_ACL role bits. */
  permissions: number;
  outPathLen: number;
  outPath: Uint8Array;
  lastActivity: number;
}

/**
 * M3: handler for one REQ_TYPE (fw: simple_repeater-MyMesh.cpp:211-377 handleRequest). Returns the reply
 * payload (after the 4-byte tag the caller prepends), or undefined for no reply.
 */
export type RepeaterRequestHandler = (
  req: { client: RepeaterClient; senderTimestamp: number; payload: Uint8Array; inbound: InboundPacket },
  node: RepeaterNode,
) => Uint8Array | undefined;

/** M3: CLI command handler (fw: simple_repeater-MyMesh.cpp:1198-1287 handleCommand → CommonCLI). Returns reply text. */
export type RepeaterCliHandler = (args: string, ctx: { node: RepeaterNode; senderTimestamp: number }) => string | undefined;

/** M3: login decision (fw: simple_repeater-MyMesh.cpp:90-160 handleLoginReq). */
export type RepeaterLoginHook = (req: {
  senderPublicKey: Uint8Array;
  password: string;
  isFlood: boolean;
}) => { permissions: number } | undefined;

/**
 * Port of `mesh::isFloodHopLimitExceeded` (upstream src/helpers/RoutingPolicy.h:15-22 @ repeater-v1.18.0;
 * not vendored). Caller has checked the route is flood.
 */
export function isFloodHopLimitExceeded(
  packet: Packet,
  floodMax: number,
  floodMaxUnscoped: number,
  floodMaxAdvert: number,
): boolean {
  const hops = pathHashCount(packet);
  if (hops >= floodMax) return true;
  if (packet.routeType === ROUTE_TYPE.FLOOD && hops >= floodMaxUnscoped) return true;
  if (packet.payloadType === PAYLOAD_TYPE.ADVERT && hops >= floodMaxAdvert) return true;
  return false;
}

/** How many recently heard packet hashes a repeater remembers to tell its relays from its own sends. */
const HEARD_MEMORY = 256;

/**
 * Relay behaviour (M2):
 * - `allowPacketForward` mirrors fw: simple_repeater-MyMesh.cpp:434-458 — false when `disableForward`; for
 *   floods false when `isFloodHopLimitExceeded(packet, floodMax, floodMaxUnscoped, floodMaxAdvert)`
 *   (upstream src/helpers/RoutingPolicy.h:15-22 @ companion-v1.18.0). Regions are modelled as firmware's default
 *   (no regions configured): FLOOD and TRANSPORT_FLOOD with `transport_codes[0] == 0` match the wildcard, any
 *   other TRANSPORT_FLOOD finds no region and is not relayed (fw: helpers-RegionMap.cpp:190-205,
 *   simple_repeater-MyMesh.cpp:440-443, 556-568). Configured regions (M3) and loop detection (loop_detect off)
 *   are not modelled.
 * - Everything else (dedup, path append with this node's hash, direct next-hop relay) is the shared `Mesh`.
 * - No peers in M2 (`searchPeersByHash` → none), so REQ/TXT_MSG/ANON_REQ addressed to it are only relayed.
 * - `'relay'` fires for every transmission that re-sends a packet this node heard (same packet hash; any TRACE).
 */
export class RepeaterNode extends BaseNode<RepeaterEvents, RepeaterClient> {
  readonly options: Readonly<RepeaterOptions>;

  /** M3: REQ_TYPE → handler (pre-populated with firmware handlers in M3; tests may override entries). */
  readonly requestHandlers = new Map<number, RepeaterRequestHandler>();
  /** M3: CLI command name → handler override (`rpt.on('cli', name, fn)` sugar arrives with M3). */
  readonly cliHandlers = new Map<string, RepeaterCliHandler>();
  /** M3: override the login decision. */
  loginHook: RepeaterLoginHook | undefined;
  /** M3: ACL / logged-in clients (fw: helpers-ClientACL.h). */
  readonly clients: RepeaterClient[] = [];

  /** fw: simple_repeater-MyMesh.cpp:435 `_prefs.disable_fwd` (CLI `set repeat off`). Mutable. */
  disableForward: boolean;
  /** fw: simple_repeater-MyMesh.cpp:906-908 `flood_max`, `flood_max_unscoped`, `flood_max_advert`. Mutable. */
  floodMax: number;
  floodMaxUnscoped: number;
  floodMaxAdvert: number;

  private readonly heard = new Set<string>();

  constructor(world: WorldPort, opts: RepeaterOptions = {}) {
    super(world, 'repeater', opts, { name: (_identity, id) => id });
    this.options = opts;
    this.disableForward = opts.disableForward ?? false;
    this.floodMax = opts.floodMax ?? REPEATER_DEFAULTS.floodMax;
    this.floodMaxUnscoped = opts.floodMaxUnscoped ?? REPEATER_DEFAULTS.floodMaxUnscoped;
    this.floodMaxAdvert = opts.floodMaxAdvert ?? REPEATER_DEFAULTS.floodMaxAdvert;
  }

  protected advertType(): number {
    return ADV_TYPE.REPEATER;
  }

  /**
   * fw: simple_repeater-MyMesh.cpp:434-458. The region check (:440-443) uses firmware's default empty region
   * map (only the wildcard, flags 0 — fw: helpers-RegionMap.cpp:47-48); loop detection (:444-456) is off.
   */
  protected override allowPacketForward(packet: Packet): boolean {
    if (this.disableForward) return false; // fw: :435
    if (
      isRouteFlood(packet.routeType) &&
      isFloodHopLimitExceeded(packet, this.floodMax, this.floodMaxUnscoped, this.floodMaxAdvert)
    ) {
      return false; // fw: :436-439
    }
    // fw: :440-443 `recv_pkt_region == NULL` — onRecvPacket (:556-568) resolves TRANSPORT_FLOOD through
    // RegionMap::findMatch, which returns the wildcard only for transport_codes[0] == 0 and NULL when no
    // configured region matches (fw: helpers-RegionMap.cpp:190-205). No regions are configured in M2.
    if (packet.routeType === ROUTE_TYPE.TRANSPORT_FLOOD && (packet.transportCodes?.[0] ?? 0) !== 0) return false;
    return true; // fw: :457
  }

  /** Remember heard packet hashes (bounded) so `onTransmitted` can tell relays from own sends. */
  protected override logRx(inbound: InboundPacket): void {
    const h = toHex(calculatePacketHash(inbound.packet));
    this.heard.delete(h);
    this.heard.add(h);
    if (this.heard.size > HEARD_MEMORY) this.heard.delete(this.heard.values().next().value as string);
  }

  protected override onTransmitted(entry: OnAirEntry): void {
    super.onTransmitted(entry);
    // TRACE hashes include path_len (fw: Packet.cpp:46), which each hop changes; a repeater never originates
    // TRACE in M2, so every TRACE it sends is a relay.
    if (entry.packet.payloadType === PAYLOAD_TYPE.TRACE || this.heard.has(entry.hash)) this.emit('relay', entry);
  }

  /** M3: chain + neighbour table for zero-hop repeater adverts (fw: simple_repeater-MyMesh.cpp:650-661). */
  protected override onAdvertRecv(inbound: InboundPacket, advert: AdvertRecv): void {
    void inbound;
    void advert;
  }

  /** M3: ACL lookup (fw: simple_repeater-MyMesh.cpp searchPeersByHash over the client ACL). */
  protected override searchPeersByHash(hash: number): readonly PeerMatch<RepeaterClient>[] {
    void hash;
    return [];
  }
}
