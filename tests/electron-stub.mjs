/**
 * 测试用的 electron 桩。
 *
 * 为什么需要：`core/agent/tools.js` 会拉起 `tools-ops.js`，而后者 `import { BrowserWindow } from 'electron'`。
 * 在 node 里跑测试时没有 electron，那一行会让整个模块加载失败 ——
 * 于是「关掉能力后工具表里还有没有它」这条最该测的断言根本跑不到。
 *
 * 这个桩只实现被 import 到的那几个名字，方法一律空转：测试不碰窗口、不碰对话框。
 * 它只被 tests/loader.mjs 引用，产品代码里没有任何地方会走到它。
 */
const noop = () => {}

export const app = {
  getPath: () => process.env.MANJU_STUDIO_HOME || process.cwd(),
  getName: () => 'manju-test',
  getVersion: () => '0.0.0',
  getAppPath: () => process.cwd(),
  isPackaged: false,
  on: noop,
  once: noop,
  whenReady: async () => {},
  quit: noop,
  setPath: noop,
  commandLine: { appendSwitch: noop },
}

export class BrowserWindow {
  static getAllWindows() { return [] }
  static fromWebContents() { return null }
  constructor() {
    this.webContents = {
      send: noop, on: noop, once: noop, setWindowOpenHandler: noop,
      session: {}, executeJavaScript: async () => undefined,
    }
  }
  loadFile() {}
  loadURL() {}
  on() {}
  once() {}
  show() {}
  hide() {}
  close() {}
  destroy() {}
  isDestroyed() { return false }
  isMinimized() { return false }
  getBounds() { return { x: 0, y: 0, width: 1280, height: 800 } }
  setBounds() {}
  maximize() {}
  restore() {}
  focus() {}
  setMenu() {}
  setTitle() {}
}

export const ipcMain = { handle: noop, on: noop, removeHandler: noop, once: noop, removeAllListeners: noop }
export const ipcRenderer = { invoke: async () => ({}), on: noop, send: noop, once: noop, removeAllListeners: noop }
export const dialog = {
  showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
  showSaveDialog: async () => ({ canceled: true, filePath: '' }),
  showMessageBox: async () => ({ response: 0 }),
  showErrorBox: noop,
}
export const protocol = { handle: noop, registerSchemesAsPrivileged: noop, registerFileProtocol: noop }
export const shell = {
  openPath: async () => '',
  openExternal: async () => {},
  showItemInFolder: noop,
  trashItem: async () => {},
}
export const net = { fetch: async () => new Response('') }
export const nativeTheme = { shouldUseDarkColors: false, on: noop, themeSource: 'system' }
export const screen = {
  getPrimaryDisplay: () => ({
    workAreaSize: { width: 1920, height: 1080 },
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    scaleFactor: 1,
  }),
  getAllDisplays: () => [],
  getCursorScreenPoint: () => ({ x: 0, y: 0 }),
}
export const contextBridge = { exposeInMainWorld: noop }
export const Menu = { buildFromTemplate: () => ({ popup: noop }), setApplicationMenu: noop }
export class Tray {
  setToolTip() {}
  setContextMenu() {}
  on() {}
  destroy() {}
}
export class Notification {
  static isSupported() { return false }
  show() {}
}
export const safeStorage = {
  isEncryptionAvailable: () => false,
  encryptString: (s) => Buffer.from(String(s), 'utf8'),
  decryptString: (b) => Buffer.from(b).toString('utf8'),
}

export default {
  app, BrowserWindow, ipcMain, ipcRenderer, dialog, protocol, shell, net,
  nativeTheme, screen, contextBridge, Menu, Tray, Notification, safeStorage,
}
