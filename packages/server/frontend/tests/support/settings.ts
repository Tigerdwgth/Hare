import { act } from 'react';
import { vi } from 'vitest';
import { $, $$, must } from './dom';

const press = (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });

/** 桌面版：从侧栏的齿轮打开设置、切到 section 那一页。返回设置对话框。 */
export async function openSettings(host: ParentNode, section?: string): Promise<HTMLElement> {
  await press($(host, 'button.sidebar-btn:has([data-icon=settings])'));
  await act(() => vi.dynamicImportSettled());
  const dialog = must($$(host, '[role=dialog]').find(el => el.querySelector('[role=tablist]')), '设置');
  if (section) await press(must($$(dialog, '[role=tab]').find(el => el.textContent === section), section));
  return dialog;
}

/** 设置里 [这个][那个] 一行：值是 value 的那格 */
export const settingOption = (dialog: ParentNode, name: string, value: string | boolean) =>
  $(dialog, `[data-setting="${name}"] [data-value="${value}"]`);

/** 设置里 [这个][那个] 一行现在选中的值 */
export const settingValue = (dialog: ParentNode, name: string) =>
  $(dialog, `[data-setting="${name}"] [aria-checked=true]`).dataset.value;
