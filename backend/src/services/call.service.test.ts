import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildEphemeralCoturnCredential,
  buildPublicCallUrl,
  buildCallAnalytics,
  callSignalHub,
  checkAndTouchWahaInboundCooldown,
  computeCallFeedbackSubmission,
  DEFAULT_CALL_CONFIG,
  DEFAULT_CALL_FEEDBACK_SURVEY,
  extractMetaPermissionReplies,
  extractMetaWebhookCallEvents,
  formatCallDuration,
  isCallExcludedFromMetrics,
  pickBestPublicCallBaseUrl,
  renderCallTemplate,
  resetWahaInboundCooldownForTests,
  resolveChannelCallCapabilities,
  sanitizeCallConfig,
} from './call.service';
import { REQUIRED_WAHA_WEBHOOK_EVENTS } from './waha.service';

test('resolveChannelCallCapabilities adapts accurately per channel, permission, and group status', () => {
  // 1. WhatsApp Official (Meta Cloud API) without granted permission
  const metaNone = resolveChannelCallCapabilities({
    channel: 'WHATSAPP_CLOUD',
    callConfig: DEFAULT_CALL_CONFIG,
    metaPermissionStatus: null,
  });
  assert.equal(metaNone.enabled, true);
  assert.equal(metaNone.voiceOutbound.mode, 'META_CLOUD');
  assert.equal(metaNone.voiceOutbound.fallbackMode, 'WEBRTC_ROOM');
  assert.equal(metaNone.voiceOutbound.requiresPermission, true);
  assert.equal(metaNone.voiceOutbound.permissionStatus, 'NONE');
  assert.equal(metaNone.voiceInbound.mode, 'META_CLOUD');
  assert.equal(metaNone.videoOutbound.supported, true);
  assert.equal(metaNone.videoOutbound.mode, 'WEBRTC_ROOM');

  // 2. WhatsApp Official with expired permission flips to EXPIRED
  const metaExpired = resolveChannelCallCapabilities({
    channel: 'WHATSAPP_CLOUD',
    callConfig: DEFAULT_CALL_CONFIG,
    metaPermissionStatus: 'GRANTED',
    metaPermissionExpiresAt: new Date(Date.now() - 60_000),
  });
  assert.equal(metaExpired.voiceOutbound.permissionStatus, 'EXPIRED');

  // 3. WhatsApp WAHA uses WebRTC Room with inbound auto-redirect
  const wahaCaps = resolveChannelCallCapabilities({
    channel: 'WHATSAPP',
    callConfig: DEFAULT_CALL_CONFIG,
  });
  assert.equal(wahaCaps.voiceOutbound.mode, 'WEBRTC_ROOM');
  assert.equal(wahaCaps.voiceOutbound.requiresPermission, false);
  assert.equal(wahaCaps.voiceInbound.autoRedirectLink, true);
  assert.equal(wahaCaps.videoOutbound.supported, true);

  // 4. Instagram / Telegram supports outbound voice & video via WebRTC link
  const igCaps = resolveChannelCallCapabilities({
    channel: 'INSTAGRAM',
    callConfig: DEFAULT_CALL_CONFIG,
  });
  assert.equal(igCaps.enabled, true);
  assert.equal(igCaps.voiceOutbound.mode, 'WEBRTC_ROOM');
  assert.equal(igCaps.voiceInbound.supported, false);
  assert.equal(igCaps.videoOutbound.supported, true);

  // 5. Group chats allow multi-participant WebRTC room voice & video calls
  const groupCaps = resolveChannelCallCapabilities({
    channel: 'WHATSAPP',
    isGroup: true,
    callConfig: DEFAULT_CALL_CONFIG,
  });
  assert.equal(groupCaps.enabled, true);
  assert.equal(groupCaps.isGroup, true);
  assert.equal(groupCaps.voiceOutbound.supported, true);
  assert.equal(groupCaps.voiceOutbound.mode, 'WEBRTC_ROOM');
  assert.equal(groupCaps.videoOutbound.supported, true);
  assert.equal(groupCaps.videoOutbound.mode, 'WEBRTC_ROOM');
  assert.equal(groupCaps.voiceInbound.supported, false);

  const metaGroupCaps = resolveChannelCallCapabilities({
    channel: 'WHATSAPP_CLOUD',
    isGroup: true,
    callConfig: DEFAULT_CALL_CONFIG,
  });
  assert.equal(metaGroupCaps.enabled, true);
  assert.equal(metaGroupCaps.voiceOutbound.mode, 'WEBRTC_ROOM');
});

