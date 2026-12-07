/**
 * Repeater login (fw: simple_repeater-MyMesh.cpp:90-145 `handleLoginReq`; fw-1.19: simple_repeater-MyMesh.cpp:103-162;
 * DESIGN §5.2 row SEND_LOGIN).
 *
 * Owned by repeater-core (docs/M3-CONTRACTS.md §2.4).
 */
import type { Duration } from '../../clock/types.js';
import { OUT_PATH_UNKNOWN, PERM_ACL, RESP_SERVER_LOGIN_OK } from '../../constants/packet.js';
import { ByteWriter } from '../../util/bytes.js';
import { isAdmin } from './acl.js';
import { isPromiseLike, parseReplyDelay } from './deferred.js';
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

/**
 * fw: :113-124 (fw-1.19: :137-143) — the success bookkeeping on a (new or existing) ACL entry. fw-1.19 (`sharedLogin`
 * given): a guest / read-only login only sets the role of an unsaved entry (permissions 0 or already a shared login),
 * never of a saved one (fw-1.19: :138-142); `last_activity` is set by the caller for every login path (fw-1.19: :149).
 */
function admit(ctx: RepeaterContext, req: LoginRequest, client: ClientInfo, perms: number, sharedLogin?: boolean): void {
  client.lastTimestamp = req.senderTimestamp >>> 0; // fw: :120 / fw-1.19: :137
  if (sharedLogin === undefined) client.lastActivity = ctx.rtc.now(); // fw: :121 (fw-1.18)
  if (sharedLogin === undefined || !sharedLogin || client.permissions === 0 || client.sharedLogin) {
    client.permissions = ((client.permissions & ~PERM_ACL.ROLE_MASK) | (perms & PERM_ACL.ROLE_MASK)) & 0xff; // fw: :122-123
    if (sharedLogin !== undefined) client.sharedLogin = sharedLogin; // fw-1.19: :141
  }
  client.sharedSecret = req.secret.slice(); // fw: :124
}

/**
 * What `RepeaterNode.loginHook` decides: success with this permissions byte (role + model flags), optionally
 * answered `delay` late (ms or a duration string, on top of SERVER_RESPONSE_DELAY, on the world clock).
 */
export interface LoginDecision {
  permissions: number;
  delay?: Duration;
}

/** A `loginHook` answer: a decision, `null` / `undefined` = fail (silence), or a promise of either. */
export type LoginHookResult = LoginDecision | null | undefined | PromiseLike<LoginDecision | null | undefined>;

/**
 * Decide a login and hand the reply data to `send` — at once, or later for a late `loginHook` decision. No reply
 * (wrong password, replay, a hook saying no) → `send` is never called:
 * 1. `node.loginHook` set → its result decides (`{ permissions }` = success with that permissions byte; null /
 *    undefined = fail, silent; `{ permissions, delay }` = success answered `delay` later; a promise = decided when
 *    it settles, a rejection is a warning and a fail). The hook path skips the replay check (the hook decides);
 * 2. blank password → `acl.getClient(pub)` (fw: :92-99) — an ACL hit logs in WITHOUT a replay check and without
 *    touching `lastTimestamp` (firmware);
 * 3. else admin password → PERM_ACL.ADMIN, (fw-1.19, profile `readOnlyPassword`) a non-blank `ro.password` →
 *    PERM_ACL.READ_ONLY (fw-1.19: :117-118), guest password → PERM_ACL.GUEST, else fail (fw: :101-111) — note the
 *    default guest password is "" so a blank password from a non-ACL client logs in as guest;
 * 4. `acl.putClient(pub, 0, shared)` (shared = not admin, fw-1.19: :128-129); a full table that may not be evicted →
 *    fail (fw-1.19: :130); replay check `senderTimestamp <= lastTimestamp` → fail (fw: :113-118); set lastTimestamp,
 *    role bits (`permissions &= ~3; |= perms`; fw-1.19: not over a saved entry for a shared login), secret
 *    (fw: :120-124); lastActivity (fw-1.18: here only; fw-1.19: every successful login incl. step 2, :149);
 * 5. flood → outPathLen = OUT_PATH_UNKNOWN (fw: :131-133);
 * 6. reply (fw: :135-144): `rtc.nowUnique()` u32 LE, RESP_SERVER_LOGIN_OK, 0 (legacy keep-alive), isAdmin ? 1 : 0,
 *    permissions, 4 random bytes (`ctx.prng`), FIRMWARE_VER_LEVEL (`state.profile.fwLevel`) — 13 bytes. With
 *    `profile.loginResponse === 'legacy-ok'`: timestamp, ASCII "OK", 2 zero bytes, 4 random bytes (12 bytes) — a
 *    test-only shape for the companion's legacy "OK" branch (fw: companion_radio-MyMesh.cpp:699-703), not a firmware
 *    release (see `LEGACY_LOGIN_REPLY_SIZE`). A late reply is built when it is due (fresh RTC stamp).
 * Emits the node's `'login'` event either way, once decided (with `delayMs` for a late reply).
 */
