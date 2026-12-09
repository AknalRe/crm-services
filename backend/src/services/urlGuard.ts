import dns from 'node:dns/promises';
import net from 'node:net';

/** True bila IP termasuk loopback/privat/link-local/CGNAT/metadata/reserved. */
export function isPrivateOrReservedIp(ip: string): boolean {
  const v = net.isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (v === 6) {
    const l = ip.toLowerCase();
    if (l === '::' || l === '::1') return true;
    const mapped = l.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateOrReservedIp(mapped[1]);
    if (/^f[cd]/.test(l)) return true;
    if (/^fe[89ab]/.test(l)) return true;
    return false;
  }
  return true;
}

/** Validasi URL eksternal (http/https, host publik). Melempar Error bila tidak aman. */
export async function assertSafeExternalUrl(raw: string): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('URL tidak valid');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Hanya http/https yang diizinkan');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) {
    throw new Error('Host tidak diizinkan');
  }
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) throw new Error('Alamat privat tidak diizinkan');
    return u;
  }
  const addrs = await dns.lookup(host, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivateOrReservedIp(a.address))) {
    throw new Error('Host mengarah ke alamat privat');
  }
  return u;
}
