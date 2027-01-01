// 把 xterm 挂到页面上：装图片插件，改掉几处内部行为。桌面版（TerminalPanel.jsx）与手机版（MobileTerminal.jsx）共用。
// 单独一个文件：terminal-io.js 首屏就会加载，图片插件只在打开终端时才下载。

import { ImageAddon } from '../vendor/xterm-addon-image/addon-image.mjs';
import { alignReplays } from './replay-seam';
import { followEnd } from './terminal-follow';

// WheelEvent has no gesture-end notification. A gap separates successive
// gestures even when the next one starts in the same direction.
const WHEEL_GESTURE_GAP_MS = 250;

export function openTerminal(term, host) {
  term.open(host);
  followEnd(term);
  alignReplays(term);
  // Codex 的图片（Kitty 协议）。尺寸查询不开：同一个会话可能有几个观众，各答一次就等于替用户多敲了字
  term.loadAddon(new ImageAddon({ enableSizeReports: false, showPlaceholder: false, sixelSupport: false, iipSupport: false, storageLimit: 64 }));
  const mouse = term._core._mouseService, { mouseStateService } = term._core;
  const consumeWheel = mouse._consumeWheelEvent.bind(mouse);
  let previousDirection = 0, previousTime = -Infinity;
  mouse._consumeWheelEvent = (event, height, dpr) => {
    const direction = Math.sign(event.deltaY);
    const fineWheel = mouseStateService.activeProtocol !== 'NONE' && event.deltaMode === WheelEvent.DOM_DELTA_PIXEL
      && direction !== 0 && Math.abs(event.deltaY) < 50 && !event.shiftKey && !event.ctrlKey && !event.altKey;
    const first = fineWheel && (direction !== previousDirection || event.timeStamp - previousTime > WHEEL_GESTURE_GAP_MS);
    previousDirection = fineWheel ? direction : 0;
    previousTime = event.timeStamp;
    if (first) mouse._wheelPartialScroll = 0;
    const steps = consumeWheel(event, height, dpr);
    if (first && steps === 0) {
      // Send one leading report. Count the distance for the next report from
      // here. xterm retains ownership of coordinates, encoding and sensitivity.
      mouse._wheelPartialScroll = 0;
      return direction;
    }
    return steps;
  };
  // xterm 6.1 scrolls on touch by itself. terminal-touch-scroll.js already does (per pixel, with wheel reports),
  // and both together would scroll twice.
  mouse._handleTouchChange = () => {};
  // xterm 6.0 requests a selection redraw on every buffer scroll. Its DOM
  // renderer replaces all rows even when both old and new selections are empty.
  // Only filter that no-op. A live selection must move with the viewport, and
  // the first clear must remove its highlights. Normal row refresh is separate.
  const renderService = term._core._renderService;
  const updateSelection = renderService.handleSelectionChanged.bind(renderService);
  let hadEndpoint = false;
  renderService.handleSelectionChanged = (start, end, columnMode) => {
    const hasEndpoint = Boolean(start || end);
    if (hasEndpoint || hadEndpoint) {
      updateSelection(start, end, columnMode);
      // The DOM renderer removes the overlay on clear, but keeps its old
      // endpoints for handleResize. Resizing must not resurrect that overlay.
      if (!start || !end) renderService._renderer.value._selectionRenderModel.clear();
    }
    hadEndpoint = hasEndpoint;
  };
}
