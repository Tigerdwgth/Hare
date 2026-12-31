/** 这个网址只在打开它的这台电脑上有用：换一台设备打开，访问到的是那台设备自己。 */
export const onlyOnThisComputer = (origin: string): boolean =>
  /^(localhost|.+\.localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(new URL(origin).hostname);
