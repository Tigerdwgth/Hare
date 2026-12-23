// z-index of the full-screen layers that sit next to each other at the page root or in <body>.
// Below them: the narrow-window sidebar (1000) with its menu button (1001). Above: ConfirmDialog 1100, FolderLaunch 1200,
// notices 1300, menus 3000. A lazily loaded dialog passes the same value to LazyPanel's overlayZIndex.

/** The phone's project and profile pages: over the shell, under every dialog. */
export const PAGE_LAYER = 1000;
/** Padding of a full-screen phone page: position fixed leaves the shell's padding, so the page keeps clear of the notch itself. */
export const SAFE_AREA_PADDING = 'var(--safe-top) var(--safe-right) var(--safe-bottom) var(--safe-left)';
export const DIALOG_LAYER = 1010;
/** Opened from the load suggestions inside the Machines and Settings dialogs. */
export const MIGRATE_LAYER = 1050;
/**
 * An overlay over the whole visible page. `inset: 0` would reach down to the layout viewport, which stays as it is when
 * the phone's keyboard opens: the bottom of a sheet, or half of a centred dialog, would be behind the keyboard.
 */
export const OVERLAY = { position: 'fixed', top: 0, left: 0, right: 0, height: 'var(--app-height)' } as const;
/** Behind the phone's status bar, over every page and menu. */
export const STATUS_BAR_LAYER = 4000;
