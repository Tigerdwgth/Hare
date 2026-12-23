import type { ITerminalAddon, Terminal } from '@xterm/xterm';

/** The options Hare sets. The addon's README lists the rest. */
export interface ImageAddonOptions {
  enableSizeReports?: boolean;
  showPlaceholder?: boolean;
  sixelSupport?: boolean;
  iipSupport?: boolean;
  /** Decoded images kept per terminal, in MB. */
  storageLimit?: number;
}
export class ImageAddon implements ITerminalAddon {
  constructor(options?: ImageAddonOptions);
  activate(terminal: Terminal): void;
  dispose(): void;
}
