export const EXTERNAL_FRAME_SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads';

export type ExternalFramePolicy = { allowed: true; notice?: 'private_address' | 'unverified' }
  | { allowed: false; reason: 'self' | 'mixed_content' | 'frame_policy' | 'invalid_url' };

export function localFramePolicy(value: string, origin: string): ExternalFramePolicy | null {
  const url = new URL(value), dashboard = new URL(origin);
  if (url.origin === dashboard.origin) return { allowed: false, reason: 'self' };
  if (dashboard.protocol === 'https:' && url.protocol === 'http:') return { allowed: false, reason: 'mixed_content' };
  return null;
}
