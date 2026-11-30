// Hare 官网脚本：主题切换 + 代码块复制。没有依赖；脚本不可用时页面内容照常可读。
(function () {
  'use strict';
  var root = document.documentElement;
  var zh = (root.lang || '').toLowerCase().indexOf('zh') === 0;
  var KEY = 'hare-site-theme';

  function effectiveTheme() {
    if (root.dataset.theme === 'light' || root.dataset.theme === 'dark') return root.dataset.theme;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  var toggle = document.querySelector('.theme-toggle');
  if (toggle) {
    var sync = function () {
      var dark = effectiveTheme() === 'dark';
      toggle.setAttribute('aria-pressed', dark ? 'true' : 'false');
      toggle.setAttribute('aria-label', zh ? (dark ? '切换到浅色' : '切换到深色') : (dark ? 'Switch to light theme' : 'Switch to dark theme'));
    };
    toggle.addEventListener('click', function () {
      var next = effectiveTheme() === 'dark' ? 'light' : 'dark';
      root.dataset.theme = next;
      try { localStorage.setItem(KEY, next); } catch (e) { /* 隐私模式下存不了，只在本页生效 */ }
      sync();
    });
    sync();
  }

  var blocks = document.querySelectorAll('.code');
  for (var i = 0; i < blocks.length; i++) {
    (function (block) {
      var pre = block.querySelector('pre');
      if (!pre || !navigator.clipboard) return;
      var btn = document.createElement('button');
      var idle = zh ? '复制' : 'Copy';
      btn.type = 'button';
      btn.className = 'copy';
      btn.textContent = idle;
      btn.addEventListener('click', function () {
        // 只复制命令本身：去掉行尾注释与纯注释行
        var text = pre.textContent.split('\n').map(function (line) {
          return line.replace(/\s+#\s.*$/, '').replace(/^#\s.*$/, '');
        }).filter(function (line, idx, all) { return line !== '' || (idx > 0 && all[idx - 1] !== ''); }).join('\n').trim();
        navigator.clipboard.writeText(text).then(function () {
          btn.textContent = zh ? '已复制' : 'Copied';
          setTimeout(function () { btn.textContent = idle; }, 1600);
        });
      });
      block.appendChild(btn);
    })(blocks[i]);
  }
})();
