import { Suspense } from 'react';
import { ChunkErrorBoundary } from './LazyPanel';
import { lazyPanel } from './lazy-chunk';
import type { Props } from './AccountQuotaFloat';

// 额度条要等第一份额度快照到了才出现，不必进首屏：有账号时才拉浮条本体的分块。
// 分块拉不到（线上已换版本的旧页面）就不显示浮条，页面其余部分照常。
const FloatingQuota = lazyPanel(() => import('./AccountQuotaFloat'));

export default function AccountQuotaBar(props: Props) {
  return props.accounts.length > 0 && <ChunkErrorBoundary reloadPrompt={null}>
    <Suspense fallback={null}><FloatingQuota {...props}/></Suspense>
  </ChunkErrorBoundary>;
}
