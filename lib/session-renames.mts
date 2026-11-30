// lib/session-renames.mts
// 会话改名之前触发、改名之后才被 daemon 消费的 hook 事件，报的还是旧会话名：把它换成现在的名字。
//
// hook（hooks/status.js）在后台 worker 里取会话名（tmux 的 #S、zmx 的 hare.name 标签），写进 IPC 目录，daemon 轮询消费。
// 取名和消费之间隔着一段时间（worker 起进程、daemon 的轮询间隔，机器忙时更长）。这中间会话被改了名，
// 事件拿着旧名进来：对话绑定台账把条目建回旧名下、顺手删掉新名下的那条（同一对话只留一处），
// 红绿灯也记到一个已经不存在的名字上。会话空闲时没有下一条 hook 来纠正，就一直错着。
//
// 判据只有一个：事件的触发时刻（hook 进程启动时取的 HARE_HOOK_TS）早于改名时刻，就属于改名前的那个会话。
// 改名之后才触发的事件报旧名，说明那是后来新建的同名会话，原样保留。两个时刻都是本机的 Date.now()。

/** 改名记录留多久。hook 从触发到被消费通常不到一秒，留足余量；daemon 重启后不再需要（重启前的事件早已消费）。 */
export const RENAME_KEEP_MS = 5 * 60_000;

export interface SessionRenames {
  /** 会话 oldName 刚被改成 newName（名字是 hook 报的那种：tmux 会话名 / Hare 会话名）。 */
  record(oldName: string, newName: string): void;
  /** firedAt 时刻触发、报的会话名是 name 的事件，现在该记在哪个名字下。 */
  current(name: string, firedAt: number): string;
}

interface RenameEntry {
  to: string;
  at: number;
}

export function createSessionRenames({ now = Date.now, keepMs = RENAME_KEEP_MS }: { now?: () => number; keepMs?: number } = {}): SessionRenames {
  const renames = new Map<string, RenameEntry>();

  function prune(t: number): void {
    for (const [name, entry] of renames) if (t - entry.at > keepMs) renames.delete(name);
  }

  return {
    record(oldName, newName) {
      if (!oldName || !newName || oldName === newName) return;
      const at = now();
      prune(at);
      renames.set(oldName, { to: newName, at });
    },
    current(name, firedAt) {
      // 顺着改名链走（A→B 之后又 B→C）到最后一次改成的名字。每一跳都必须比上一跳晚，
      // A→B→A 这样改回去时才不会兜圈子。没有触发时刻（NaN）的事件不换名。
      let cur = name;
      let after = -Infinity;
      for (;;) {
        const entry = renames.get(cur);
        if (!entry || !(firedAt < entry.at) || !(entry.at > after)) return cur;
        after = entry.at;
        cur = entry.to;
      }
    },
  };
}
