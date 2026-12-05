import { describe, expect, it } from 'vitest';
import { VirtualClock } from '../../src/clock/virtual.js';
import { connectInProcess, InProcessTransport } from '../../src/transports/inProcess.js';
import type { TransportState } from '../../src/transports/types.js';
import { FakeLink, u8 } from './helpers.js';

function setup(opts?: Parameters<typeof connectInProcess>[1]) {
  const clock = new VirtualClock();
  const link = new FakeLink(clock);
  const t = connectInProcess(link, opts);
  const rx: Uint8Array[] = [];
  const states: TransportState[] = [];
  t.onData((f) => rx.push(f));
  t.onStateChange((s) => states.push(s));
  return { clock, link, t, rx, states };
}

describe('InProcessTransport', () => {
  it('starts connected and attached, with a deterministic id and no initial state notification', async () => {
    const { link, t, states } = setup();
    expect(t).toBeInstanceOf(InProcessTransport);
    expect(t.getState()).toBe('connected');
    expect(t.connection.id).toBe('in-process-1');
    expect(t.connection.kind).toBe('in-process');
    expect(t.connection.open).toBe(true);
    expect(link.attached).toEqual([t.connection]);
    expect(connectInProcess(link).connection.id).toBe('in-process-2');
    await Promise.resolve();
    expect(states).toEqual([]);
  });

  it('send → handleFrame with a copy; await send returns with replies already delivered, one frame per onData', async () => {
    const { link, t, rx } = setup();
    link.handler = (bytes, conn) => {
      conn.write(u8(0x80 | (bytes[0] ?? 0), 1));
      conn.write(u8(0x81, 2, 3));
    };
    const cmd = u8(0x01, 0xaa);
    await t.send(cmd);
    expect(link.handled).toHaveLength(1);
    expect(link.handled[0]?.bytes).toEqual(cmd);
    expect(link.handled[0]?.bytes).not.toBe(cmd);
    expect(link.handled[0]?.conn).toBe('in-process-1');
    expect(rx).toEqual([u8(0x81, 1), u8(0x81, 2, 3)]);
  });

  it('send copies a Buffer into a plain Uint8Array when called; later changes to the Buffer do not reach the link', async () => {
    const { link, t } = setup();
    const cmd = Buffer.from([0x01, 0xaa]);
    const pending = t.send(cmd);
    cmd[1] = 0; // a Buffer's own slice() is a view, so the copy must not be one
    await pending;
    expect(link.handled[0]?.bytes).toEqual(u8(0x01, 0xaa));
    expect(Buffer.isBuffer(link.handled[0]?.bytes)).toBe(false);
  });

  it('ignores an empty frame: never dispatched, no reply (fw: companion_radio-MyMesh.cpp:2388-2391 `if (len > 0)`)', async () => {
    const { link, t, rx } = setup();
    await t.send(new Uint8Array(0));
    expect(link.handled).toEqual([]);
    expect(rx).toEqual([]);
    expect(link.warnings).toEqual([]);
  });

  it('drops a frame > MAX_FRAME_SIZE like a BLE onWrite (esp32 SerialBLEInterface.cpp:118-119); 176 bytes still pass', async () => {
    const { link, t, rx } = setup();
    await t.send(new Uint8Array(177).fill(0x08));
    expect(link.handled).toEqual([]);
    expect(rx).toEqual([]);
    expect(link.warnings).toHaveLength(1);
    expect(link.warnings[0]).toMatch(/177 bytes > MAX_FRAME_SIZE 176/);
    await t.send(new Uint8Array(176).fill(0x08));
    expect(link.handled).toHaveLength(1);
  });

  it('delivers radio writes asynchronously (never inside write), FIFO, as copies', async () => {
    const { t, rx } = setup();
    const f = u8(0x83, 9);
    t.connection.write(f);
    t.connection.write(u8(0x84));
    expect(rx).toEqual([]);
    await Promise.resolve();
    expect(rx).toEqual([u8(0x83, 9), u8(0x84)]);
    expect(rx[0]).not.toBe(f);
    f[1] = 0;
    expect(rx[0]).toEqual(u8(0x83, 9));
  });

  it('processes un-awaited sends one at a time, in call order', async () => {
    const { link, t } = setup();
    const order: string[] = [];
    link.handler = async (bytes) => {
      order.push(`start ${bytes[0]}`);
      await link.clock.sleep(10);
      order.push(`end ${bytes[0]}`);
    };
    const a = t.send(u8(1));
    const b = t.send(u8(2));
    await link.clock.advance(100);
    await Promise.all([a, b]);
    expect(order).toEqual(['start 1', 'end 1', 'start 2', 'end 2']);
  });

  it('rejects send from a handler error without breaking later sends', async () => {
    const { link, t, rx } = setup();
    link.handler = (bytes, conn) => {
      if (bytes[0] === 0xff) throw new Error('boom');
      conn.write(u8(0x80));
    };
    await expect(t.send(u8(0xff))).rejects.toThrow('boom');
    await t.send(u8(1));
    expect(rx).toEqual([u8(0x80)]);
    expect(t.getState()).toBe('connected');
  });

  it('re-registering onData replaces the callback; frames with no callback are dropped', async () => {
    const clock = new VirtualClock();
    const link = new FakeLink(clock);
    const t = connectInProcess(link);
    t.connection.write(u8(1));
    await Promise.resolve();
    const a: Uint8Array[] = [];
    const b: Uint8Array[] = [];
    t.onData((f) => a.push(f));
    t.onData((f) => b.push(f));
    t.connection.write(u8(2));
    await Promise.resolve();
    expect(a).toEqual([]);
    expect(b).toEqual([u8(2)]);
  });

  it('client close: idle, state notified, detached once, send rejects, writes ignored', async () => {
    const { link, t, rx, states } = setup();
    t.connection.write(u8(1)); // pending, discarded by close
    await t.close();
    await t.close();
    expect(t.getState()).toBe('idle');
    expect(states).toEqual(['idle']);
    expect(t.connection.open).toBe(false);
    expect(link.detached).toEqual([{ id: 'in-process-1', reason: 'closed by client' }]);
    await expect(t.send(u8(1))).rejects.toThrow('in-process transport: not connected');
    t.connection.write(u8(2));
    await Promise.resolve();
    expect(rx).toEqual([]);
  });

  it('radio-side close detaches once with the reason', async () => {
    const { link, t, states } = setup();
    t.connection.close('reboot');
    t.connection.close('again');
    expect(states).toEqual(['idle']);
    expect(link.detached).toEqual([{ id: 'in-process-1', reason: 'reboot' }]);
  });

  it('rejects sends queued behind a send during which the radio closed the connection', async () => {
    const { link, t } = setup();
    link.handler = (_b, conn) => conn.close('bye');
    const a = t.send(u8(1));
    const b = t.send(u8(2));
    await expect(a).resolves.toBeUndefined();
    await expect(b).rejects.toThrow('not connected');
    expect(link.handled).toHaveLength(1);
  });
});

