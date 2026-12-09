import { getApiBaseUrl } from './paths';

type LiveEventType =
  | 'waha:status'
  | 'tracking:update'
  | 'conversations:update'
  | 'conversations:presence'
  | 'conversations:ai_typing'
  | 'calls:incoming'
  | 'calls:update'
  | 'calls:signal'
  | 'license:update'
  | 'sla:breach'
  | 'csat:low'
  | 'posts:update'
  | 'contacts:update';

type LiveListener = (payload: any) => void;

const listeners = new Map<LiveEventType, Set<LiveListener>>();
let eventSource: EventSource | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let activeSubscribers = 0;

function ensureConnected() {
  if (eventSource || typeof window === 'undefined' || activeSubscribers <= 0) return;

  const es = new EventSource(`${getApiBaseUrl(window.location.pathname)}/events`);
  eventSource = es;

  const eventTypes: LiveEventType[] = [
    'waha:status',
    'tracking:update',
    'conversations:update',
    'conversations:presence',
    'conversations:ai_typing',
    'calls:incoming',
    'calls:update',
    'calls:signal',
    'license:update',
    'sla:breach',
    'csat:low',
    'posts:update',
    'contacts:update',
  ];

  eventTypes.forEach((eventType) => {
    es.addEventListener(eventType, (evt: MessageEvent) => {
      let parsed: any = {};
      try {
        parsed = JSON.parse(evt.data || '{}');
      } catch {
        parsed = {};
      }
      const set = listeners.get(eventType);
      if (set) {
        set.forEach((fn) => {
          try {
            fn(parsed);
          } catch {
            // Isolate listener errors
          }
        });
      }
    });
  });

  es.onerror = () => {
    es.close();
    if (eventSource === es) {
      eventSource = null;
    }
    if (activeSubscribers > 0 && !reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        ensureConnected();
      }, 3000);
    }
  };
}

function maybeDisconnect() {
  if (activeSubscribers > 0) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
}

export function disconnectLiveEvents(): void {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
}

export function reconnectLiveEvents(): void {
  disconnectLiveEvents();
  if (activeSubscribers > 0) {
    ensureConnected();
  }
}

export function subscribeLiveEvent(eventType: LiveEventType, listener: LiveListener): () => void {
  let set = listeners.get(eventType);
  if (!set) {
    set = new Set();
    listeners.set(eventType, set);
  }
  const alreadyPresent = set.has(listener);
  set.add(listener);
  if (!alreadyPresent) {
    activeSubscribers += 1;
  }
  ensureConnected();

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    if (set?.delete(listener)) {
      activeSubscribers = Math.max(0, activeSubscribers - 1);
    }
    maybeDisconnect();
  };
}
