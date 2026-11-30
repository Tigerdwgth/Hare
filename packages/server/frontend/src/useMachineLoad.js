import { useCallback, useState } from 'react';
import { EMPTY_LOAD_STATE, applyLoadMessage } from './machine-load';

// 机器负载的连接侧（桌面 Dashboard 与手机 useRelay 共用；纯逻辑在 machine-load.js）。
// machine_list 别处还要处理（在线机器、摘下线机器的会话），这里只旁听、不吃掉；machine_stats 只有这里用，吃掉。
// 负载单独存一份，不并进机器列表：machine_stats 每台机器十几秒一条，并进去会让依赖机器列表的
// 默认机器选择、目录树等跟着重算。

export default function useMachineLoad() {
  const [state, setState] = useState(EMPTY_LOAD_STATE);
  const handleMessage = useCallback((msg) => {
    if (msg.type !== 'machine_list' && msg.type !== 'machine_stats') return false;
    setState(prev => applyLoadMessage(prev, msg));
    return msg.type === 'machine_stats';
  }, []);
  return { available: state.available, byMachine: state.byMachine, handleMessage };
}
