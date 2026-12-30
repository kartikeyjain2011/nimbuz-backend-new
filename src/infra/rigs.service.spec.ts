import { describe, expect, it } from 'vitest';
import { fixedRigs } from './rigs.service';

const good = '{"name":"dev-vm","region":"mumbai","tier":"performance","publicIp":"10.0.0.1","streamUrl":"ws://10.0.0.1:8443/ws"}';
const small = good.replace('dev-vm', 'dev-small').replace('performance', 'standard');

describe('FIXED_RIG', () => {
  it('is one machine for local development', () => {
    expect(fixedRigs(good, false)).toMatchObject([{ name: 'dev-vm', region: 'mumbai', tier: 'performance' }]);
    expect(fixedRigs(undefined, false)).toEqual([]);
    expect(fixedRigs('  ', true)).toEqual([]);
  });

  it('can be a list of machines', () => {
    expect(fixedRigs(`[${good},${small}]`, false)).toMatchObject([
      { name: 'dev-vm', tier: 'performance' },
      { name: 'dev-small', tier: 'standard' },
    ]);
    expect(() => fixedRigs(`[${good},${good}]`, false)).toThrow(/twice/);
    expect(() => fixedRigs(`[${good},{"name":"dev-small"}]`, false)).toThrow(/streamUrl/);
  });

  it('is refused in production', () => {
    expect(() => fixedRigs(good, true)).toThrow(/production/);
  });

  it('says what is wrong instead of starting without a machine', () => {
    expect(() => fixedRigs('dev-vm', false)).toThrow(/JSON/);
    expect(() => fixedRigs('{"name":"dev-vm","region":"mumbai"}', false)).toThrow(/streamUrl/);
    expect(() => fixedRigs(good.replace('performance', 'huge'), false)).toThrow(/tier/);
  });
});
