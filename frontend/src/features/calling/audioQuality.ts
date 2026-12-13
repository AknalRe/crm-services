export function buildOptimalAudioConstraints(audioDeviceId?: string): MediaTrackConstraints {
  const base: MediaTrackConstraints = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    channelCount: { ideal: 1 },
    sampleRate: { ideal: 48000 },
    sampleSize: { ideal: 16 },
  };
  if (audioDeviceId) {
    base.deviceId = { exact: audioDeviceId };
  }
  return base;
}

/**
 * Enhances Opus SDP fmtp parameters (FEC, DTX disabled, wideband 48kHz, higher bitrate)
 * for clearer voice transmission over variable mobile/WiFi networks.
 */
export function enhanceOpusSdp(sdp: string, maxAverageBitrate = 64000): string {
  if (!sdp || typeof sdp !== 'string') return sdp;
  const lines = sdp.split(/\r?\n/);
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';

  let opusPt: string | null = null;
  for (const line of lines) {
    const m = /^a=rtpmap:(\d+)\s+opus\/48000/i.exec(line.trim());
    if (m) {
      opusPt = m[1];
      break;
    }
  }
  if (!opusPt) return sdp;

  const desiredParams: Record<string, string> = {
    useinbandfec: '1',
    usedtx: '0',
    maxplaybackrate: '48000',
    'sprop-maxcapturerate': '48000',
    maxaveragebitrate: String(maxAverageBitrate),
    minptime: '10',
  };

  let fmtpIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].startsWith(`a=fmtp:${opusPt} `)) {
      fmtpIndex = i;
      break;
    }
  }

  if (fmtpIndex >= 0) {
    const prefix = `a=fmtp:${opusPt} `;
    const rawParams = lines[fmtpIndex].slice(prefix.length).trim();
    const paramMap = new Map<string, string>();
    for (const part of rawParams.split(';')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx > 0) {
        paramMap.set(trimmed.slice(0, eqIdx).trim().toLowerCase(), trimmed.slice(eqIdx + 1).trim());
      }
    }
    for (const [k, v] of Object.entries(desiredParams)) {
      paramMap.set(k, v);
    }
    const merged = Array.from(paramMap.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join(';');
    lines[fmtpIndex] = `${prefix}${merged}`;
  } else {
    const rtpmapIdx = lines.findIndex((l) => l.startsWith(`a=rtpmap:${opusPt} `));
    if (rtpmapIdx >= 0) {
      const merged = Object.entries(desiredParams)
        .map(([k, v]) => `${k}=${v}`)
        .join(';');
      lines.splice(rtpmapIdx + 1, 0, `a=fmtp:${opusPt} ${merged}`);
    }
  }

  return lines.join(eol);
}

/**
 * Configures audio RTCRtpSender with speech content hint, high network priority,
 * and higher maxBitrate for clearer voice.
 */
export async function tuneAudioSender(
  sender: RTCRtpSender | null | undefined,
  maxBitrate = 96_000
): Promise<void> {
  if (!sender) return;
  try {
    if (sender.track && 'contentHint' in sender.track) {
      sender.track.contentHint = 'speech';
    }
  } catch {
    // ignore unsupported contentHint
  }

  if (typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') {
    return;
  }
  try {
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) {
      params.encodings = [{}];
    }
    params.encodings[0] = {
      ...params.encodings[0],
      maxBitrate,
      priority: 'high',
      networkPriority: 'high',
    } as RTCRtpEncodingParameters;
    await sender.setParameters(params);
  } catch {
    // Some browsers reject audio setParameters; safe to ignore
  }
}

/**
 * Box-averaging low-pass anti-aliasing resampler from Float32Array to Int16Array.
 * Prevents metallic aliasing noise when downsampling 48kHz mic audio to 24kHz/16kHz PCM.
 */
export function downsampleWithAntiAliasing(
  input: Float32Array,
  sourceRate: number,
  targetRate: number
): Int16Array {
  if (sourceRate <= targetRate || sourceRate <= 0 || targetRate <= 0) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      const s = Math.max(-1, Math.min(1, input[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }

  const ratio = sourceRate / targetRate;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLen);

  let offsetBuffer = 0;
  for (let i = 0; i < outLen; i += 1) {
    const nextOffsetBuffer = Math.min(input.length, Math.round((i + 1) * ratio));
    let accum = 0;
    let count = 0;
    for (let j = offsetBuffer; j < nextOffsetBuffer; j += 1) {
      accum += input[j];
      count += 1;
    }
    const sample = count > 0 ? accum / count : input[Math.min(input.length - 1, offsetBuffer)];
    const clamped = Math.max(-1, Math.min(1, sample));
    out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    offsetBuffer = nextOffsetBuffer;
  }

  return out;
}
