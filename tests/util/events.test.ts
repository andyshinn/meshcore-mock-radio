import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from '../../src/util/events.js';

type Events = {
  msg: (text: string, n: number) => void;
  ping: () => void;
  error: (err: unknown, event?: PropertyKey) => void;
};

type NoErrorEvents = { msg: (text: string) => void };

describe('EventEmitter', () => {
  it('on/emit is synchronous, typed and in registration order', () => {
    const e = new EventEmitter<Events>();
    const log: string[] = [];
    e.on('msg', (t, n) => log.push(`a:${t}:${n}`));
    e.on('msg', (t) => log.push(`b:${t}`));
    expect(e.emit('msg', 'hi', 2)).toBe(true);
    expect(log).toEqual(['a:hi:2', 'b:hi']);
    expect(e.emit('ping')).toBe(false);
    expect(e.listenerCount('msg')).toBe(2);
  });

  it('on() returns an idempotent unsubscribe; off() removes by function', () => {
    const e = new EventEmitter<Events>();
    const fn = vi.fn();
    const un = e.on('ping', fn);
    un();
    un();
    e.emit('ping');
    expect(fn).not.toHaveBeenCalled();
    e.on('ping', fn);
    e.off('ping', fn);
    e.off('ping', fn);
    e.emit('ping');
    expect(fn).not.toHaveBeenCalled();
    expect(e.listenerCount('ping')).toBe(0);
  });

  it('once() fires once and can be unsubscribed before firing', () => {
    const e = new EventEmitter<Events>();
    const a = vi.fn();
    const b = vi.fn();
    e.once('ping', a);
    const unB = e.once('ping', b);
    unB();
    e.emit('ping');
    e.emit('ping');
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).not.toHaveBeenCalled();
  });

  it('snapshots listeners during emit (adds deferred, removals honoured)', () => {
    const e = new EventEmitter<Events>();
    const log: string[] = [];
    let unB: () => void = () => {};
    e.on('ping', () => {
      log.push('a');
      unB();
      e.on('ping', () => log.push('late'));
    });
    unB = e.on('ping', () => log.push('b'));
    e.emit('ping');
    expect(log).toEqual(['a']);
    e.emit('ping');
    expect(log).toEqual(['a', 'a', 'late']);
  });

  it("re-emits listener errors as 'error' when an error listener exists", () => {
    const e = new EventEmitter<Events>();
    const errors: unknown[] = [];
    const after = vi.fn();
    e.on('error', (err, ev) => errors.push([(err as Error).message, ev]));
    e.on('msg', () => {
      throw new Error('bad');
    });
    e.on('msg', after);
    expect(() => e.emit('msg', 'x', 1)).not.toThrow();
    expect(errors).toEqual([['bad', 'msg']]);
    expect(after).toHaveBeenCalledOnce();
  });

  it('rethrows listener errors when there is no error listener (other listeners still run)', () => {
    const e = new EventEmitter<NoErrorEvents>();
    const after = vi.fn();
    e.on('msg', () => {
      throw new Error('bad');
    });
    e.on('msg', after);
    expect(() => e.emit('msg', 'x')).toThrow('bad');
    expect(after).toHaveBeenCalledOnce();
  });

  it("rethrows errors thrown by 'error' listeners; emitting 'error' with no listener is a no-op", () => {
    const e = new EventEmitter<Events>();
    expect(e.emit('error', new Error('quiet'))).toBe(false);
    e.on('error', () => {
      throw new Error('handler failed');
    });
    e.on('ping', () => {
      throw new Error('bad');
    });
    expect(() => e.emit('ping')).toThrow('handler failed');
  });

  it('removeAllListeners() clears one event or all', () => {
    const e = new EventEmitter<Events>();
    e.on('ping', () => {});
    e.on('msg', () => {});
    e.removeAllListeners('ping');
    expect(e.listenerCount('ping')).toBe(0);
    expect(e.listenerCount('msg')).toBe(1);
    e.removeAllListeners();
    expect(e.listenerCount('msg')).toBe(0);
  });

  it('works as a base class', () => {
    class Thing extends EventEmitter<{ changed: (v: number) => void }> {
      set(v: number) {
        this.emit('changed', v);
      }
    }
    const t = new Thing();
    const seen: number[] = [];
    t.on('changed', (v) => seen.push(v));
    t.set(7);
    expect(seen).toEqual([7]);
  });
});
