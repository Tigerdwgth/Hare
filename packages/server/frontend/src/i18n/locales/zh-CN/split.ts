import type { Domain } from '../../types';

export default {
  start: '分屏',
  startTitle: '分屏：旁边再放一个会话或页面',
  openBeside: '分屏打开',
  swap: '左右对调',
  close: '收起这一半',
  closeTitle: '收起这一半，会话照常运行',
  toTerminal: '回到终端',
  otherSide: '在另一半',
  emptyTitle: '这一半放什么？',
  emptyHint: '点一个会话或项目，就放在这里',
  divider: '左右两边的宽度：拖动或用左右方向键调整',
  dividerTitle: '拖动调整宽度，双击各一半，拖到边上收起那一边',
  releaseToClose: '松手收起这一边',
  dropLeft: '放在左边：{title}',
  dropRight: '放在右边：{title}',
  tabletDivider: '左右两半的分界：拖到边上收起那一边',
  pairTitle: '配成一对：以后打开其中一个，两个一起打开',
  unpairTitle: '拆开这一对',
  paired: '已配成一对：以后打开其中一个，两个一起打开',
  unpaired: '已拆开',
} as const satisfies Domain;
