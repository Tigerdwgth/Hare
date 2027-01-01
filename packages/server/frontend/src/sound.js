// Web Audio API 合成声音提醒
// Stop（任务完成）：上升双音调 C5→E5，清脆愉悦
// Notification（需要注意）：单音 A4，稍长
//
// 提示音开关按「浏览器」记忆（localStorage），不是全局设置：
// Dashboard 是同一个远程服务，两台机器各开一个页面，谁想响谁自己开。
// 默认关闭 —— 工作机（workbox）常驻页面时每条 hook 事件都响会很吵，
// 想听提醒的那台（laptop-a）在「设置 → 通知」里打开即可。

const SOUND_PREF_KEY = 'hare:soundEnabled';

let _ctx = null;
function getCtx() {
  if (!_ctx) _ctx = new (window.AudioContext || window.webkitAudioContext)();
  return _ctx;
}

/**
 * WebKit (Safari, the Hare app) only starts audio during a tap, a key press, or while the app itself runs a script in the
 * page (native/host.ts) — not when a sound is due, which is when a relay message arrives and nobody has just touched
 * anything. Started early on purpose here, so a tone later does not have to.
 */
export function readySound() {
  if (!isSoundEnabled()) return;
  const ctx = getCtx();
  if (ctx.state !== 'running') ctx.resume();
}
for (const gesture of ['click', 'keydown', 'touchend']) window.addEventListener(gesture, readySound, { capture: true, passive: true });

export function isSoundEnabled() {
  return localStorage.getItem(SOUND_PREF_KEY) === 'on';
}

const listeners = new Set();

export function setSoundEnabled(enabled) {
  localStorage.setItem(SOUND_PREF_KEY, enabled ? 'on' : 'off');
  if (enabled) readySound();   // the switch is itself the gesture
  for (const listener of listeners) listener();
}

/** 设置里的提示音和像素小镇的开关是同一个值：改了哪个，两处一起变（useSoundEnabled.ts）。 */
export function subscribeSound(listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function playTone(freq, startTime, duration, gainVal, ctx) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.type = 'sine';
  osc.frequency.setValueAtTime(freq, startTime);
  gain.gain.setValueAtTime(0, startTime);
  gain.gain.linearRampToValueAtTime(gainVal, startTime + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.001, startTime + duration);
  osc.start(startTime);
  osc.stop(startTime + duration + 0.05);
}

export function playSound(hookEvent) {
  if (!isSoundEnabled()) return;
  try {
    const ctx = getCtx();
    const now = ctx.currentTime;
    if (hookEvent === 'Stop') {
      // 上升双音调：C5(523Hz) → E5(659Hz)
      playTone(523, now, 0.18, 0.3, ctx);
      playTone(659, now + 0.15, 0.25, 0.25, ctx);
    } else if (hookEvent === 'Notification') {
      // 单音 A4(440Hz)，稍长
      playTone(440, now, 0.35, 0.25, ctx);
    }
  } catch {}
}
