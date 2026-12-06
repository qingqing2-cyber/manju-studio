// 能力页 e2e 的预加载：把主进程那套 cap* 通道原样递给页面。
// 用 CJS 是因为 Electron 的 sandbox preload 只认 CJS。
const { contextBridge, ipcRenderer } = require('electron')

const call = (ch, ...args) => ipcRenderer.invoke(ch, ...args)

contextBridge.exposeInMainWorld('manju', {
  capList: () => call('cap:list'),
  capDetail: (id) => call('cap:detail', id),
  capSetEnabled: (id, on) => call('cap:setEnabled', id, on),
  capSetRemoved: (id, rm) => call('cap:setRemoved', id, rm),
  capConfig: (id, patch) => call('cap:config', id, patch),
  // 侧栏能力卡走这条（真软件里就是 preload.mjs 的 capCall）。
  // 漏了它，cap-side.js 会在入口处返回空实现 —— 界面上什么都不画，也不报错。
  capCall: (id, method, ...args) => call('cap:call', id, method, ...args),
  capDiagnose: () => call('cap:diagnose'),
  capReset: () => call('cap:reset'),
  capExportDiagnostic: () => call('cap:exportDiagnostic'),
  capRowAction: (ipc) => call(ipc),
  onCapChanged: (fn) => {
    const h = (_e, payload) => fn(payload)
    ipcRenderer.on('cap:changed', h)
    return () => ipcRenderer.removeListener('cap:changed', h)
  },
  showItem: async () => {},
})
