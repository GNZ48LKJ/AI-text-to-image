/**
 * 桌面壳（Electron 主进程 · CommonJS）
 *
 * 用 .cjs 而不是 .js 是必要的：package.json 里是 "type": "module"，
 * 在 ESM 下 import 'electron' 会被解析成 node_modules/electron 那个 npm 包
 * （只导出二进制的路径），拿不到 app / BrowserWindow。CommonJS 的
 * require('electron') 才会拿到 Electron 注入的内置模块。
 *
 * 只做四件事：开窗口、起本地服务、把数据目录指到可写位置、处理单实例。
 * 业务逻辑（网关转发、扩图参数、接入配置）全部复用 server/，
 * 桌面版和 `node server/index.js` 跑的是同一份代码。
 */
const electron = require('electron');
const { app, BrowserWindow, Menu, shell, dialog } = electron;
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

const APP_ROOT = path.resolve(__dirname, '..');

app.setAppUserModelId('com.puretea.aio.clean');
process.env.HOST = '127.0.0.1';
process.env.GATEWAY_BASE_URL = '';
process.env.GATEWAY_API_KEY = '';
delete process.env.AIO_DATA_DIR;

let mainWindow = null;
let httpServer = null;

/* 单实例：再点一次图标就激活已有窗口，避免起两个服务抢端口 */
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
}

/** 首次启动把随包携带的接入配置复制到用户目录（之后用户改的是自己那份） */
function seedData(dataDir) {
  const seedSrc = app.isPackaged
    ? path.join(process.resourcesPath, 'seed', 'providers.json')
    : path.join(APP_ROOT, 'data', 'providers.json');
  const dst = path.join(dataDir, 'providers.json');
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    if (!fs.existsSync(dst) && fs.existsSync(seedSrc)) {
      fs.copyFileSync(seedSrc, dst);
    }
  } catch (err) {
    console.error('[desktop] 播种接入配置失败：', err && err.message ? err.message : err);
  }
}

async function bootstrap() {
  // 允许用环境变量指定数据目录（自动化测试时把数据指到项目里，避免污染用户配置）
  const externalDataDir = process.env.AIO_DATA_DIR;
  const dataDir = externalDataDir || path.join(app.getPath('userData'), 'data');
  if (!externalDataDir) seedData(dataDir);

  // 打包后程序目录是只读的，数据必须落在 userData
  process.env.AIO_DATA_DIR = dataDir;
  process.env.OPEN_BROWSER = '0';
  if (!process.env.LOG_LEVEL) process.env.LOG_LEVEL = 'warn';

  const entry = pathToFileURL(path.join(APP_ROOT, 'server', 'index.js')).href;
  const { startServer } = await import(entry);

  // 默认 8787；被占（例如还在跑命令行版）就退到系统分配的空闲端口
  let started;
  try {
    started = await startServer({ port: 8787, quiet: true });
  } catch (err) {
    if (!err || err.code !== 'EADDRINUSE') throw err;
    started = await startServer({ port: 0, quiet: true });
  }

  httpServer = started.server;
  createWindow(started.url);
}

function createWindow(url) {
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 1180,
    minHeight: 720,
    title: 'AI 扩图工作台（空白版）',
    backgroundColor: '#f6f7f9',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  Menu.setApplicationMenu(null);
  // 页面的 <title> 会覆盖窗口标题，这里锁住品牌名
  mainWindow.on('page-title-updated', (e) => e.preventDefault());
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // 页面里的外链交给系统浏览器，不在应用内开新窗口
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:/i.test(target)) shell.openExternal(target);
    return { action: 'deny' };
  });

  mainWindow.loadURL(url);
}

app.whenReady().then(bootstrap).catch((err) => {
  const detail = (err && err.stack) || String(err);
  // 先把堆栈落到临时目录：万一弹窗内容看不全，也能事后排查
  try {
    fs.writeFileSync(path.join(app.getPath('temp'), 'aio-startup-error.log'), `${detail}\n`, 'utf8');
  } catch {
    /* 写不了就算了 */
  }
  dialog.showErrorBox('AI 扩图工作台启动失败', detail);
  app.quit();
});

app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => {
  try {
    if (httpServer) httpServer.close();
  } catch {
    /* 关不掉也无所谓，进程要退了 */
  }
});
