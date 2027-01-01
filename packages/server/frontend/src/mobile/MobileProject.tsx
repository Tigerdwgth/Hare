import type { ComponentProps } from 'react';
import type FolderProjectPanel from '../FolderProjectPanel';
import { SIDE_INSETS } from '../layers';
import { lazyPanel } from '../lazy-chunk';
import { LazyPage } from '../LazyPanel';
import { useTheme } from '../theme';

const Panel = lazyPanel(() => import('../FolderProjectPanel'));

/** 项目页，盖住手机的整个屏幕，或者平板的一半（docs/split-view.md） */
export default function MobileProject({ onClose, ...panel }: Pick<ComponentProps<typeof FolderProjectPanel>, 'folder' | 'initialVisit' | 'page' | 'token' | 'panelHistories' | 'onLaunch'> & { onClose: () => void }) {
  const T = useTheme();
  return <LazyPage data-project-page onBack={onClose} style={{ padding: SIDE_INSETS, background: T.bgBase }}>
    <Panel key={panel.folder.id} {...panel} mobile onClose={onClose} />
  </LazyPage>;
}
