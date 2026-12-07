/** `ReplyEchoGuard` (fw-1.19: helpers-ReplyEchoGuard.h). */
import { describe, expect, it } from 'vitest';
import { REPLY_ECHO_SLOTS, ReplyEchoGuard, replyEchoHash } from '../../src/world/replyEchoGuard.js';

const enc = (s: string) => new TextEncoder().encode(s);

describe('ReplyEchoGuard', () => {
  it('FNV-1a 32-bit (:15-21): known vectors', () => {
    expect(replyEchoHash(new Uint8Array(0))).toBe(0x811c9dc5);
    expect(replyEchoHash(enc('a'))).toBe(0xe40c292c);
    expect(replyEchoHash(enc('foobar'))).toBe(0xbf9cf968);
  });

  it('remembers the last 16 replies, oldest overwritten first (:11, :24-35)', () => {
    expect(REPLY_ECHO_SLOTS).toBe(16);
    const g = new ReplyEchoGuard();
    expect(g.matches(enc('r0'))).toBe(false);
    for (let i = 0; i < 16; i++) g.note(enc(`r${i}`));
    expect(g.matches(enc('r0'))).toBe(true);
    g.note(enc('r16'));
    expect(g.matches(enc('r0'))).toBe(false);
    expect(g.matches(enc('r1'))).toBe(true);
    expect(g.matches(enc('r16'))).toBe(true);
    g.reset();
    expect(g.matches(enc('r16'))).toBe(false);
  });
});
