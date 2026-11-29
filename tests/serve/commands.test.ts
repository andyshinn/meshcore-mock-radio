/** `serve` stdin grammar (docs/M3-CONTRACTS.md §7.3): tokenizer and parser. */
import { describe, expect, it } from 'vitest';
import { parseServeCommand, SERVE_HELP, tokenize } from '../../src/serve/commands.js';

describe('tokenize', () => {
  it('splits on whitespace; quotes group; escapes; comments', () => {
    expect(tokenize('  dm   alice  hi ')).toEqual(['dm', 'alice', 'hi']);
    expect(tokenize('dm alice "hi there"')).toEqual(['dm', 'alice', 'hi there']);
    expect(tokenize(`post alice Public 'single quoted'`)).toEqual(['post', 'alice', 'Public', 'single quoted']);
    expect(tokenize('dm alice "say \\"hi\\" \\\\ ok"')).toEqual(['dm', 'alice', 'say "hi" \\ ok']);
    expect(tokenize('dm alice "#not a comment" # a comment')).toEqual(['dm', 'alice', '#not a comment']);
    expect(tokenize('a"b c"d')).toEqual(['ab cd']);
    expect(tokenize('""')).toEqual(['']);
    expect(tokenize('# only a comment')).toEqual([]);
    expect(() => tokenize('dm alice "oops')).toThrow(/unterminated double quote/);
  });
});

