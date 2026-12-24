import type {DesignContext} from './design-driver.mts';
import fs from 'node:fs/promises';
import path from 'node:path';

export default async function auth({page, demoDir, mobile, before, click, wait, go, key, shot}: DesignContext) {
  await wait("!!document.querySelector('input[name=username]')");
  await shot('login');
  await click('form button[type=submit]');
  await wait("document.body.innerText.includes('用户名和密码不能为空')");
  await shot('login-error');
  await click(before ? 'p span' : 'p button','注册');
  await wait("!!document.querySelector('input[placeholder=\"确认密码\"]')");
  await shot('register');
  await click('form button[type=submit]');
  await wait("document.body.innerText.includes('密码至少')");
  await shot('register-error');
  await click(before ? 'p span' : 'p button','登录');
  await wait("!!document.querySelector('input[name=username]')");
  if (mobile) return;
  const {token} = JSON.parse(await fs.readFile(path.join(demoDir,'state.json'),'utf8'));
  await page.evaluate('localStorage.setItem("token",'+JSON.stringify(token)+')');
  await go('/');
  await wait("!!document.querySelector('.sess-name[title=notes]')");
  await click('button[aria-label="设置"]');
  await wait("!!document.querySelector('#profile-nickname')");
  await shot('settings-account');
  for (const [label,name] of [['外观','appearance'],['通知','notify'],['开发机负载','load'],['管理','admin']]) {
    await click('[role=tab]',label);
    await wait('document.querySelector(\'[role=tab][aria-selected=true]\').textContent === '+JSON.stringify(label));
    await shot('settings-'+name);
  }
  await click('[role=tab]','账号');
  await click('[role=dialog] button','修改密码');
  await wait("!!document.querySelector('input[name=old-password]')");
  await shot('change-password');
  if (before) await click('form button','取消');
  else await key('Escape');
  await wait("!document.querySelector('input[name=old-password]')");
}
