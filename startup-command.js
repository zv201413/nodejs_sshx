'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const dotenv = require('dotenv');
const { createKomariEnv } = require('./runtime-files');

function readStartupConfig(getConfig) {
  if (getConfig('STARTUP_ENABLE', 'startup-enable', '') === 'false') return { enabled: false };
  const command = String(getConfig('STARTUP_COMMAND', 'startup-command', '')).trim();
  if (!command) return { enabled: false };
  return {
    enabled: true, command,
    home: getConfig('STARTUP_HOME', 'startup-home', ''),
    cwd: getConfig('STARTUP_DIR', 'startup-dir', ''),
    envFile: getConfig('STARTUP_ENV_FILE', 'startup-env-file', ''),
    restart: getConfig('STARTUP_AUTORESTART', 'startup-autorestart', 'true') === 'true',
  };
}

function resolveHomePath(value, home, base) {
  const expanded = String(value).replace(/^~(?=\/|$)/, home)
    .replace(/\$\{HOME\}|\$HOME\b/g, home);
  return path.resolve(base, expanded);
}

function prepareStartup(config, { directory, serverRoot, env, komariEnv }) {
  const base = config.home ? { ...env } : komariEnv(directory, { env });
  const home = config.home ? resolveHomePath(config.home, env.HOME || serverRoot, serverRoot) : base.HOME;
  if (!fs.statSync(home).isDirectory()) throw new Error('startup-home 必须是已存在的目录');
  const cwd = config.cwd ? resolveHomePath(config.cwd, home, serverRoot) : home;
  if (!fs.statSync(cwd).isDirectory()) throw new Error('startup-dir 必须是已存在的目录');
  let fileEnv = {};
  // dotenv also accepts direct `export KEY=value` declarations in an existing
  // shell script. Parse assignments only; never execute its watchdog/bridge loop.
  if (config.envFile) fileEnv = dotenv.parse(fs.readFileSync(resolveHomePath(config.envFile, home, cwd)));
  const childEnv = { ...fileEnv, ...base, HOME: home, NODEJS_SSHX_DIR: serverRoot };
  childEnv.SHELL = '/bin/bash';
  childEnv.PATH = [path.join(home, '.opencode/bin'), path.join(home, '.local/bin'),
    path.join(home, '.npm-global/bin'), base.PATH || '/usr/local/bin:/usr/bin:/bin'].join(path.delimiter);
  return { ...config, cwd, env: childEnv };
}

// Keep partial secrets between chunks so split stdout writes cannot reveal a token.
function outputLogger(env, append) {
  const secrets = [...new Set(Object.entries(env)
    .filter(([key, value]) => /token|secret|password|api.?key|pwd/i.test(key) && value)
    .map(([, value]) => String(value)))].sort((a, b) => b.length - a.length);
  const keep = Math.max(0, ...secrets.map(value => value.length - 1));
  const lineSafe = secrets.every(value => !value.includes('\n'));
  const decoder = new StringDecoder('utf8');
  let pending = '';
  function flush(final) {
    let cut = final ? pending.length : Math.max(0, pending.length - keep);
    if (!final && lineSafe) cut = Math.max(cut, pending.lastIndexOf('\n') + 1);
    // A secret straddling the cut must stay buffered until it can be redacted whole.
    let before;
    do {
      before = cut;
      for (const secret of secrets) {
        const at = pending.lastIndexOf(secret, cut - 1);
        if (at >= 0 && at < cut && at + secret.length > cut) cut = at;
      }
    } while (before !== cut);
    let output = pending.slice(0, cut);
    pending = pending.slice(cut);
    for (const secret of secrets) output = output.replaceAll(secret, '[redacted]');
    if (output) append(output);
  }
  return {
    write(chunk) { pending += decoder.write(chunk); flush(false); },
    end() { pending += decoder.end(); flush(true); },
  };
}

function createStartupService({ directory, getConfig, logGuard,
  serverRoot = __dirname, env = process.env, komariEnv = createKomariEnv,
  retryDelayMs = 5000, stopTimeoutMs = 10000, log = console.log, logName = 'startup.log', name = 'Startup',
}) {
  let stopped = false;
  let prepared;
  let child;
  let retryTimer;
  let forceTimer;
  let failures = 0;
  let completion = Promise.resolve();
  function signalGroup(running, signal) {
    if (!running?.pid) return;
    try { process.kill(-running.pid, signal); }
    catch (error) { if (error.code !== 'ESRCH') log(`[${name}] 发送 ${signal} 失败 (${error.code})`); }
  }
  function launch() {
    if (stopped) return;
    const startedAt = Date.now();
    const running = spawn('/bin/bash', ['-c', prepared.command], {
      cwd: prepared.cwd, env: prepared.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    child = running;
    const stdout = outputLogger(prepared.env, output => logGuard.append(logName, output));
    const stderr = outputLogger(prepared.env, output => logGuard.append(logName, output));
    running.stdout.on('data', stdout.write);
    running.stderr.on('data', stderr.write);
    running.on('error', error => log(`[${name}] 无法启动命令 (${error.code})`));
    // On shell exit, stop any remaining descendants before retrying the command.
    running.once('exit', () => {
      signalGroup(running, 'SIGTERM');
      if (!forceTimer) forceTimer = setTimeout(() => signalGroup(running, 'SIGKILL'), stopTimeoutMs);
    });
    completion = new Promise(resolve => running.once('close', (code, signal) => {
      stdout.end(); stderr.end();
      clearTimeout(forceTimer); forceTimer = null;
      if (child === running) child = null;
      resolve();
      if (stopped || !prepared.restart) return;
      if (Date.now() - startedAt > 60000) failures = 0;
      const delay = Math.min(retryDelayMs * 2 ** Math.min(failures++, 5), 30000);
      log(`[${name}] 命令退出 (${code ?? signal})，${delay / 1000} 秒后重试；详情见 ${logName}`);
      retryTimer = setTimeout(launch, delay);
      retryTimer.unref();
    }));
    log(`[${name}] 已启动附加命令；HOME=${prepared.env.HOME}，工作目录=${prepared.cwd}；输出见 ${logName}`);
  }
  async function start() {
    if (stopped) return null;
    if (prepared) return prepared;
    const config = readStartupConfig(getConfig);
    if (!config.enabled) return null;
    try {
      prepared = prepareStartup(config, { directory, serverRoot, env, komariEnv });
      launch();
      return prepared;
    } catch (error) {
      prepared = undefined;
      // Do not print command contents or .env parsing details.
      throw new Error(`[Startup] 初始化失败 (${error.code || '配置无效'})，请核对 HOME、目录和 .env 文件`);
    }
  }
  async function stop() {
    stopped = true;
    clearTimeout(retryTimer);
    if (!child) return;
    const running = child;
    signalGroup(running, 'SIGTERM');
    if (!forceTimer) forceTimer = setTimeout(() => signalGroup(running, 'SIGKILL'), stopTimeoutMs);
    await completion;
  }
  return { start, stop };
}

module.exports = { readStartupConfig, prepareStartup, createStartupService, outputLogger };