test('sanitizeCallConfig clamps timeouts, preserves TURN credentials, and falls back safely', () => {
  const cfg = sanitizeCallConfig({
    enabled: true,
    allowVideoCall: false,
    metaRingTimeoutSeconds: 99,
    guestLinkExpiryMinutes: 2,
    publicBaseUrl: 'https://crm.example.com///',
    iceServers: [
      { urls: 'turn:turn.example.com:3478', username: 'u1', credential: 'p1' },
      { urls: '' },
    ],
  });

  assert.equal(cfg.allowVideoCall, false);
  assert.equal(cfg.autoSendCsatOnCallEnd, true);
  assert.equal(cfg.metaRingTimeoutSeconds, 30);
  assert.equal(cfg.guestLinkExpiryMinutes, 5);
  assert.equal(cfg.publicBaseUrl, 'https://crm.example.com');
  assert.equal(cfg.iceServers.length, 1);
  assert.equal(cfg.iceServers[0].urls, 'turn:turn.example.com:3478');
  assert.equal(cfg.iceServers[0].username, 'u1');

  const disabledAutoCsat = sanitizeCallConfig({ autoSendCsatOnCallEnd: false });
  assert.equal(disabledAutoCsat.autoSendCsatOnCallEnd, false);
  assert.equal(cfg.feedbackSurvey.criteria.length, 3);

  const customSurveyCfg = sanitizeCallConfig({
    feedbackSurvey: {
      greetingText: 'Nilai panggilan kami',
      requireFeedbackOnLow: true,
      criteria: [
        { key: 'suara', label: 'Kejernihan Suara', required: true, isActive: true },
        { key: '', label: '' },
      ],
    },
  });
  assert.equal(customSurveyCfg.feedbackSurvey.greetingText, 'Nilai panggilan kami');
  assert.equal(customSurveyCfg.feedbackSurvey.requireFeedbackOnLow, true);
  assert.equal(customSurveyCfg.feedbackSurvey.criteria.length, 1);
  assert.equal(customSurveyCfg.feedbackSurvey.criteria[0].key, 'suara');

  assert.equal(
    buildPublicCallUrl('https://crm.example.com/call/', 'tok_abc'),
    'https://crm.example.com/call?token=tok_abc'
  );
  assert.equal(
    renderCallTemplate('Halo {nama}, gabung {tipe_panggilan}: {link_panggilan}', {
      nama: 'Budi',
      tipe_panggilan: 'Video Call',
      link_panggilan: 'https://crm.example.com/call?token=1',
    }),
    'Halo Budi, gabung Video Call: https://crm.example.com/call?token=1'
  );
  assert.equal(formatCallDuration(125), '02:05');
});

test('computeCallFeedbackSubmission validates required criteria, low-score feedback, and computes scores', () => {
  assert.throws(
    () =>
      computeCallFeedbackSubmission({
        survey: DEFAULT_CALL_FEEDBACK_SURVEY,
        criteriaScores: { audio_video_quality: 5 },
      }),
    /wajib diisi/i
  );

  assert.throws(
    () =>
      computeCallFeedbackSubmission({
        survey: { ...DEFAULT_CALL_FEEDBACK_SURVEY, requireFeedbackOnLow: true },
        criteriaScores: { audio_video_quality: 1, agent_hospitality: 2 },
        comment: '',
      }),
    /alasan penilaian/i
  );

  const res = computeCallFeedbackSubmission({
    survey: DEFAULT_CALL_FEEDBACK_SURVEY,
    criteriaScores: { audio_video_quality: 5, agent_hospitality: 4, solution_clarity: 5 },
    comment: 'Jelas dan ramah',
  });
  assert.equal(res.overallScore, 4.7);
  assert.equal(res.rating, 5);
  assert.equal(res.details.length, 3);
});

