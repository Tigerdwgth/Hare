import { useSyncExternalStore } from 'react';
import { EMPTY_LOAD_STATE, applyLoadMessage } from './machine-load';
import type { Suggestion } from './RebalanceSuggestions';

// 机器负载的连接侧（桌面 Dashboard 与手机 useRelay 共用；纯逻辑在 machine-load.js）。
// 负载每台机器十几秒一条，而看它的只有设置里的负载页、负载面板和迁移建议：放在组件外面，
// 由它们自己订阅，整个 Dashboard 不跟着重渲染。每个 Dashboard / useRelay 各建一份，退出登录时随它一起没掉。

/** 一台机器的负载（stats、load 原样交给 MachineLoadRow 去画）。 */
export interface MachineLoadEntry { stats: object | null; load: object | null }

/** available 为假 = relay 不上报负载。 */
export interface MachineLoads {
  available: boolean;
  byMachine: Readonly<Record<string, MachineLoadEntry | undefined>>;
  rebalanceSuggestions: Suggestion[];
}

export interface MachineLoadStore {
  subscribe(listener: () => void): () => void;
  get(): MachineLoads;
  /** machine_list 别处还要处理（在线机器、摘下线机器的会话），这里只旁听、不吃掉；machine_stats 只有这里用，吃掉。 */
  handleMessage(msg: { type: string }): boolean;
}

export function createMachineLoadStore(): MachineLoadStore {
  let state: MachineLoads = EMPTY_LOAD_STATE;
  const listeners = new Set<() => void>();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    get: () => state,
    handleMessage(msg) {
      if (msg.type !== 'machine_list' && msg.type !== 'machine_stats') return false;
      const next = applyLoadMessage(state, msg);
      if (next !== state) {
        state = next;
        for (const listener of listeners) listener();
      }
      return msg.type === 'machine_stats';
    },
  };
}

export const useMachineLoad = (store: MachineLoadStore) => useSyncExternalStore(store.subscribe, store.get);
