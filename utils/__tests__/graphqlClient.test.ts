import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { deleteSessionGroup } from '../graphqlClient';

// BUG-022 (REQ-101.1): an expired admin token must lead back to the login page
describe('admin request with a stored token', () => {
  let store: Map<string, string>;
  const assign = vi.fn();
  const reply = (body: unknown) => vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => body }));

  beforeEach(() => {
    store = new Map([['token', 'expired-token']]);
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      removeItem: (k: string) => store.delete(k),
    });
    vi.stubGlobal('window', { location: { assign } });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    assign.mockClear();
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('Unauthorized: removes the token and opens /login', async () => {
    // the reply production sends
    reply({ errors: [{ message: 'Unauthorized', path: ['deleteSessionGroup'] }], data: null });
    expect(await deleteSessionGroup('g1')).toBe(false);
    expect(store.has('token')).toBe(false);
    expect(assign).toHaveBeenCalledWith('/login');
  });

  it('another error keeps the login', async () => {
    reply({ errors: [{ message: 'Database unavailable' }], data: null });
    expect(await deleteSessionGroup('g1')).toBe(false);
    expect(store.has('token')).toBe(true);
    expect(assign).not.toHaveBeenCalled();
  });
});
