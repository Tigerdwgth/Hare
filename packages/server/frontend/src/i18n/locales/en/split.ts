import type { DomainShape } from '../../types';
import type zh from '../zh-CN/split';

const en: DomainShape<typeof zh> = {
  start: 'Split view',
  startTitle: 'Split view: a second session or page beside this one',
  openBeside: 'Open in split view',
  swap: 'Swap sides',
  close: 'Close this side',
  closeTitle: 'Close this side. The session keeps running',
  toTerminal: 'Back to the terminal',
  otherSide: 'On the other side',
  emptyTitle: 'What goes on this side?',
  emptyHint: 'Click a session or project to open it here',
  divider: 'Width of the two sides: drag or use the Left/Right arrow keys',
  dividerTitle: 'Drag to resize, double-click for equal halves, drag to the edge to close that side',
  releaseToClose: 'Release to close this side',
  dropLeft: 'Open on the left: {title}',
  dropRight: 'Open on the right: {title}',
  tabletDivider: 'Border between the two sides: drag it to an edge to close that side',
  pairTitle: 'Pair the two: opening either one opens both',
  unpairTitle: 'Undo the pair',
  paired: 'Paired: opening either one opens both',
  unpaired: 'No longer paired',
};

export default en;
