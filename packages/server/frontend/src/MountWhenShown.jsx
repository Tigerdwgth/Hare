import { useState } from 'react';

// 保存下来的标签在第一次露面之前不挂载：不建 xterm、不订阅 PTY。露过面之后一直挂着，
// 切走再切回来输出、选区、输入框都还在。桌面 TerminalPanel 与手机 MobileTerminal 共用。
export default function MountWhenShown({ visible, children }) {
  const [shown, setShown] = useState(visible);
  if (visible && !shown) setShown(true);
  return shown ? children : null;
}
