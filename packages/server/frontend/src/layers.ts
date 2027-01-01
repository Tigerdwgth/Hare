// z-index of the full-screen layers that sit next to each other at the page root or in <body>.
// Below them: the narrow-window sidebar (1000) with its menu button (1001). Above: ConfirmDialog 1100, FolderLaunch 1200,
// notices 1300, menus 3000, the strip behind the phone's status bar 4000 (mobile.html). A lazily loaded dialog passes the
// same value to LazyPanel's overlayZIndex.

/** The phone's settings: over the shell and its pages (LazyPage), under every dialog. */
export const PAGE_LAYER = 1000;
/**
 * Padding of a full-screen phone page: position fixed leaves the shell's padding, so the page keeps clear of a camera at the side itself.
 * Its .page-header (mobile.html) makes the room at the top, its last bar or its scroll area the room at the bottom, each in its own colour.
 */
export const SIDE_INSETS = '0 var(--safe-right) 0 var(--safe-left)';
export const DIALOG_LAYER = 1010;
/** Opened from the load suggestions inside the Machines and Settings dialogs. */
export const MIGRATE_LAYER = 1050;
/**
 * An overlay over the whole visible page. `inset: 0` would reach down to the layout viewport, which stays as it is when
 * the phone's keyboard opens: the bottom of a sheet, or half of a centred dialog, would be behind the keyboard.
 */
export const OVERLAY = { position: 'fixed', top: 0, left: 0, right: 0, height: 'var(--app-height)' } as const;
