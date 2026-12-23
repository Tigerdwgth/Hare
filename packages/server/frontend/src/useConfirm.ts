import { createContext, useContext } from 'react';
import type { ConfirmRequest } from './ConfirmDialog';

/** Dashboard and MobileShell each show one ConfirmDialog and provide the function that opens it. */
export const ConfirmContext = createContext<(request: ConfirmRequest) => void>(() => {
  throw new Error('ConfirmContext is not provided');
});

/** Ask before an action, instead of window.confirm: the action runs in onConfirm. */
export const useConfirm = () => useContext(ConfirmContext);
