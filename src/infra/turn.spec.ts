import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { relayFor } from './turn';

describe('the media relay', () => {
  it('gives each session a password of its own that runs out', () => {
    const r = relayFor('s1', { TURN_URLS: 'turn:1.2.3.4:3478?transport=udp', TURN_SECRET: 'k' }, 1_000_000)!;
    expect(r.iceTransportPolicy).toBe('relay');
    expect(r.iceServers[0]).toMatchObject({ urls: ['turn:1.2.3.4:3478?transport=udp'], username: `${1000 + 12 * 3600}:s1` });
    expect(r.iceServers[0].credential).toBe(createHmac('sha1', 'k').update(r.iceServers[0].username).digest('base64'));
  });

  it('is left out where it is not set up', () => {
    for (const env of [{}, { TURN_URLS: 'turn:x' }, { TURN_SECRET: 'k' }]) expect(relayFor('s', env)).toBeNull();
  });
});
