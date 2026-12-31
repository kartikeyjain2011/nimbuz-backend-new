import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const text = readFileSync(new URL('../deploy/agent/nimbuz-library.ps1', import.meta.url), 'utf8');

// Strict mode stops the whole report at a value that was never set. That once froze every Steam session after its agreement:
// the game ran, and the backend never heard of it.
test('what the PC reports about a game never reads a value that may be missing', () => {
  assert.match(text, /^Set-StrictMode -Version 2/m);
  const from = text.indexOf('$facts = [ordered]@{ id = [string]$s.id'), body = text.slice(from, text.indexOf('return $facts\n}', from) + 1 || undefined);
  const there = new Set([...body.slice(0, body.indexOf('}')).matchAll(/[{;]\s*(\w+) =/g)].map((m) => m[1]));
  for (const line of body.split(/\r?\n/).slice(1)) {
    const code = line.replace(/(^|\s)#.*$/, '');
    const set = [...code.matchAll(/\$facts\.(\w+) = /g)].map((m) => m[1]);
    for (const [, name] of code.matchAll(/\$facts\.(\w+)(?! = )\b/g)) if (name !== 'Contains') assert.ok(there.has(name) || set.includes(name), `$facts.${name} is read before it is certain to be there: ${code.trim().slice(0, 140)}`);
    // set for certain: at the start of a line of the function itself, or of the block that goes on reading it
    if (/^\s{2,4}\$facts\.\w+ = /.test(code)) there.add(set[0]);
  }
});
