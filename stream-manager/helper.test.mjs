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

// What a player tried is shown to the team, and it leaves our house with the event log: a name, a kind of folder, who tried, how often.
test('about a refused program the PC only says its name and general terms, and the backend knows all of them', () => {
  const body = text.slice(text.indexOf('function Read-Refused('), text.indexOf('$StreamFile = '));
  const said = /\$list\.Add\(\[pscustomobject\]@\{([^}]*)\}/.exec(body)[1];
  assert.deepEqual([...said.matchAll(/(?:^|;)\s*(\w+) =/g)].map((m) => m[1]), ['program', 'place', 'times', 'by', 'signed']);
  const places = text.slice(text.indexOf('function Get-PlaceOf('), text.indexOf('# Adds what is new to the state'));
  const mine = [...new Set([...places.matchAll(/return [^\n]*/g)].flatMap((m) => [...m[0].matchAll(/'(\w+)'/g)].map((x) => x[1]))), 'app'];
  const rules = readFileSync(new URL('../src/infra/attempts.rules.ts', import.meta.url), 'utf8');
  const known = [.../export const PLACES = \[([^\]]*)\]/.exec(rules)[1].matchAll(/'(\w+)'/g)].map((m) => m[1]);
  assert.deepEqual(mine.sort(), known.sort());
});

test('a fault in what the PC says about attempts can never stop a look or the end of a session', () => {
  for (const line of text.split('\n').filter((l) => /\b(Read-Refused|Get-StreamChange|Get-ClockJump|Save-Stream)\b/.test(l) && !/^\s*(#|function )/.test(l))) assert.match(line, /\btry \{/, line.trim().slice(0, 120));
});
