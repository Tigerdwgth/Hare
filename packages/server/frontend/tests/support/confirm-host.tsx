import { useState, type ReactNode } from 'react';
import ConfirmDialog, { type ConfirmRequest } from '../../src/ConfirmDialog';
import { ConfirmContext } from '../../src/useConfirm';

/** For components mounted without Dashboard or MobileShell: the same real confirmation dialog around them. */
export function ConfirmHost({ children }: { children: ReactNode }) {
  const [confirming, setConfirming] = useState<ConfirmRequest | null>(null);
  return <ConfirmContext.Provider value={setConfirming}>
    {children}
    {confirming && <ConfirmDialog {...confirming} onClose={() => setConfirming(null)} />}
  </ConfirmContext.Provider>;
}
