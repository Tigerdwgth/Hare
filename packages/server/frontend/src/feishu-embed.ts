import type { Failure } from './feishu';
export const DOC_COMPONENT_SDK = 'https://sf1-scmcdn-cn.feishucdn.com/obj/feishu-static/docComponentSdk/lib/1.0.13.js';
export interface ComponentAuth { appId: string; openId: string; signature: string; timestamp: number; nonceStr: string; url: string; jsApiList: string[] }
export function feishuDocumentUrl(value: string): URL | null {
  if (!URL.canParse(value, location.href)) return null;
  const url = new URL(value, location.href);
  return url.protocol === 'https:' && !url.username && !url.password && /(^|\.)feishu\.cn$/.test(url.hostname)
    && /^\/(?:drive\/)?(docx|wiki)\/[a-zA-Z0-9]+\/?$/.test(url.pathname) ? url : null;
}
interface ComponentOptions {
  config: { extensions: { content: { hyperlinkHandler: 'outer' } } };
  src: string; mount: HTMLElement; auth: ComponentAuth; size: { width: string; height: string }; theme: string;
  onAuthError: (error: unknown) => void; onError: (error: unknown) => void;
  onMountSuccess: () => void;
}
export interface DocComponent {
  start(): Promise<void>;
  destroy(): void;
  register(event: 'HYPERLINK_CLICK', handler: (link: { url: string }) => void): void;
  invoke(event: 'GET_SUITE_TITLE'): Promise<{code: number; data: string}>;
}
type Constructor = new (options: ComponentOptions) => DocComponent;
declare global { interface Window { DocComponentSdk?: Constructor } }
let loading: Promise<Constructor> | null = null;
export function loadDocComponent(): Promise<Constructor> {
  if (window.DocComponentSdk) return Promise.resolve(window.DocComponentSdk);
  if (!loading) loading = new Promise<Constructor>((resolve, reject) => {
    const script = document.createElement('script'); script.src = DOC_COMPONENT_SDK; script.async = true;
    const failed = () => {
      loading = null;
      script.remove();
      reject({ code: 'embed_sdk', params: {} });
    };
    script.onload = () => {
      if (window.DocComponentSdk) resolve(window.DocComponentSdk);
      else failed();
    };
    script.onerror = failed;
    document.head.append(script);
  });
  return loading;
}
export function componentFailure(error: unknown, auth = false): Failure {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'unknown';
  const detail = error instanceof Error ? error.message : typeof error === 'object' && error !== null && 'msg' in error ? String(error.msg) : String(error);
  const messages: Record<string, string> = {
    '-500': 'embed_timeout', '20452': 'embed_scope', '10407': 'embed_auth',
    '4': 'embed_permission', '1002': 'embed_missing', '1004': 'embed_missing', '-100': 'embed_unsupported',
  };
  let message = messages[code] ?? 'embed_load';
  if (auth) {
    message = 'embed_auth';
    if (/scope/i.test(detail)) message = 'embed_scope';
    else if (/domain/i.test(detail)) message = 'embed_domain';
  }
  return { code: message, params: { apiCode: code, detail } };
}
