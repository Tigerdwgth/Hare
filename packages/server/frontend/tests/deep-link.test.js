// 深链接参数的纯逻辑（src/deep-link.js）：解析、清参数、失败提示语。
import { describe, test, expect } from 'vitest';
import {
  parseOpenParam, parseOpenTarget, urlWithoutOpenParam, urlWithOpenParamInSearch, deepLinkFailureMessage,
} from '../src/deep-link.js';

describe('parseOpenParam', () => {
  test('按第一个 :: 切成 machineId / sessionId，百分号编码解开', () => {
    expect(parseOpenParam('?open=workbox%3A%3AHare')).toEqual({ machineId: 'workbox', sessionId: 'Hare' });
    expect(parseOpenParam('?x=1&open=gpu.tail.ts.net::cc-7d1f0c1e-2b8a')).toEqual({ machineId: 'gpu.tail.ts.net', sessionId: 'cc-7d1f0c1e-2b8a' });
  });

  test('通知里的链接（notify-delivery.js 的 openUrl，空格写成 +）：空格、加号、中文都解得回来', () => {
    const url = 'http://192.0.2.12:3000/?open=work+box%3A%3Aa%2Bb+%E8%AE%BA%E6%96%87';
    expect(parseOpenParam(new URL(url).search)).toEqual({ machineId: 'work box', sessionId: 'a+b 论文' });
  });

  test('没有参数或格式不对时返回 null', () => {
    expect(parseOpenParam('')).toBeNull();
    expect(parseOpenParam('?open=')).toBeNull();
    expect(parseOpenParam('?open=nosep')).toBeNull();
    expect(parseOpenParam('?open=::s')).toBeNull();
    expect(parseOpenParam('?open=m::')).toBeNull();
  });
});

describe('urlWithoutOpenParam', () => {
  test('清参数只去掉 open，其余参数与 hash 留着', () => {
    expect(urlWithoutOpenParam('http://h/?open=a%3A%3Ab')).toBe('/');
    expect(urlWithoutOpenParam('http://h/m?x=1&open=a%3A%3Ab#t')).toBe('/m?x=1#t');
  });

  test('hash 里的 open（菜单栏改已开页面）也清掉，hash 里别的键留着', () => {
    expect(urlWithoutOpenParam('http://h/#open=a%3A%3Ab')).toBe('/');
    expect(urlWithoutOpenParam('http://h/m?x=1#open=a%3A%3Ab&k=v')).toBe('/m?x=1#k=v');
  });
});

describe('urlWithOpenParamInSearch', () => {
  test('hash 里的 open 搬进查询参数，盖过原来的，别的都留着；没有就不动', () => {
    expect(urlWithOpenParamInSearch('http://h/#open=mB%3A%3Amain')).toBe('/?open=mB%3A%3Amain');
    const moved = urlWithOpenParamInSearch('http://h/m?x=1&open=mA%3A%3Aold#open=mB%3A%3Aa%2Bb%20%E8%AE%BA&k=v');
    expect(moved).toMatch(/^\/m\?x=1&open=[^#]+#k=v$/);
    expect(parseOpenTarget(new URL(moved, 'http://h').search, '')).toEqual({ machineId: 'mB', sessionId: 'a+b 论' });
    expect(urlWithOpenParamInSearch('http://h/?open=a%3A%3Ab#k=v')).toBeNull();
  });
});

describe('parseOpenTarget', () => {
  test('查询参数优先，没有再看 hash；两处格式与编码相同', () => {
    expect(parseOpenTarget('?open=mA%3A%3Amain', '#open=mB%3A%3Amain')).toEqual({ machineId: 'mA', sessionId: 'main' });
    expect(parseOpenTarget('', '#open=mB%3A%3Aa%2Bb%20%E8%AE%BA%E6%96%87')).toEqual({ machineId: 'mB', sessionId: 'a+b 论文' });
    expect(parseOpenTarget('', '#section')).toBeNull();
    expect(parseOpenTarget('', '')).toBeNull();
  });
});

describe('deepLinkFailureMessage', () => {
  const target = { machineId: 'workbox', sessionId: 'main' };
  test('机器在线但没有这个会话：不存在或不属于你', () => {
    expect(deepLinkFailureMessage(target, [{ machineId: 'workbox' }])).toBe('没找到会话「main」：可能已经关掉，或不属于你');
  });
  test('机器不在线：直说', () => {
    expect(deepLinkFailureMessage(target, [{ machineId: 'gpu' }])).toBe('开发机「workbox」不在线，打不开会话「main」');
  });
});
