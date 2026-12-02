import config from '../config.js';

export function terminalSettings() {
  const { terminal } = config.loadConfig();
  return { zmxSocketDir: terminal.zmx.socketDir };
}
