import { describe, expect, it } from 'vitest';
import { loadOf } from './pc-load.service';

describe('what the GPU servers say', () => {
  it('puts the answers of all servers together, with the temperature of the card a PC is on', () => {
    const all = loadOf([
      { cards: [{ card: '0', temperature: 41 }, { card: '1', temperature: 55 }], pcs: [{ vm: 'pc-standard-1', card: '1', use: 62, encoder: 9, memoryMiB: 5120 }] },
      { cards: [{ card: '0', temperature: 0 }], pcs: [{ vm: 'pc-performance-2', card: '0', use: 0, encoder: 0, memoryMiB: 900 }] },
    ]);
    expect(all.get('pc-standard-1')).toEqual({ gpu: 62, encoder: 9, gpuMem: 5120, gpuTemp: 55 });
    // no sensor is not 0 °C
    expect(all.get('pc-performance-2')).toEqual({ gpu: 0, encoder: 0, gpuMem: 900, gpuTemp: null });
  });

  it('leaves out what cannot be right', () => {
    expect(loadOf([{ pcs: [{ vm: 'pc-1', use: 140, encoder: -1, memoryMiB: Number.NaN }, { use: 5 }] }])).toEqual(new Map([['pc-1', { gpu: null, encoder: null, gpuMem: null, gpuTemp: null }]]));
    expect(loadOf([{}])).toEqual(new Map());
  });
});