describe('InProcessTransport faults', () => {
  it('refuse: starts in error, never attached, send rejects', async () => {
    const { link, t } = setup({ faults: { refuse: true } });
    expect(t.getState()).toBe('error');
    expect(t.connection.open).toBe(false);
    expect(link.attached).toEqual([]);
    await expect(t.send(u8(1))).rejects.toThrow('not connected');
    // A refused client does not consume a connection id.
    expect(connectInProcess(link).connection.id).toBe('in-process-1');
  });

  it('dropNext drops radio→client frames; dropNextIn drops client→radio frames (send still resolves)', async () => {
    const { link, t, rx } = setup({ faults: { dropNext: 1, dropNextIn: 1 } });
    await t.send(u8(1));
    expect(link.handled).toHaveLength(0);
    expect(t.faults.dropNextIn).toBe(0);
    await t.send(u8(2));
    expect(rx).toEqual([]); // reply 0x82 dropped
    expect(t.faults.dropNext).toBe(0);
    await t.send(u8(3));
    expect(rx).toEqual([u8(0x83)]);
    t.faults.dropNext = 2; // live
    link.push(u8(0x90));
    link.push(u8(0x91));
    link.push(u8(0x92));
    await Promise.resolve();
    expect(rx).toEqual([u8(0x83), u8(0x92)]);
  });

  it('reports fault drops: dropNextIn → handleDroppedFrame (not handleFrame), dropNext → onDropped at write', async () => {
    const { link, t, rx } = setup({ faults: { dropNext: 1, dropNextIn: 1 } });
    await t.send(u8(1, 0xaa));
    expect(link.handled).toEqual([]);
    expect(link.droppedIn).toEqual([{ bytes: u8(1, 0xaa), conn: 'in-process-1' }]);
    const dropped: string[] = [];
    link.push(u8(0x90), (id) => dropped.push(id));
    expect(dropped).toEqual(['in-process-1']); // synchronously, inside write
    link.push(u8(0x91), (id) => dropped.push(id));
    await Promise.resolve();
    expect(rx).toEqual([u8(0x91)]);
    expect(dropped).toEqual(['in-process-1']);
  });

  it('reports a replyTo drop (without consuming dropNext) and a replyTo-delayed frame a disconnect discards', async () => {
    const { t, rx } = setup({ faults: { dropNext: 1 } });
    const dropped: number[] = [];
    t.connection.write(u8(0x90), { drop: true }, () => dropped.push(0x90));
    expect(dropped).toEqual([0x90]);
    expect(t.faults.dropNext).toBe(1);
    t.faults.dropNext = 0;
    t.connection.write(u8(0x91), { delay: '1s' }, () => dropped.push(0x91));
    t.connection.write(u8(0x92), undefined, () => dropped.push(0x92)); // waits behind 0x91
    t.faults.disconnect();
    expect(dropped).toEqual([0x90, 0x91, 0x92]);
    expect(rx).toEqual([]);
  });

  it('reports delayed frames a disconnect discards; delivered frames are never reported', async () => {
    const { clock, link, t, rx } = setup({ faults: { delay: 50 } });
    const dropped: number[] = [];
    link.push(u8(0x90), () => dropped.push(0x90));
    await clock.advance(50);
    expect(rx).toEqual([u8(0x90)]);
    link.push(u8(0x91), () => dropped.push(0x91));
    link.push(u8(0x92), () => dropped.push(0x92));
    expect(dropped).toEqual([]);
    t.faults.disconnect();
    expect(dropped).toEqual([0x91, 0x92]);
    await clock.advance(100);
    expect(rx).toEqual([u8(0x90)]);
    expect(dropped).toEqual([0x91, 0x92]);
  });

  it('delay uses the radio clock and preserves order across delay changes', async () => {
    const { clock, t, rx } = setup({ faults: { delay: '100ms' } });
    t.connection.write(u8(1));
    t.faults.delay = 0;
    t.connection.write(u8(2)); // ready now but must wait behind frame 1
    await Promise.resolve();
    expect(rx).toEqual([]);
    await clock.advance(99);
    expect(rx).toEqual([]);
    await clock.advance(1);
    expect(rx).toEqual([u8(1), u8(2)]);
  });

  it('disconnect() drops the link from the radio side and discards delayed frames', async () => {
    const { clock, link, t, rx, states } = setup({ faults: { delay: 50 } });
    t.connection.write(u8(1));
    t.faults.disconnect();
    await clock.advance(100);
    expect(rx).toEqual([]);
    expect(states).toEqual(['idle']);
    expect(link.detached).toEqual([{ id: 'in-process-1', reason: 'fault: disconnect' }]);
  });

  it('reset() clears every setting', () => {
    const { t } = setup({ faults: { dropNext: 3, dropNextIn: 2, delay: '1s', splitWrites: 4, cutNext: 5 } });
    expect(t.faults).toMatchObject({ dropNext: 3, dropNextIn: 2, delay: '1s', splitWrites: 4, cutNext: 5, refuse: false });
    t.faults.reset();
    expect(t.faults).toMatchObject({ dropNext: 0, dropNextIn: 0, delay: 0, splitWrites: 0, cutNext: 0, refuse: false });
  });

  it('cutNext is ignored (frames are atomic) and left set', async () => {
    const { link, t, rx } = setup({ faults: { cutNext: 2 } });
    await t.send(u8(1));
    expect(rx).toEqual([u8(0x81)]);
    expect(t.faults.cutNext).toBe(2);
    expect(link.detached).toEqual([]);
  });

  it('a throwing onData callback does not stop later frames from being delivered', async () => {
    const { t } = setup();
    const got: number[] = [];
    t.onData((f) => {
      got.push(f[0] ?? -1);
      if (f[0] === 1) throw new Error('consumer bug');
    });
    const errors: unknown[] = [];
    const onErr = (e: unknown) => errors.push(e);
    process.on('uncaughtException', onErr);
    try {
      t.connection.write(u8(1));
      t.connection.write(u8(2));
      await new Promise((r) => setImmediate(r));
    } finally {
      process.off('uncaughtException', onErr);
    }
    expect(got).toEqual([1, 2]);
    expect(errors).toHaveLength(1);
  });
});

