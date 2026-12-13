import React, { useState } from 'react';
import { toast } from 'react-hot-toast';
import { PairCodes } from '../types';
import { addCodes, updateCode } from '../utils/graphqlClient';
import { MIN_TOTAL_NTD, MAX_TOTAL_NTD } from '../utils/payment.js';
import { RETURN_WINDOW_DAYS, pairLabel } from '../utils/pairCodes.js';
import { csvTimestamp, downloadCsv } from '../utils/csv';

const STATUS_LABEL = { not_started: '—', in_progress: 'In progress', completed: 'Completed', voided: 'Voided' } as const;
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString('zh-TW', { hour12: false }) : '');

/** REQ-420.34: a pair's links, codes and progress — the same on both sessions' pages. */
const PairCodesPanel: React.FC<{ data: PairCodes; onChange: () => void }> = ({ data, onChange }) => {
  const { pair, groups, codes, stats } = data;
  const [addCount, setAddCount] = useState<number | null>(null); // null = the suggestion (REQ-420.29)
  const [busy, setBusy] = useState(false);
  const label = (groupId: string) => {
    const g = groups.find((x) => x._id === groupId);
    return g ? pairLabel(g.focalNode, g.opponentNode) : groupId;
  };
  const count = addCount ?? Math.max(1, stats.suggested);

  const run = async (action: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await action();
      toast.success(done);
      onChange();
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed');
      return false;
    } finally {
      setBusy(false);
    }
  };

  // REQ-420.41: saved when the field loses focus (or on Enter), if it changed; a refused value goes back
  const noteField = (code: string, field: 'email' | 'notes', saved: string, extra: React.InputHTMLAttributes<HTMLInputElement>) => (
    <input
      key={`${field}:${saved}`}
      aria-label={`${field === 'email' ? 'Email' : 'Notes'} ${code}`}
      defaultValue={saved}
      onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
      onBlur={(e) => {
        const input = e.currentTarget;
        if (input.value === saved) return;
        run(() => updateCode(code, { [field]: input.value }), `${code} saved`).then((ok) => { if (!ok) input.value = saved; });
      }}
      className="w-full min-w-[8rem] px-2 py-1 border border-gray-200 rounded text-xs bg-white focus:outline-none focus:ring-1 focus:ring-indigo-400"
      {...extra}
    />
  );

  // REQ-420.6: one row per code, the status and completion time in each session
  const downloadCodes = () => {
    const headers = ['Code', ...groups.flatMap((g) => [`${label(g._id)} Status`, `${label(g._id)} Completed At`]), 'Paired', 'Lapsed', 'Voided', 'Email', 'Notes'];
    const rows = codes.map((c) => [
      c.code,
      ...groups.flatMap((g) => {
        const v = c.visits.find((x) => x.groupId === g._id);
        return [v?.status ?? 'not_started', v?.completedAt ?? ''];
      }),
      String(c.paired), String(c.lapsed), String(c.voided), c.email, c.notes,
    ]);
    downloadCsv(`${pair.name.replace(/[^a-z0-9一-龥_-]/gi, '_')}_codes_${csvTimestamp()}.csv`, headers, rows);
  };

  // REQ-420.34: each figure explains itself on hover and on keyboard focus
  const stat = (name: string, value: React.ReactNode, hint: string, alignRight = false) => (
    <div role="group" aria-label={name} aria-describedby={`pair-stat-${name}`} tabIndex={0} className="group relative bg-white px-3 py-2 rounded-lg border border-indigo-100 cursor-help focus:outline-none focus:ring-2 focus:ring-indigo-400">
      <div className="text-[10px] font-semibold text-indigo-700 uppercase tracking-wider">{name} <span aria-hidden="true" className="text-indigo-400">ⓘ</span></div>
      <div className="text-2xl font-black text-indigo-600">{value}</div>
      <div role="tooltip" id={`pair-stat-${name}`} className={`hidden group-hover:block group-focus:block absolute z-20 top-full mt-1 w-60 ${alignRight ? 'right-0' : 'left-0'} rounded-lg bg-gray-900 px-3 py-2 text-xs leading-snug text-white shadow-lg`}>
        {hint}
      </div>
    </div>
  );
  const both = groups.map((g) => label(g._id)).join(' and ');

  return (
    <section aria-label="Paired codes" className="mt-3 bg-white/70 px-4 py-3 rounded-xl border border-indigo-200 shadow-sm space-y-4">
      <div className="flex items-center justify-between">
        <span className="text-xs text-indigo-800 font-semibold tracking-wider">Paired Sessions · {pair.name}</span>
        <span className="text-xs text-indigo-600">{codes.length} codes · return window {RETURN_WINDOW_DAYS} days</span>
      </div>

      <div className="space-y-2">
        {groups.map((g) => {
          const url = `${window.location.origin}/survey/welcome?groupId=${g._id}&mode=mixed`;
          return (
            <div key={g._id} className="flex gap-2 items-center">
              <span className="w-10 text-xs font-bold text-indigo-800">{label(g._id)}</span>
              <input aria-label={`${label(g._id)} link`} readOnly value={url} className="flex-1 px-3 py-1.5 bg-white border border-indigo-200 rounded-lg text-xs font-mono" />
              <button
                type="button"
                onClick={() => { navigator.clipboard.writeText(url); toast.success('URL copied!'); }}
                className="px-3 py-1.5 bg-indigo-600 text-white rounded-lg text-xs font-semibold hover:bg-indigo-700"
              >
                Copy
              </button>
            </div>
          );
        })}
      </div>

      <div className="grid grid-cols-3 sm:grid-cols-7 gap-2">
        {stat('Paired', stats.paired, `Codes that completed both sessions (${both}). A code that completed one session counts in that session only.`)}
        {stat('Waiting', stats.waiting, `Codes that started a session and are still inside the ${RETURN_WINDOW_DAYS}-day return window, not yet paired.`)}
        {stat('Lapsed', stats.lapsed, `Codes past the ${RETURN_WINDOW_DAYS}-day return window without completing both sessions, counted from the first completion (or the first start if unfinished). A session they completed still counts; their scenarios in the other go to new codes. The holder may still come back.`)}
        {stat('Voided', stats.voided, 'Codes with a submission marked invalid. They cannot take either session again.')}
        {stat('Unused', stats.unused, 'Codes never entered in either session.')}
        {stat('Suggested', stats.suggested, 'Codes to add so every scenario can reach its target in both sessions, after counting the unused codes. 0 = enough codes.', true)}
        {stat(
          'Progress',
          groups.map((g, i) => <span key={g._id} className="block text-sm leading-5">{label(g._id)} {Math.floor(stats.progress[i] ?? 0)}%</span>),
          'Per session: completed answers per scenario, up to the target, ÷ (scenarios × target per scenario). A session is marked completed at 100%.',
          true,
        )}
      </div>
      <div className="flex flex-wrap gap-3 items-center justify-between">
        <p className="text-xs text-indigo-700">
          Est. cost NT$ {(codes.length * 2 * MIN_TOTAL_NTD).toLocaleString()} – {(codes.length * 2 * MAX_TOTAL_NTD).toLocaleString()} ({codes.length} codes × 2 visits)
        </p>
        <button type="button" onClick={downloadCodes} disabled={codes.length === 0} className="px-3 py-1.5 bg-white border border-indigo-300 text-indigo-700 rounded-lg text-xs font-semibold hover:bg-indigo-50 disabled:opacity-50">
          Download Codes
        </button>
      </div>

      <details>
        <summary className="cursor-pointer text-xs font-semibold text-indigo-800">Codes ({codes.length})</summary>
        <div className="flex flex-wrap gap-3 items-end mt-2">
          <label className="text-xs text-gray-600">
            Codes to add
            <input type="number" min={1} max={5000} value={count} onChange={(e) => setAddCount(Number(e.target.value) || 1)} className="ml-2 w-24 px-2 py-1.5 border border-gray-200 rounded-lg text-sm" />
          </label>
          <button type="button" disabled={busy} onClick={() => run(() => addCodes(pair._id, count), `Added ${count} codes`).then(() => setAddCount(null))} className="px-3 py-1.5 bg-indigo-600 text-white rounded-lg text-xs font-semibold hover:bg-indigo-700 disabled:opacity-50">
            Add Codes
          </button>
        </div>
        <div className="max-h-80 overflow-auto mt-2">
          <table className="w-full text-left text-xs">
            <thead className="sticky top-0 bg-indigo-50">
              <tr>
                <th className="px-2 py-1.5">Code</th>
                {groups.map((g) => <th key={g._id} className="px-2 py-1.5">{label(g._id)}</th>)}
                <th className="px-2 py-1.5">State</th>
                <th className="px-2 py-1.5">Email</th>
                <th className="px-2 py-1.5">Notes</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {codes.map((c) => (
                <tr key={c.code}>
                  <td className="px-2 py-1 font-mono">{c.code}</td>
                  {groups.map((g) => {
                    const v = c.visits.find((x) => x.groupId === g._id);
                    return (
                      <td key={g._id} className="px-2 py-1">
                        {STATUS_LABEL[v?.status ?? 'not_started']}
                        {v?.visit ? ` (visit ${v.visit})` : ''}
                        {v?.completedAt && <div className="text-[10px] text-gray-400">{fmt(v.completedAt)}</div>}
                      </td>
                    );
                  })}
                  <td className="px-2 py-1">{c.voided ? 'Voided' : c.paired ? 'Paired' : c.lapsed ? 'Lapsed' : ''}</td>
                  <td className="px-2 py-1">{noteField(c.code, 'email', c.email, { type: 'email', maxLength: 254, placeholder: 'email' })}</td>
                  <td className="px-2 py-1">{noteField(c.code, 'notes', c.notes, { maxLength: 1000, placeholder: 'notes' })}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>

    </section>
  );
};

type Attempts = PairCodes['attempts'];

/** REQ-420.42: red when a device tried another code, a voided code was tried, or 3+ wrong codes. */
export const attemptFlag = (attempts: Attempts): 'high' | 'some' | 'none' =>
  attempts.some((a) => a.reason === 'DEVICE_USED' || a.reason === 'VOIDED') || attempts.filter((a) => a.reason === 'INVALID').length >= 3
    ? 'high'
    : attempts.length ? 'some' : 'none';

/** REQ-420.42: e.g.「INVALID×2; DEVICE_USED×1」, reasons in order of first appearance. */
export const reasonSummary = (attempts: Attempts) => {
  const n = new Map<string, number>();
  for (const a of attempts) n.set(a.reason, (n.get(a.reason) ?? 0) + 1);
  return [...n].map(([reason, count]) => `${reason}×${count}`).join('; ');
};

/** REQ-420.19, .40, .42: refused code entries, newest first — the submission table's tab, or one submission's list. */
export const FailedAttempts: React.FC<{ attempts: Attempts; sessionLabel?: (groupId: string) => string }> = ({ attempts, sessionLabel }) => (attempts.length === 0 ? (
  <p className="px-6 py-12 text-center text-gray-500 text-sm">No failed attempts</p>
) : (
  <div className="px-6 py-4 overflow-x-auto">
    <table className="w-full text-left text-sm">
      <thead>
        <tr className="border-b border-gray-200">
          {['Time', ...(sessionLabel ? ['Session'] : []), 'Code entered', 'Device', 'Reason'].map((h) => <th key={h} className="pb-3 font-bold text-gray-600">{h}</th>)}
        </tr>
      </thead>
      <tbody className="divide-y divide-gray-100">
        {attempts.map((a, i) => (
          <tr key={i}>
            <td className="py-3 whitespace-nowrap text-gray-700">{fmt(a.at)}</td>
            {sessionLabel && <td className="py-3">{sessionLabel(a.groupId)}</td>}
            <td className="py-3 font-mono">{a.codeEntered}</td>
            <td className="py-3 font-mono text-xs text-gray-500 truncate max-w-[180px]" title={a.participantId ?? ''}>{a.participantId}</td>
            <td className="py-3">{a.reason}</td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
));

export default PairCodesPanel;