test('buildCallAnalytics aggregates byMediaType and byCriteria accurately', () => {
  const now = new Date();
  const analytics = buildCallAnalytics([
    {
      id: 'c1',
      channel: 'WHATSAPP',
      mediaType: 'VOICE',
      direction: 'INBOUND',
      status: 'ENDED',
      answeredAt: now,
      durationSec: 120,
      agentName: 'Rina',
      contactName: 'Andi',
      feedbackRating: 5,
      feedbackOverallScore: 4.5,
      criteriaDetails: [
        { key: 'audio_video_quality', label: 'Kualitas Suara / Video', score: 5 },
        { key: 'agent_hospitality', label: 'Keramahan Agen', score: 4 },
      ],
      feedbackComment: 'Bagus',
      feedbackSubmittedAt: now,
      startedAt: now,
    },
    {
      id: 'c2',
      channel: 'INSTAGRAM',
      mediaType: 'VIDEO',
      direction: 'OUTBOUND',
      status: 'ENDED',
      answeredAt: now,
      durationSec: 180,
      agentName: 'Rina',
      contactName: 'Budi',
      feedbackRating: 4,
      feedbackOverallScore: 4,
      criteriaDetails: [
        { key: 'audio_video_quality', label: 'Kualitas Suara / Video', score: 3 },
      ],
      feedbackComment: null,
      feedbackSubmittedAt: now,
      startedAt: now,
    },
  ]);

  assert.equal(analytics.byMediaType.VOICE.avgRating, 4.5);
  assert.equal(analytics.byMediaType.VIDEO.avgRating, 4);
  assert.equal(analytics.avgRating, 4.3);
  assert.equal(analytics.byCriteria.length, 2);
  const qualityCrit = analytics.byCriteria.find((c) => c.key === 'audio_video_quality');
  assert.equal(qualityCrit?.avgScore, 4);
  assert.equal(qualityCrit?.count, 2);
  assert.equal(analytics.recentFeedback[0].criteriaDetails.length > 0, true);
});

test('extractMetaWebhookCallEvents and extractMetaPermissionReplies parse Cloud API payloads accurately', () => {
  const callEvents = extractMetaWebhookCallEvents({
    calls: [
      {
        id: 'wacid.12345',
        from: '628123456789',
        to: '628999888777',
        event: 'connect',
        direction: 'USER_INITIATED',
        session: {
          sdp_type: 'offer',
          sdp: 'v=0\r\no=- 123 2 IN IP4 127.0.0.1',
        },
      },
      {
        id: 'wacid.12345',
        event: 'terminate',
        status: 'COMPLETED',
      },
    ],
  });

  assert.equal(callEvents.length, 2);
  assert.equal(callEvents[0].callId, 'wacid.12345');
  assert.equal(callEvents[0].event, 'connect');
  assert.equal(callEvents[0].sdpType, 'offer');
  assert.ok(callEvents[0].sdp?.startsWith('v=0'));
  assert.equal(callEvents[1].event, 'terminate');
  assert.equal(callEvents[1].status, 'COMPLETED');

  const permReplies = extractMetaPermissionReplies({
    messages: [
      {
        from: '628123456789',
        type: 'interactive',
        interactive: {
          type: 'call_permission_reply',
          call_permission_reply: {
            response: 'accept',
            expiration_timestamp: 1800000000,
          },
        },
      },
      {
        from: '628111222333',
        type: 'interactive',
        interactive: {
          type: 'call_permission_reply',
          call_permission_reply: {
            response: 'reject',
          },
        },
      },
    ],
  });

  assert.equal(permReplies.length, 2);
  assert.equal(permReplies[0].response, 'GRANTED');
  assert.equal(permReplies[0].expirationTimestamp, 1800000000);
  assert.equal(permReplies[1].response, 'REVOKED');
});

