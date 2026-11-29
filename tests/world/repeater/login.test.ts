/**
 * Repeater login over ANON_REQ (fw: simple_repeater-MyMesh.cpp:90-145 handleLoginReq, :571-621 onAnonDataRecv).
 */
import { describe, expect, it } from 'vitest';
import { OUT_PATH_UNKNOWN, PAYLOAD_TYPE, PERM_ACL, RESP_SERVER_LOGIN_OK } from '../../../src/constants/packet.js';
import type { RepeaterLoginEvent } from '../../../src/world/repeater/types.js';
import { readU32, setupRepeater, TestClient } from './helpers.js';

describe('repeater login (handleLoginReq)', () => {
  it('admin password, direct, unknown client: 13-byte RESP_SERVER_LOGIN_OK flooded after 300 ms (golden layout)', async () => {
    const h = setupRepeater({ password: 'hunter2' });
    const c = new TestClient(h);
    const events: RepeaterLoginEvent[] = [];
    h.rpt.on('login', (e) => events.push(e));
    const before = h.rpt.rtc.now();
    c.login('hunter2');
    expect(h.sent).toHaveLength(0); // SERVER_RESPONSE_DELAY (fw: :36-38, :618)
    await h.advance(299);
    expect(h.sent).toHaveLength(0);
    await h.advance(1);
    expect(h.sent).toHaveLength(1);
    // fw: :600 chooseReplyRoute(direct, no supplied path, no out path) → REPLY_ROUTE_FLOOD → sendFloodReply (unscoped)
    expect(h.sent[0]?.routeType).toBe('FLOOD');
    const r = c.reply();
    expect(r.kind).toBe('response');
    // fw: :135-144 — [now u32][RESP_SERVER_LOGIN_OK][0 keep-alive][is_admin][permissions][4 random][FW level]
    expect(readU32(r.data)).toBeGreaterThanOrEqual(before);
    expect(r.data[4]).toBe(RESP_SERVER_LOGIN_OK);
    expect(r.data[5]).toBe(0);
    expect(r.data[6]).toBe(1);
    expect(r.data[7]).toBe(PERM_ACL.ADMIN);
    expect(r.data[12]).toBe(2); // FIRMWARE_VER_LEVEL (fw: :44)
    expect([...r.data.subarray(13)]).toEqual([0, 0, 0]); // AES block padding of a 13-byte plaintext
    expect(events).toEqual([
      { publicKey: c.publicKey, password: 'hunter2', success: true, permissions: PERM_ACL.ADMIN, isFlood: false },
    ]);
    const client = h.rpt.clients[0];
    expect(client?.permissions).toBe(PERM_ACL.ADMIN);
    expect(client?.lastActivity).toBe(h.rpt.rtc.now());
  });

  it('flooded login → PATH return carrying the RESPONSE, flooded with the request hash size; out-path reset', async () => {
    const h = setupRepeater();
    const c = new TestClient(h);
    const client = h.rpt.grant(c.publicKey, 'admin');
    client.outPathLen = 1;
    client.outPath = Uint8Array.of(0x42);
    c.login('password', { route: 'flood', path: [0xaa, 0xbb, 0xcc, 0xdd], pathHashSize: 2 });
    await h.advance(300);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.payloadType).toBe('PATH');
    expect(h.sent[0]?.routeType).toBe('FLOOD');
    expect(h.sent[0]?.packet.pathHashSize).toBe(2); // fw: :606 packet->getPathHashSize()
    const r = c.reply();
    if (r.kind !== 'path') throw new Error('expected a PATH reply');
    expect(r.path.pathLen).toBe(0x42); // 2 hops of 2 bytes (fw: :604 packet->path_len)
    expect([...r.path.path]).toEqual([0xaa, 0xbb, 0xcc, 0xdd]);
    expect(r.path.extraType).toBe(PAYLOAD_TYPE.RESPONSE);
    expect(r.data[4]).toBe(RESP_SERVER_LOGIN_OK);
    expect(client.outPathLen).toBe(OUT_PATH_UNKNOWN); // fw: :131-133
  });

  it('direct login of a client with a known out-path replies DIRECT along it (fw: :596-598, :615-616)', async () => {
    const h = setupRepeater();
    const c = new TestClient(h);
    const client = h.rpt.grant(c.publicKey, 'admin');
    client.outPathLen = 2;
    client.outPath = Uint8Array.of(0x11, 0x22);
    c.login('password');
    await h.advance(300);
    expect(h.sent[0]?.routeType).toBe('DIRECT');
    expect(h.sent[0]?.path).toEqual(['11', '22']);
    expect(c.reply().data[7]).toBe(PERM_ACL.ADMIN);
  });

  it('guest password and the blank-password guest quirk (default guest password is "")', async () => {
    const h = setupRepeater({ guestPassword: 'guest' });
    const c = new TestClient(h);
    c.login('guest');
    await h.advance(300);
    const r = c.reply();
    expect([r.data[6], r.data[7]]).toEqual([0, PERM_ACL.GUEST]);

    const h2 = setupRepeater(); // guestPassword "" (fw: helpers-CommonCLI.h:231)
    const c2 = new TestClient(h2);
    c2.login('');
    await h2.advance(300);
    expect([c2.reply().data[6], c2.reply().data[7]]).toEqual([0, PERM_ACL.GUEST]);
    expect(h2.rpt.clients).toHaveLength(1); // guests are ACL entries too (permissions 0)
  });

  it('blank password from an ACL member logs in with its stored permissions, without a replay check (fw: :92-99)', async () => {
    const h = setupRepeater({ guestPassword: 'nope' });
    const c = new TestClient(h);
    h.rpt.grant(c.publicKey, 'read-write');
    const ts = c.nextTs();
    c.login('', {}, ts);
    // an OLDER timestamp still logs in: the ACL path never checks/updates last_timestamp (an identical packet would
    // be dropped earlier by the seen table)
    c.login('', {}, ts - 5);
    await h.advance(300);
    const replies = c.opened();
    expect(replies).toHaveLength(2);
    expect(replies.map((r) => [r.data[6], r.data[7]])).toEqual([
      [0, PERM_ACL.READ_WRITE],
      [0, PERM_ACL.READ_WRITE],
    ]);
    expect(h.rpt.clients[0]?.lastTimestamp).toBe(0);
  });

  it('wrong password: silence (no reply, no ACL entry) — the client times out', async () => {
    const h = setupRepeater({ password: 'hunter2', guestPassword: 'guest' });
    const c = new TestClient(h);
    const events: RepeaterLoginEvent[] = [];
    h.rpt.on('login', (e) => events.push(e));
    c.login('wrong');
    c.login('', { route: 'flood' }); // blank, not in ACL, guest password set → wrong too
    await h.advance(10_000);
    expect(h.sent).toEqual([]);
    expect(h.rpt.clients).toEqual([]);
    expect(events.map((e) => e.success)).toEqual([false, false]);
  });

  it('replayed login (timestamp <= last) is silent; a later timestamp succeeds and keeps extra permission bits', async () => {
    const h = setupRepeater();
    const c = new TestClient(h);
    const ts = c.login('password');
    c.login('password', {}, ts); // fw: :114-117 possible replay
    c.login('password', {}, ts - 1);
    await h.advance(300);
    expect(c.opened()).toHaveLength(1);
    // fw: :122-123 permissions &= ~3; |= perms — model bits survive a re-login
    const client = h.rpt.clients[0];
    if (!client) throw new Error('no client');
    client.permissions = 0x80 | PERM_ACL.GUEST;
    c.login('password');
    await h.advance(300);
    expect(c.opened().at(-1)?.data[7]).toBe(0x80 | PERM_ACL.ADMIN);
  });

  it('offline repeater and a dropped link: silence', async () => {
    const h = setupRepeater();
    const c = new TestClient(h);
    h.rpt.offline();
    c.login('password');
    await h.advance(5000);
    expect(h.sent).toEqual([]);
    expect(h.rpt.clients).toEqual([]);

    // A transmission over a 100%-loss link never reaches the repeater.
    const h2 = setupRepeater();
    const c2 = new TestClient(h2);
    const { Recorder } = await import('../helpers.js');
    const sender = new Recorder(h2.world, { id: 'sender' });
    h2.world.link(sender, h2.rpt, { snr: 10, rssi: -70, drop: 1 });
    const { composeAnonLogin } = await import('../../../src/mesh/index.js');
    const login = composeAnonLogin({
      self: c2.identity,
      recipientPublicKey: h2.rpt.publicKey,
      timestamp: c2.nextTs(),
      password: 'password',
    });
    if (!login) throw new Error('no packet');
    h2.world.transmit(sender, { ...login, routeType: 0x02, path: new Uint8Array(0) });
    await h2.advance(5000);
    expect(h2.sent).toEqual([]);
  });

  it('loginHook decides (permissions byte as given; undefined = silent)', async () => {
    const h = setupRepeater();
    const c = new TestClient(h);
    h.rpt.loginHook = ({ password }) => (password === 'magic' ? { permissions: 0x41 } : undefined);
    c.login('password'); // the real admin password no longer works
    c.login('magic');
    await h.advance(300);
    const r = c.reply();
    expect([r.data[6], r.data[7]]).toEqual([0, 0x41]);
  });

  it("profile / option shapes: fwLevel byte, 'legacy-ok' reply, fw-1.17 repeater", async () => {
    const h = setupRepeater({ fwLevel: 1 });
    const c = new TestClient(h);
    c.login('password');
    await h.advance(300);
    expect(c.reply().data[12]).toBe(1);

    const h2 = setupRepeater({ loginResponse: 'legacy-ok' });
    const c2 = new TestClient(h2);
    c2.login('password');
    await h2.advance(300);
    const r2 = c2.reply();
    // upstream examples/simple_repeater/main.cpp:360-375 @ repeater-v1.6.2 — "OK" at byte 4, 12-byte reply
    expect(String.fromCharCode(r2.data[4] ?? 0, r2.data[5] ?? 0)).toBe('OK');
    expect(r2.data.length).toBe(16);

    const h3 = setupRepeater({}, 'fw-1.17');
    const c3 = new TestClient(h3);
    c3.login('password');
    await h3.advance(300);
    expect(c3.reply().data[12]).toBe(2);
  });

  it('a login reply queued when the repeater reboots is lost', async () => {
    const h = setupRepeater();
    const c = new TestClient(h);
    c.login('password');
    await h.advance(100);
    h.rpt.reboot();
    await h.advance(10_000);
    expect(c.opened()).toEqual([]);
  });
});

