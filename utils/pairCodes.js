// Registration codes of paired sessions (REQ-420). Shared by the backend and the participant / admin pages.

/** REQ-420.5: A–Z and 2–9 without 0 O 1 I L — 31 symbols, 8 per code. */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 8;

/** REQ-420.7: case, spaces and hyphens do not matter. */
export const normalizeCode = (input) => String(input ?? '').toUpperCase().replace(/[\s-]/g, '');

/** Shown as XXXX-XXXX. */
export const formatCode = (code) => {
  const c = normalizeCode(code);
  return c.length === CODE_LENGTH ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
};

/** REQ-420.11: what the welcome page says for each code status. */
export const CODE_MESSAGES = {
  INVALID: '代碼不正確，請確認代碼與連結',
  FIRST: '這是您第一次參與（第一部分）',
  SECOND: '歡迎回來，這是您的第二部分',
  RESUME: '您上次尚未完成，將從中斷處繼續',
  DONE: '您已完成這個部分',
  OTHER_IN_PROGRESS: '請先用原連結完成另一部分',
  VOIDED: '此代碼無法再參與，請聯絡研究人員',
  DEVICE_USED: '此裝置已使用其他代碼參與，請聯絡研究人員',
};
export const CODE_CONTACT = '若與您的情況不符，請聯絡研究人員';
/** Statuses that may continue into the study. */
export const CODE_OK = ['FIRST', 'SECOND', 'RESUME'];

/** 國國 / 國民 / 民民 / 民國: participant's party, then the partner's. */
export const PARTY_LETTER = { KMT: '國', DPP: '民' };
export const pairLabel = (focalNode, opponentNode) =>
  `${PARTY_LETTER[focalNode?.startsWith('KMT') ? 'KMT' : 'DPP']}${PARTY_LETTER[opponentNode?.startsWith('KMT') ? 'KMT' : 'DPP']}`;

/** The two sessions of a party's pair: [same-party partner, cross-party partner]. */
export const PAIR_NODES = {
  KMT: { focalNode: 'KMT1', opponents: ['KMT2', 'DPP4'] },
  DPP: { focalNode: 'DPP3', opponents: ['DPP4', 'KMT2'] },
};