test('WAHA inbound call cooldown prevents duplicate auto-replies and webhook list includes call events', () => {
  resetWahaInboundCooldownForTests();
  const t0 = 1_700_000_000_000;
  assert.equal(checkAndTouchWahaInboundCooldown('c1', 'sales', '62812@c.us', t0), true);
  assert.equal(checkAndTouchWahaInboundCooldown('c1', 'sales', '62812@c.us', t0 + 10_000), false);
  assert.equal(checkAndTouchWahaInboundCooldown('c1', 'sales', '62812@c.us', t0 + 61_000), true);

  assert.equal(REQUIRED_WAHA_WEBHOOK_EVENTS.includes('call.received'), true);
  assert.equal(REQUIRED_WAHA_WEBHOOK_EVENTS.includes('call.accepted'), true);
  assert.equal(REQUIRED_WAHA_WEBHOOK_EVENTS.includes('call.rejected'), true);
});

test('callSignalHub buffers signals and replays them cleanly for late subscribers', () => {
  const callId = 'test-call-buffer-1';
  callSignalHub.clear(callId);

  callSignalHub.pushToGuest(callId, {
    kind: 'answer',
    sdp: 'v=0 answer',
    from: 'agent',
    sentAt: new Date().toISOString(),
  });

  const received: string[] = [];
  const unsub = callSignalHub.subscribeGuest(
    callId,
    (sig) => {
      received.push(`${sig.kind}:${sig.sdp || ''}`);
    },
    true
  );

  callSignalHub.pushToGuest(callId, {
    kind: 'ice',
    candidate: { candidate: 'cand1' },
    from: 'agent',
    sentAt: new Date().toISOString(),
  });

  unsub();
  callSignalHub.clear(callId);

  assert.deepEqual(received, ['answer:v=0 answer', 'ice:']);
});

test('pickBestPublicCallBaseUrl prefers live CRM domain over legacy csat_base_url and skips internal hosts', () => {
  // 1. Live browser domain (crm.reneo.my.id) beats stale csat_base_url (panel.reneo.my.id/app/reneo-crm)
  assert.equal(
    pickBestPublicCallBaseUrl({
      configuredCallBaseUrl: '',
      clientBaseUrl: 'https://crm.reneo.my.id/',
      requestBaseUrl: 'http://backend:5000',
      csatBaseUrl: 'https://panel.reneo.my.id/app/reneo-crm',
    }),
    'https://crm.reneo.my.id'
  );

  // 2. Inbound WAHA webhook with internal host falls back to detectedCallBaseUrl before csat_base_url
  assert.equal(
    pickBestPublicCallBaseUrl({
      configuredCallBaseUrl: '',
      requestBaseUrl: 'http://backend:5000',
      detectedCallBaseUrl: 'https://crm.reneo.my.id',
      csatBaseUrl: 'https://panel.reneo.my.id/app/reneo-crm',
    }),
    'https://crm.reneo.my.id'
  );

  // 3. Explicit Call Settings publicBaseUrl overrides browser origin when valid public URL
  assert.equal(
    pickBestPublicCallBaseUrl({
      configuredCallBaseUrl: 'https://call.company.id',
      clientBaseUrl: 'https://crm.reneo.my.id',
      csatBaseUrl: 'https://panel.reneo.my.id/app/reneo-crm',
    }),
    'https://call.company.id'
  );
});

