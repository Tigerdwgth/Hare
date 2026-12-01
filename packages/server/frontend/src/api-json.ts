import { t } from './i18n';
import { describeServerMessage } from './i18n/server-errors';

export async function readApiObject<T extends object>(response: Response, httpError = `HTTP ${response.status}`): Promise<T> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error(response.ok ? t('common.invalidResponse') : httpError);
  }
  if (!response.ok) {
    throw new Error(describeServerMessage(body && typeof body === 'object' ? body : null, httpError));
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error(t('common.invalidResponse'));
  return body as T;
}
