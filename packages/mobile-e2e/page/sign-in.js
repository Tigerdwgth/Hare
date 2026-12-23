// 像人一样走 /m 的登录页：第一次打开先选语言，填表，提交。登录表单消失（进了主界面）才算完成。
globalThis.hareSignIn = async (username, password) => {
  const until = async (find, what) => {
    for (let i = 0; i < 300; i += 1) {
      const found = find();
      if (found) return found;
      await new Promise((resolve) => { setTimeout(resolve, 100); });
    }
    throw new Error(`timed out waiting for ${what}: ${document.body.innerText.slice(0, 300)}`);
  };
  const field = (name) => document.querySelector(`form input[name="${name}"]`);
  // React 只认经过 value 原生 setter 加 input 事件的改动
  const type = (input, text) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const language = await until(() => document.querySelector('button[data-locale="en"]') ?? field('username'), 'the sign-in page');
  if (language instanceof HTMLButtonElement) language.click();
  type(await until(() => field('username'), 'the user name field'), username);
  type(field('password'), password);
  document.querySelector('form button[type="submit"]').click();
  await until(() => !field('username'), 'the signed-in page');
  return true;
};
