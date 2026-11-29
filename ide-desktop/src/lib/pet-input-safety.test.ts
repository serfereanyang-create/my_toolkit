import { expect, it } from 'vitest';
import { petPositionOutsideInput } from './pet';

it('keeps the default pet clear of the composer and send controls', () => {
  const position = petPositionOutsideInput({ right: 24, bottom: 24 }, 1440, 900, 108, 140, { left: 400, right: 1400, top: 740, bottom: 880 });
  expect(900 - position.bottom).toBeLessThan(740);
  expect(position.right).toBe(24);
});
it('keeps a pet beside an open result area in its chosen corner', () => {
  expect(petPositionOutsideInput({ right: 24, bottom: 24 }, 1440, 900, 108, 140, { left: 300, right: 1000, top: 740, bottom: 880 })).toEqual({ right: 24, bottom: 24 });
});
it('does not move the pet when there is no composer', () => {
  expect(petPositionOutsideInput({ right: 25, bottom: 36 }, 1440, 900, 108, 140)).toEqual({ right: 25, bottom: 36 });
});
it('keeps a freely dragged pet at the upper left', () => {
  expect(petPositionOutsideInput({ right: 1200, bottom: 600 }, 1440, 900, 108, 140, { left: 300, right: 1400, top: 740, bottom: 880 })).toEqual({ right: 1200, bottom: 600 });
});
it('moves a pet out of the conversation when a stored position overlaps it', () => {
  const position = petPositionOutsideInput({ right: 680, bottom: 420 }, 1440, 900, 108, 140, [
    { left: 360, right: 1080, top: 120, bottom: 620 },
    { left: 1180, right: 1440, top: 0, bottom: 900 },
  ]);
  const petTop = 900 - position.bottom - 140;
  const petLeft = 1440 - position.right - 108;
  expect(position).not.toEqual({ right: 680, bottom: 420 });
  expect(petTop >= 628 || petLeft + 108 <= 352 || petLeft >= 1088).toBe(true);
  expect(petLeft + 108 <= 1172 || petLeft >= 1188).toBe(true);
});

it('moves a pet away from a task board that appears after the chat loads', () => {
  const position = petPositionOutsideInput({ right: 24, bottom: 24 }, 1440, 900, 108, 140, {
    left: 360, right: 1080, top: 300, bottom: 680,
  });
  const petTop = 900 - position.bottom - 140;
  const petLeft = 1440 - position.right - 108;
  expect(petTop >= 688 || petLeft + 108 <= 352 || petLeft >= 1088).toBe(true);
});
