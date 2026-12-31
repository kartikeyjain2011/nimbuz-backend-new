import { describe, expect, it } from 'vitest';
import { isAdmin } from './admin.guard';

describe('admins', () => {
  it('are exactly the ids in ADMIN_USER_IDS', () => {
    const env = { ADMIN_USER_IDS: 'user_a, user_b' };
    expect(isAdmin('user_a', env)).toBe(true);
    expect(isAdmin('user_b', env)).toBe(true);
    expect(isAdmin('user_', env)).toBe(false);
    expect(isAdmin('user_c', env)).toBe(false);
  });

  it('are nobody when the setting is empty', () => {
    expect(isAdmin('user_a', {})).toBe(false);
    expect(isAdmin('', { ADMIN_USER_IDS: '' })).toBe(false);
  });
});
