// Start the same WebSocket endpoint that the daemon uses, in the supplied test HOME.
import wsClient from '../../../../lib/ws-client.js';
import pty from '../../../../lib/pty-manager.js';

process.once('message', ({ url, machineToken, machineId }: { url: string; machineToken: string; machineId: string }) => {
  const client = new wsClient.WsClient({
    url, machineToken, machineId, defaultWorkDir: process.cwd(), ptyManager: new pty.PtyManager(),
    deferSessionReports: true,
  });
  process.once('disconnect', () => client.disconnect());
  client.connect();
});
