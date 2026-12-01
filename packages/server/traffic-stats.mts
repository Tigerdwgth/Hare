// packages/server/traffic-stats.mts
// relay 流量统计（docs/traffic-stats.md）：为之后定配额、估成本取数据。按「方向 × 消息类型」数条数与字节数，按机器、按用户各聚合一份；
// 每个整点把上一小时的汇总追加一行到数据目录下的 traffic.jsonl（append-log.js，压实到最近 retainHours 行）；管理员经只读接口取最近 N 小时。
//
// **只记元数据**：方向、消息类型（type 字段）、字节数、机器名、用户名。消息内容一个字节都不进来 —— count 的参数里就没有内容。
//
// 热路径（每一帧终端输入输出都会走）只做 Map 查找与加法：不取时间（整点由定时器切）、不拼字符串、不分配对象（第一次见到某个类型时除外）。
// 类型是对端发来的字符串，不能让它撑爆内存：超过 64 个字符的、以及每个方向第 maxTypes 个以后新出现的类型，都记在 `_other` 下。
import path from 'node:path';
import appendLogLib from './append-log.js';

const { createAppendLog } = appendLogLib;

/**
 * b2m = 浏览器发给 relay 的 WebSocket 帧；m2b = 开发机发给 relay 的帧（总量与按机器），或 relay 发给这个用户浏览器的帧（按用户，见 docs）；
 * http = relay 回给浏览器的 HTTP 响应体（目前只有 /preview/ 的直接浏览）。
 */
export type Direction = 'b2m' | 'm2b' | 'http';
export const DIRECTIONS: readonly Direction[] = ['b2m', 'm2b', 'http'];

export interface Counter { frames: number; bytes: number }
type ByType = Map<string, Counter>;
type ByDirection = Record<Direction, ByType>;

interface Bucket {
  hour: number;
  names: Record<Direction, Set<string>>;
  total: ByDirection;
  machines: Map<string, ByDirection>;
  users: Map<string, ByDirection>;
}

/** 写进 traffic.jsonl、也是接口返回的那一行。 */
export interface HourRecord {
  /** 这一小时的起点（UTC，ISO 8601）。 */
  hour: string;
  total: Record<Direction, Record<string, Counter>>;
  machines: Record<string, Record<Direction, Record<string, Counter>>>;
  users: Record<string, Record<Direction, Record<string, Counter>>>;
}

const HOUR_MS = 3_600_000;
const MAX_TYPE_LENGTH = 64;
export const OTHER_TYPE = '_other';
export const INVALID_TYPE = '_invalid';

const emptyDirections = (): ByDirection => ({ b2m: new Map(), m2b: new Map(), http: new Map() });
const newBucket = (hour: number): Bucket => ({
  hour, names: { b2m: new Set(), m2b: new Set(), http: new Set() }, total: emptyDirections(), machines: new Map(), users: new Map(),
});

function add(byType: ByType, type: string, bytes: number, frames = 1): void {
  const c = byType.get(type);
  if (c) { c.frames += frames; c.bytes += bytes; } else byType.set(type, { frames, bytes });
}

function typeKey(names: Set<string>, type: unknown, maxTypes: number): string {
  if (maxTypes === 1) return OTHER_TYPE;
  if (typeof type !== 'string' || type === INVALID_TYPE) return INVALID_TYPE;
  if (type.length > MAX_TYPE_LENGTH || type === OTHER_TYPE) return OTHER_TYPE;
  if (names.has(type)) return type;
  if (names.size >= maxTypes - 2) return OTHER_TYPE;
  names.add(type);
  return type;
}

function directionsOf(map: Map<string, ByDirection>, key: string): ByDirection {
  let d = map.get(key);
  if (!d) { d = emptyDirections(); map.set(key, d); }
  return d;
}

const plain = (d: ByDirection): Record<Direction, Record<string, Counter>> => ({
  b2m: Object.fromEntries([...d.b2m].map(([t, c]) => [t, { ...c }])),
  m2b: Object.fromEntries([...d.m2b].map(([t, c]) => [t, { ...c }])),
  http: Object.fromEntries([...d.http].map(([t, c]) => [t, { ...c }])),
});

function toRecord(b: Bucket): HourRecord {
  return {
    hour: new Date(b.hour * HOUR_MS).toISOString(),
    total: plain(b.total),
    machines: Object.fromEntries([...b.machines].map(([k, d]) => [k, plain(d)])),
    users: Object.fromEntries([...b.users].map(([k, d]) => [k, plain(d)])),
  };
}

const isEmpty = (b: Bucket): boolean => DIRECTIONS.every((d) => b.total[d].size === 0) && b.users.size === 0;

/** 同一小时的几行（relay 在这一小时里重启过）加成一行。 */
function addRecord(bucket: Bucket, record: HourRecord, maxTypes: number): void {
  function addAll(into: ByDirection, from: HourRecord['total']): void {
    for (const dir of DIRECTIONS) {
      for (const [type, c] of Object.entries(from[dir])) {
        add(into[dir], typeKey(bucket.names[dir], type, maxTypes), c.bytes, c.frames);
      }
    }
  }
  addAll(bucket.total, record.total);
  for (const [key, dirs] of Object.entries(record.machines)) addAll(directionsOf(bucket.machines, key), dirs);
  for (const [key, dirs] of Object.entries(record.users)) addAll(directionsOf(bucket.users, key), dirs);
}

