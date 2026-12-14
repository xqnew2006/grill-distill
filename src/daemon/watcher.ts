import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createAdapters } from '../adapters/index.js';
import { runDistillationSweep } from '../core/distiller.js';
import { DualModeLlmDriver } from '../llm/driver.js';
import { ensureHomeLayout, loadConfig } from '../store/home.js';

export interface DaemonStatus {
  running: boolean;
  pid?: number;
  pidFile: string;
  logFile: string;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Inspects whether the background 10h distillation daemon is running.
 */
export function getDaemonStatus(homeDir: string): DaemonStatus {
  ensureHomeLayout(homeDir);
  const pidFile = path.join(homeDir, 'daemon.pid');
  const logFile = path.join(homeDir, 'daemon.log');
  if (!fs.existsSync(pidFile)) {
    return { running: false, pidFile, logFile };
  }

  const raw = fs.readFileSync(pidFile, 'utf8').trim();
  const pid = Number(raw);
  if (!isPidAlive(pid)) {
    return { running: false, pidFile, logFile };
  }
  return { running: true, pid, pidFile, logFile };
}

/**
 * Launches the detached background watcher daemon.
 */
export function startDaemon(homeDir: string, cliEntryPath: string): DaemonStatus {
  const current = getDaemonStatus(homeDir);
  if (current.running) {
    return current;
  }

  const logFd = fs.openSync(current.logFile, 'a');
  const child = spawn(
    process.execPath,
    [cliEntryPath, '--home', homeDir, 'daemon', 'loop'],
    {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: process.env,
    },
  );
  child.unref();
  fs.closeSync(logFd);

  if (child.pid) {
    fs.writeFileSync(current.pidFile, String(child.pid) + '\n', 'utf8');
  }

  return getDaemonStatus(homeDir);
}

/**
 * Stops the background daemon if running and clears daemon.pid.
 */
export function stopDaemon(homeDir: string): { stopped: boolean; pid?: number } {
  const status = getDaemonStatus(homeDir);
  if (!status.running || !status.pid) {
    if (fs.existsSync(status.pidFile)) {
      fs.rmSync(status.pidFile, { force: true });
    }
    return { stopped: false };
  }

  try {
    process.kill(status.pid, 'SIGTERM');
  } catch {
    // Process may have exited concurrently
  }
  fs.rmSync(status.pidFile, { force: true });
  return { stopped: true, pid: status.pid };
}

/**
 * Runs the periodic polling sweep loop in the foreground (used by the detached daemon).
 */
export async function runDaemonLoop(
  homeDir: string,
  options: { once?: boolean } = {},
): Promise<void> {
  ensureHomeLayout(homeDir);
  let stopping = false;
  let activeTimer: NodeJS.Timeout | null = null;
  let resolveSleep: (() => void) | null = null;

  const onSignal = () => {
    stopping = true;
    if (activeTimer) {
      clearTimeout(activeTimer);
      activeTimer = null;
    }
    resolveSleep?.();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  while (!stopping) {
    const config = loadConfig(homeDir);
    const adapters = createAdapters(config);
    const driver = new DualModeLlmDriver(config);

    try {
      const summary = await runDistillationSweep({
        homeDir,
        adapters,
        driver,
        config,
        limit: 10,
      });
      console.log(
        `[${new Date().toISOString()}] sweep scanned=${summary.scannedSessions} eligible=${summary.eligibleSessions} distilled=${summary.distilledCount} errors=${summary.errorCount}`,
      );
    } catch (err) {
      console.error(`[${new Date().toISOString()}] sweep error: ${(err as Error).message}`);
    }

    if (options.once || stopping) break;
    const intervalMs = Math.max(1, config.pollIntervalMinutes) * 60_000;
    await new Promise<void>((resolve) => {
      resolveSleep = resolve;
      activeTimer = setTimeout(() => {
        activeTimer = null;
        resolveSleep = null;
        resolve();
      }, intervalMs);
    });
  }
}

/**
 * Generates Linux systemd --user service and timer unit files for zero-overhead periodic sweeps.
 */
export function renderSystemdUnits(
  homeDir: string,
  cliEntryPath: string,
): { serviceUnit: string; timerUnit: string } {
  const serviceUnit = `[Unit]
Description=grill-distill 10h post-session curator sweep
After=network-online.target

[Service]
Type=oneshot
ExecStart=${process.execPath} ${cliEntryPath} --home ${homeDir} distill
Environment=PATH=${process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'}

[Install]
WantedBy=default.target
`;

  const timerUnit = `[Unit]
Description=Run grill-distill sweep every 15 minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=15min
Persistent=true

[Install]
WantedBy=timers.target
`;

  return { serviceUnit, timerUnit };
}
