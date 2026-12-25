#!/usr/bin/env node
/**
 * Patch / verify / revert the native Windows「应用」menu of the installed DSH desktop shell
 * so that「重启」appears immediately after「退出」at the end of the menu.
 *
 * Why a script and not a plugin hook: DSH 0.3.x has no extension point for the Electron
 * main-process menu (the「应用」menu is built by lib/main.js inside app.asar). App updates
 * or reinstalls overwrite app.asar, so re-run with --apply after upgrading.
 *
 * Usage (plain Node, e.g. resources/runtime/primary-runtime/dependencies/node/bin/node.exe):
 *   node scripts/patch-native-restart-menu.mjs --check-only [path/to/app.asar]
 *   node scripts/patch-native-restart-menu.mjs --apply      [path/to/app.asar]
 *   node scripts/patch-native-restart-menu.mjs --revert     [path/to/app.asar]
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const mode = process.argv[2] ?? '--check-only';
const explicitAsar = process.argv[3];
const DEFAULT_ASAR = 'C:\\Users\\TGL\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar';
const ASAR = explicitAsar
  ? path.resolve(explicitAsar)
  : (process.env.DSH_RESOURCES_DIR ? path.join(process.env.DSH_RESOURCES_DIR, 'app.asar') : DEFAULT_ASAR);
const BACKUP = ASAR + '.bak-original-menu';

const ITEM_ANCHOR = '\t\t{\n\t\t\trole: "quit",\n\t\t\t...darwin ? { label: currentDesktopLocale().messages.quitApplication } : process.platform === "win32" ? { label: currentDesktopLocale().messages.exitApplication } : {}\n\t\t}\n\t];';
const REPLACEMENT = ITEM_ANCHOR.replace('\n\t];', ',\n\t\t{\n\t\t\tlabel: currentDesktopLocale().messages.restartApplication,\n\t\t\tclick: () => {\n\t\t\t\tif (quitting) return;\n\t\t\t\tapp.relaunch();\n\t\t\t\tquitWithoutConfirmation();\n\t\t\t}\n\t\t}\n\t];');

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function readHeader(fd) {
  const pre = Buffer.alloc(16);
  fs.readSync(fd, pre, 0, 16, 0);
  const headerPickle = pre.readUInt32LE(4);
  const jsonLen = pre.readUInt32LE(12);
  const jsonBuf = Buffer.alloc(jsonLen);
  fs.readSync(fd, jsonBuf, 0, jsonLen, 16);
  return { header: JSON.parse(jsonBuf.toString('utf8')), dataStart: 8 + headerPickle };
}

function collectFiles(header) {
  const list = [];
  const walk = (node, prefix) => {
    for (const [name, entry] of Object.entries(node.files || {})) {
      const rel = prefix ? prefix + '/' + name : name;
      if (entry.files) walk(entry, rel);
      else list.push({ rel, entry });
    }
  };
  walk(header, '');
  return list;
}

function buildHeaderBlock(header) {
  const jsonBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const dataStart = 4 * Math.ceil((16 + jsonBuf.length) / 4);
  const block = Buffer.alloc(dataStart);
  block.writeUInt32LE(4, 0);
  block.writeUInt32LE(dataStart - 8, 4);
  block.writeUInt32LE(dataStart - 12, 8);
  block.writeUInt32LE(jsonBuf.length, 12);
  jsonBuf.copy(block, 16);
  return { block, dataStart };
}

/** Read main.js and verify bounds + selected file hashes and main.js integrity/end/syntax. */
function verifyArchive(filePath) {
  const fd = fs.openSync(filePath, 'r');
  const size = fs.fstatSync(fd).size;
  const { header, dataStart } = readHeader(fd);
  const files = collectFiles(header);
  let badBounds = 0, mismatches = 0, mainFound = false, mainText = '';
  const checkSet = new Set(['lib/main.js', 'lib/preload-app.cjs', 'package.json', 'dsh/desktop-runtime.json']);
  for (const { rel, entry } of files) {
    if (entry.unpacked) continue;
    const start = dataStart + Number(entry.offset);
    const len = Number(entry.size);
    if (start < dataStart || start + len > size) { badBounds++; continue; }
    if (checkSet.has(rel)) {
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, start);
      if (!entry.integrity || sha256(buf) !== entry.integrity.hash) mismatches++;
      if (rel === 'lib/main.js') {
        mainFound = true;
        mainText = buf.toString('utf8');
      }
    }
  }
  fs.closeSync(fd);
  if (mainFound) {
    const complete = mainText.trimEnd().endsWith('export {};');
    if (!complete) mismatches++;
    const tmp = path.join(path.dirname(filePath), '.main-verify-' + process.pid + '.mjs');
    fs.writeFileSync(tmp, mainText);
    const r = spawnSync(process.execPath, ['--check', tmp], { encoding: 'utf8', windowsHide: true });
    fs.unlinkSync(tmp);
    if (r.status !== 0) mismatches++;
  }
  const patched = mainText.includes('label: currentDesktopLocale().messages.restartApplication');
  const ok = mainFound && badBounds === 0 && mismatches === 0 && patched;
  return { ok, patched, files: files.length, badBounds, mismatches, mainFound };
}

