/**
 * `ClientACL` port (fw: helpers-ClientACL.h, helpers-ClientACL.cpp) shared by RepeaterNode and SensorNode.
 *
 * IMPLEMENTED by the architect (docs/M3-CONTRACTS.md §2.3); owner after hand-off: repeater-core (sensor may add
 * helpers, never change semantics).
 */
import { OUT_PATH_UNKNOWN, PERM_ACL, PUB_KEY_SIZE } from '../../constants/packet.js';
import { bytesEqual, hasPrefix } from '../../util/bytes.js';
import type { AclRole, ClientInfo } from './types.js';

/** fw: helpers-ClientACL.h:44-46. */
export const DEFAULT_MAX_CLIENTS = 32;

/** PERM_ACL role bits for a role name (fw: helpers-ClientACL.h:7-11). */
export function aclRoleBits(role: AclRole): number {
  switch (role) {
    case 'guest':
      return PERM_ACL.GUEST;
    case 'read-only':
      return PERM_ACL.READ_ONLY;
    case 'read-write':
      return PERM_ACL.READ_WRITE;
    case 'admin':
      return PERM_ACL.ADMIN;
  }
}

/** `ClientInfo::isAdmin()` (fw: helpers-ClientACL.h:41). */
export function isAdmin(c: Pick<ClientInfo, 'permissions'>): boolean {
  return (c.permissions & PERM_ACL.ROLE_MASK) === PERM_ACL.ADMIN;
}

function emptyClient(publicKey: Uint8Array, permissions: number, sharedSecret: Uint8Array): ClientInfo {
  return {
    publicKey: publicKey.slice(0, PUB_KEY_SIZE),
    permissions,
    outPathLen: OUT_PATH_UNKNOWN,
    outPath: new Uint8Array(0),
    sharedSecret,
    lastTimestamp: 0,
    lastActivity: 0,
  };
}

/**
 * The client table, in firmware order (`clients[0..num_clients)`). `secretFor(pub)` computes the ECDH secret
 * with this node's identity (`self_id.calcSharedSecret`).
 */
export class ClientAcl {
  readonly clients: ClientInfo[] = [];

  constructor(
    readonly maxClients: number,
    private readonly secretFor: (publicKey: Uint8Array) => Uint8Array,
  ) {}

  /** `getClient(pubkey, key_len)` (fw: helpers-ClientACL.cpp:90-95): first entry whose key starts with the prefix. */
  getClient(publicKey: Uint8Array, keyLen: number = PUB_KEY_SIZE): ClientInfo | undefined {
    const prefix = publicKey.subarray(0, keyLen);
    return this.clients.find((c) => hasPrefix(c.publicKey, prefix));
  }

  /**
   * `putClient(id, init_perms)` (fw: helpers-ClientACL.cpp:97-119): an existing entry is returned unchanged;
   * otherwise a zeroed entry (OUT_PATH_UNKNOWN, `initPerms`) is appended, or — when full — overwrites the
   * least-recently-active NON-admin entry (the last slot when every entry is admin, fw: :99).
   * Unlike firmware the secret is filled in here (firmware's callers memcpy it right after).
   */
  putClient(publicKey: Uint8Array, initPerms: number): ClientInfo {
    const key = publicKey.subarray(0, PUB_KEY_SIZE);
    let oldestIdx = this.maxClients - 1;
    let minTime = 0xffffffff;
    for (let i = 0; i < this.clients.length; i++) {
      const c = this.clients[i] as ClientInfo;
      if (bytesEqual(c.publicKey, key)) return c; // fw: :101
      if (!isAdmin(c) && c.lastActivity < minTime) {
        oldestIdx = i; // fw: :102-105
        minTime = c.lastActivity;
      }
    }
    const fresh = emptyClient(key, initPerms, this.secretFor(key)); // fw: :114-117
    if (this.clients.length < this.maxClients) {
      this.clients.push(fresh); // fw: :109-110
    } else {
      this.clients[oldestIdx] = fresh; // fw: :112 evict least active contact
    }
    return fresh;
  }

  /**
   * `applyPermissions` (fw: helpers-ClientACL.cpp:121-143), the CLI `setperm` backend: a guest role deletes the
   * entry found by prefix (false when absent); any other role needs the full 32-byte key, puts the client and
   * sets `permissions` and the secret.
   */
  applyPermissions(publicKey: Uint8Array, keyLen: number, perms: number): boolean {
    if ((perms & PERM_ACL.ROLE_MASK) === PERM_ACL.GUEST) {
      const c = this.getClient(publicKey, keyLen); // fw: :123
      if (!c) return false; // fw: :125
      this.clients.splice(this.clients.indexOf(c), 1); // fw: :127-131 shift down
      return true;
    }
    if (keyLen < PUB_KEY_SIZE) return false; // fw: :134
    const c = this.putClient(publicKey, 0); // fw: :137
    c.permissions = perms & 0xff; // fw: :139
    c.sharedSecret = this.secretFor(c.publicKey); // fw: :140
    return true;
  }

  /** Entries that survive a reboot: `permissions != 0` (fw: helpers-ClientACL.cpp:64 `save` skips the rest). */
  persisted(): ClientInfo[] {
    return this.clients.filter((c) => c.permissions !== 0);
  }

  /**
   * Reboot: reload the persisted entries only (fw: `acl.load` at boot, helpers-ClientACL.cpp:14-55): guests are
   * dropped, transient fields (`lastTimestamp`, `lastActivity`, sensor subscription) reset, out-paths and
   * permissions kept, secrets recomputed.
   */
  reload(): void {
    const kept = this.persisted().map((c) => ({
      ...emptyClient(c.publicKey, c.permissions, this.secretFor(c.publicKey)),
      outPathLen: c.outPathLen,
      outPath: c.outPath.slice(),
    }));
    this.clients.splice(0, this.clients.length, ...kept);
  }

  /** Recompute every secret (identity change, `set prv.key` + reboot). */
  recomputeSecrets(): void {
    for (const c of this.clients) c.sharedSecret = this.secretFor(c.publicKey);
  }
}