test('buildCallAnalytics aggregates answer rate, durations, ratings per channel/agent, and recent feedback', () => {
  const t = (iso: string) => new Date(iso);
  const analytics = buildCallAnalytics([
    {
      id: 'c1', channel: 'WHATSAPP', mediaType: 'VOICE', direction: 'OUTBOUND', status: 'ENDED',
      answeredAt: t('2026-12-01T01:00:00Z'), durationSec: 120, agentName: 'Sari', contactName: 'Budi',
      feedbackRating: 5, feedbackComment: 'Cepat dan jelas', feedbackSubmittedAt: t('2026-12-01T01:03:00Z'),
      startedAt: t('2026-12-01T00:59:00Z'),
    },
    {
      id: 'c2', channel: 'WHATSAPP_CLOUD', mediaType: 'VIDEO', direction: 'INBOUND', status: 'ENDED',
      answeredAt: t('2026-12-01T02:00:00Z'), durationSec: 60, agentName: 'Sari', contactName: 'Ani',
      feedbackRating: 3, feedbackComment: null, feedbackSubmittedAt: t('2026-12-01T02:02:00Z'),
      startedAt: t('2026-12-01T01:59:00Z'),
    },
    {
      id: 'c3', channel: 'WHATSAPP', mediaType: 'VOICE', direction: 'INBOUND', status: 'MISSED',
      answeredAt: null, durationSec: 0, agentName: null, contactName: 'Dewi',
      feedbackRating: null, feedbackComment: null, feedbackSubmittedAt: null,
      startedAt: t('2026-12-01T03:00:00Z'),
    },
  ]);

  assert.equal(analytics.total, 3);
  assert.equal(analytics.answered, 2);
  assert.equal(analytics.missed, 1);
  assert.equal(analytics.answerRate, 66.7);
  assert.equal(analytics.avgDurationSec, 90);
  assert.equal(analytics.totalDurationSec, 180);
  assert.equal(analytics.voiceCount, 2);
  assert.equal(analytics.videoCount, 1);
  assert.equal(analytics.feedbackCount, 2);
  assert.equal(analytics.feedbackRate, 100);
  assert.equal(analytics.avgRating, 4);
  assert.equal(analytics.distribution[5], 1);
  assert.equal(analytics.distribution[3], 1);

  const wa = analytics.byChannel.find((c) => c.channel === 'WHATSAPP');
  assert.equal(wa?.count, 2);
  assert.equal(wa?.avgRating, 5);
  const sari = analytics.byAgent.find((a) => a.agentName === 'Sari');
  assert.equal(sari?.count, 2);
  assert.equal(sari?.avgRating, 4);
  assert.equal(analytics.recentFeedback[0].id, 'c2');

  const empty = buildCallAnalytics([], 2);
  assert.equal(empty.total, 0);
  assert.equal(empty.excludedCount, 2);
  assert.equal(empty.avgRating, null);
  assert.equal(empty.answerRate, 0);

  assert.equal(isCallExcludedFromMetrics({ convExclude: true }), true);
  assert.equal(isCallExcludedFromMetrics({ contactExclude: true }), true);
  assert.equal(isCallExcludedFromMetrics({ convIsGroup: true }), true);
  assert.equal(isCallExcludedFromMetrics({ convExternalThreadId: '120363001@g.us' }), true);
  assert.equal(
    isCallExcludedFromMetrics({
      convExclude: false,
      contactExclude: false,
      convIsGroup: false,
      convExternalThreadId: '628123456@c.us',
    }),
    false
  );
});

test('callSignalHub clearRoomForRejoin wipes stale offers/ICE and emitToGuestOnly notifies without buffering', () => {
  const callId = 'test-call-rejoin-1';
  callSignalHub.clear(callId);

  callSignalHub.pushToGuest(callId, {
    kind: 'answer',
    sdp: 'v=0 stale-answer',
    from: 'agent',
    sentAt: new Date().toISOString(),
  });
  callSignalHub.pushToAgent(callId, 'company-1', {
    kind: 'offer',
    sdp: 'v=0 stale-offer',
    from: 'guest',
    sentAt: new Date().toISOString(),
  });

  assert.equal(callSignalHub.getBufferedForGuest(callId).length, 1);
  assert.equal(callSignalHub.getBufferedForAgent(callId).length, 1);

  callSignalHub.clearRoomForRejoin(callId);
  assert.equal(callSignalHub.getBufferedForGuest(callId).length, 0);
  assert.equal(callSignalHub.getBufferedForAgent(callId).length, 0);

  const liveReceived: string[] = [];
  const unsub = callSignalHub.subscribeGuest(
    callId,
    (sig) => {
      liveReceived.push(sig.kind);
    },
    true
  );

  callSignalHub.emitToGuestOnly(callId, {
    kind: 'rejoin',
    mediaType: 'VIDEO',
    from: 'agent',
    sentAt: new Date().toISOString(),
  });

  assert.deepEqual(liveReceived, ['rejoin']);
  assert.equal(callSignalHub.getBufferedForGuest(callId).length, 0);

  unsub();
  callSignalHub.clear(callId);
});