function applyPatch() {
  const check = verifyArchive(ASAR);
  if (!check.mainFound) throw new Error('app.asar appears unreadable');
  const fd = fs.openSync(ASAR, 'r');
  const origSize = fs.fstatSync(fd).size;
  const { header, dataStart } = readHeader(fd);
  const mainEnt = header.files.lib.files['main.js'];
  const mainStart = dataStart + Number(mainEnt.offset), mainLen = Number(mainEnt.size);
  const mainBuf = Buffer.alloc(mainLen);
  fs.readSync(fd, mainBuf, 0, mainLen, mainStart);
  const text = mainBuf.toString('utf8');
  if (text.includes('label: currentDesktopLocale().messages.restartApplication')) {
    fs.closeSync(fd);
    return { alreadyPatched: true, verify: verifyArchive(ASAR) };
  }
  if (text.split(ITEM_ANCHOR).length !== 2) { fs.closeSync(fd); throw new Error('menu anchor not found exactly once'); }
  const patched = Buffer.from(text.replace(ITEM_ANCHOR, REPLACEMENT), 'utf8');
  const delta = patched.length - mainBuf.length;
  for (const { entry } of collectFiles(header)) {
    if (entry.unpacked) continue;
    if (Number(entry.offset) === Number(mainEnt.offset) && Number(entry.size) === mainLen) {
      const h = sha256(patched);
      entry.size = patched.length;
      entry.integrity = { algorithm: 'SHA256', hash: h, blockSize: entry.integrity?.blockSize ?? 4194304, blocks: [h] };
    } else if (Number(entry.offset) > Number(mainEnt.offset)) {
      entry.offset = String(Number(entry.offset) + delta);
    }
  }
  const { block, dataStart: newDataStart } = buildHeaderBlock(header);
  if (!fs.existsSync(BACKUP)) fs.copyFileSync(ASAR, BACKUP);
  const tmp = path.join(path.dirname(ASAR), 'app.asar.tmp-restart-menu');
  const outFd = fs.openSync(tmp, 'w');
  fs.writeSync(outFd, block, 0, block.length, 0);
  const copyRange = (s, len, d) => {
    const c = 64 * 1024 * 1024, t = Buffer.alloc(c); let p = 0;
    while (p < len) { const n = Math.min(c, len - p); fs.readSync(fd, t, 0, n, s + p); fs.writeSync(outFd, t, 0, n, d + p); p += n; }
  };
  copyRange(dataStart, mainStart - dataStart, newDataStart);
  fs.writeSync(outFd, patched, 0, patched.length, newDataStart + (mainStart - dataStart));
  const afterS = mainStart + mainLen, afterL = origSize - afterS;
  copyRange(afterS, afterL, newDataStart + (mainStart - dataStart) + patched.length);
  fs.fsyncSync(outFd);
  fs.closeSync(outFd);
  fs.closeSync(fd);
  const v = verifyArchive(tmp);
  if (!v.ok) { fs.unlinkSync(tmp); throw new Error('verification of patched archive failed: ' + JSON.stringify(v)); }
  // Copy new bytes over the existing archive file (same inode handles running app, backup kept separately).
  fs.copyFileSync(tmp, ASAR);
  fs.unlinkSync(tmp);
  return { applied: true, verify: verifyArchive(ASAR) };
}

function revert() {
  if (!fs.existsSync(BACKUP)) throw new Error('backup not found: ' + BACKUP);
  fs.copyFileSync(BACKUP, ASAR);
  return { reverted: true, verify: verifyArchive(ASAR) };
}

try {
  if (mode === '--check-only') {
    const v = verifyArchive(ASAR);
    console.log(JSON.stringify({ path: ASAR, ...v, backup: fs.existsSync(BACKUP) }));
    if (!v.ok) process.exitCode = 1;
  } else if (mode === '--apply') {
    console.log(JSON.stringify(applyPatch()));
  } else if (mode === '--revert') {
    const r = revert();
    console.log(JSON.stringify(r));
    if (!r.verify.ok || r.verify.patched) process.exitCode = 1;
  } else {
    console.error('usage: --check-only | --apply | --revert [path/to/app.asar]');
    process.exitCode = 2;
  }
} catch (error) {
  console.error('FAILED:', error?.message ?? error);
  process.exitCode = 1;
}