describe('parseServeCommand', () => {
  it('blank lines and comments → undefined', () => {
    expect(parseServeCommand('')).toBeUndefined();
    expect(parseServeCommand('   ')).toBeUndefined();
    expect(parseServeCommand('# hi')).toBeUndefined();
  });

  it('dm (default target, `to`, unquoted text joined)', () => {
    expect(parseServeCommand('dm alice "hi"')).toEqual({ cmd: 'dm', from: 'alice', text: 'hi' });
    expect(parseServeCommand('dm alice "hi there" to bob')).toEqual({
      cmd: 'dm',
      from: 'alice',
      text: 'hi there',
      to: 'bob',
    });
    expect(parseServeCommand('dm alice hi there')).toEqual({ cmd: 'dm', from: 'alice', text: 'hi there' });
    expect(parseServeCommand('dm alice "go" "to" bob')).toEqual({ cmd: 'dm', from: 'alice', text: 'go to bob' });
    expect(parseServeCommand('DM alice x')).toEqual({ cmd: 'dm', from: 'alice', text: 'x' });
    expect(parseServeCommand('dm alice')).toEqual({ error: 'usage: dm <from> "<text>" [to <node>]' });
    expect(parseServeCommand('dm alice ""')).toEqual({ error: 'dm: text must not be empty' });
  });

  it('post (both orders)', () => {
    expect(parseServeCommand('post alice Public "hello all"')).toEqual({
      cmd: 'post',
      from: 'alice',
      channel: 'Public',
      text: 'hello all',
    });
    expect(parseServeCommand('post Public "hello all" from alice')).toEqual({
      cmd: 'post',
      from: 'alice',
      channel: 'Public',
      text: 'hello all',
    });
    expect(parseServeCommand('post alice Public')).toMatchObject({ error: expect.stringMatching(/^usage: post/) });
  });

  it('advert, offline, online, reboot', () => {
    expect(parseServeCommand('advert hill')).toEqual({ cmd: 'advert', node: 'hill', flood: true });
    expect(parseServeCommand('advert hill zerohop')).toEqual({ cmd: 'advert', node: 'hill', flood: false });
    expect(parseServeCommand('advert hill flood')).toEqual({ cmd: 'advert', node: 'hill', flood: true });
    expect(parseServeCommand('advert hill sideways')).toEqual({
      error: "advert: unknown mode 'sideways' (expected zerohop or flood)",
    });
    expect(parseServeCommand('offline hill')).toEqual({ cmd: 'offline', node: 'hill' });
    expect(parseServeCommand('offline hill for 10s')).toEqual({ cmd: 'offline', node: 'hill', for: '10s' });
    expect(parseServeCommand('offline hill for soon')).toEqual({
      error: "offline: invalid duration 'soon' (e.g. 500ms, 5s, 2m)",
    });
    expect(parseServeCommand('offline hill 10s')).toEqual({ error: 'usage: offline <node> [for <duration>]' });
    expect(parseServeCommand('online hill')).toEqual({ cmd: 'online', node: 'hill' });
    expect(parseServeCommand('reboot hill')).toEqual({ cmd: 'reboot', node: 'hill' });
    expect(parseServeCommand('reboot')).toEqual({ error: 'usage: reboot <node>' });
  });

  it('link, unlink', () => {
    expect(parseServeCommand('link a b')).toEqual({ cmd: 'link', a: 'a', b: 'b' });
    expect(parseServeCommand('link a b snr 4.5 rssi -101')).toEqual({ cmd: 'link', a: 'a', b: 'b', snr: 4.5, rssi: -101 });
    expect(parseServeCommand('link a b rssi -90')).toEqual({ cmd: 'link', a: 'a', b: 'b', rssi: -90 });
    expect(parseServeCommand('link a b snr loud')).toEqual({ error: "link snr: expected a number, got 'loud'" });
    expect(parseServeCommand('link a b noise 3')).toEqual({ error: "link: unknown option 'noise' (expected snr or rssi)" });
    expect(parseServeCommand('link a b snr')).toEqual({ error: 'usage: link <a> <b> [snr <dB>] [rssi <dBm>]' });
    expect(parseServeCommand('unlink a b')).toEqual({ cmd: 'unlink', a: 'a', b: 'b' });
  });

  it('cli: bare none = no reply, quoted "none" = the text', () => {
    expect(parseServeCommand('cli hill "neighbors" "-none-"')).toEqual({
      cmd: 'cli',
      node: 'hill',
      key: 'neighbors',
      reply: '-none-',
    });
    expect(parseServeCommand('cli hill ver none')).toEqual({ cmd: 'cli', node: 'hill', key: 'ver', reply: null });
    expect(parseServeCommand('cli hill ver "none"')).toEqual({ cmd: 'cli', node: 'hill', key: 'ver', reply: 'none' });
    expect(parseServeCommand('cli hill ver')).toEqual({
      error: 'usage: cli <node> "<key>" "<reply>"|none [delay <duration>]',
    });
  });

  it('cli: delay <duration> = answer late', () => {
    expect(parseServeCommand('cli hill ver "v9" delay 45s')).toEqual({
      cmd: 'cli',
      node: 'hill',
      key: 'ver',
      reply: 'v9',
      delay: '45s',
    });
    expect(parseServeCommand('cli hill ver none DELAY 2m')).toMatchObject({ reply: null, delay: '2m' });
    expect(parseServeCommand('cli hill ver v9 after 45s')).toEqual({
      error: "cli: unknown option 'after' (expected delay)",
    });
    expect(parseServeCommand('cli hill ver v9 delay soon')).toEqual({
      error: "cli: invalid duration 'soon' (e.g. 500ms, 5s, 2m)",
    });
    expect(parseServeCommand('cli hill ver v9 delay -1s')).toEqual({ error: 'cli: duration must be >= 0' });
    expect(parseServeCommand('cli hill ver v9 delay')).toEqual({
      error: 'usage: cli <node> "<key>" "<reply>"|none [delay <duration>]',
    });
  });

  it('wait, nodes, frames, status, help, quit / exit', () => {
    expect(parseServeCommand('wait 5s')).toEqual({ cmd: 'wait', duration: '5s' });
    expect(parseServeCommand('wait 250')).toEqual({ cmd: 'wait', duration: '250' });
    expect(parseServeCommand('wait -1s')).toEqual({ error: 'wait: duration must be >= 0' });
    expect(parseServeCommand('nodes')).toEqual({ cmd: 'nodes' });
    expect(parseServeCommand('frames')).toEqual({ cmd: 'frames', count: 20 });
    expect(parseServeCommand('frames 5')).toEqual({ cmd: 'frames', count: 5 });
    expect(parseServeCommand('frames 0')).toEqual({ error: "frames: expected a positive integer, got '0'" });
    expect(parseServeCommand('status')).toEqual({ cmd: 'status' });
    expect(parseServeCommand('status now')).toEqual({ error: 'usage: status' });
    expect(parseServeCommand('help')).toEqual({ cmd: 'help' });
    expect(parseServeCommand('?')).toEqual({ cmd: 'help' });
    expect(parseServeCommand('quit')).toEqual({ cmd: 'quit' });
    expect(parseServeCommand('exit')).toEqual({ cmd: 'quit' });
  });

  it('unknown commands and lexer errors are one-line errors', () => {
    expect(parseServeCommand('frobnicate x')).toEqual({ error: "unknown command 'frobnicate' (type 'help' for the list)" });
    expect(parseServeCommand('dm alice "oops')).toEqual({ error: 'unterminated double quote' });
  });

  it('help text lists every command', () => {
    for (const c of ['dm', 'post', 'advert', 'offline', 'online', 'reboot', 'link', 'unlink', 'cli', 'wait', 'nodes']) {
      expect(SERVE_HELP).toMatch(new RegExp(`^  ${c} `, 'm'));
    }
    expect(SERVE_HELP).toContain('quit | exit');
  });
});
