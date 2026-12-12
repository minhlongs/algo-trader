#!/usr/bin/env node
/**
 * poteto-merge — Universal High-Trust Auto-Merge CLI (zero --skip-review / --skip-checks bypasses).
 */
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const corePath = path.join(os.homedir(), '.claude', 'poteto-core', 'safe-merge-gate.mjs');
const { runPotetoSafeMerge } = await import(pathToFileURL(corePath).href);

const args = process.argv.slice(2);
const getArg = (flag, fallback = '') => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const mainRoot = path.resolve(getArg('--main', process.cwd()));
const worktreePath = path.resolve(getArg('--worktree', process.cwd()));
const branch = getArg('--branch', '');
const baseBranch = getArg('--base', 'main');

if (!branch) {
  console.error('Usage: poteto-merge --main <mainRepo> --worktree <wtPath> --branch <branch> [--base main]');
  process.exit(2);
}

const out = runPotetoSafeMerge({ mainRoot, worktreePath, branch, baseBranch });
console.log(JSON.stringify(out, null, 2));
process.exit(out.ok ? 0 : 2);
