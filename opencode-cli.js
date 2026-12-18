#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { runtimePaths, runtimeEnv } = require('./opencode-service');
require('dotenv').config({ path: path.join(__dirname, '.env'), quiet: true });
const values = {};
const installValues = {};
const text = fs.readFileSync(path.join(__dirname, 'application.properties'), 'utf8');
for (const line of text.split('\n')) {
  if (line.trim().startsWith('#')) continue;
  if (line.trim().startsWith('install=')) {
    for (const match of line.matchAll(/([a-zA-Z_][a-zA-Z0-9_\-]*)="((?:[^"\\]|\\.)*)"/g)) installValues[match[1]] = JSON.parse('"' + match[2] + '"');
  } else {
    const at = line.indexOf('=');
    if (at > 0) values[line.slice(0, at).trim()] = line.slice(at + 1).trim().replace(/^"(.*)"$/, '$1');
  }
}
Object.assign(values, installValues);
const get = (key, env, fallback = '') => values[key] || values[key.replace(/-/g, '_')] || process.env[env] || fallback;
const paths = runtimePaths(path.resolve(__dirname, get('oc-data-dir', 'OPENCODE_DATA_DIR', '.opencode-panel')));
if (!fs.existsSync(paths.binary)) {
  console.error('请先在配置页面启用 OpenCode + TG，并让面板完成首次安装。'); process.exit(1);
}
const env = runtimeEnv({ token: '', users: '', chats: '', model: '', apiKey: get('oc-api-key', 'OPENCODE_API_KEY'),
  mode: 'serve', host: '127.0.0.1', port: 4097, telegramAPI: 'https://api.telegram.org' }, paths);
env.OPENCODE_CONFIG = path.join(paths.config, 'panel.json');
let args = process.argv.slice(2);
if (!args.length) {
  let host = get('oc-host', 'OPENCODE_HOST', '127.0.0.1');
  if (host === '0.0.0.0') host = '127.0.0.1';
  if (host === '::') host = '::1';
  if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`;
  args = ['attach', `http://${host}:${get('oc-port', 'OPENCODE_PORT', '4097')}`, '--dir', paths.workspace];
}
const child = spawn(paths.binary, args, { cwd: paths.workspace, env, stdio: 'inherit' });
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal));
child.once('error', error => { console.error(`OpenCode 启动失败 (${error.code})`); process.exitCode = 1; });
child.once('exit', (code, signal) => { process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 143); });
