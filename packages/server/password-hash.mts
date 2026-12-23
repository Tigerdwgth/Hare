// packages/server/password-hash.mts
// bcrypt（bcryptjs，纯 JS，cost 12，一次一两百毫秒）放在一个 worker 线程里算：在主线程上算的话，
// 一阵登录请求（不需要任何凭据）就能让所有人的终端转发和心跳跟着停。
// 本文件两头都用：主线程 import 它拿 hash / compare；worker 线程以它为入口。
// 只有一个 worker，同时算几个没有意义 —— 排队由 login-guard.mts 的 bcryptGate 管。

import { createRequire } from 'node:module';
import { isMainThread, parentPort, workerData, Worker } from 'node:worker_threads';

type Job = { op: 'hash'; password: string } | { op: 'compare'; password: string; hash: string };
type Reply = { id: number; value: string | boolean } | { id: number; error: string };
interface Bcrypt { hashSync(password: string, rounds: number): string; compareSync(password: string, hash: string): boolean }

const ROLE = 'hare-password-hash';
const ROUNDS = 12;

if (!isMainThread && workerData === ROLE) {
  const bcrypt = createRequire(import.meta.url)('bcryptjs') as Bcrypt;
  parentPort!.on('message', ({ id, ...job }: Job & { id: number }) => {
    let reply: Reply;
    try {
      reply = { id, value: job.op === 'hash' ? bcrypt.hashSync(job.password, ROUNDS) : bcrypt.compareSync(job.password, job.hash) };
    } catch (error) { reply = { id, error: (error as Error).message }; }
    parentPort!.postMessage(reply);
  });
}

const pending = new Map<number, { resolve: (value: string | boolean) => void; reject: (error: Error) => void }>();
let worker: Worker | null = null;
let seq = 0;

/** 第一次用到时才起；空闲时不拦着进程退出（命令行建用户、测试）。意外退出后下一次调用再起一个。 */
function start(): Worker {
  const started = new Worker(new URL(import.meta.url), { workerData: ROLE });
  const lost = (error: Error) => {
    if (worker !== started) return;
    worker = null;
    for (const p of pending.values()) p.reject(error);
    pending.clear();
  };
  started.on('message', (reply: Reply) => {
    const p = pending.get(reply.id);
    pending.delete(reply.id);
    if (!pending.size) started.unref();
    if ('error' in reply) p?.reject(new Error(reply.error));
    else p?.resolve(reply.value);
  });
  started.on('error', lost);
  started.on('exit', (code) => lost(new Error(`password worker exited (${code})`)));
  return started;
}

function run(job: Job): Promise<string | boolean> {
  return new Promise((resolve, reject) => {
    worker ??= start();
    const id = ++seq;
    worker.postMessage({ id, ...job });
    pending.set(id, { resolve, reject });
    worker.ref();
  });
}

export const hash = (password: string) => run({ op: 'hash', password }) as Promise<string>;
export const compare = (password: string, hashed: string) => run({ op: 'compare', password, hash: hashed }) as Promise<boolean>;
