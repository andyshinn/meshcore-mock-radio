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
    lastReqTimestamp: 0,
    lastActivity: 0,
    sharedLogin: false,
  };
}

/**
 * Which `ClientACL` release the table behaves like. Every field defaults to fw-1.19 (see the `RepeaterProfile` switches
 * of the same names).
 */
export interface ClientAclOptions {
  /**
   * fw-1.19 `shared_login` (fw-1.19: helpers-ClientACL.h:24, helpers-ClientACL.cpp:64, :97-124): entries put with
   * `sharedLogin` are never persisted, are evicted before saved entries, and a shared login never evicts a saved one.
   * false = fw-1.18: one eviction order (least active non-admin), every `permissions != 0` entry persists.
   */
  readonly sharedLogins?: boolean;
  /**
   * fw-1.19: when the table is full and nothing may be evicted (all admins), `putClient` returns NULL
   * (fw-1.19: helpers-ClientACL.cpp:99, :118-119). false = fw-1.18: the last slot is overwritten even when it is an
   * admin (fw: helpers-ClientACL.cpp:99, :112).
   */
  readonly keepAdmins?: boolean;
}

/**
 * The client table, in firmware order (`clients[0..num_clients)`). `secretFor(pub)` computes the ECDH secret
 * with this node's identity (`self_id.calcSharedSecret`).
 */
export class ClientAcl {
  readonly clients: ClientInfo[] = [];
  readonly sharedLogins: boolean;
  readonly keepAdmins: boolean;

  constructor(
    readonly maxClients: number,
    private readonly secretFor: (publicKey: Uint8Array) => Uint8Array,
    opts: ClientAclOptions = {},
  ) {
    this.sharedLogins = opts.sharedLogins !== false;
    this.keepAdmins = opts.keepAdmins !== false;
  }

  /** `getClient(pubkey, key_len)` (fw: helpers-ClientACL.cpp:90-95): first entry whose key starts with the prefix. */
  getClient(publicKey: Uint8Array, keyLen: number = PUB_KEY_SIZE): ClientInfo | undefined {
    const prefix = publicKey.subarray(0, keyLen);
    return this.clients.find((c) => hasPrefix(c.publicKey, prefix));
  }

  /**
   * `putClient(id, init_perms, shared_login)` (fw-1.19: helpers-ClientACL.cpp:97-127; fw: helpers-ClientACL.cpp:97-119):
   * an existing entry is returned unchanged; otherwise a zeroed entry (OUT_PATH_UNKNOWN, `initPerms`, `sharedLogin`)
   * is appended, or — when full — overwrites a victim:
   * - fw-1.19 (`sharedLogins`): the least-active unsaved entry (permissions 0 or a shared login), else — unless this is
   *   a shared login — the least-active non-admin (fw-1.19: :101-111, :118);
   * - fw-1.18: the least-active non-admin (fw: :102-105).
   * Nothing to evict → undefined with `keepAdmins` (fw-1.19: :119), else the last slot (fw: :99, :112).
   * Unlike firmware the secret is filled in here (firmware's callers memcpy it right after).
   */
  tryPutClient(publicKey: Uint8Array, initPerms: number, sharedLogin = false): ClientInfo | undefined {
    const key = publicKey.subarray(0, PUB_KEY_SIZE);
    let oldest = -1;
    let oldestUnsaved = -1;
    let minTime = 0xffffffff;
    let minUnsavedTime = 0xffffffff;
    for (let i = 0; i < this.clients.length; i++) {
      const c = this.clients[i] as ClientInfo;
      if (bytesEqual(c.publicKey, key)) return c; // fw: :101 already known
      if (isAdmin(c)) continue; // fw-1.19: :102 (fw: :102 `!isAdmin() &&`)
      if (this.sharedLogins && (c.permissions === 0 || c.sharedLogin) && c.lastActivity < minUnsavedTime) {
        oldestUnsaved = i; // fw-1.19: :104-107
        minUnsavedTime = c.lastActivity;
      }
      if (c.lastActivity < minTime) {
        oldest = i; // fw: :102-105 / fw-1.19: :108-111
        minTime = c.lastActivity;
      }
    }
    const shared = this.sharedLogins && sharedLogin;
    const fresh = emptyClient(key, initPerms, this.secretFor(key)); // fw: :114-117
    fresh.sharedLogin = shared; // fw-1.19: :123
    if (this.clients.length < this.maxClients) {
      this.clients.push(fresh); // fw: :109-110
      return fresh;
    }
    let victim: number;
    if (this.sharedLogins) {
      victim = oldestUnsaved >= 0 ? oldestUnsaved : shared ? -1 : oldest; // fw-1.19: :118
    } else {
      victim = oldest;
    }
    if (victim < 0) {
      if (this.keepAdmins) return undefined; // fw-1.19: :119 every entry is an admin (or saved), don't evict
      victim = this.maxClients - 1; // fw: :99 `oldest = &clients[MAX_CLIENTS - 1]`
    }
    this.clients[victim] = fresh; // evict
    return fresh;
  }

  /** `tryPutClient` for callers that cannot cope with a full table (seeds, `grant`): throws instead of undefined. */
  putClient(publicKey: Uint8Array, initPerms: number, sharedLogin = false): ClientInfo {
    const c = this.tryPutClient(publicKey, initPerms, sharedLogin);
    if (!c) throw new RangeError(`ClientAcl: table full (${this.maxClients} entries nothing may evict)`);
    return c;
  }

  /**
   * `applyPermissions` (fw-1.19: helpers-ClientACL.cpp:129-153; fw: :121-143), the CLI `setperm` backend: a guest role
   * deletes the entry found by prefix (false when absent); any other role needs the full 32-byte key, puts the client
   * (false when the table cannot take it, fw-1.19: :146) and sets `permissions`, the secret and — fw-1.19 — clears
   * `shared_login` (fw-1.19: :149), so the entry is saved from now on.
   */
  applyPermissions(publicKey: Uint8Array, keyLen: number, perms: number): boolean {
    if ((perms & PERM_ACL.ROLE_MASK) === PERM_ACL.GUEST) {
      const c = this.getClient(publicKey, keyLen); // fw: :123
      if (!c) return false; // fw: :125
      this.clients.splice(this.clients.indexOf(c), 1); // fw: :127-131 shift down
      return true;
    }
    if (keyLen < PUB_KEY_SIZE) return false; // fw: :134
    const c = this.tryPutClient(publicKey, 0); // fw: :137
    if (!c) return false; // fw-1.19: :146 couldn't put client
    c.permissions = perms & 0xff; // fw: :139
    c.sharedLogin = false; // fw-1.19: :149
    c.sharedSecret = this.secretFor(c.publicKey); // fw: :140
    return true;
  }

  /**
   * Entries that survive a reboot: `permissions != 0` and — fw-1.19 — not a shared login
   * (fw-1.19: helpers-ClientACL.cpp:64; fw: helpers-ClientACL.cpp:64).
   */
  persisted(): ClientInfo[] {
    return this.clients.filter((c) => c.permissions !== 0 && !c.sharedLogin);
  }

  /**
   * Reboot: reload the persisted entries only (fw: `acl.load` at boot, helpers-ClientACL.cpp:14-55): guests and shared
   * logins are dropped, transient fields (`lastTimestamp`, `lastReqTimestamp`, `lastActivity`, sensor subscription)
   * reset, out-paths and permissions kept, secrets recomputed.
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
