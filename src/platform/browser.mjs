import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

// Edge、Chrome 通常不在 PATH 里，按安装位置找；找不到就交给系统默认浏览器。
export function findAppBrowser(env = process.env) {
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean);
  const apps = [['Microsoft', 'Edge', 'Application', 'msedge.exe'], ['Google', 'Chrome', 'Application', 'chrome.exe']];
  for (const app of apps) {
    for (const root of roots) {
      const file = path.join(root, ...app);
      if (fs.existsSync(file)) return file;
    }
  }
  return null;
}

// Browser tests can use a configured executable or a locally installed browser.
export function findHeadlessBrowser(env = process.env, platform = process.platform) {
  const configured = env.CW_BROWSER_EXECUTABLE || env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (configured && fs.existsSync(configured)) return configured;

  const candidates = platform === 'win32'
    ? [
      ...['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'].filter(key => env[key])
        .flatMap(key => [
          path.join(env[key], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          path.join(env[key], 'Google', 'Chrome', 'Application', 'chrome.exe'),
        ]),
    ]
    : platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        '/Applications/Chromium.app/Contents/MacOS/Chromium']
      : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable', '/usr/bin/microsoft-edge', '/snap/bin/chromium'];
  for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate;

  const names = platform === 'win32'
    ? ['msedge.exe', 'chrome.exe']
    : platform === 'darwin'
      ? ['Google Chrome', 'Microsoft Edge', 'Chromium']
      : ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'microsoft-edge'];
  for (const directory of String(env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = path.join(directory, name);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function openBrowser(url) {
  const launch = (command, args, onFail) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', onFail);
    child.unref();
  };
  if (process.platform === 'darwin') {
    launch('open', [url], () => {});
    return 'open';
  }
  const systemDefault = () => launch('cmd', ['/c', 'start', '', url], () => {});
  const app = findAppBrowser();
  if (app) {
    launch(app, ['--app=' + url], systemDefault);
    return path.basename(app, '.exe');
  }
  systemDefault();
  return 'cmd';
}
