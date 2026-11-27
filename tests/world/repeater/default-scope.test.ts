/**
 * The repeater's cached `default_scope` (fw: simple_repeater-MyMesh.h:97) and option-password truncation.
 *
 * Firmware sets `default_scope` only at boot (`begin`, fw: simple_repeater-MyMesh.cpp:942, :954-972) and in
 * `onDefaultRegionChanged` (fw: :1158-1164), which only `region default` calls (fw: helpers-CommonCLI.cpp:957-976).
 * `region remove` (fw: helpers-CommonCLI.cpp:994-1004) and a `region load` commit (fw: simple_repeater-MyMesh.cpp:1201
 * `region_map = temp_map`) leave it alone, so flood adverts (fw: :1037) and flood replies (fw: :419-427) keep the old
 * key until a reboot.
 */
import { describe, expect, it } from 'vitest';
import { calcTransportCode, hashtagKey } from '../../../src/crypto/hash.js';
import type { Packet } from '../../../src/packet/packet.js';
import type { OnAirEntry } from '../../../src/world/types.js';
import { setupRepeater, TestClient } from './helpers.js';

/** TRANSPORT_FLOOD codes {code(key of `region`), 0} (fw: simple_repeater-MyMesh.cpp:1004-1006). */
function scopedWith(e: OnAirEntry | undefined, region: string): void {
  expect(e?.routeType).toBe('TRANSPORT_FLOOD');
  const p = e?.packet as Packet;
  expect(p.transportCodes).toEqual([calcTransportCode(hashtagKey(`#${region}`), p.payloadType, p.payload), 0]);
}

describe('repeater default_scope cache', () => {
  it('defaultRegion option: flood adverts scoped at boot (fw: :954-958, :1037); zero-hop adverts are not', () => {
    const h = setupRepeater({ regions: ['sea'], defaultRegion: 'sea' });
    scopedWith(h.rpt.advert(), 'sea');
    expect(h.rpt.advert({ flood: false })?.routeType).toBe('DIRECT'); // fw: :1039 sendZeroHop
    expect(h.rpt.state.defaultScopeKey).toEqual(hashtagKey('#sea'));
  });

  it('region remove of the default region keeps the old scope until reboot (fw: helpers-CommonCLI.cpp:994-1004)', async () => {
    const h = setupRepeater({ regions: ['sea'], defaultRegion: 'sea' });
    expect(h.rpt.cli('region remove sea')).toBe('OK');
    expect(h.rpt.cli('region default')).toBe(' default scope is <null>'); // the map's default is gone (fw: :979)
    scopedWith(h.rpt.advert(), 'sea'); // ...but default_scope still holds its key

    // a direct login reply goes REPLY_SCOPE_DEFAULT with the stale key (fw: :419-427)
    const c = new TestClient(h);
    c.login('password');
    await h.advance(300);
    scopedWith(h.sent.at(-1), 'sea');

    h.rpt.reboot({ delay: 0 });
    await h.advance(0);
    expect(h.rpt.state.defaultScopeKey).toBeUndefined(); // begin re-derives: no default region (fw: :954-972)
    expect(h.rpt.advert()?.routeType).toBe('FLOOD');
  });

  it('a region load commit keeps the old scope until reboot (fw: simple_repeater-MyMesh.cpp:1199-1204)', async () => {
    const h = setupRepeater({ regions: ['sea'], defaultRegion: 'sea' });
    h.rpt.cli('region load');
    h.rpt.cli(' sea F');
    expect(h.rpt.cli('')).toBe('OK - loaded 1 regions');
    expect(h.rpt.cli('region default')).toBe(' default scope is <null>'); // temp_map's default_id was never set
    scopedWith(h.rpt.advert(), 'sea');
    h.rpt.reboot({ delay: 0 });
    await h.advance(0);
    expect(h.rpt.advert()?.routeType).toBe('FLOOD');
  });

  it('region default <name> / <null> update the scope at once (onDefaultRegionChanged, fw: :1158-1164)', () => {
    const h = setupRepeater();
    expect(h.rpt.advert()?.routeType).toBe('FLOOD'); // fw: :942 zeroed, no default region
    expect(h.rpt.cli('region default metro')).toBe(' default scope is now metro'); // fw: helpers-CommonCLI.cpp:970-973
    scopedWith(h.rpt.advert(), 'metro');
    expect(h.rpt.cli('region default <null>')).toBe(' default scope is now <null>'); // fw: helpers-CommonCLI.cpp:959-962
    expect(h.rpt.advert()?.routeType).toBe('FLOOD');
  });

  it('reboot re-derives the scope from the default region (fw: :954-958)', async () => {
    const h = setupRepeater({ regions: ['sea'], defaultRegion: 'sea' });
    h.rpt.reboot({ delay: 0 });
    await h.advance(0);
    scopedWith(h.rpt.advert(), 'sea');
  });
});

describe('repeater option passwords (fw: simple_repeater-MyMesh.cpp:898, helpers-CommonCLI.h:31,39)', () => {
  it('password / guestPassword keep at most 15 bytes, like char password[16]', async () => {
    const h = setupRepeater({ password: 'abcdefghijklmnopqrstu', guestPassword: '0123456789abcdefXYZ' });
    expect(h.rpt.state.prefs.password).toBe('abcdefghijklmno');
    expect(h.rpt.state.prefs.guestPassword).toBe('0123456789abcde');
    const c = new TestClient(h);
    // a raw 21-byte password (companions cap at 15, so build it by hand): strcmp against the truncated copy fails →
    // no reply (fw: :101-111)
    c.anonRaw([...new TextEncoder().encode('abcdefghijklmnopqrstu')]);
    await h.advance(300);
    expect(h.sent).toHaveLength(0);
    c.login('abcdefghijklmno');
    await h.advance(300);
    expect(h.sent).toHaveLength(1);
  });
});
