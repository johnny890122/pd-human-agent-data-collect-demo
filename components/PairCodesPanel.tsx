import React, { useState } from 'react';
import { toast } from 'react-hot-toast';
import { PairCodes } from '../types';
import { addCodes, setReturnWindow } from '../utils/graphqlClient';
import { MIN_TOTAL_NTD, MAX_TOTAL_NTD } from '../utils/payment.js';
import { pairLabel } from '../utils/pairCodes.js';
import { csvTimestamp, downloadCsv } from '../utils/csv';

const STATUS_LABEL = { not_started: '—', in_progress: 'In progress', completed: 'Completed', voided: 'Voided' } as const;
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString('zh-TW', { hour12: false }) : '');

/** REQ-420.34: a pair's links, codes, progress and failed attempts — the same on both sessions' pages. */
const PairCodesPanel: React.FC<{ data: PairCodes; onChange: () => void }> = ({ data, onChange }) => {
  const { pair, groups, codes, stats, attempts } = data;
  const [addCount, setAddCount] = useState<number | null>(null); // null = the suggestion (REQ-420.29)
  const [days, setDays] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const label = (groupId: string) => {
    const g = groups.find((x) => x._id === groupId);
    return g ? pairLabel(g.focalNode, g.opponentNode) : groupId;
  };
  const count = addCount ?? Math.max(1, stats.suggested);
  const windowDays = days ?? pair.returnWindowDays;

  const run = async (action: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await action();
      toast.success(done);
      onChange();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed');
    } finally {
      setBusy(false);
    }
  };

  // REQ-420.6: one row per code, the status and completion time in each session
  const downloadCodes = () => {
    const headers = ['Code', ...groups.flatMap((g) => [`${label(g._id)} Status`, `${label(g._id)} Completed At`]), 'Paired', 'Lapsed', 'Voided'];
    const rows = codes.map((c) => [
      c.code,
      ...groups.flatMap((g) => {
        const v = c.visits.find((x) => x.groupId === g._id);
        return [v?.status ?? 'not_started', v?.completedAt ?? ''];
      }),
      String(c.paired), String(c.lapsed), String(c.voided),
    ]);
    downloadCsv(`${pair.name.replace(/[^a-z0-9一-龥_-]/gi, '_')}_codes_${csvTimestamp()}.csv`, headers, rows);
  };

  const stat = (name: string, value: React.ReactNode, hint?: string) => (
    <div className="bg-white px-3 py-2 rounded-lg border border-indigo-100" title={hint}>
      <div className="text-[10px] font-semibold text-indigo-700 uppercase tracking-wider">{name}</div>
      <div className="text-2xl font-black text-indigo-600">{value}</div>
    </div>
  );

  return (
    <section aria-label="Paired codes" className="mt-3 bg-white/70 px-4 py-3 rounded-xl border border-indigo-200 shadow-sm space-y-4">
      <div className="flex items-center justify-between">
        <span className="text-xs text-indigo-800 font-semibold tracking-wider">Paired Sessions · {pair.name}</span>
        <span className="text-xs text-indigo-600">{codes.length} codes · return window {pair.returnWindowDays} days</span>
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
        {stat('Paired', stats.paired, 'Both sessions completed')}
        {stat('Waiting', stats.waiting, 'One session completed, still inside the return window')}
        {stat('Lapsed', stats.lapsed, 'Past the return window without the other session')}
        {stat('Voided', stats.voided, 'A submission was marked invalid')}
        {stat('Unused', stats.unused, 'Never entered')}
        {stat('Suggested', stats.suggested, 'Codes to add so every scenario can reach its target')}
        {stat('Progress', `${Math.round(stats.progress)}%`, 'Paired codes per scenario against the target')}
      </div>
      <p className="text-xs text-indigo-700">
        Est. cost NT$ {(codes.length * 2 * MIN_TOTAL_NTD).toLocaleString()} – {(codes.length * 2 * MAX_TOTAL_NTD).toLocaleString()} ({codes.length} codes × 2 visits)
      </p>

      <div className="flex flex-wrap gap-3 items-end">
        <label className="text-xs text-gray-600">
          Codes to add
          <input type="number" min={1} max={5000} value={count} onChange={(e) => setAddCount(Number(e.target.value) || 1)} className="ml-2 w-24 px-2 py-1.5 border border-gray-200 rounded-lg text-sm" />
        </label>
        <button type="button" disabled={busy} onClick={() => run(() => addCodes(pair._id, count), `Added ${count} codes`).then(() => setAddCount(null))} className="px-3 py-1.5 bg-indigo-600 text-white rounded-lg text-xs font-semibold hover:bg-indigo-700 disabled:opacity-50">
          Add Codes
        </button>
        <button type="button" onClick={downloadCodes} disabled={codes.length === 0} className="px-3 py-1.5 bg-white border border-indigo-300 text-indigo-700 rounded-lg text-xs font-semibold hover:bg-indigo-50 disabled:opacity-50">
          Download Codes
        </button>
        <label className="text-xs text-gray-600 ml-auto">
          Return window (days)
          <input type="number" min={1} max={365} value={windowDays} onChange={(e) => setDays(Number(e.target.value) || 1)} className="ml-2 w-20 px-2 py-1.5 border border-gray-200 rounded-lg text-sm" />
        </label>
        <button type="button" disabled={busy || windowDays === pair.returnWindowDays} onClick={() => run(() => setReturnWindow(pair._id, windowDays), 'Return window saved').then(() => setDays(null))} className="px-3 py-1.5 bg-indigo-600 text-white rounded-lg text-xs font-semibold hover:bg-indigo-700 disabled:opacity-50">
          Save
        </button>
      </div>

      <details>
        <summary className="cursor-pointer text-xs font-semibold text-indigo-800">Codes ({codes.length})</summary>
        <div className="max-h-80 overflow-auto mt-2">
          <table className="w-full text-left text-xs">
            <thead className="sticky top-0 bg-indigo-50">
              <tr>
                <th className="px-2 py-1.5">Code</th>
                {groups.map((g) => <th key={g._id} className="px-2 py-1.5">{label(g._id)}</th>)}
                <th className="px-2 py-1.5">State</th>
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
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>

      {/* REQ-420.19 */}
      <details>
        <summary className="cursor-pointer text-xs font-semibold text-indigo-800">Failed attempts ({attempts.length})</summary>
        <div className="max-h-60 overflow-auto mt-2">
          <table className="w-full text-left text-xs">
            <thead className="sticky top-0 bg-indigo-50">
              <tr><th className="px-2 py-1.5">Time</th><th className="px-2 py-1.5">Code entered</th><th className="px-2 py-1.5">Device</th><th className="px-2 py-1.5">Session</th><th className="px-2 py-1.5">Reason</th></tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {attempts.map((a, i) => (
                <tr key={i}>
                  <td className="px-2 py-1 whitespace-nowrap">{fmt(a.at)}</td>
                  <td className="px-2 py-1 font-mono">{a.codeEntered}</td>
                  <td className="px-2 py-1 font-mono truncate max-w-[120px]" title={a.participantId ?? ''}>{a.participantId}</td>
                  <td className="px-2 py-1">{label(a.groupId)}</td>
                  <td className="px-2 py-1">{a.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  );
};

export default PairCodesPanel;
