// Web Audio API 合成声音提醒
// Stop（任务完成）：上升双音调 C5→E5，清脆愉悦
// Notification（需要注意）：单音 A4，稍长
//
// 提示音开关按「浏览器」记忆（localStorage），不是全局设置：
// Dashboard 是同一个远程服务，两台机器各开一个页面，谁想响谁自己开。
// 默认关闭 —— 工作机（workbox）常驻页面时每条 hook 事件都响会很吵，
// 想听提醒的那台（laptop-a）在「设置 → 通知」里打开即可。

const SOUND_PREF_KEY = 'hare:soundEnabled';

/** 过了这么久才放行的提示音不补响 */
const LATE_MS = 2000;

let ctx = null, users = 0, ready = false;

/**
 * 要响的时候才让 AudioContext 开着，响完就停：一直开着费电，Chrome 还会因此不让电脑睡眠。
 * 页面还没被碰过时浏览器不放行，resume() 一直等到 readySound 在一次点按里叫它；放行过一次，以后随时能开。
 */
async function withAudio(run) {
  ctx ??= new (window.AudioContext || window.webkitAudioContext)();
  users++;
  try {
    await ctx.resume();
    ready = true;
    await run();
  } finally {
    if (--users === 0) ctx.suspend();
  }
}

/**
 * 浏览器只在点按、按键时放行声音，WebKit 还认 app 在页面里跑的脚本（native/host.ts）。提示音是 relay 来消息时响的，
 * 那时没有人在点，所以趁第一下点按先放行。
 */
export function readySound() {
  if (!ready && isSoundEnabled()) withAudio(() => {});
}
for (const gesture of ['click', 'keydown', 'touchend']) window.addEventListener(gesture, readySound, { capture: true, passive: true });

/** 浏览器不让用存储时（登录页照样能打开）当作没开：每一下点按都会来问 */
export function isSoundEnabled() {
  try { return localStorage.getItem(SOUND_PREF_KEY) === 'on'; } catch { return false; }
}

const listeners = new Set();

export function setSoundEnabled(enabled) {
  localStorage.setItem(SOUND_PREF_KEY, enabled ? 'on' : 'off');
  if (enabled) readySound();   // 点开关就是那一下点按
  for (const listener of listeners) listener();
}

/** 设置里的提示音和像素小镇的开关是同一个值：改了哪个，两处一起变（useSoundEnabled.ts）。 */
export function subscribeSound(listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** [频率 Hz, 晚多少秒响, 长度, 音量] */
const TONES = {
  Stop: [[523, 0, 0.18, 0.3], [659, 0.15, 0.25, 0.25]],   // 上升双音调：C5 → E5
  Notification: [[440, 0, 0.35, 0.25]],                   // 单音 A4，稍长
};

/** 响完了才算完 */
const playTone = ([freq, after, duration, volume]) => new Promise(ended => {
  const osc = ctx.createOscillator(), gain = ctx.createGain(), start = ctx.currentTime + after;
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.type = 'sine';
  osc.frequency.setValueAtTime(freq, start);
  gain.gain.setValueAtTime(0, start);
  gain.gain.linearRampToValueAtTime(volume, start + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.001, start + duration);
  osc.addEventListener('ended', ended);
  osc.start(start);
  osc.stop(start + duration + 0.05);
});

export function playSound(hookEvent) {
  const tones = TONES[hookEvent], due = performance.now();
  if (tones && isSoundEnabled()) withAudio(() => performance.now() - due < LATE_MS && Promise.all(tones.map(playTone)));
}
