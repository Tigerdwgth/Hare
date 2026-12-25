// 菜单栏状态灯收到的「你现在从哪些网址开着页面」（open-pages.mts）：真 relay、真 WebSocket 连接。
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket from 'ws';
import { startTaskRelay, sleep, waitFor } from './helpers/task-relay.js';
import { MAX_ORIGINS, OWN_PAGES_CAPABILITY, pageOrigin } from '../open-pages.mts';

let h: Awaited<ReturnType<typeof startTaskRelay>>;
before(async () => { h = await startTaskRelay({ users: [['alice', 'demo', 'admin'], ['bob', 'demo']], machines: [] }); });
after(() => h.stop());

type Socket = WebSocket & { msgs: { type: string; origins?: string[] }[] };

/** 一条浏览器连接；origin 是页面的网址，菜单栏没有 */
async function connect(username: string, { origin, capability }: { origin?: string; capability?: string } = {}): Promise<Socket> {
  const params = new URLSearchParams({ token: h.jwts[username]!, ...(capability && { capability }) });
  const ws: Socket = Object.assign(new WebSocket(`ws://127.0.0.1:${h.port}/ws?${params}`, { origin }), { msgs: [] });
  ws.on('message', d => ws.msgs.push(JSON.parse(String(d))));
  h.sockets.push(ws as (typeof h.sockets)[number]);
  await waitFor(() => ws.msgs.find(m => m.type === 'tasks'), `${username} 连上`);
  return ws;
}
const menuBar = (username: string) => connect(username, { capability: OWN_PAGES_CAPABILITY });
const lists = (ws: Socket) => ws.msgs.filter(m => m.type === 'open_pages').map(m => m.origins);
const lastIs = (ws: Socket, origins: string[]) =>
  waitFor(() => JSON.stringify(lists(ws).at(-1)) === JSON.stringify(origins), `收到 ${origins}，最后一份是 ${JSON.stringify(lists(ws).at(-1))}`);
async function close(ws: Socket) { ws.close(); await once(ws, 'close'); }

const WORKBOX = 'https://workbox.example.ts.net:3443';
const TAILNET = 'http://100.64.0.10:3000';
const TUNNEL = 'http://localhost:3000';

test('只收自己的页面：连上时一份，页面连上、断开后更新，最近连上的在前；没要这项功能的什么也收不到', async () => {
  const first = await connect('alice', { origin: WORKBOX });
  const bobsPage = await connect('bob', { origin: 'https://bob.example.com' });
  const light = await menuBar('alice');
  assert.equal(light.msgs[0]?.type, 'whoami', 'whoami 仍是第一条');
  assert.deepEqual(lists(light), [[WORKBOX]]);

  const second = await connect('alice', { origin: TAILNET });
  await lastIs(light, [TAILNET, WORKBOX]);
  const again = await connect('alice', { origin: WORKBOX });
  await lastIs(light, [WORKBOX, TAILNET]);
  await close(again);
  await lastIs(light, [TAILNET, WORKBOX]);
  await close(first);
  await close(second);
  await lastIs(light, []);

  const bobsLight = await menuBar('bob');
  assert.deepEqual(lists(bobsLight), [['https://bob.example.com']]);
  assert.ok(!JSON.stringify(light.msgs).includes('bob.example.com'), 'alice 是管理员也看不到 bob 的网址');
  for (const ws of [first, second, again, bobsPage]) assert.deepEqual(lists(ws), []);
  for (const ws of [bobsPage, bobsLight, light]) await close(ws);
});

test('一批页面断开又连上：只发最后的结果，结果没变就不发', async () => {
  const pages = [TAILNET, WORKBOX].map(origin => connect('alice', { origin }));
  const [tailnet, workbox] = [await pages[0]!, await pages[1]!];
  await sleep(600);
  const light = await menuBar('alice');
  const before = lists(light);
  assert.equal(before.length, 1);
  await Promise.all([close(tailnet), close(workbox)]);
  const back = [];
  for (const origin of before[0]!.toReversed()) back.push(await connect('alice', { origin }));
  await sleep(700);
  assert.deepEqual(lists(light), before);
  const tunnel = await connect('alice', { origin: TUNNEL });
  await lastIs(light, [TUNNEL, ...before[0]!]);
  assert.equal(lists(light).length, 2);
  for (const ws of [...back, tunnel, light]) await close(ws);
});

test('网址太多时只给最近的；不是网页的连接不算', async () => {
  await connect('alice', { origin: 'null' });
  await connect('alice', { origin: 'capacitor://localhost' });
  for (let port = 1; port <= MAX_ORIGINS + 1; port++) await connect('alice', { origin: `http://localhost:${4000 + port}` });
  const light = await menuBar('alice');
  assert.equal(lists(light)[0]?.length, MAX_ORIGINS);
  assert.equal(lists(light)[0]?.[0], `http://localhost:${4000 + MAX_ORIGINS + 1}`);
});

test('pageOrigin 只收干净的 http(s) 来源', () => {
  assert.equal(pageOrigin('https://Workbox.Example.TS.net:443'), 'https://workbox.example.ts.net');
  assert.equal(pageOrigin('http://[fd7a:115c:a1e0::7]:3000'), 'http://[fd7a:115c:a1e0::7]:3000');
  for (const bad of [undefined, '', 'null', 'workbox', 'file:///etc/hosts', 'javascript:alert(1)', 'https://alice:secret@workbox.example.com',
    'https://workbox.example.com/m', 'https://workbox.example.com/?open=x', `https://${'a'.repeat(300)}.example.com`]) {
    assert.equal(pageOrigin(bad), null, String(bad));
  }
});
