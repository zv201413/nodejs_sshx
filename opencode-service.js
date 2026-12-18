'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { createStartupService, outputLogger } = require('./startup-command');

const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
function readOpenCodeConfig(getConfig, serverRoot = __dirname) {
  if (getConfig('OPENCODE_ENABLE', 'oc-enable', 'false') !== 'true') return { enabled: false };
  const get = (env, key, fallback = '') => String(getConfig(env, key, fallback)).trim();
  const config = {
    enabled: true, token: get('TELEGRAM_BOT_TOKEN', 'tg-token'), users: get('TELEGRAM_USER_IDS', 'tg-users'),
    chats: get('TELEGRAM_CHAT_IDS', 'tg-chats'), model: get('OPENCODE_MODEL', 'oc-model'),
    baseURL: get('OPENCODE_BASE_URL', 'oc-base-url'), apiKey: get('OPENCODE_API_KEY', 'oc-api-key'),
    port: Number(get('OPENCODE_PORT', 'oc-port', '4097')), mode: get('OPENCODE_MODE', 'oc-mode', 'serve'),
    host: get('OPENCODE_HOST', 'oc-host', '127.0.0.1'),
    dataDir: path.resolve(serverRoot, get('OPENCODE_DATA_DIR', 'oc-data-dir', '.opencode-panel')),
    telegramAPI: get('TELEGRAM_API_URL', 'tg-api', 'https://api.telegram.org'),
  };
  if (!config.token || !/^\d+(?:[\s,]+\d+)*$/.test(config.users) || !config.model || !config.baseURL || !config.apiKey)
    throw new Error('[OpenCode] 请填写 tg-token、数字 tg-users、oc-model、oc-base-url 和 oc-api-key');
  if (config.chats && !/^-?\d+(?:[\s,]+-?\d+)*$/.test(config.chats)) throw new Error('[OpenCode] tg-chats 必须是数字聊天 ID');
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new Error('[OpenCode] oc-port 无效');
  if (!['web', 'serve'].includes(config.mode)) throw new Error('[OpenCode] oc-mode 必须是 serve 或 web');
  for (const value of [config.baseURL, config.telegramAPI]) {
    let url;
    try { url = new URL(value); } catch { throw new Error('[OpenCode] API 地址无效'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('[OpenCode] API 地址无效');
  }
  return config;
}

function runtimePaths(dataDir) {
  const home = path.join(dataDir, 'home');
  return { dataDir, home, workspace: path.join(dataDir, 'workspace'), runtime: path.join(dataDir, 'runtime'),
    config: path.join(home, '.config/opencode'), share: path.join(home, '.local/share'),
    state: path.join(home, '.local/state'), cache: path.join(home, '.cache'),
    binary: path.join(dataDir, 'runtime/node_modules/.bin/opencode') };
}
function runtimeEnv(config, paths, inherited = process.env) {
  const env = { ...inherited, HOME: paths.home, XDG_CONFIG_HOME: path.join(paths.home, '.config'),
    XDG_DATA_HOME: paths.share, XDG_STATE_HOME: paths.state, XDG_CACHE_HOME: paths.cache,
    OPENCODE_CONFIG_DIR: paths.config, OPENCODE_BIN: paths.binary,
    OPENCODE_DISABLE_MODELS_FETCH: 'true', OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
    OPENCODE_PROVIDER_API_KEY: config.apiKey,
    tg_token: config.token, TELEGRAM_BOT_TOKEN: config.token, tg_users: config.users, TELEGRAM_USER_IDS: config.users,
    tg_chats: config.chats, TELEGRAM_CHAT_IDS: config.chats,
    tg_dir: paths.workspace, TELEGRAM_DIRECTORY: paths.workspace,
    tg_state: path.join(paths.state, 'opencode/telegram'), TELEGRAM_STATE_DIR: path.join(paths.state, 'opencode/telegram'),
    tg_api: config.telegramAPI, TELEGRAM_API_URL: config.telegramAPI,
    oc_mode: config.mode, OPENCODE_MODE: config.mode, oc_port: String(config.port), OPENCODE_PORT: String(config.port),
    oc_host: config.host, OPENCODE_HOST: config.host,
  };
  delete env.OPENCODE_CONFIG; delete env.OPENCODE_CONFIG_CONTENT;
  return env;
}
function processIdentity(pid) {
  try { return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1).split(' ')[19]; } catch { return null; }
}
function acquireLock(dataDir) {
  const filename = path.join(dataDir, '.service-lock.json');
  const record = { pid: process.pid, identity: processIdentity(process.pid), nonce: randomUUID() };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(filename, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
      return () => {
        try { if (JSON.parse(fs.readFileSync(filename)).nonce === record.nonce) fs.unlinkSync(filename); } catch {}
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const stat = fs.lstatSync(filename);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('[OpenCode] 服务锁文件无效');
      const old = JSON.parse(fs.readFileSync(filename));
      if (old.identity && old.identity === processIdentity(old.pid)) throw new Error('[OpenCode] 此数据目录已有运行实例');
      fs.unlinkSync(filename);
    }
  }
  throw new Error('[OpenCode] 无法取得服务锁');
}

function createOpenCodeService({ directory, getConfig, logGuard, serverRoot = __dirname, env = process.env,
  log = console.log, installPackages, retryDelayMs = 5000 }) {
  let stopped = false, starting, service, operation, releaseLock, initRetry;
  let initFailures = 0;
  async function run(command, args, childEnv, capture = false) {
    if (stopped) throw new Error('[OpenCode] 启动已取消');
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, { env: childEnv, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      operation = child;
      let output = '';
      const stdout = outputLogger(childEnv, data => capture ? output += data : logGuard.append('opencode.log', data));
      const stderr = outputLogger(childEnv, data => logGuard.append('opencode.log', data));
      child.stdout.on('data', stdout.write); child.stderr.on('data', stderr.write);
      child.once('error', error => reject(new Error(`[OpenCode] 无法执行安装工具 (${error.code})`)));
      child.once('close', code => {
        stdout.end(); stderr.end(); if (operation === child) operation = null;
        if (code === 0) resolve(output.trim()); else reject(new Error(`[OpenCode] 安装或版本检查失败 (${code})，详见 opencode.log`));
      });
    });
  }
  async function prepare() {
    const config = readOpenCodeConfig(getConfig, serverRoot);
    if (!config.enabled || stopped) return null;
    if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('[OpenCode] 融合部署需要 Node.js 22 或更新版本');
    const bundle = path.join(serverRoot, 'integrations/opencode');
    const versions = JSON.parse(fs.readFileSync(path.join(bundle, 'versions.json')));
    const paths = runtimePaths(config.dataDir);
    for (const dir of Object.values(paths).filter(value => value !== paths.binary)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    releaseLock = acquireLock(paths.dataDir);
    const childEnv = runtimeEnv(config, paths, env);
    const install = installPackages || (async (prefix, packages, options = []) => {
      await run('npm', ['install', '--prefix', prefix, '--no-audit', '--no-fund', '--no-package-lock', ...options, ...packages], childEnv);
    });
    let binaryVersion = '';
    if (fs.existsSync(paths.binary)) binaryVersion = await run(paths.binary, ['--version'], childEnv, true);
    if (binaryVersion !== versions.opencode) {
      log(`[OpenCode] 首次安装运行时 ${versions.opencode}；数据目录 ${paths.dataDir}`);
      await install(paths.runtime, [`opencode-ai@${versions.opencode}`]);
      if (stopped) return null;
      if (await run(paths.binary, ['--version'], childEnv, true) !== versions.opencode) throw new Error('[OpenCode] 安装版本与部署包不一致');
    }
    const installer = await import(pathToFileURL(path.join(bundle, 'scripts/install-telegram.mjs')).href);
    await installer.install(paths.config);
    const dependencies = { sdk: versions.sdk, plugin: versions.opencode };
    const marker = path.join(paths.config, '.panel-dependencies.json');
    let installed;
    try { installed = JSON.parse(fs.readFileSync(marker)); } catch {}
    if (JSON.stringify(installed) !== JSON.stringify(dependencies) ||
      !fs.existsSync(path.join(paths.config, 'node_modules/@opencode-ai/sdk/package.json')) ||
      !fs.existsSync(path.join(paths.config, 'node_modules/@opencode-ai/plugin/package.json'))) {
      await install(paths.config, [`@opencode-ai/plugin@${versions.opencode}`], ['--ignore-scripts']);
      if (stopped) return null;
      fs.writeFileSync(marker, JSON.stringify(dependencies), { mode: 0o600 });
    }
    // The managed file contains an env reference, never the API key itself.
    const nativeConfig = {
      model: `panel/${config.model}`, small_model: `panel/${config.model}`, permission: { bash: 'ask' },
      provider: { panel: { npm: '@ai-sdk/openai-compatible', name: 'Panel',
        options: { baseURL: config.baseURL, apiKey: '{env:OPENCODE_PROVIDER_API_KEY}' },
        models: { [config.model]: { name: config.model, limit: { context: 32768, output: 4096 } } } } },
    };
    const managedConfig = path.join(paths.config, 'panel.json');
    fs.writeFileSync(managedConfig, JSON.stringify(nativeConfig, null, 2) + '\n', { mode: 0o600 });
    childEnv.OPENCODE_CONFIG = managedConfig;
    if (stopped) return null;
    const startup = { 'startup-command': `bash ${quote(path.join(bundle, 'scripts/start-opencode.sh'))}`,
      'startup-home': paths.home, 'startup-dir': paths.workspace, 'startup-autorestart': 'true' };
    service = createStartupService({ directory, serverRoot, logGuard, env: childEnv, log, retryDelayMs,
      logName: 'opencode.log', name: 'OpenCode', getConfig: (_env, key, fallback) => startup[key] ?? fallback });
    await service.start();
    log(`[OpenCode] 原生 TG 已配置；工作区 ${paths.workspace}，服务 ${config.host}:${config.port}`);
    return { config, paths, env: childEnv, versions };
  }
  async function start() {
    if (stopped) return null;
    if (!starting) starting = prepare().catch(error => {
      const initialized = Boolean(releaseLock);
      releaseLock?.(); releaseLock = null;
      if (initialized && !stopped) {
        const delay = Math.min(retryDelayMs * 2 ** Math.min(initFailures++, 5), 30000);
        log(`[OpenCode] 安装或初始化未完成，${delay / 1000} 秒后重试；详见 opencode.log`);
        initRetry = setTimeout(() => { starting = null; start().catch(error => log(error.message)); }, delay);
        initRetry.unref();
      }
      throw error;
    });
    return starting;
  }
  async function stop() {
    stopped = true;
    clearTimeout(initRetry);
    if (operation?.pid) {
      const child = operation;
      try { process.kill(-child.pid, 'SIGTERM'); } catch {}
      const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 2000);
      await starting?.catch(() => {});
      clearTimeout(timer);
    } else await starting?.catch(() => {});
    await service?.stop();
    releaseLock?.(); releaseLock = null;
  }
  return { start, stop };
}

module.exports = { readOpenCodeConfig, runtimePaths, runtimeEnv, createOpenCodeService };
