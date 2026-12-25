/**
 * Full application restart helpers for dsh-continue-guard.
 *
 * The host process is either:
 *  - an Electron Desktop Host child (argv[1] points at dsh-desktop-host/lib/index.js
 *    and there is an Electron main parent process). In this mode quitting only the
 *    host would make Electron's fatal-recovery dialog appear instead of restarting
 *    cleanly, so we ALSO stop the Electron parent and relaunch its executable via a
 *    detached helper script that waits for BOTH processes to exit first.
 *  - a standalone `dsh web` node process. It is terminated and a detached helper
 *    starts it again with the exact same argv.
 *
 * Builtins only: never import @deepseek-ai/* at module scope in a link: plugin.
 */
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';

/** Read all (pid, ppid) pairs quickly on Windows for parent resolution. */
export function readHostConnections() {
  return { pid: process.pid, ppid: process.ppid };
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Decide how this host was launched, from its argv and executable name.
 * Pure and exported for tests.
 */
export function detectDesktopLaunch(info = {}) {
  const execPath = String(info.execPath ?? process.execPath);
  const argv = Array.isArray(info.argv) ? info.argv.map(String) : process.argv.map(String);
  const execName = basename(execPath).toLowerCase();
  // Electron main runs Electron.exe as a GUI app; a child running under
  // ELECTRON_RUN_AS_NODE=1 is the host process. Either way argv[1] contains the
  // desktop-host entry when this is the desktop profile host.
  const entryText = argv.join(' ').toLowerCase();
  const isDesktopHostEntry = entryText.includes('dsh-desktop-host');
  const isElectronBinary = execName === 'deepseek harness.exe' || execName === 'electron.exe' || /electron/i.test(execName);
  if (isDesktopHostEntry || (isElectronBinary && info.env?.ELECTRON_RUN_AS_NODE === '1')) {
    return { kind: 'desktop', executable: execPath };
  }
  // Otherwise a standalone Node/Electron-node `dsh web` server.
  return { kind: 'web', executable: execPath };
}

/** Quote one Windows argument for a cmd/PowerShell command line. */
export function quoteArg(arg) {
  const s = String(arg);
  if (s === '') return '""';
  if (!/[\s"]/.test(s)) return s;
  // Backslash-escape per Windows command-line rules.
  const escaped = s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

/** Build a PowerShell script that waits for pids to die, then starts the app detached. */
export function buildWindowsHelperScript({ targets, launchExe, launchArgs, extraWaitPids = [] }) {
  const lines = [
    "$ErrorActionPreference = 'SilentlyContinue'",
  ];
  for (const pid of [...new Set([...targets, ...extraWaitPids].map(Number).filter((n) => Number.isFinite(n) && n > 0))]) {
    // Kill processes that do not exit by themselves after their host child is gone.
    lines.push(`Stop-Process -Id ${Math.round(pid)} -Force`);
  }
  lines.push('Start-Sleep -Milliseconds 1200');
  // Also make sure any lingering electron child of this app tree is gone (best effort by name when target was an app).
  lines.push(`$exe = ${psQuote(launchExe)}`);
  const argsList = launchArgs.map(psQuote).join(',');
  if (argsList === '') {
    lines.push('Start-Process -FilePath $exe -WorkingDirectory (Get-Location).Path');
  } else {
    lines.push(`$argsList = @(${argsList})`);
    lines.push('Start-Process -FilePath $exe -ArgumentList $argsList');
  }
  lines.push('Start-Sleep -Milliseconds 800');
  lines.push(`Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue`);
  return lines.join('\r\n');
}


/**
 * Spawn the relaunch helper detached so it survives every DSH process exiting.
 * Returns the launched helper handle (for tests).
 */
export function restartDesktopApp(action) {
  const { mode, execPath, argv, log } = action;
  if (process.platform !== 'win32') {
    throw new Error('desktop relaunch helper currently supports Windows only');
  }
  const delayMs = Math.max(800, Number(action.delayMs) || 1500);
  const tempDir = tmpdir();
  const tag = `${Date.now()}-${process.pid}`;
  const scriptPath = join(tempDir, `dsh-restart-${tag}.ps1`);
  const vbsPath = join(tempDir, `dsh-restart-${tag}.vbs`);

  let script;
  if (mode.kind === 'desktop') {
    // Host child is our process; its parent is Electron main (unless argv was a
    // test double). Killing the host also drops the host IPC; Electron's main
    // treats that as a failure and opens the recovery dialog unless we close
    // the parent too, which this helper does BEFORE relaunching.
    const mainPid = process.ppid && process.ppid !== process.pid ? process.ppid : null;
    // Launch the real Electron executable (strip ELECTRON_RUN_AS_NODE by starting
    // it fresh via Start-Process, which inherits no per-process env from us once
    // we use a clean env, so also clear it in the helper environment).
    script = buildWindowsHelperScript({
      targets: [process.pid, ...(mainPid ? [mainPid] : [])],
      launchExe: execPath,
      launchArgs: [],
    }).replace("Start-Process -FilePath $exe -WorkingDirectory (Get-Location).Path",
      `$env:ELECTRON_RUN_AS_NODE = $null\r\nStart-Process -FilePath $exe -WorkingDirectory (Get-Location).Path`);
  } else {
    // Web host: argv = [node/electron-node, dsh.js (or cli.js), '--profile', 'web', ...].
    // Drop runtime-only arguments that belong to Electron's own invocation.
    const args = argv.slice(1).filter((a) => !String(a).startsWith('--expose-internals'));
    script = buildWindowsHelperScript({ targets: [process.pid], launchExe: execPath, launchArgs: args })
      .replace("Start-Process -FilePath $exe -WorkingDirectory (Get-Location).Path",
        `$env:ELECTRON_RUN_AS_NODE = '1'\r\nStart-Process -FilePath $exe -ArgumentList $argsList -WorkingDirectory (Get-Location).Path`);
  }
  // Ensure helper waits for us to finish our HTTP response first.
  script = `Start-Sleep -Milliseconds ${Math.round(delayMs)}\r\n` + script;

  writeFileSync(scriptPath, script, 'utf8');
  // Launch PowerShell hidden through wscript (VBS wrapper) so no console window
  // ever flashes and the helper is not a child of our process group for console Ctrl+C.
  const vbs = [
    'Set shell = CreateObject("WScript.Shell")',
    `shell.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File " & Chr(34) & "${scriptPath.replace(/\\/g, '\\')}" & Chr(34), 0, False`,
    'Set shell = Nothing',
  ].join('\r\n');
  writeFileSync(vbsPath, vbs, 'utf8');

  const child = spawn('wscript.exe', [vbsPath], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  child.on('error', (err) => log?.error?.(`restart helper spawn error: ${err?.message ?? err}`));
  try {
    setTimeout(() => { try { unlinkSync(vbsPath); } catch {} }, 15000).unref?.();
  } catch {}
  return { helperPid: child.pid, scriptPath };
}