export function mergeRecords(records: HourRecord[], maxTypes = Infinity): HourRecord[] {
  const byHour = new Map<string, Bucket>();
  for (const record of records) {
    let bucket = byHour.get(record.hour);
    if (!bucket) { bucket = newBucket(Date.parse(record.hour) / HOUR_MS); byHour.set(record.hour, bucket); }
    addRecord(bucket, record, maxTypes);
  }
  return [...byHour.values()].sort((a, b) => a.hour - b.hour).map(toRecord);
}

export interface TrafficMeterOptions {
  now?: () => number;
  /** 每小时每个方向的类型数上限，由总量和单独投递的类型共用，含预留的 `_other` / `_invalid`。 */
  maxTypes?: number;
  /** traffic.jsonl 保留多少行（≈ 小时数）。 */
  retainHours?: number;
  log?: (line: string) => void;
}

export interface TrafficMeter {
  /** relay 收到一帧（b2m：浏览器发来的；m2b：开发机发来的），或回了一个 HTTP 响应（http）。user / machine 是归到谁名下（没有就 null）。 */
  ingress(dir: Direction, type: unknown, bytes: number, user: string | null, machine: string | null): void;
  /** relay 发给某个用户浏览器的一帧：只进这个用户的 m2b。 */
  delivered(type: unknown, bytes: number, user: string): void;
  /** 到了新的一小时就把上一小时写一行；返回写下的那行（没写返回 null）。定时器在整点调它，测试注入时钟后直接调。 */
  tick(): HourRecord | null;
  /** 把当前这一小时（还没满）也写下去：relay 退出前调。 */
  flush(): HourRecord | null;
  /** 最近 hours 小时的汇总（同一小时的多行已合并）+ 当前这一小时到现在为止的计数。 */
  recent(hours: number): { hours: HourRecord[]; current: HourRecord };
  /** 载入 dataDir/traffic.jsonl（启动时调一次），并开始整点定时。 */
  init(dataDir: string): { records: number; truncatedBytes: number };
  stop(): void;
}

export const TRAFFIC_FILE = 'traffic.jsonl';

export function createTrafficMeter({ now = Date.now, maxTypes = 128, retainHours = 24 * 30, log = (l) => console.log(l) }: TrafficMeterOptions = {}): TrafficMeter {
  let bucket = newBucket(Math.floor(now() / HOUR_MS));
  let file: ReturnType<typeof createAppendLog> | null = null;
  let history: HourRecord[] = [];
  let timer: NodeJS.Timeout | null = null;

  function checkpoint(hour: number): HourRecord | null {
    const done = bucket;
    const record = isEmpty(done) ? null : toRecord(done);
    if (record && file) file.append(record);
    bucket = newBucket(hour);
    if (hour === done.hour) bucket.names = done.names;
    if (!record) return null;
    const last = history.at(-1);
    if (last?.hour === record.hour) history[history.length - 1] = mergeRecords([last, record], maxTypes)[0];
    else history.push(record);
    if (history.length > retainHours) history = history.slice(-retainHours);
    if (file && file.lineCount() > retainHours * 2) file.compact(history);
    return record;
  }

  function schedule() {
    const wait = HOUR_MS - (now() % HOUR_MS) + 50;
    timer = setTimeout(() => { meter.tick(); schedule(); }, wait);
    timer.unref();
  }

  const meter: TrafficMeter = {
    ingress(dir, type, bytes, user, machine) {
      const key = typeKey(bucket.names[dir], type, maxTypes);
      add(bucket.total[dir], key, bytes);
      if (machine) add(directionsOf(bucket.machines, machine)[dir], key, bytes);
      if (user) add(directionsOf(bucket.users, user)[dir], key, bytes);
    },
    delivered(type, bytes, user) {
      add(directionsOf(bucket.users, user).m2b, typeKey(bucket.names.m2b, type, maxTypes), bytes);
    },
    tick() {
      const hour = Math.floor(now() / HOUR_MS);
      return hour === bucket.hour ? null : checkpoint(hour);
    },
    flush() {
      return checkpoint(Math.floor(now() / HOUR_MS));
    },
    recent(hours) {
      const since = (Math.floor(now() / HOUR_MS) - hours) * HOUR_MS;
      const current = toRecord(bucket);
      const records = mergeRecords([...history.filter(r => Date.parse(r.hour) >= since), current], maxTypes);
      return { hours: records.filter(r => r.hour !== current.hour), current: records.find(r => r.hour === current.hour)! };
    },
    init(dataDir) {
      file = createAppendLog({ file: path.join(dataDir, TRAFFIC_FILE) });
      const { records, skipped, truncatedBytes } = file.replay();
      history = mergeRecords(records as HourRecord[], maxTypes).slice(-retainHours);
      if (skipped) log(`[traffic] ${TRAFFIC_FILE} 有 ${skipped} 行读不出来，跳过`);
      if (records.length > retainHours) file.compact(history);
      meter.tick();
      const currentHour = new Date(bucket.hour * HOUR_MS).toISOString();
      const saved = history.find(r => r.hour === currentHour);
      if (saved) {
        // The append log already owns those bytes. Carry over the type names only.
        const restored = newBucket(bucket.hour);
        addRecord(restored, saved, maxTypes);
        bucket.names = restored.names;
      }
      schedule();
      return { records: history.length, truncatedBytes };
    },
    stop() {
      if (timer) clearTimeout(timer);
      timer = null;
      file?.close();
    },
  };
  return meter;
}
