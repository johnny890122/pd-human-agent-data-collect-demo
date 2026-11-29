// REQ-311 / BUG-019: the participant ID stays the same for a returning browser
import { describe, it, expect, vi, beforeEach } from 'vitest';

const get = vi.fn();
vi.mock('@fingerprintjs/fingerprintjs', () => ({ default: { load: async () => ({ get }) } }));
import { getParticipantId } from '../participantId';

const device = (visitorId: string, score: number) => get.mockResolvedValue({ visitorId, confidence: { score } });
const VISITOR = 'abcdef0123456789';

// Node's own experimental localStorage hides jsdom's, so provide one
const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => store.set(k, v),
  clear: () => store.clear(),
});

describe('getParticipantId', () => {
  beforeEach(() => localStorage.clear());

  it('uses the bare fingerprint when it is unique enough', async () => {
    device(VISITOR, 0.5);
    expect(await getParticipantId()).toBe(`fp-${VISITOR}`);
  });

  it('keeps a low-confidence ID across calls, but differs between browsers of the same model', async () => {
    device(VISITOR, 0.4); // Android
    const first = await getParticipantId();
    expect(first).toMatch(/^fp-abcdef01-\w{8}$/);
    expect(await getParticipantId()).toBe(first);
    localStorage.clear(); // another phone
    expect(await getParticipantId()).not.toBe(first);
  });

  it('keeps the stored ID when the fingerprint fails, and replaces it when the fingerprint changes', async () => {
    device(VISITOR, 0.4);
    const first = await getParticipantId();
    get.mockRejectedValue(new Error('blocked'));
    expect(await getParticipantId()).toBe(first);
    device('ffffffffffffffff', 0.6);
    expect(await getParticipantId()).toBe('fp-ffffffffffffffff');
  });
});
