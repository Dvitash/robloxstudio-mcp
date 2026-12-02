import { spawn, type ChildProcess } from 'child_process';
import { once } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setTimeout as sleep } from 'timers/promises';
import { BridgeService } from '../bridge-service.js';

function processState(pid: number): string {
  return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1][0];
}

// The kernel stops and continues a process some time after the signal is sent and
// reports it only through /proc, so these tests poll the real process state.
async function waitForState(pid: number, state: string): Promise<void> {
  for (let attempt = 0; attempt < 200 && processState(pid) !== state; attempt += 1) {
    await sleep(10);
  }
  expect(processState(pid)).toBe(state);
}

const linux = process.platform === 'linux' ? describe : describe.skip;

linux('Paused Studios', () => {
  const previousDir = process.env.ROBLOXSTUDIO_MCP_PAUSED_DIR;
  let pausedDir: string;
  let studio: ChildProcess;

  beforeEach(async () => {
    pausedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsmcp-paused-'));
    process.env.ROBLOXSTUDIO_MCP_PAUSED_DIR = pausedDir;
    studio = spawn('sleep', ['60'], { stdio: 'ignore' });
    process.kill(studio.pid!, 'SIGSTOP');
    await waitForState(studio.pid!, 'T');
  });

  afterEach(() => {
    studio.kill('SIGKILL');
    process.env.ROBLOXSTUDIO_MCP_PAUSED_DIR = previousDir;
    fs.rmSync(pausedDir, { recursive: true, force: true });
  });

  function pausedBridge(): { bridge: BridgeService; marker: string } {
    const bridge = new BridgeService();
    bridge.registerPeer({ peerId: 'edit', transportPeerId: 'edit', instanceId: 'instance:aaa-aaa', role: 'edit' });
    const marker = path.join(pausedDir, 'instance:aaa-aaa');
    fs.writeFileSync(marker, JSON.stringify({ pids: [studio.pid] }));
    return { bridge, marker };
  }

  function silentFor(bridge: BridgeService, ms: number): void {
    for (const peer of bridge.getPeers()) peer.lastActivity = Date.now() - ms;
  }

  test('a paused Studio stays listed past the stale limit, and a request continues it', async () => {
    const { bridge, marker } = pausedBridge();
    silentFor(bridge, 600_000);
    bridge.cleanupStalePeers();
    expect(bridge.getConnectedInstances().map((instance) => instance.id)).toEqual(['instance:aaa-aaa']);
    expect(processState(studio.pid!)).toBe('T');
    expect(bridge.getInstancePauseStatus()).toEqual({ protocolVersion: 1, markerDir: pausedDir, busyInstanceIds: [] });

    bridge.sendRequest('/api/place-info', {}, 'edit').catch(() => undefined);
    await waitForState(studio.pid!, 'S');
    expect(fs.existsSync(marker)).toBe(false);
    expect(bridge.getInstancePauseStatus().busyInstanceIds).toEqual(['instance:aaa-aaa']);
    // The plugin has yet to reconnect: the peer must outlive the next sweep.
    bridge.cleanupStalePeers();
    expect(bridge.getPeers()).toHaveLength(1);

    // Carbon needs a moment to apply the edits made during the pause.
    const admittedAt = Date.now();
    expect(bridge.claimNextRequestForTransport('edit', 'owner')).toBeNull();
    const now = jest.spyOn(Date, 'now').mockReturnValue(admittedAt + 3_001);
    expect(bridge.claimNextRequestForTransport('edit', 'owner')).toMatchObject({ endpoint: '/api/place-info' });
    now.mockRestore();

    bridge.clearAllPendingRequests();
  });

  test('a request admitted just before the marker was written continues the Studio at the next sweep', async () => {
    const bridge = new BridgeService();
    bridge.registerPeer({ peerId: 'edit', transportPeerId: 'edit', instanceId: 'instance:aaa-aaa', role: 'edit' });
    bridge.sendRequest('/api/execute-luau', { code: 'return 1' }, 'edit').catch(() => undefined);
    fs.writeFileSync(path.join(pausedDir, 'instance:aaa-aaa'), JSON.stringify({ pids: [studio.pid] }));

    bridge.cleanupStalePeers();
    await waitForState(studio.pid!, 'S');
    expect(fs.readdirSync(pausedDir)).toEqual([]);

    bridge.clearAllPendingRequests();
  });

  test('a marker whose processes are gone does not keep a silent peer listed', async () => {
    const { bridge } = pausedBridge();
    studio.kill('SIGKILL');
    await once(studio, 'exit');
    silentFor(bridge, 600_000);
    bridge.cleanupStalePeers();
    expect(bridge.getPeers()).toEqual([]);
  });
});
