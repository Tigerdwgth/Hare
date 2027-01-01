// 提示音的开关、播放（src/sound.js）：WebKit 要在点按、按键，或者 app 自己在页面里跑脚本时才放行声音，不能等到真的要响那一下再想起来开。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

let ctx, instances;
class FakeAudioContext {
  constructor() { this.state = 'suspended'; this.currentTime = 0; this.destination = {}; this.resume = vi.fn(() => { this.state = 'running'; return Promise.resolve(); }); instances.push(this); ctx = this; }
  createOscillator() { return { connect() {}, frequency: { setValueAtTime() {} }, start: vi.fn(), stop: vi.fn(), type: null }; }
  createGain() { return { connect() {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} } }; }
}

let sound;
beforeEach(async () => {
  instances = [];
  vi.resetModules();
  window.AudioContext = FakeAudioContext;
  localStorage.clear();
  sound = await import('../src/sound');
});
afterEach(() => { delete window.AudioContext; });

describe('sound.js', () => {
  test('关着的时候，点按、按键都不去碰 AudioContext', () => {
    window.dispatchEvent(new Event('click'));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
    expect(instances.length).toBe(0);
  });

  test('打开开关本身就是那一下，马上放行；再点按也一样', () => {
    sound.setSoundEnabled(true);
    expect(ctx.resume).toHaveBeenCalledTimes(1);
    expect(ctx.state).toBe('running');
    window.dispatchEvent(new Event('click'));
    expect(ctx.resume).toHaveBeenCalledTimes(1);   // 已经在跑了，不用再叫
  });

  test('已经打开、但是新开的页面还没被碰过：第一下点按才放行', () => {
    localStorage.setItem('hare:soundEnabled', 'on');
    sound.playSound('Stop');   // 还没有手势：能建 AudioContext，但响不响由浏览器决定
    expect(ctx.resume).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('touchend'));
    expect(ctx.resume).toHaveBeenCalledTimes(1);
  });

  test('关掉以后点按不再碰它', () => {
    sound.setSoundEnabled(true);
    sound.setSoundEnabled(false);
    ctx.resume.mockClear();
    window.dispatchEvent(new Event('click'));
    expect(ctx.resume).not.toHaveBeenCalled();
  });
});
