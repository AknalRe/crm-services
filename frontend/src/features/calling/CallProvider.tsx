import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import api from '../../services/api';
import { subscribeLiveEvent } from '../../services/liveEvents';
import { getAppRootPath } from '../../services/paths';
import type {
  CallIceServer,
  CallMediaType,
  CallProvider as CallProviderMode,
  CallSessionItem,
  CallSignalPayload,
} from '../../types';
import { useToast } from '../../components/ui/ToastProvider';
import { ringtonePlayer } from './ringtone';
import { WebRtcCallEngine, WebRtcConnectionState } from './webrtcEngine';
import { MultiPeerWebRtcEngine, RemotePeerState } from './multiPeerEngine';
import { CallSessionRecorder } from './callRecorder';
import { IncomingCallModal } from './IncomingCallModal';
import { ActiveCallDock } from './ActiveCallDock';

export interface StartOutboundCallInput {
  conversationId: string;
  mediaType: CallMediaType;
  mode?: 'AUTO' | CallProviderMode;
}

interface CallContextValue {
  activeCall: CallSessionItem | null;
  incomingCall: CallSessionItem | null;
  connectionState: WebRtcConnectionState;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  remotePeers: RemotePeerState[];
  isMuted: boolean;
  isVideoOn: boolean;
  isScreenSharing: boolean;
  isExpanded: boolean;
  setIsExpanded: (v: boolean) => void;
  busy: boolean;
  startOutboundCall: (input: StartOutboundCallInput) => Promise<CallSessionItem | null>;
  requestMetaPermission: (conversationId: string) => Promise<boolean>;
  acceptIncomingCall: (callOverride?: CallSessionItem) => Promise<void>;
  rejectIncomingCall: (callOverride?: CallSessionItem) => Promise<void>;
  endActiveCall: () => Promise<void>;
  toggleMute: () => void;
  toggleVideo: () => Promise<void>;
  toggleScreenShare: () => Promise<void>;
  switchCamera: () => Promise<void>;
  isRecording: boolean;
  recordingSec: number;
  isUploadingRecording: boolean;
  toggleRecording: () => Promise<void>;
}

const CallContext = createContext<CallContextValue | null>(null);

export const useCall = (): CallContextValue => {
  const ctx = useContext(CallContext);
  if (!ctx) {
    throw new Error('useCall harus digunakan di dalam CallProvider');
  }
  return ctx;
};

interface CallProviderProps {
  enabled: boolean;
  currentAgentId?: string | null;
  children: React.ReactNode;
}

const ACTIVE_CALL_STORAGE_KEY = 'reneo_active_call_ui';

interface StoredCallUiState {
  callId: string;
  isExpanded: boolean;
  isMuted: boolean;
  isVideoOn: boolean;
  updatedAt: number;
}

function readStoredCallUi(): StoredCallUiState | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(ACTIVE_CALL_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.callId !== 'string') return null;
    if (Date.now() - Number(parsed.updatedAt || 0) > 4 * 3600_000) {
      window.sessionStorage.removeItem(ACTIVE_CALL_STORAGE_KEY);
      return null;
    }
    return parsed as StoredCallUiState;
  } catch {
    return null;
  }
}

function writeStoredCallUi(state: Omit<StoredCallUiState, 'updatedAt'> | null) {
  if (typeof window === 'undefined') return;
  try {
    if (!state) {
      window.sessionStorage.removeItem(ACTIVE_CALL_STORAGE_KEY);
      return;
    }
    window.sessionStorage.setItem(
      ACTIVE_CALL_STORAGE_KEY,
      JSON.stringify({ ...state, updatedAt: Date.now() })
    );
  } catch {
    // Ignore storage quota errors
  }
}

