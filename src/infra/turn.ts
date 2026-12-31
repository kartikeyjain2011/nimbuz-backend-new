import { createHmac } from 'node:crypto';

export type IceServer = { urls: string[]; username: string; credential: string };

/** Longer than the longest session: the browser shows the same name again every few minutes, as long as it plays. */
const VALID_S = 12 * 3600;

/**
 * The media relay in front of the PCs (STUNner). Its passwords are made from a shared secret and carry their own end
 * (TURN REST API), so nothing is stored. TURN_URLS: "turn:1.2.3.4:3478?transport=udp", several with commas. Null = not set
 * up, then the browser goes straight to the PC.
 */
export function relayFor(sessionId: string, env: NodeJS.ProcessEnv = process.env, now = Date.now()): { iceServers: IceServer[]; iceTransportPolicy: 'relay' } | null {
  const urls = (env.TURN_URLS ?? '').split(',').map((u) => u.trim()).filter(Boolean);
  const secret = env.TURN_SECRET;
  if (!urls.length || !secret) return null;
  const username = `${Math.floor(now / 1000) + VALID_S}:${sessionId}`;
  return { iceServers: [{ urls, username, credential: createHmac('sha1', secret).update(username).digest('base64') }], iceTransportPolicy: 'relay' };
}
