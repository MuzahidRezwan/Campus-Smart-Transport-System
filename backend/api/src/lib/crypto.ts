import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function hmacHex(key: string | Buffer, value: string): string {
  return createHmac('sha256', key).update(value).digest('hex');
}

/** AES-256-GCM. Output: v1:<iv>:<tag>:<ciphertext>, all base64url. */
export function encrypt(key: Buffer, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ct.toString('base64url')].join(':');
}

export function decrypt(key: Buffer, payload: string): string {
  const [v, iv, tag, ct] = payload.split(':');
  if (v !== 'v1' || !iv || !tag || !ct) throw new Error('Unsupported ciphertext');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
}

/** Signs a compact URL-safe token (`[A-Za-z0-9_-]+`) for multi-instance demo handoffs and cookies. */
export function signStateless(key: Buffer, scope: string, payload: unknown, ttlSeconds: number): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const body = Buffer.from(JSON.stringify({ e: exp, p: payload }), 'utf8').toString('base64url');
  const tag = createHmac('sha256', key).update(`${scope}:${body}`).digest().subarray(0, 16).toString('base64url');
  return `${body}${tag}`;
}

export function verifyStateless<T = Record<string, unknown>>(key: Buffer, scope: string, token: string): T | null {
  if (token.length <= 22 || !/^[A-Za-z0-9_-]+$/.test(token)) return null;
  const body = token.slice(0, -22);
  const tag = token.slice(-22);
  const expected = createHmac('sha256', key).update(`${scope}:${body}`).digest().subarray(0, 16).toString('base64url');
  if (!safeEqual(tag, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { e?: number; p?: T };
    if (typeof parsed.e !== 'number' || parsed.e * 1000 <= Date.now()) return null;
    return (parsed.p as T) ?? null;
  } catch {
    return null;
  }
}
