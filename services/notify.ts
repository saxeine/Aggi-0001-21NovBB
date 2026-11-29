/**
 * Central notification service.
 *
 * The app used `alert()` in 82 places: blocking, unstyled, un-testable, and it
 * cannot appear outside a browser (so any of that logic was untestable in Node).
 * This replaces it with a tiny event-based toast bus that any component can
 * subscribe to, plus a drop-in `notify` shim so existing call sites can migrate
 * one at a time without a flag day.
 *
 * Usage:
 *   import { toast } from '../services/notify';
 *   toast.success('Saved to workspace');
 *   toast.error('Upload failed', 'Check the file type');
 *
 * Subscribe (the <Toaster/> component does this):
 *   const off = subscribeToasts(setToasts);
 */

export type ToastTone = 'info' | 'success' | 'warning' | 'error';

export interface ToastOptions {
  /** Secondary line of detail. */
  description?: string;
  /** Milliseconds before auto-dismiss. 0 = sticky (must be dismissed). */
  duration?: number;
  /** Optional action, e.g. "Undo". */
  action?: { label: string; onClick: () => void };
}

export interface ToastItem extends ToastOptions {
  id: string;
  tone: ToastTone;
  message: string;
  createdAt: number;
}

type Listener = (toasts: ToastItem[]) => void;

const MAX_VISIBLE = 4;
let toasts: ToastItem[] = [];
const listeners = new Set<Listener>();

const emit = () => {
  const snapshot = [...toasts];
  for (const l of listeners) l(snapshot);
};

export const subscribeToasts = (listener: Listener): (() => void) => {
  listeners.add(listener);
  listener([...toasts]);
  return () => {
    listeners.delete(listener);
  };
};

const dismiss = (id: string) => {
  toasts = toasts.filter((t) => t.id !== id);
  emit();
};

export const dismissToast = dismiss;
export const clearToasts = () => {
  toasts = [];
  emit();
};

const push = (tone: ToastTone, message: string, options: ToastOptions = {}): string => {
  const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const duration = options.duration ?? (tone === 'error' ? 8000 : 4500);

  toasts = [...toasts, { id, tone, message, createdAt: Date.now(), duration, ...options }];
  // Keep the newest N so a burst of errors doesn't cover the screen.
  if (toasts.length > MAX_VISIBLE) toasts = toasts.slice(-MAX_VISIBLE);
  emit();

  if (duration > 0 && typeof window !== 'undefined') {
    window.setTimeout(() => dismiss(id), duration);
  }
  return id;
};

export const toast = {
  info: (message: string, options?: ToastOptions) => push('info', message, options),
  success: (message: string, options?: ToastOptions) => push('success', message, options),
  warning: (message: string, options?: ToastOptions) => push('warning', message, options),
  error: (message: string, options?: ToastOptions) => push('error', message, options),
  /** Convenience for the old `alert(x)` shape. */
  show: (message: string, options?: ToastOptions) => push('info', message, options),
  dismiss,
  clear: clearToasts,
};

// ---------------------------------------------------------------------------
// Non-blocking `alert` replacement
// ---------------------------------------------------------------------------

/**
 * Drop-in for `window.alert` that doesn't block the thread.
 *
 * Deliberately installed as a global: the existing codebase calls `alert(...)`
 * directly in ~82 places across many components. Overriding it is the smallest
 * safe change that removes the blocking behaviour everywhere at once, and it is
 * easy to remove later once call sites are migrated to `toast.*` explicitly.
 *
 * Heuristic tone: messages starting with warning/error emoji or containing
 * failure words are surfaced as warnings/errors so they read correctly.
 */
export const installNonBlockingAlert = () => {
  if (typeof window === 'undefined') return;
  const w = window as unknown as { alert: (msg?: unknown) => void; __maggiAlertInstalled?: boolean };
  if (w.__maggiAlertInstalled) return;

  w.alert = (msg?: unknown) => {
    const text = msg === undefined || msg === null ? '' : String(msg);
    if (!text.trim()) return;
    const lower = text.toLowerCase();
    if (/^(⚠|❌|error|failed|unable|could not|cannot)/i.test(text.trim()) || lower.includes('failed')) {
      toast.error(text);
    } else if (/^(✅|✓|saved|success)/i.test(text.trim())) {
      toast.success(text);
    } else if (text.length > 160) {
      // Long messages (the app has several multi-paragraph alerts) would swamp a
      // toast; keep a sticky one so they can be read and dismissed deliberately.
      toast.info(text, { duration: 0 });
    } else {
      toast.info(text);
    }
  };
  w.__maggiAlertInstalled = true;
};
