import config from '../config.js';

// Running PTYs and their bindings belong to the socket directory selected at startup.
let cached: { zmxSocketDir: string } | undefined;

export function terminalSettings() {
  return cached ??= { zmxSocketDir: config.loadConfig().terminal.zmx.socketDir };
}
