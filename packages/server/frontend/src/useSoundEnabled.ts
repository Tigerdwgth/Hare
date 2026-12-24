import { useSyncExternalStore } from 'react';
import { isSoundEnabled, subscribeSound } from './sound';

/** 这个浏览器开没开提示音（setSoundEnabled 改了会跟着变）。 */
export function useSoundEnabled(): boolean {
  return useSyncExternalStore(subscribeSound, isSoundEnabled);
}
