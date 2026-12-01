import React from 'react';
import { Phone, PhoneOff, Video } from 'lucide-react';
import type { CallSessionItem } from '../../types';

interface IncomingCallModalProps {
  call: CallSessionItem;
  busy?: boolean;
  onAccept: () => void;
  onReject: () => void;
}

export const IncomingCallModal: React.FC<IncomingCallModalProps> = ({
  call,
  busy = false,
  onAccept,
  onReject,
}) => {
  const isVideo = call.mediaType === 'VIDEO';
  const providerBadge =
    call.provider === 'META_CLOUD' ? 'WhatsApp Official' : call.channelLabel;

  return (
    <div
      role="dialog"
      aria-modal="false"
      aria-label="Panggilan masuk"
      className="fixed top-4 right-4 z-[90] w-[340px] max-w-[calc(100vw-2rem)] rounded-xl border border-gray-200 bg-white shadow-xl overflow-hidden"
    >
      <div className="px-4 py-2.5 bg-emerald-50 border-b border-emerald-100 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse shrink-0" />
          <span className="text-xs font-semibold text-emerald-900 truncate">
            {isVideo ? 'Video Call Masuk' : 'Panggilan Suara Masuk'}
          </span>
        </div>
        <span className="text-[10px] font-medium px-2 py-0.5 rounded-md bg-white border border-emerald-200 text-emerald-700 shrink-0">
          {providerBadge}
        </span>
      </div>

      <div className="p-4 space-y-4">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-full bg-indigo-50 border border-indigo-200 text-indigo-700 flex items-center justify-center shrink-0">
            {isVideo ? <Video className="w-5 h-5" /> : <Phone className="w-5 h-5" />}
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold text-gray-900 truncate">{call.contactName}</p>
            <p className="text-xs text-gray-500 font-mono truncate">
              {call.contactPhone ? `+${call.contactPhone.replace(/^\+/, '')}` : call.channelLabel}
            </p>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={onReject}
            className="h-9 px-3 rounded-lg border border-rose-200 bg-white hover:bg-rose-50 text-rose-700 text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors disabled:opacity-60"
          >
            <PhoneOff className="w-4 h-4" />
            <span>Tolak</span>
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onAccept}
            className="h-9 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors disabled:opacity-60"
          >
            {isVideo ? <Video className="w-4 h-4" /> : <Phone className="w-4 h-4" />}
            <span>{busy ? 'Menyambung...' : 'Angkat'}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
