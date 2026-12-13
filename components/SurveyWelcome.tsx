import React, { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { saveConsent, savePairCode } from '../utils/consent';
import { checkCode, fetchSession, startMixedSession, startSurvey } from '../utils/graphqlClient';
import { getParticipantId } from '../utils/participantId';
import { saveSession } from '../utils/surveySession';
import { CODE_CONTACT, CODE_MESSAGES, CODE_OK, normalizeCode } from '../utils/pairCodes.js';
import TurnstileWidget from './TurnstileWidget';

interface SurveyWelcomeProps {
  /** REQ-420.9: the link belongs to a pair — the participant enters their registration code here */
  paired?: boolean;
  isTurnstileVerified?: boolean;
  onTurnstileVerified?: () => void;
}

const SurveyWelcome: React.FC<SurveyWelcomeProps> = ({ paired = false, isTurnstileVerified = false, onTurnstileVerified }) => {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const sessionId = searchParams.get('sessionId');
  const groupId = searchParams.get('groupId');
  const mode = searchParams.get('mode');
  const [isChrome, setIsChrome] = useState<boolean>(true);
  const [hasConsented, setHasConsented] = useState(false); // REQ-417
  // REQ-420.9–11: code, its checked status, and the Turnstile check that must come first (REQ-420.10)
  const [code, setCode] = useState('');
  const [codeStatus, setCodeStatus] = useState<string | null>(null);
  const [needsTurnstile, setNeedsTurnstile] = useState(!isTurnstileVerified);
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [turnstileKey, setTurnstileKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [codeError, setCodeError] = useState<string | null>(null);
  const codeOk = codeStatus !== null && CODE_OK.includes(codeStatus);
  const canStart = isChrome && hasConsented && (!paired || codeOk) && !busy;

  useEffect(() => {
    const ua = navigator.userAgent;
    // CriOS is Chrome on iOS (iPhone/iPad); Chrome/ covers Android/Desktop Chrome
    setIsChrome((/Chrome\//.test(ua) || /CriOS\//.test(ua)) && !/Edg\//.test(ua) && !/OPR\//.test(ua));
  }, []);

  // App learns the bot-check cookie is still valid after this page mounted
  useEffect(() => {
    if (isTurnstileVerified) setNeedsTurnstile(false);
  }, [isTurnstileVerified]);
  const canCheck = Boolean(normalizeCode(code)) && !busy && (!needsTurnstile || Boolean(turnstileToken));

  const resetTurnstile = () => {
    setNeedsTurnstile(true);
    setTurnstileToken(null);
    setTurnstileKey((k) => k + 1);
  };

  const handleCheckCode = async () => {
    if (!canCheck || !groupId) return;
    setBusy(true);
    setCodeError(null);
    try {
      if (needsTurnstile) {
        const response = await fetch('/api/turnstile/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: turnstileToken }),
        });
        const body = await response.json();
        if (!response.ok || !body.success) {
          setCodeError('驗證未通過，請再試一次。');
          resetTurnstile();
          return;
        }
        setNeedsTurnstile(false);
        onTurnstileVerified?.();
      }
      setCodeStatus(await checkCode(groupId, code, await getParticipantId()));
    } catch (error) {
      // The 2-hour bot-check cookie expired since the page opened: solve the widget again
      if (error instanceof Error && error.message.includes('Turnstile')) resetTurnstile();
      setCodeError('無法驗證代碼，請稍後再試。');
    } finally {
      setBusy(false);
    }
  };

  // REQ-420.15: the same code on another device continues where it stopped — no intro
  const resume = async () => {
    setBusy(true);
    try {
      const pid = await getParticipantId();
      const { sessionId: resumedId } = await startMixedSession(groupId!, pid, normalizeCode(code));
      const [session, submission] = await Promise.all([fetchSession(resumedId), startSurvey(resumedId, pid)]);
      const answered = submission.results?.length ?? 0;
      const path = answered >= (session?.scenarios?.length ?? 0)
        ? `/survey/outro/2?sessionId=${resumedId}` // every scenario answered: the debrief (REQ-420.32)
        : `/survey/scenarios/${answered}?sessionId=${resumedId}`;
      saveSession(resumedId, submission._id, path);
      navigate(path, { replace: true });
    } catch (error) {
      const rejected = error instanceof Error ? error.message.match(/CODE_REJECTED:(\w+)/) : null;
      if (rejected) setCodeStatus(rejected[1]);
      else setCodeError('無法繼續，請稍後再試。');
      setBusy(false);
    }
  };

  const handleStart = () => {
    if (!canStart) return;
    saveConsent(); // REQ-417: recorded with the submission when it is created
    if (paired) {
      savePairCode(normalizeCode(code));
      if (codeStatus === 'RESUME') {
        resume();
        return;
      }
    }
    // Mixed Mode: Preserve groupId + mode through intro
    if (groupId && mode === 'mixed') {
      navigate(`/survey/intro/0?groupId=${groupId}&mode=mixed`);
    } else if (sessionId) {
      navigate(`/survey/intro/0?sessionId=${sessionId}`);
    } else {
      navigate('/survey/intro/0');
    }
  };

  return (
    <div className="min-h-screen bg-gray-100 flex flex-col items-center justify-center p-4">
      {!isChrome && (
        <div className="w-full max-w-3xl mb-4 bg-amber-50 border border-amber-300 rounded-xl px-6 py-4 flex items-start gap-3">
          <svg className="w-6 h-6 text-amber-500 mt-0.5 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
              d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4c-.77-.833-2.194-.833-2.964 0L3.34 16.5c-.77.833.192 2.5 1.732 2.5z" />
          </svg>
          <div>
            <p className="font-semibold text-amber-800">請使用 Google Chrome 瀏覽器</p>
            <p className="text-sm text-amber-700 mt-1">
              本實驗僅支援 Chrome，使用其他瀏覽器可能導致實驗無法正常運行。請複製網址並在 Chrome 中開啟。
            </p>
          </div>
        </div>
      )}
      <div className="bg-white rounded-3xl shadow-xl w-full max-w-3xl overflow-hidden text-gray-800">
        <div className="p-8 sm:p-12 space-y-8">
          <div className="text-center space-y-4">
            <h1 className="text-3xl font-extrabold text-gray-900 tracking-tight">
              歡迎參與本次實驗
            </h1>
            <p className="text-lg text-gray-500">
              請仔細閱讀以下說明並完成實驗
            </p>
          </div>

          <div className="space-y-6 text-lg text-gray-600 leading-relaxed bg-gray-50 p-6 sm:p-8 rounded-2xl border border-gray-100">
            <p>
              感謝您撥冗參與。在接下來的實驗中，您將會遇到數個互動情境，並需要根據提供的情境資訊做出相對應的決策。
            </p>
            <p>
              整個過程大約需要 20 分鐘。您的所有回答都將匿名處理，並僅供學術研究用途，請安心作答。
            </p>
            <p>
              準備好後，請點擊下方按鈕以進入實驗說明階段。
            </p>
          </div>

          {/* REQ-420.9: registration code, checked before the intro */}
          {paired && (
            <div className="space-y-3 border border-indigo-100 bg-indigo-50/50 rounded-2xl p-5 sm:p-6">
              <label htmlFor="pair-code" className="block text-lg font-semibold text-gray-800">報名代碼</label>
              <p className="text-sm text-gray-600">請輸入研究人員提供給您的報名代碼（例如 ABCD-2345）。</p>
              <div className="flex flex-col sm:flex-row gap-3">
                <input
                  id="pair-code"
                  type="text"
                  value={code}
                  onChange={(e) => {
                    setCode(e.target.value);
                    setCodeStatus(null); // a changed code must be checked again
                    setCodeError(null);
                  }}
                  placeholder="XXXX-XXXX"
                  maxLength={16}
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  className="flex-1 p-3 border border-gray-300 rounded-xl text-center text-lg tracking-widest uppercase focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white"
                />
                <button
                  type="button"
                  onClick={handleCheckCode}
                  disabled={!canCheck}
                  className="px-6 py-3 rounded-xl font-bold text-white bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {busy && !codeStatus ? '驗證中...' : '驗證代碼'}
                </button>
              </div>
              {needsTurnstile && (
                <div className="flex justify-center min-h-[70px] items-center">
                  <TurnstileWidget
                    key={turnstileKey}
                    onToken={(token) => {
                      setTurnstileToken(token);
                      if (token) setCodeError(null);
                    }}
                    onError={setCodeError}
                  />
                </div>
              )}
              {codeError && <p className="text-sm text-red-600 font-medium">{codeError}</p>}
              {codeStatus && (
                <div role="status" data-code-status={codeStatus} className={`rounded-xl border px-4 py-3 ${codeOk ? 'border-green-300 bg-green-50 text-green-900' : 'border-red-300 bg-red-50 text-red-900'}`}>
                  <p className="font-semibold">{CODE_MESSAGES[codeStatus as keyof typeof CODE_MESSAGES] ?? codeStatus}</p>
                  <p className="text-sm mt-1 opacity-80">{CODE_CONTACT}</p>
                </div>
              )}
            </div>
          )}

          {/* REQ-417: explicit consent before the study starts */}
          <label htmlFor="consent" className="flex items-center justify-center gap-3 text-lg text-gray-700 cursor-pointer select-none">
            <input
              id="consent"
              type="checkbox"
              checked={hasConsented}
              onChange={(e) => setHasConsented(e.target.checked)}
              className="w-5 h-5 accent-blue-600 cursor-pointer"
            />
            我已閱讀並同意參與本研究
          </label>

          <div className="pt-2 flex justify-center">
            <button
              onClick={handleStart}
              disabled={!canStart}
              className={`px-10 py-4 bg-blue-600 text-white rounded-xl font-bold shadow-lg transition-all duration-200 ${
                canStart
                  ? 'hover:bg-blue-700 hover:shadow-xl transform hover:-translate-y-1'
                  : 'opacity-50 cursor-not-allowed'
              }`}
            >
              {paired ? '繼續' : '開始實驗'}
            </button>
          </div>

          {/* Privacy Notice - Subtle footer */}
          <div className="pt-6 pb-2 text-xs text-gray-400 leading-relaxed border-t border-gray-100">
            <p className="mb-1">
              本研究使用瀏覽器指紋技術防止重複提交
            </p>
          </div>
        </div>
      </div>
    </div>
  );
};

export default SurveyWelcome;