describe('InProcessTransport reconnect', () => {
  it('from idle: a new connection id, attached, connected, notified; callbacks and faults carry over', async () => {
    const { link, t, rx, states } = setup();
    const first = t.connection;
    const faults = t.faults;
    t.faults.disconnect();
    expect(t.getState()).toBe('idle');
    t.reconnect();
    expect(t.getState()).toBe('connected');
    expect(states).toEqual(['idle', 'connected']);
    expect(t.connection).not.toBe(first);
    expect(t.connection.id).toBe('in-process-2');
    expect(t.connection.open).toBe(true);
    expect(first.open).toBe(false);
    expect(link.attached.map((c) => c.id)).toEqual(['in-process-1', 'in-process-2']);
    expect(t.faults).toBe(faults);
    await t.send(u8(1));
    expect(link.handled).toEqual([{ bytes: u8(1), conn: 'in-process-2' }]);
    expect(rx).toEqual([u8(0x81)]);
  });

  it('works after close() and after a radio-side close, any number of times', () => {
    const { link, t, states } = setup();
    void t.close();
    t.reconnect();
    t.connection.close('reboot');
    t.reconnect();
    t.faults.disconnect();
    t.reconnect();
    expect(t.connection.id).toBe('in-process-4');
    expect(states).toEqual(['idle', 'connected', 'idle', 'connected', 'idle', 'connected']);
    expect(link.detached).toEqual([
      { id: 'in-process-1', reason: 'closed by client' },
      { id: 'in-process-2', reason: 'reboot' },
      { id: 'in-process-3', reason: 'fault: disconnect' },
    ]);
  });

  it('throws when already connected, without allocating an id or notifying', () => {
    const { link, t, states } = setup();
    expect(() => t.reconnect()).toThrow('in-process transport: already connected');
    expect(t.connection.id).toBe('in-process-1');
    expect(link.attached).toHaveLength(1);
    expect(states).toEqual([]);
  });

  it('the old connection stays dead: its writes are dropped and closing it does not touch the new link', async () => {
    const { link, t, rx, states } = setup();
    const old = t.connection;
    void t.close();
    t.reconnect();
    old.write(u8(0x90));
    old.close('late');
    await Promise.resolve();
    expect(rx).toEqual([]);
    expect(t.getState()).toBe('connected');
    expect(t.connection.open).toBe(true);
    expect(states).toEqual(['idle', 'connected']);
    expect(link.detached).toEqual([{ id: 'in-process-1', reason: 'closed by client' }]);
    t.connection.write(u8(0x91));
    await Promise.resolve();
    expect(rx).toEqual([u8(0x91)]);
  });

  it('frames pending on the old link are discarded, and sends queued on it reject rather than reach the new one', async () => {
    const { clock, link, t, rx } = setup({ faults: { delay: 50 } });
    t.connection.write(u8(0x90)); // delayed, discarded by the disconnect
    link.handler = (_b, conn) => {
      if (conn.id === 'in-process-1') {
        conn.close('bye');
        t.reconnect(); // reconnects while b is still queued behind a
      }
    };
    const a = t.send(u8(1));
    const b = t.send(u8(2));
    await expect(a).resolves.toBeUndefined();
    await expect(b).rejects.toThrow('not connected');
    expect(link.handled.map((h) => h.conn)).toEqual(['in-process-1']);
    await clock.advance(100);
    expect(rx).toEqual([]);
    await t.send(u8(3));
    expect(link.handled.map((h) => h.conn)).toEqual(['in-process-1', 'in-process-2']);
  });

  it('can be called from inside the idle notification', () => {
    const clock = new VirtualClock();
    const link = new FakeLink(clock);
    const t = connectInProcess(link);
    const states: TransportState[] = [];
    t.onStateChange((s) => {
      states.push(s);
      if (s === 'idle') t.reconnect();
    });
    t.faults.disconnect();
    expect(states).toEqual(['idle', 'connected']);
    expect(t.getState()).toBe('connected');
    expect(t.connection.id).toBe('in-process-2');
  });

  it('honours faults.refuse: error (notified), nothing attached, no id; reconnects once refuse is cleared', async () => {
    const { link, t, states } = setup();
    void t.close();
    t.faults.refuse = true;
    t.reconnect();
    expect(t.getState()).toBe('error');
    expect(t.connection.id).toBe('in-process-refused');
    expect(t.connection.open).toBe(false);
    t.reconnect(); // still refused: no change, no notification
    expect(states).toEqual(['idle', 'error']);
    expect(link.attached).toHaveLength(1);
    await expect(t.send(u8(1))).rejects.toThrow('not connected');
    t.faults.refuse = false;
    t.reconnect();
    expect(t.getState()).toBe('connected');
    expect(t.connection.id).toBe('in-process-2');
    expect(states).toEqual(['idle', 'error', 'connected']);
  });

  it('a transport created refused can connect later', () => {
    const { link, t, states } = setup({ faults: { refuse: true } });
    t.faults.refuse = false;
    t.reconnect();
    expect(t.getState()).toBe('connected');
    expect(t.connection.id).toBe('in-process-1');
    expect(link.attached).toEqual([t.connection]);
    expect(states).toEqual(['connected']);
  });

  it('a radio that closes the connection while attaching leaves the transport idle, without notifying', () => {
    const { link, t, states } = setup();
    void t.close();
    link.attach = (conn) => conn.close('radio stopped');
    t.reconnect();
    expect(t.getState()).toBe('idle');
    expect(t.connection.open).toBe(false);
    expect(states).toEqual(['idle']);
    expect(link.detached.at(-1)).toEqual({ id: 'in-process-2', reason: 'radio stopped' });
  });
});
