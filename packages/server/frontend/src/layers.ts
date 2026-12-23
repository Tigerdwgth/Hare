// z-index of the full-screen layers that sit next to each other at the page root or in <body>.
// Below them: the narrow-window sidebar (1000) with its menu button (1001). Above: ConfirmDialog 1100, FolderLaunch 1200,
// notices 1300, menus 3000. A lazily loaded dialog passes the same value to LazyPanel's overlayZIndex.

/** The phone's project page: over the shell, under every dialog. */
export const PAGE_LAYER = 1000;
export const DIALOG_LAYER = 1010;
/** Opened from the load suggestions inside the Machines and Settings dialogs. */
export const MIGRATE_LAYER = 1050;