export const CallProvider: React.FC<CallProviderProps> = ({
  enabled,
  currentAgentId,
  children,
}) => {
  const toast = useToast();
  const [activeCall, setActiveCall] = useState<CallSessionItem | null>(null);
  const [incomingCall, setIncomingCall] = useState<CallSessionItem | null>(null);
  const [incomingIceServers, setIncomingIceServers] = useState<CallIceServer[]>([]);
  const [connectionState, setConnectionState] = useState<WebRtcConnectionState>('idle');
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [remotePeers, setRemotePeers] = useState<RemotePeerState[]>([]);
  const [isMuted, setIsMuted] = useState(false);
  const [isVideoOn, setIsVideoOn] = useState(false);
  const [isScreenSharing, setIsScreenSharing] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const [iceWarning, setIceWarning] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSec, setRecordingSec] = useState(0);
  const [isUploadingRecording, setIsUploadingRecording] = useState(false);

  const engineRef = useRef<WebRtcCallEngine | null>(null);
  const groupEngineRef = useRef<MultiPeerWebRtcEngine | null>(null);
  const recorderRef = useRef<CallSessionRecorder | null>(null);
  const recordingCallIdRef = useRef<string | null>(null);
  const activeEngineCallIdRef = useRef<string | null>(null);
  const activeCallRef = useRef<CallSessionItem | null>(null);
  const incomingCallRef = useRef<CallSessionItem | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const remoteStreamRef = useRef<MediaStream | null>(null);
  const remotePeersRef = useRef<RemotePeerState[]>([]);

  activeCallRef.current = activeCall;
  incomingCallRef.current = incomingCall;
  localStreamRef.current = localStream;
  remoteStreamRef.current = remoteStream;
  remotePeersRef.current = remotePeers;

  useEffect(() => {
    if (recorderRef.current) {
      recorderRef.current.updateSources({
        localStream,
        remoteStream,
        remotePeers,
      });
    }
  }, [localStream, remoteStream, remotePeers]);

  const stopAndUploadRecording = useCallback(
    async (callIdOverride?: string | null) => {
      const rec = recorderRef.current;
      const targetCallId = callIdOverride || recordingCallIdRef.current || activeCallRef.current?.id;
      if (!rec) return;

      recorderRef.current = null;
      recordingCallIdRef.current = null;
      setIsRecording(false);
      setRecordingSec(0);

      const result = await rec.stop().catch(() => null);
      if (!result || !targetCallId) return;

      setIsUploadingRecording(true);
      toast.info('Menyimpan rekaman panggilan ke linimasa & aset media...');
      try {
        await api.uploadCallRecording(targetCallId, {
          blob: result.blob,
          durationSec: result.durationSec,
          mediaKind: result.mediaKind,
          fileName: result.fileName,
        });
        toast.success('Rekaman panggilan berhasil disimpan di percakapan.');
      } catch (err: any) {
        toast.error(
          err?.response?.data?.error ||
            err?.message ||
            'Gagal mengunggah rekaman ke server. Mengunduh salinan lokal...'
        );
        try {
          const url = URL.createObjectURL(result.blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = result.fileName;
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 5000);
        } catch {
          // ignore download fallback error
        }
      } finally {
        setIsUploadingRecording(false);
      }
    },
    [toast]
  );

  const toggleRecording = useCallback(async () => {
    const call = activeCallRef.current;
    if (!call) return;

    if (recorderRef.current) {
      await stopAndUploadRecording(call.id);
      return;
    }

    const hasAnyVideo = Boolean(
      call.mediaType === 'VIDEO' ||
        localStreamRef.current?.getVideoTracks().some((t) => t.readyState === 'live' && t.enabled) ||
        remoteStreamRef.current?.getVideoTracks().some((t) => t.readyState === 'live' && !t.muted) ||
        remotePeersRef.current.some((p) =>
          p.stream.getVideoTracks().some((t) => t.readyState === 'live' && !t.muted)
        )
    );

    const recorder = new CallSessionRecorder();
    recorderRef.current = recorder;
    recordingCallIdRef.current = call.id;
    try {
      await recorder.start({
        mode: hasAnyVideo ? 'video' : 'audio',
        localStream: localStreamRef.current,
        remoteStream: remoteStreamRef.current,
        remotePeers: remotePeersRef.current,
        isGroup: Boolean(call.isGroup),
        localName: call.assignedAgentName || 'CS',
        remoteName: call.contactName || 'Pelanggan',
        onElapsedChange: (sec) => setRecordingSec(sec),
        onMaxSizeReached: () => {
          toast.info('Ukuran rekaman mencapai batas maksimum. Menyimpan rekaman...');
          void stopAndUploadRecording(call.id);
        },
      });
      setIsRecording(true);
      setRecordingSec(0);
    } catch (err: any) {
      recorderRef.current = null;
      recordingCallIdRef.current = null;
      setIsRecording(false);
      toast.error(err?.message || 'Gagal memulai perekaman panggilan.');
    }
  }, [stopAndUploadRecording, toast]);

  // Keep current tab's active call UI state in sessionStorage so browser reload restores the overlay & camera mode
  useEffect(() => {
    if (!activeCall) return;
    writeStoredCallUi({
      callId: activeCall.id,
      isExpanded,
      isMuted,
      isVideoOn,
    });
  }, [activeCall, isExpanded, isMuted, isVideoOn]);

  const cleanupEngine = useCallback(() => {
    ringtonePlayer.stop();
    activeEngineCallIdRef.current = null;
    if (engineRef.current) {
      engineRef.current.destroy();
      engineRef.current = null;
    }
    if (groupEngineRef.current) {
      groupEngineRef.current.destroy();
      groupEngineRef.current = null;
    }
    setLocalStream(null);
    setRemoteStream(null);
    setRemotePeers([]);
    setConnectionState('idle');
    setIsMuted(false);
    setIsVideoOn(false);
    setIsScreenSharing(false);
    setIceWarning(null);
  }, []);

  const createEngineForCall = useCallback(
    (callId: string, iceServers: CallIceServer[]) => {
      cleanupEngine();
      activeEngineCallIdRef.current = callId;
      const engine = new WebRtcCallEngine(iceServers, {
        onLocalStream: (s) => {
          setLocalStream(s);
          setIsVideoOn(engineRef.current ? engineRef.current.getState().isVideoOn : Boolean(s && s.getVideoTracks().some((t) => t.enabled)));
        },
        onRemoteStream: (s) => setRemoteStream(s),
        onConnectionStateChange: (st) => setConnectionState(st),
        onScreenShareChange: (sharing) => setIsScreenSharing(sharing),
        onIceWarning: (msg) => setIceWarning(msg),
        relayAuth: { callId, participantId: 'agent' },
        onSignalOut: async (signal) => {
          try {
            await api.sendAgentCallSignal(callId, signal);
          } catch (err: any) {
            console.warn('[CallProvider] Gagal mengirim sinyal panggilan:', err?.message);
          }
        },
      });
      engineRef.current = engine;
      return engine;
    },
    [cleanupEngine]
  );

  const createGroupEngineForCall = useCallback(
    (callId: string, iceServers: CallIceServer[]) => {
      cleanupEngine();
      activeEngineCallIdRef.current = callId;
      const engine = new MultiPeerWebRtcEngine(iceServers, 'agent', {
        onLocalStream: (s) => {
          setLocalStream(s);
          setIsVideoOn(
            groupEngineRef.current
              ? groupEngineRef.current.getState().isVideoOn
              : Boolean(s && s.getVideoTracks().some((t) => t.enabled))
          );
        },
        onRemotePeersChange: (peers) => setRemotePeers(peers),
        onConnectionStateChange: (st) => setConnectionState(st),
        onScreenShareChange: (sharing) => setIsScreenSharing(sharing),
        onIceWarning: (msg) => setIceWarning(msg),
        relayAuth: { callId, participantId: 'agent' },
        onSignalOut: async (signal) => {
          try {
            await api.sendAgentCallSignal(callId, signal);
          } catch (err: any) {
            console.warn('[CallProvider] Gagal mengirim sinyal panggilan grup:', err?.message);
          }
        },
      });
      groupEngineRef.current = engine;
      return engine;
    },
    [cleanupEngine]
  );

  // Subscribe to real-time call SSE events when logged in
  useEffect(() => {
    if (!enabled) {
      cleanupEngine();
      setActiveCall(null);
      setIncomingCall(null);
      return;
    }

    const unsubIncoming = subscribeLiveEvent('calls:incoming', (evt) => {
      const payload = evt?.data || evt || {};
      const call = payload.call as CallSessionItem | undefined;
      if (!call?.id) return;

      // Ignore if already in another active call with the same ID
      if (activeCallRef.current?.id === call.id) return;

      setIncomingCall(call);
      setIncomingIceServers(Array.isArray(payload.iceServers) ? payload.iceServers : []);
      ringtonePlayer.start();
    });

    const unsubUpdate = subscribeLiveEvent('calls:update', (evt) => {
      const payload = evt?.data || evt || {};
      const call = payload.call as CallSessionItem | undefined;
      const action = String(payload.action || '');
      if (!call?.id) return;

      // If another agent claimed the incoming call, stop ringing immediately
      if (
        incomingCallRef.current?.id === call.id &&
        (action === 'accepted' ||
          action === 'rejected' ||
          action === 'ended' ||
          call.status === 'ACTIVE' ||
          call.status === 'ENDED' ||
          call.status === 'REJECTED' ||
          call.status === 'MISSED')
      ) {
        if (action === 'accepted' && payload.claimedByAgentId && payload.claimedByAgentId !== currentAgentId) {
          toast.info(`Panggilan dari ${call.contactName} telah diangkat oleh ${call.assignedAgentName || 'CS lain'}.`);
        }
        ringtonePlayer.stop();
        setIncomingCall(null);
      }

      if (activeCallRef.current?.id === call.id) {
        if (call.status === 'ENDED' || call.status === 'REJECTED' || call.status === 'MISSED' || call.status === 'FAILED') {
          const finishTeardown = async () => {
            if (recorderRef.current) {
              await stopAndUploadRecording(call.id);
            }
            cleanupEngine();
            writeStoredCallUi(null);
            setActiveCall(null);
            setIsExpanded(false);
            if (call.status === 'MISSED') {
              toast.info(`Panggilan dengan ${call.contactName} tidak terjawab.`);
            } else if (call.status === 'REJECTED') {
              toast.info(`Panggilan ditolak oleh ${call.contactName}.`);
            } else if (call.status === 'ENDED') {
              toast.info(`Panggilan dengan ${call.contactName} selesai.`);
            }
          };
          void finishTeardown();
        } else {
          setActiveCall(call);
        }
      }
    });

    const unsubSignal = subscribeLiveEvent('calls:signal', (evt) => {
      const payload = evt?.data || evt || {};
      const callId = String(payload.callId || '');
      const signal = payload.signal as CallSignalPayload | undefined;
      if (!callId || !signal) return;
      if (activeCallRef.current?.id !== callId && activeEngineCallIdRef.current !== callId) return;

      const targetEngine = groupEngineRef.current || engineRef.current;
      if (!targetEngine) return;

      void targetEngine.handleIncomingSignal(signal).catch((err) => {
        console.warn('[CallProvider] Signal handling error:', err?.message);
      });
    });

    return () => {
      unsubIncoming();
      unsubUpdate();
      unsubSignal();
    };
  }, [enabled, currentAgentId, cleanupEngine, toast]);

  const reconnectActiveCall = useCallback(
    async (
      target: CallSessionItem,
      opts?: { wantVideo?: boolean; wantMuted?: boolean; isCancelled?: () => boolean }
    ) => {
      if (target.provider !== 'WEBRTC_ROOM') {
        setConnectionState('disconnected');
        return;
      }

      const wantVideo = opts?.wantVideo ?? target.mediaType === 'VIDEO';
      const mediaType: CallMediaType = wantVideo ? 'VIDEO' : 'VOICE';
      try {
        const iceServers = await api
          .getCallConfig()
          .then((cfg) => cfg.iceServers || [])
          .catch(() => [] as CallIceServer[]);
        if (opts?.isCancelled?.()) return;

        if (target.isGroup) {
          const groupEngine = createGroupEngineForCall(target.id, iceServers);
          try {
            await groupEngine.acquireLocalMedia({ video: wantVideo, mediaType });
            if (opts?.isCancelled?.()) {
              groupEngine.destroy();
              return;
            }
            if (opts?.wantMuted) {
              groupEngine.setMuted(true);
              setIsMuted(true);
            }
          } catch (mediaErr: any) {
            if (opts?.isCancelled?.()) {
              groupEngine.destroy();
              return;
            }
            setConnectionState('disconnected');
            toast.error(
              mediaErr?.message ||
                'Klik "Sambung Ulang Audio/Video" untuk mengaktifkan mikrofon/kamera setelah memuat ulang halaman.'
            );
          }

          const rejoined = await api.rejoinCall(target.id, 'agent');
          if (opts?.isCancelled?.()) {
            groupEngine.destroy();
            return;
          }
          if (rejoined.expired) {
            cleanupEngine();
            writeStoredCallUi(null);
            setActiveCall(null);
            setIsExpanded(false);
            return;
          }

          setActiveCall(rejoined.call);
          const guests = (rejoined.participants || rejoined.call.participants || []).filter(
            (p) => p.participantId !== 'agent'
          );
          if (guests.length > 0) {
            await groupEngine.connectToExistingPeers(guests, mediaType);
          }
          for (const sig of rejoined.bufferedSignals || []) {
            await groupEngine.handleIncomingSignal(sig);
          }
          return;
        }

        const engine = createEngineForCall(target.id, iceServers);
        try {
          await engine.prepareRoomAsResponder(mediaType);
          if (opts?.isCancelled?.()) {
            engine.destroy();
            return;
          }
          if (opts?.wantMuted) {
            engine.setMuted(true);
            setIsMuted(true);
          }
        } catch (mediaErr: any) {
          if (opts?.isCancelled?.()) {
            engine.destroy();
            return;
          }
          setConnectionState('disconnected');
          toast.error(
            mediaErr?.message ||
              'Klik "Sambung Ulang Audio/Video" untuk mengaktifkan mikrofon/kamera setelah memuat ulang halaman.'
          );
        }

        const rejoined = await api.rejoinCall(target.id);
        if (opts?.isCancelled?.()) {
          engine.destroy();
          return;
        }

        if (rejoined.expired) {
          cleanupEngine();
          writeStoredCallUi(null);
          setActiveCall(null);
          setIsExpanded(false);
          return;
        }

        setActiveCall(rejoined.call);
        for (const sig of rejoined.bufferedSignals || []) {
          await engine.handleIncomingSignal(sig);
        }
      } catch (err: any) {
        if (!opts?.isCancelled?.()) {
          setConnectionState('disconnected');
          console.warn('[CallProvider] Reconnect call failed:', err?.message);
        }
      }
    },
    [createEngineForCall, createGroupEngineForCall, cleanupEngine, toast]
  );

  // Recover ongoing active/ringing calls after browser refresh so CRM call overlay never vanishes
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;

    const recover = async () => {
      try {
        const activeCalls = await api.listActiveCalls();
        if (cancelled || activeCalls.length === 0) return;

        const saved = readStoredCallUi();
        const myCall =
          (saved ? activeCalls.find((c) => c.id === saved.callId) : undefined) ||
          activeCalls.find(
            (c) =>
              (c.status === 'ACTIVE' || (c.direction === 'OUTBOUND' && c.status === 'RINGING')) &&
              (!currentAgentId || !c.assignedAgentId || c.assignedAgentId === currentAgentId)
          );

        if (myCall && !activeCallRef.current) {
          const hasSavedPrefs = saved?.callId === myCall.id;
          const nextExpanded = hasSavedPrefs ? saved.isExpanded : myCall.mediaType === 'VIDEO';
          setActiveCall(myCall);
          setIsExpanded(nextExpanded);
          await reconnectActiveCall(myCall, {
            wantVideo: hasSavedPrefs ? saved.isVideoOn : myCall.mediaType === 'VIDEO',
            wantMuted: hasSavedPrefs ? saved.isMuted : false,
            isCancelled: () => cancelled,
          });
          return;
        }

        const ringingInbound = activeCalls.find(
          (c) => c.direction === 'INBOUND' && c.status === 'RINGING'
        );
        if (ringingInbound && !incomingCallRef.current && !activeCallRef.current) {
          setIncomingCall(ringingInbound);
          ringtonePlayer.start();
        }
      } catch {
        // Ignore silent recovery error on startup
      }
    };

    void recover();
    return () => {
      cancelled = true;
    };
  }, [enabled, currentAgentId, reconnectActiveCall]);

  // Cleanup media tracks and active recorder on unmount
  useEffect(() => {
    return () => {
      if (recorderRef.current) {
        void recorderRef.current.stop().catch(() => {});
        recorderRef.current = null;
      }
      cleanupEngine();
    };
  }, [cleanupEngine]);

  const requestMetaPermission = useCallback(
    async (conversationId: string): Promise<boolean> => {
      setBusy(true);
      try {
        await api.requestMetaCallPermission({ conversationId });
        toast.success('Permintaan izin telepon WhatsApp Official telah dikirim ke pelanggan.');
        return true;
      } catch (err: any) {
        toast.error(err?.response?.data?.error || err?.message || 'Gagal mengirim permintaan izin telepon.');
        return false;
      } finally {
        setBusy(false);
      }
    },
    [toast]
  );

  const startOutboundCall = useCallback(
    async (input: StartOutboundCallInput): Promise<CallSessionItem | null> => {
      if (activeCallRef.current) {
        toast.error('Selesaikan panggilan yang sedang aktif terlebih dahulu.');
        return null;
      }
      setBusy(true);
      try {
        const capData = await api.getConversationCallCapabilities(input.conversationId);
        const { capabilities, iceServers } = capData;
        if (!capabilities.enabled) {
          toast.error(capabilities.disabledReason || 'Panggilan tidak tersedia di percakapan ini.');
          return null;
        }

        const preferMetaNative =
          capabilities.channel === 'WHATSAPP_CLOUD' &&
          input.mediaType === 'VOICE' &&
          (input.mode === 'META_CLOUD' || (!input.mode || input.mode === 'AUTO'));

        if (preferMetaNative) {
          if (capabilities.voiceOutbound.permissionStatus !== 'GRANTED') {
            toast.info(
              'Pelanggan belum menyetujui izin telepon WhatsApp Official. Kirim permintaan izin dulu atau gunakan tautan panggilan web.'
            );
            return null;
          }

          // Create WebRTC SDP offer first so Meta Cloud API can ring immediately
          const tempEngine = new WebRtcCallEngine(iceServers, {
            onLocalStream: (s) => setLocalStream(s),
            onRemoteStream: (s) => setRemoteStream(s),
            onConnectionStateChange: (st) => setConnectionState(st),
          });
          engineRef.current = tempEngine;
          const sdpOffer = await tempEngine.createMetaOutboundOffer();

          const res = await api.startOutboundCall({
            conversationId: input.conversationId,
            mediaType: 'VOICE',
            mode: 'META_CLOUD',
            sdpOffer,
          });
          activeEngineCallIdRef.current = res.call.id;
          setActiveCall(res.call);
          setIsExpanded(false);
          toast.success(`Menghubungi ${res.call.contactName} melalui WhatsApp Official...`);
          return res.call;
        }

        // WEBRTC_ROOM flow (WAHA voice/video, Meta video, or other omnichannel)
        const appRoot =
          typeof window !== 'undefined' ? getAppRootPath(window.location.pathname) : '/';
        const clientBaseUrl =
          typeof window !== 'undefined'
            ? `${window.location.origin}${appRoot === '/' ? '' : appRoot.replace(/\/+$/, '')}`
            : undefined;

        const res = await api.startOutboundCall({
          conversationId: input.conversationId,
          mediaType: input.mediaType,
          mode: 'WEBRTC_ROOM',
          clientBaseUrl,
        });

        if (res.call.isGroup) {
          const groupEngine = createGroupEngineForCall(res.call.id, res.iceServers || iceServers);
          await groupEngine.acquireLocalMedia({
            video: input.mediaType === 'VIDEO',
            mediaType: input.mediaType,
          });
          setActiveCall(res.call);
          setIsExpanded(true);
          toast.success(
            `Tautan ${input.mediaType === 'VIDEO' ? 'Video Call Grup' : 'Panggilan Suara Grup'} terkirim ke ${res.call.contactName}. Menunggu peserta bergabung.`
          );
          return res.call;
        }

        const engine = createEngineForCall(res.call.id, res.iceServers || iceServers);
        await engine.prepareRoomAsResponder(input.mediaType);

        setActiveCall(res.call);
        setIsExpanded(input.mediaType === 'VIDEO');
        toast.success(
          `Tautan ${input.mediaType === 'VIDEO' ? 'Video Call' : 'Panggilan Suara'} terkirim ke ${res.call.contactName}. Menunggu pelanggan bergabung.`
        );
        return res.call;
      } catch (err: any) {
        cleanupEngine();
        toast.error(err?.response?.data?.error || err?.message || 'Gagal memulai panggilan.');
        return null;
      } finally {
        setBusy(false);
      }
    },
    [createEngineForCall, createGroupEngineForCall, cleanupEngine, toast]
  );

  const acceptIncomingCall = useCallback(
    async (callOverride?: CallSessionItem) => {
      const target = callOverride || incomingCallRef.current;
      if (!target) return;
      if (activeCallRef.current && activeCallRef.current.id !== target.id) {
        toast.error('Selesaikan panggilan aktif saat ini terlebih dahulu.');
        return;
      }

      ringtonePlayer.stop();
      setBusy(true);
      try {
        if (target.provider === 'META_CLOUD') {
          if (!target.remoteSdpOffer) {
            throw new Error('Data panggilan WhatsApp Official tidak lengkap (SDP tidak ditemukan).');
          }
          const engine = createEngineForCall(target.id, incomingIceServers);
          const sdpAnswer = await engine.acceptMetaInboundOffer(target.remoteSdpOffer);
          const res = await api.acceptCall(target.id, sdpAnswer);
          if (res.iceServers?.length) {
            engine.updateIceServers(res.iceServers);
          }
          setIncomingCall(null);
          setActiveCall(res.call);
          setIsExpanded(false);
          return;
        }

        if (target.isGroup) {
          const groupEngine = createGroupEngineForCall(target.id, incomingIceServers);
          await groupEngine.acquireLocalMedia({
            video: target.mediaType === 'VIDEO',
            mediaType: target.mediaType,
          });
          const res = await api.acceptCall(target.id);
          if (res.iceServers?.length) {
            groupEngine.updateIceServers(res.iceServers);
          }
          setIncomingCall(null);
          setActiveCall(res.call);
          setIsExpanded(true);

          const peers = (res.call.participants || []).filter((p) => p.participantId !== 'agent');
          if (peers.length > 0) {
            await groupEngine.connectToExistingPeers(peers, target.mediaType);
          }
          for (const sig of res.bufferedSignals || []) {
            await groupEngine.handleIncomingSignal(sig);
          }
          return;
        }

        // WEBRTC_ROOM inbound call
        const engine = createEngineForCall(target.id, incomingIceServers);
        await engine.prepareRoomAsResponder(target.mediaType);
        const res = await api.acceptCall(target.id);
        if (res.iceServers?.length) {
          engine.updateIceServers(res.iceServers);
        }
        setIncomingCall(null);
        setActiveCall(res.call);
        setIsExpanded(target.mediaType === 'VIDEO');

        // Replay any buffered offer/ICE signals sent by customer before agent clicked accept
        for (const sig of res.bufferedSignals || []) {
          await engine.handleIncomingSignal(sig);
        }
      } catch (err: any) {
        cleanupEngine();
        toast.error(err?.response?.data?.error || err?.message || 'Gagal mengangkat panggilan.');
      } finally {
        setBusy(false);
      }
    },
    [createEngineForCall, createGroupEngineForCall, cleanupEngine, incomingIceServers, toast]
  );

  const rejectIncomingCall = useCallback(
    async (callOverride?: CallSessionItem) => {
      const target = callOverride || incomingCallRef.current;
      if (!target) return;
      ringtonePlayer.stop();
      setIncomingCall(null);
      try {
        await api.rejectCall(target.id, 'agent_rejected');
      } catch {
        // Ignore reject network errors
      }
    },
    []
  );

  const endActiveCall = useCallback(async () => {
    const target = activeCallRef.current;
    if (recorderRef.current && target?.id) {
      await stopAndUploadRecording(target.id);
    }
    cleanupEngine();
    writeStoredCallUi(null);
    setActiveCall(null);
    setIsExpanded(false);
    if (!target) return;
    try {
      await api.endCall(target.id, 'completed');
    } catch {
      // Ignore end network errors
    }
  }, [cleanupEngine, stopAndUploadRecording]);

  const toggleMute = useCallback(() => {
    const next = !isMuted;
    const targetEngine = groupEngineRef.current || engineRef.current;
    targetEngine?.setMuted(next);
    setIsMuted(next);
  }, [isMuted]);

  const toggleVideo = useCallback(async () => {
    const targetEngine = groupEngineRef.current || engineRef.current;
    if (!targetEngine) return;
    if (activeCallRef.current?.provider === 'META_CLOUD') {
      toast.info('Panggilan WhatsApp Official saat ini hanya mendukung audio.');
      return;
    }
    const next = await targetEngine.setVideoEnabled(!isVideoOn);
    setIsVideoOn(next);
    if (next) setIsExpanded(true);
  }, [isVideoOn, toast]);

  const toggleScreenShare = useCallback(async () => {
    const targetEngine = groupEngineRef.current || engineRef.current;
    if (!targetEngine) return;
    if (activeCallRef.current?.provider === 'META_CLOUD') {
      toast.info('Berbagi layar hanya tersedia pada ruang panggilan web.');
      return;
    }
    try {
      const next = await targetEngine.setScreenShare(!isScreenSharing);
      setIsScreenSharing(next);
      if (next) setIsExpanded(true);
    } catch (err: any) {
      toast.error(err?.message || 'Gagal mengaktifkan berbagi layar.');
    }
  }, [isScreenSharing, toast]);

  const switchCamera = useCallback(async () => {
    const targetEngine = groupEngineRef.current || engineRef.current;
    if (!targetEngine) return;
    try {
      await targetEngine.switchCamera();
    } catch (err: any) {
      toast.error(err?.message || 'Gagal mengganti kamera.');
    }
  }, [toast]);

  return (
    <CallContext.Provider
      value={{
        activeCall,
        incomingCall,
        connectionState,
        localStream,
        remoteStream,
        remotePeers,
        isMuted,
        isVideoOn,
        isScreenSharing,
        isExpanded,
        setIsExpanded,
        busy,
        startOutboundCall,
        requestMetaPermission,
        acceptIncomingCall,
        rejectIncomingCall,
        endActiveCall,
        toggleMute,
        toggleVideo,
        toggleScreenShare,
        switchCamera,
        isRecording,
        recordingSec,
        isUploadingRecording,
        toggleRecording,
      }}
    >
      {children}

      {incomingCall && (
        <IncomingCallModal
          call={incomingCall}
          busy={busy}
          onAccept={() => void acceptIncomingCall(incomingCall)}
          onReject={() => void rejectIncomingCall(incomingCall)}
        />
      )}

      {activeCall && (
        <ActiveCallDock
          call={activeCall}
          connectionState={connectionState}
          localStream={localStream}
          remoteStream={remoteStream}
          remotePeers={remotePeers}
          isMuted={isMuted}
          isVideoOn={isVideoOn}
          isScreenSharing={isScreenSharing}
          isExpanded={isExpanded}
          iceWarning={iceWarning}
          isRecording={isRecording}
          recordingSec={recordingSec}
          isUploadingRecording={isUploadingRecording}
          onToggleRecording={() => void toggleRecording()}
          onToggleExpand={() => setIsExpanded((v) => !v)}
          onToggleMute={toggleMute}
          onToggleVideo={() => void toggleVideo()}
          onToggleScreenShare={() => void toggleScreenShare()}
          onSwitchCamera={() => void switchCamera()}
          onReconnect={() =>
            void reconnectActiveCall(activeCall, {
              wantVideo: isVideoOn || activeCall.mediaType === 'VIDEO',
              wantMuted: isMuted,
            })
          }
          onEnd={() => void endActiveCall()}
        />
      )}
    </CallContext.Provider>
  );
};
