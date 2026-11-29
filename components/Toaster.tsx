import React, { useEffect, useState } from 'react';
import { ToastItem, subscribeToasts, toast } from '../services/notify';

/**
 * Global toast host. Mounted once in index.tsx so every `toast.*` call and every
 * legacy `alert()` (see services/notify.ts) renders here instead of as a
 * blocking browser dialog.
 */

const TONE_STYLES: Record<ToastItem['tone'], { ring: string; accent: string; icon: string }> = {
  info: { ring: 'border-sky-400/40', accent: 'text-sky-400', icon: 'ℹ' },
  success: { ring: 'border-emerald-400/40', accent: 'text-emerald-400', icon: '✓' },
  warning: { ring: 'border-amber-400/40', accent: 'text-amber-400', icon: '⚠' },
  error: { ring: 'border-red-400/40', accent: 'text-red-400', icon: '✕' },
};

const Toaster: React.FC = () => {
  const [items, setItems] = useState<ToastItem[]>([]);

  useEffect(() => subscribeToasts(setItems), []);

  if (!items.length) return null;

  return (
    <div
      className="fixed bottom-4 right-4 z-[200] flex w-[min(24rem,calc(100vw-2rem))] flex-col gap-2"
      role="region"
      aria-label="Notifications"
      aria-live="polite"
    >
      {items.map((t) => {
        const tone = TONE_STYLES[t.tone];
        return (
          <div
            key={t.id}
            className={`rounded-xl border bg-app-panel/95 p-3 shadow-2xl backdrop-blur ${tone.ring}`}
            role={t.tone === 'error' ? 'alert' : 'status'}
          >
            <div className="flex items-start gap-2">
              <span className={`mt-0.5 text-xs font-bold ${tone.accent}`}>{tone.icon}</span>
              <div className="min-w-0 flex-1">
                <p
                  className={`whitespace-pre-wrap break-words text-[11px] leading-relaxed text-app-text ${
                    t.message.length > 160 ? 'max-h-40 overflow-y-auto custom-scrollbar' : ''
                  }`}
                >
                  {t.message}
                </p>
                {t.description && (
                  <p className="mt-1 text-[10px] leading-relaxed text-app-dim">{t.description}</p>
                )}
                {t.action && (
                  <button
                    onClick={() => {
                      t.action?.onClick();
                      toast.dismiss(t.id);
                    }}
                    className={`mt-1.5 text-[10px] font-bold ${tone.accent} hover:underline`}
                  >
                    {t.action.label}
                  </button>
                )}
              </div>
              <button
                onClick={() => toast.dismiss(t.id)}
                className="shrink-0 rounded px-1 text-[11px] text-app-dim transition-colors hover:text-app-text"
                aria-label="Dismiss notification"
              >
                ✕
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
};

export default Toaster;
