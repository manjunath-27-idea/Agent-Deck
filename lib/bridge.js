'use strict';

/**
 * Bridge discovery helpers — pure Node, no `vscode` import.
 *
 * While the MissionServer runs, Agent Deck writes `~/.agent-deck/bridge.json`
 * with the loopback port + token so external clients (the OpenCode
 * `agent-deck-swarm` plugin) can talk to the extension. The file is removed
 * on shutdown when it still belongs to this process.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

function bridgeFile() {
  const override = String(process.env.AGENT_DECK_BRIDGE_FILE || '').trim();
  if (override) return override;
  return path.join(os.homedir(), '.agent-deck', 'bridge.json');
}

function writeBridge(info, file) {
  const target = file || bridgeFile();
  const data = {
    port: Number(info.port),
    token: String(info.token),
    url: String(info.url || ''),
    pid: process.pid,
    startedAt: Date.now(),
  };
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = target + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  try {
    fs.renameSync(tmp, target);
  } catch (e) {
    // Windows can refuse a rename over a file another process holds open; fall back to a direct write.
    fs.writeFileSync(target, JSON.stringify(data, null, 2));
    try {
      fs.rmSync(tmp, { force: true });
    } catch (e2) {
      /* ignore */
    }
  }
  return data;
}

function readBridge(file) {
  const target = file || bridgeFile();
  try {
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.port && parsed.token) return parsed;
  } catch (e) {
    /* missing or corrupt */
  }
  return null;
}

/** Remove the bridge file only when it still points at the server being stopped. */
function removeBridge(info, file) {
  const target = file || bridgeFile();
  const current = readBridge(target);
  if (!current) return false;
  if (info && (Number(current.port) !== Number(info.port) || current.token !== info.token)) return false;
  try {
    fs.rmSync(target, { force: true });
    return true;
  } catch (e) {
    return false;
  }
}

module.exports = { bridgeFile, writeBridge, readBridge, removeBridge };