describe('reboot restarts getCurrentTimeUnique() (fw: MeshCore.h:99-101 — last_unique is RAM)', () => {
  /** `clkreboot` sets the RTC to this (fw: helpers-CommonCLI.cpp:198-201). */
  const CLOCK_RESET_EPOCH = 1715770351;

  it('after clkreboot the login and CLI reply timestamps follow the reset RTC, not the pre-reboot value', async () => {
    const h = setupRepeater();
    const c = new TestClient(h);
    h.rpt.grant(c.publicKey, 'admin');
    c.login('password');
    await h.advance(300);
    const before = readU32(c.reply().data);
    expect(before).toBeGreaterThan(CLOCK_RESET_EPOCH + 86_400);

    c.text('clkreboot'); // admin CLI over TXT_MSG: RTC → 15 May 2024, then board.reboot()
    expect(h.rpt.isOnline).toBe(false);
    await h.advance(h.rpt.rebootDelayMs);
    expect(h.rpt.isOnline).toBe(true);

    h.sent.length = 0;
    c.login('password');
    await h.advance(300);
    const after = readU32(c.reply().data); // fw: simple_repeater-MyMesh.cpp:135 getCurrentTimeUnique()
    expect(after).toBeGreaterThanOrEqual(CLOCK_RESET_EPOCH);
    expect(after).toBeLessThan(CLOCK_RESET_EPOCH + 60); // not before + 1

    h.sent.length = 0;
    c.text('clock');
    await h.advance(2000);
    const txt = c.opened().find((o) => o.kind === 'txt');
    if (txt?.kind !== 'txt') throw new Error('no CLI reply');
    expect(txt.message.text).toMatch(/2024 UTC$/);
    // fw: simple_repeater-MyMesh.cpp:743 getCurrentTimeUnique() — past the login reply, not before + 2
    expect(txt.message.timestamp).toBeGreaterThan(after);
    expect(txt.message.timestamp).toBeLessThan(CLOCK_RESET_EPOCH + 60);
  });
});
