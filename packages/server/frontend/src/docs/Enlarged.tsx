import { useCallback, useEffect, useState, type RefObject } from 'react';
import { useT } from '../i18n/react';
import { Icon } from '../icons';
import PreviewDialog from '../PreviewDialog';
import { useTheme } from '../theme';
import { enlarge, pictureAt, type Opened } from './enlarge';

/**
 * 手机、平板上点文档里的图或流程图，盖住整个窗口放大看。桌面版不接（浏览器自己能缩放），单独打开在窄窗口里的文档按手机排，也接。
 * 拿的是点下去那一刻的一份：agent 接着改文档，正看着的图不关、不跳。
 * @param props.within 文档正文那个框，和它一起挂上
 */
export default function Enlarged({ within }: { within: RefObject<HTMLElement | null> }) {
  const t = useT(), T = useTheme();
  const [opened, setOpened] = useState<Opened | null>(null);
  useEffect(() => {
    const body = within.current!;
    let hadSelection = false;
    const selecting = () => !getSelection()!.isCollapsed;
    const onPointerDown = () => { hadSelection = selecting(); };
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented) return;              // 点的是标着评论的字，去看那条评论了（AnnotationPanel.tsx）
      if (hadSelection || selecting()) return;     // 只是取消选择，或者鼠标刚拖着选了图里的字
      const picture = pictureAt(e);
      // 浏览器里两指放大着整页时不接：盖上来的只露出一角，也捏不小
      if (picture && visualViewport!.scale <= 1.01) setOpened(picture);
    };
    body.addEventListener('pointerdown', onPointerDown, true);
    body.addEventListener('click', onClick);
    return () => { body.removeEventListener('pointerdown', onPointerDown, true); body.removeEventListener('click', onClick); };
  }, [within]);
  const box = useCallback((element: HTMLDivElement | null) => {
    if (!element || !opened) return undefined;
    const holder = element.firstElementChild as HTMLElement;
    holder.replaceChildren(opened.copy);
    return enlarge(element, holder, opened);
  }, [opened]);
  const close = () => setOpened(null);
  return opened && (
    <PreviewDialog label={opened.label || t('docs.enlarged')} onClose={close} style={{ background: T.bgBase, color: T.textPrimary }}>
      <button type="button" className="enlarged-close" onClick={close} aria-label={t('common.close')}><Icon name="close" size={18} /></button>
      {/* 流程图在这里只是看，里面的链接在文档里点：在这儿点到、Tab 到、朗读软件念到，都会把整页换走 */}
      <div className="enlarged" tabIndex={0} ref={box}><div inert={opened.copy instanceof SVGElement} /></div>
    </PreviewDialog>
  );
}
