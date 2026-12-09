export interface SanitizeUrlOptions {
  allowRelative?: boolean;
  allowDataMedia?: boolean;
  allowBlob?: boolean;
  allowMailto?: boolean;
}

const SAFE_DATA_MEDIA_RE =
  /^data:(image\/(png|jpeg|jpg|webp|gif|bmp|avif)|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+);base64,[a-zA-Z0-9+/=\s]+$/i;

/**
 * Validates URLs before passing to <a href>, <img src>, or window.open.
 * Blocks javascript:, vbscript:, data:text/html, data:image/svg+xml, protocol-relative //, etc.
 */
export function sanitizeSafeUrl(
  raw: string | null | undefined,
  opts: SanitizeUrlOptions = {}
): string | null {
  const {
    allowRelative = true,
    allowDataMedia = false,
    allowBlob = false,
    allowMailto = false,
  } = opts;

  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;

  // Reject ASCII control characters that browsers strip during URL parsing
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code <= 31 || code === 127) {
      return null;
    }
  }

  // Relative paths (/api/..., ./assets/...) without protocol-relative //
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return allowRelative ? trimmed : null;
  }
  if (trimmed.startsWith('./') || trimmed.startsWith('../')) {
    return allowRelative ? trimmed : null;
  }

  const lower = trimmed.toLowerCase();

  if (lower.startsWith('blob:')) {
    return allowBlob ? trimmed : null;
  }

  if (lower.startsWith('data:')) {
    if (!allowDataMedia) return null;
    return SAFE_DATA_MEDIA_RE.test(trimmed) ? trimmed : null;
  }

  if (lower.startsWith('mailto:')) {
    return allowMailto ? trimmed : null;
  }

  if (lower.startsWith('http://') || lower.startsWith('https://')) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.toString();
      }
      return null;
    } catch {
      return null;
    }
  }

  return null;
}
