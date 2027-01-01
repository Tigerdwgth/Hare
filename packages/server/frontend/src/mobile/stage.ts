/** 终端和两半占着的那一块（mobile.html 的 .mobile-stage），从窗口左边算起。左边没有会话列表那一列时它就是整个窗口：那时它不成盒子，量出来是 0 */
export function stage(): { left: number; width: number } {
  const { left, width } = document.querySelector('.mobile-stage')!.getBoundingClientRect();
  return width ? { left, width } : { left: 0, width: window.innerWidth };
}
