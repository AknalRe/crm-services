import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, AlertCircle, Info, AlertTriangle, X } from 'lucide-react';

export type ToastVariant = 'success' | 'error' | 'info' | 'warning';

interface ToastItem {
  id: string;
  message: string;
  variant: ToastVariant;
}

interface ToastContextValue {
  showToast: (message: string, variant?: ToastVariant) => void;
  success: (message: string) => void;
  error: (message: string) => void;
  info: (message: string) => void;
  warning: (message: string) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

const VARIANT_STYLES: Record<ToastVariant, { icon: React.ReactNode; border: string }> = {
  success: {
    icon: <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />,
    border: 'border-l-emerald-600',
  },
  error: {
    icon: <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />,
    border: 'border-l-red-600',
  },
  warning: {
    icon: <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />,
    border: 'border-l-amber-600',
  },
  info: {
    icon: <Info className="w-4 h-4 text-indigo-600 shrink-0" />,
    border: 'border-l-indigo-600',
  },
};

export const ToastProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const timersRef = useRef<Map<string, number>>(new Map());

  const dismiss = useCallback((id: string) => {
    const timer = timersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      timers.forEach((timerId) => window.clearTimeout(timerId));
      timers.clear();
    };
  }, []);

  const showToast = useCallback(
    (message: string, variant: ToastVariant = 'info') => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setToasts((prev) => [...prev.slice(-4), { id, message, variant }]);
      const timerId = window.setTimeout(() => {
        timersRef.current.delete(id);
        dismiss(id);
      }, 4500);
      timersRef.current.set(id, timerId);
    },
    [dismiss]
  );

  const success = useCallback((msg: string) => showToast(msg, 'success'), [showToast]);
  const error = useCallback((msg: string) => showToast(msg, 'error'), [showToast]);
  const info = useCallback((msg: string) => showToast(msg, 'info'), [showToast]);
  const warning = useCallback((msg: string) => showToast(msg, 'warning'), [showToast]);

  const value = useMemo<ToastContextValue>(
    () => ({ showToast, success, error, info, warning }),
    [showToast, success, error, info, warning]
  );

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div
        aria-live="polite"
        className="fixed top-3 inset-x-3 sm:inset-x-auto sm:top-4 sm:right-4 z-[90] flex flex-col gap-2 sm:w-full sm:max-w-sm pointer-events-none"
      >
        {toasts.map((item) => {
          const style = VARIANT_STYLES[item.variant];
          return (
            <div
              key={item.id}
              role="status"
              className={`pointer-events-auto flex items-start gap-2.5 bg-white border border-gray-200 border-l-4 ${style.border} rounded-md px-3.5 py-2.5 shadow-sm text-[13px] text-gray-800`}
            >
              <div className="mt-0.5">{style.icon}</div>
              <p className="flex-1 leading-snug font-medium">{item.message}</p>
              <button
                type="button"
                onClick={() => dismiss(item.id)}
                className="text-gray-400 hover:text-gray-600 p-0.5 rounded transition-colors"
                aria-label="Tutup notifikasi"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
};

export const useToast = (): ToastContextValue => {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error('useToast must be used within ToastProvider');
  }
  return ctx;
};

