/**
 * Repeater login (fw: simple_repeater-MyMesh.cpp:90-145 `handleLoginReq`; DESIGN §5.2 row SEND_LOGIN).
 *
 * Owned by repeater-core (docs/M3-CONTRACTS.md §2.4).
 */
import { OUT_PATH_UNKNOWN, PERM_ACL, RESP_SERVER_LOGIN_OK } from '../../constants/packet.js';
import { ByteWriter } from '../../util/bytes.js';
import { isAdmin } from './acl.js';
import type { ClientInfo, RepeaterContext } from './types.js';

/** A decoded ANON_REQ login (plaintext byte 4 is 0 or ≥ ' ', fw: simple_repeater-MyMesh.cpp:582). */
export interface LoginRequest {
  senderPublicKey: Uint8Array;
  /** ECDH secret the request decrypted with. */
  secret: Uint8Array;
  /** Plaintext bytes 0-3 (sender RTC). */
  senderTimestamp: number;
  /** Plaintext from byte 4 as a C string ('' = blank → ACL lookup). */
  password: string;
  /** The ANON_REQ arrived by flood (→ client out-path reset to unknown, fw: :131-133). */
  isFlood: boolean;
}

/** Length of the `RESP_SERVER_LOGIN_OK` reply (fw: simple_repeater-MyMesh.cpp:144). */
export const LOGIN_REPLY_SIZE = 13;
/**
 * Length of the test-only `'legacy-ok'` reply. No tagged repeater sent it: the `"OK"` memcpy is under `#if 0` in every
 * repeater-v* tag (e.g. upstream examples/simple_repeater/main.cpp:361-369 @ repeater-v1.6.2, where the compiled branch
 * is RESP_SERVER_LOGIN_OK). It exists to drive the companion's legacy `"OK"` parse branch
 * (fw: companion_radio-MyMesh.cpp:699-703).
 */
export const LEGACY_LOGIN_REPLY_SIZE = 12;

/** fw: :113-124 — the success bookkeeping on a (new or existing) ACL entry. */
function admit(ctx: RepeaterContext, req: LoginRequest, client: ClientInfo, perms: number): void {
  client.lastTimestamp = req.senderTimestamp >>> 0; // fw: :120
  client.lastActivity = ctx.rtc.now(); // fw: :121
  client.permissions = ((client.permissions & ~PERM_ACL.ROLE_MASK) | (perms & PERM_ACL.ROLE_MASK)) & 0xff; // fw: :122-123
  client.sharedSecret = req.secret.slice(); // fw: :124
}

/**
 * Decide a login and build the reply data, or `undefined` for NO reply (wrong password, replay):
 * 1. `node.loginHook` set → its result decides (`{ permissions }` = success with that permissions byte; undefined =
 *    fail, silent). The hook path skips the replay check (the hook decides);
 * 2. blank password → `acl.getClient(pub)` (fw: :92-99) — an ACL hit logs in WITHOUT a replay check and without
 *    touching `lastTimestamp` (firmware);
 * 3. else admin password → PERM_ACL.ADMIN, guest password → PERM_ACL.GUEST, else fail (fw: :101-111) — note the
 *    default guest password is "" so a blank password from a non-ACL client logs in as guest;
 * 4. `acl.putClient(pub, 0)`; replay check `senderTimestamp <= lastTimestamp` → fail (fw: :113-118); set
 *    lastTimestamp, lastActivity, role bits (`permissions &= ~3; |= perms`), secret (fw: :120-124);
 * 5. flood → outPathLen = OUT_PATH_UNKNOWN (fw: :131-133);
 * 6. reply (fw: :135-144): `rtc.nowUnique()` u32 LE, RESP_SERVER_LOGIN_OK, 0 (legacy keep-alive), isAdmin ? 1 : 0,
 *    permissions, 4 random bytes (`ctx.prng`), FIRMWARE_VER_LEVEL (`state.profile.fwLevel`) — 13 bytes. With
 *    `profile.loginResponse === 'legacy-ok'`: timestamp, ASCII "OK", 2 zero bytes, 4 random bytes (12 bytes) — a
 *    test-only shape for the companion's legacy "OK" branch (fw: companion_radio-MyMesh.cpp:699-703), not a firmware
 *    release (see `LEGACY_LOGIN_REPLY_SIZE`).
 * Emits the node's `'login'` event either way.
 */
export function handleLoginReq(ctx: RepeaterContext, req: LoginRequest): Uint8Array | undefined {
  const { node, state } = ctx;
  const fail = (): undefined => {
    node.emit('login', { publicKey: req.senderPublicKey, password: req.password, success: false, isFlood: req.isFlood });
    return undefined;
  };

  let client: ClientInfo | undefined;
  if (node.loginHook) {
    const decision = node.loginHook({
      senderPublicKey: req.senderPublicKey,
      password: req.password,
      isFlood: req.isFlood,
    });
    if (!decision) return fail();
    client = state.acl.putClient(req.senderPublicKey, 0);
    admit(ctx, req, client, decision.permissions);
    client.permissions = decision.permissions & 0xff; // the hook sets the whole byte (role + model flags)
  } else {
    if (req.password === '') client = state.acl.getClient(req.senderPublicKey); // fw: :92-99
    if (!client) {
      let perms: number;
      if (req.password === state.prefs.password) {
        perms = PERM_ACL.ADMIN; // fw: :102-103
      } else if (req.password === state.prefs.guestPassword) {
        perms = PERM_ACL.GUEST; // fw: :104-105
      } else {
        return fail(); // fw: :106-110 invalid password → no reply
      }
      const c = state.acl.putClient(req.senderPublicKey, 0); // fw: :113
      if (req.senderTimestamp >>> 0 <= c.lastTimestamp) return fail(); // fw: :114-117 possible replay
      admit(ctx, req, c, perms);
      client = c;
    }
  }

  if (req.isFlood) {
    client.outPathLen = OUT_PATH_UNKNOWN; // fw: :131-133 need to rediscover out_path
    client.outPath = new Uint8Array(0);
  }

  const now = ctx.rtc.nowUnique(); // fw: :135
  let reply: Uint8Array;
  if (state.profile.loginResponse === 'legacy-ok') {
    reply = new ByteWriter(LEGACY_LOGIN_REPLY_SIZE)
      .u32(now)
      .u8(0x4f) // 'O'
      .u8(0x4b) // 'K'
      .u8(0)
      .u8(0)
      .bytes(ctx.prng.bytes(4))
      .finish();
  } else {
    reply = new ByteWriter(LOGIN_REPLY_SIZE)
      .u32(now) // fw: :136 response packets always prefixed with timestamp
      .u8(RESP_SERVER_LOGIN_OK) // fw: :137
      .u8(0) // fw: :138 legacy keep-alive interval (secs / 16)
      .u8(isAdmin(client) ? 1 : 0) // fw: :139
      .u8(client.permissions) // fw: :140
      .bytes(ctx.prng.bytes(4)) // fw: :141 random blob (packet-hash uniqueness)
      .u8(state.profile.fwLevel & 0xff) // fw: :142 FIRMWARE_VER_LEVEL
      .finish();
  }
  node.emit('login', {
    publicKey: req.senderPublicKey,
    password: req.password,
    success: true,
    permissions: client.permissions,
    isFlood: req.isFlood,
  });
  return reply;
}
