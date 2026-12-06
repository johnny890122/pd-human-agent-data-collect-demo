import React, { useEffect, useRef, useState } from 'react';

const isLocalHost = () => ['localhost', '127.0.0.1'].includes(window.location.hostname);
const siteKey = () => (isLocalHost()
  ? '1x00000000000000000000AA'
  : (import.meta.env.VITE_TURNSTILE_SITE_KEY ?? '0x4AAAAAAC2vj0xOA6Fpx2cd'));

interface TurnstileWidgetProps {
  /** The token once solved; null when it expires or fails. */
  onToken: (token: string | null) => void;
  onError: (message: string) => void;
}

/**
 * Cloudflare Turnstile (REQ-102), used by the intro's start gate and a paired session's welcome page
 * (REQ-420.10). Change its `key` to reset it; unmounting removes it.
 */
const TurnstileWidget: React.FC<TurnstileWidgetProps> = ({ onToken, onError }) => {
  const [ready, setReady] = useState(() => Boolean((window as any).turnstile));
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if ((window as any).turnstile) {
      setReady(true);
      return;
    }
    let script = document.getElementById('cf-turnstile-script') as HTMLScriptElement | null;
    if (!script) {
      script = document.createElement('script');
      script.id = 'cf-turnstile-script';
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.async = true;
      script.defer = true;
      document.head.appendChild(script);
    }
    const onLoad = () => setReady(true);
    script.addEventListener('load', onLoad);
    return () => script!.removeEventListener('load', onLoad);
  }, []);

  useEffect(() => {
    const turnstile = (window as any).turnstile;
    if (!ready || !turnstile || !containerRef.current) return;
    const widgetId = turnstile.render(containerRef.current, {
      sitekey: siteKey(),
      callback: (token: string) => onToken(token),
      'expired-callback': () => onToken(null),
      'error-callback': () => {
        onToken(null);
        onError(isLocalHost() ? '本地端測試被 Turnstile 阻擋。請將 localhost 加入白名單，或設定本機測試金鑰。' : '驗證載入失敗，請重試。');
      },
    });
    return () => {
      try {
        turnstile.remove(widgetId);
      } catch {
        // already removed
      }
    };
  }, [ready]);

  return ready ? <div ref={containerRef} /> : <span className="text-sm text-gray-500">驗證載入中...</span>;
};

export default TurnstileWidget;
