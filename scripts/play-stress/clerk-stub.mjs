// Test processes only (node --import): answers Clerk's backend API locally, so a storm of made-up players never
// reaches Clerk, and nothing made up reaches Razorpay. Session tokens are still verified for real, against the key pair the storm signs them with.
import { readFileSync } from 'node:fs';

const jwks = JSON.parse(readFileSync(process.env.STRESS_JWKS, 'utf8'));
const real = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith('https://api.razorpay.com/')) return Response.json({ error: { code: 'BAD_REQUEST_ERROR', description: 'not known here' } }, { status: 404 });
  if (!url.startsWith('https://api.clerk.com/')) return real(input, init);
  return Response.json(url.includes('/jwks') ? jwks : { id: url.split('/').pop(), object: 'user', public_metadata: {}, email_addresses: [] });
};
