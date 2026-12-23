// 像素小镇里每个会话的外观与座位，跨刷新保存（localStorage）。
// 解析好的表留在内存里：楼层每轮都要查它，而会话列表每 2.5 秒刷一次，不能每次都重新解析整张表。

const SEATS_KEY = 'hare:pixelSeats';
/** 会话每次新开都是新的 key，不设上限这张表只增不减。离线机器的会话不在列表里，所以按最近用到的留，不按「还在不在」留。 */
const MAX_ENTRIES = 500;

export interface SavedSeat { palette: number; hueShift?: number; seatId: string | null }
type Table = Record<string, SavedSeat>;

function load(): Table {
  try {
    const parsed = JSON.parse(localStorage.getItem(SEATS_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

const same = (a: SavedSeat | undefined, b: SavedSeat) =>
  !!a && a.palette === b.palette && a.hueShift === b.hueShift && a.seatId === b.seatId;

export function openSeatTable() {
  let table = load();
  let stored = true;   // 上一次写进去了没有：没写进去的只在内存里，不能再以存档为准
  return {
    all: (): Readonly<Table> => table,
    /** 记下这些会话现在的外观与座位；和已有的一样就不写。 */
    put(entries: Table): void {
      if (Object.entries(entries).every(([key, seat]) => same(table[key], seat))) return;
      const next = stored ? load() : { ...table };   // 另一个标签页可能也写过
      for (const [key, seat] of Object.entries(entries)) {
        delete next[key];    // 改值不改顺序，删了重插才排到最后（= 最近用到）
        next[key] = seat;
      }
      table = Object.fromEntries(Object.entries(next).slice(-MAX_ENTRIES));
      try {
        localStorage.setItem(SEATS_KEY, JSON.stringify(table));
        stored = true;
      } catch { stored = false; }   // 隐私模式/配额满：只在离开这个视图之前有效
    },
  };
}