export function handleLoginReq(ctx: RepeaterContext, req: LoginRequest, send: (reply: Uint8Array) => void): void {
  const { node, state } = ctx;
  const fail = (): void => {
    node.emit('login', { publicKey: req.senderPublicKey, password: req.password, success: false, isFlood: req.isFlood });
  };
  const succeed = (client: ClientInfo, delayMs: number): void => {
    if (req.isFlood) {
      client.outPathLen = OUT_PATH_UNKNOWN; // fw: :131-133 need to rediscover out_path
      client.outPath = new Uint8Array(0);
    }
    const event = {
      publicKey: req.senderPublicKey,
      password: req.password,
      success: true,
      permissions: client.permissions,
      isFlood: req.isFlood,
    };
    if (delayMs <= 0) {
      const reply = loginReply(ctx, client);
      node.emit('login', event);
      send(reply);
      return;
    }
    node.emit('login', { ...event, delayMs });
    ctx.deferred.after(delayMs, () => send(loginReply(ctx, client)));
  };

  const hook = node.loginHook;
  if (hook) {
    const decide = (value: LoginDecision | null | undefined): void => {
      if (value === null || value === undefined) {
        fail();
        return;
      }
      if (typeof value !== 'object' || typeof value.permissions !== 'number') {
        throw new TypeError('loginHook: expected { permissions, delay? }, null or undefined');
      }
      const delayMs = parseReplyDelay(value.delay, 'loginHook');
      const client = state.acl.tryPutClient(req.senderPublicKey, 0);
      if (!client) {
        fail(); // the table cannot take it (fw-1.19: helpers-ClientACL.cpp:119)
        return;
      }
      admit(ctx, req, client, value.permissions);
      client.permissions = value.permissions & 0xff; // the hook sets the whole byte (role + model flags)
      succeed(client, delayMs);
    };
    const result = hook({ senderPublicKey: req.senderPublicKey, password: req.password, isFlood: req.isFlood });
    if (isPromiseLike(result)) {
      ctx.deferred.settle(result, decide, (err) => {
        ctx.warn('loginHook failed: login refused (no reply)', { error: err });
        fail();
      });
    } else {
      decide(result);
    }
    return;
  }

  const ro = state.profile.readOnlyPassword !== false;
  let client: ClientInfo | undefined;
  if (req.password === '') client = state.acl.getClient(req.senderPublicKey); // fw: :92-99
  if (!client) {
    let perms: number;
    if (req.password === state.prefs.password) {
      perms = PERM_ACL.ADMIN; // fw: :102-103
    } else if (ro && state.prefs.roPassword !== '' && req.password === state.prefs.roPassword) {
      perms = PERM_ACL.READ_ONLY; // fw-1.19: :117-118
    } else if (req.password === state.prefs.guestPassword) {
      perms = PERM_ACL.GUEST; // fw: :104-105
    } else {
      fail(); // fw: :106-110 invalid password → no reply
      return;
    }
    const shared = ro ? perms !== PERM_ACL.ADMIN : undefined; // fw-1.19: :128
    const c = state.acl.tryPutClient(req.senderPublicKey, 0, shared === true); // fw: :113 / fw-1.19: :129
    if (!c) {
      fail(); // fw-1.19: :130 table full of admins (or saved entries, for a shared login)
      return;
    }
    if (req.senderTimestamp >>> 0 <= c.lastTimestamp) {
      fail(); // fw: :114-117 possible replay
      return;
    }
    admit(ctx, req, c, perms, shared);
    client = c;
  }
  if (ro) client.lastActivity = ctx.rtc.now(); // fw-1.19: :149 every successful login
  succeed(client, 0);
}

/** The login reply data (fw: :135-144), or the test-only legacy "OK" shape. */
function loginReply(ctx: RepeaterContext, client: ClientInfo): Uint8Array {
  const { state } = ctx;
  const now = ctx.rtc.nowUnique(); // fw: :135
  if (state.profile.loginResponse === 'legacy-ok') {
    return new ByteWriter(LEGACY_LOGIN_REPLY_SIZE)
      .u32(now)
      .u8(0x4f) // 'O'
      .u8(0x4b) // 'K'
      .u8(0)
      .u8(0)
      .bytes(ctx.prng.bytes(4))
      .finish();
  }
  return new ByteWriter(LOGIN_REPLY_SIZE)
    .u32(now) // fw: :136 response packets always prefixed with timestamp
    .u8(RESP_SERVER_LOGIN_OK) // fw: :137
    .u8(0) // fw: :138 legacy keep-alive interval (secs / 16)
    .u8(isAdmin(client) ? 1 : 0) // fw: :139
    .u8(client.permissions) // fw: :140
    .bytes(ctx.prng.bytes(4)) // fw: :141 random blob (packet-hash uniqueness)
    .u8(state.profile.fwLevel & 0xff) // fw: :142 FIRMWARE_VER_LEVEL
    .finish();
}