test('callSignalHub supports multi-participant group roster, targeted peer routing, and partial leave', () => {
  const callId = 'test-group-room-1';
  callSignalHub.clear(callId);

  const now = new Date().toISOString();
  callSignalHub.upsertParticipant(callId, {
    participantId: 'agent',
    role: 'agent',
    displayName: 'CS Budi',
    joinedAt: now,
    videoEnabled: true,
  });
  callSignalHub.upsertParticipant(callId, {
    participantId: 'guest_a',
    role: 'guest',
    displayName: 'Ani',
    joinedAt: now,
    videoEnabled: true,
  });
  const roster = callSignalHub.upsertParticipant(callId, {
    participantId: 'guest_b',
    role: 'guest',
    displayName: 'Candra',
    joinedAt: now,
    videoEnabled: false,
  });

  assert.equal(roster.length, 3);

  const receivedByA: string[] = [];
  const receivedByB: string[] = [];
  const unsubA = callSignalHub.subscribeGuest(
    callId,
    (sig) => receivedByA.push(`${sig.kind}:${sig.fromParticipantId || ''}:${sig.toParticipantId || ''}`),
    true,
    'guest_a'
  );
  const unsubB = callSignalHub.subscribeGuest(
    callId,
    (sig) => receivedByB.push(`${sig.kind}:${sig.fromParticipantId || ''}:${sig.toParticipantId || ''}`),
    true,
    'guest_b'
  );

  // Targeted signal from guest_b to guest_a should ONLY reach guest_a
  callSignalHub.pushToParticipant(callId, 'guest_a', {
    kind: 'offer',
    sdp: 'v=0 offer-to-a',
    from: 'guest',
    fromParticipantId: 'guest_b',
    toParticipantId: 'guest_a',
    sentAt: now,
  });

  // Agent sends targeted signal to guest_b -> should ONLY reach guest_b
  callSignalHub.pushToGuest(callId, {
    kind: 'answer',
    sdp: 'v=0 answer-to-b',
    from: 'agent',
    fromParticipantId: 'agent',
    toParticipantId: 'guest_b',
    sentAt: now,
  });

  assert.deepEqual(receivedByA, ['offer:guest_b:guest_a']);
  assert.deepEqual(receivedByB, ['answer:agent:guest_b']);

  // State toggle updates roster cleanly
  const updated = callSignalHub.updateParticipantState(callId, 'guest_a', {
    muted: true,
    screenSharing: true,
  });
  assert.equal(updated?.muted, true);
  assert.equal(updated?.screenSharing, true);

  // One guest leaves -> others remain active in roster
  const afterLeave = callSignalHub.removeParticipant(callId, 'guest_a');
  assert.equal(afterLeave.removed?.displayName, 'Ani');
  assert.equal(afterLeave.participants.map((p) => p.participantId).join(','), 'agent,guest_b');

  unsubA();
  unsubB();
  callSignalHub.clear(callId);
});

test('buildEphemeralCoturnCredential generates HMAC-SHA1 time-limited TURN credentials', () => {
  const cred = buildEphemeralCoturnCredential('super-secret', 3600, 1700000000);
  assert.equal(cred.username, '1700003600:crm');
  assert.ok(cred.credential.length >= 20);
  // Deterministic for same inputs
  const cred2 = buildEphemeralCoturnCredential('super-secret', 3600, 1700000000);
  assert.equal(cred.credential, cred2.credential);
});
