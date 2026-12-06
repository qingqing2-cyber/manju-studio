/**
 * 让 node 测试跑得动 agent 那套模块。
 *
 * 问题：`core/agent/tools-ops.js` 里 `import { BrowserWindow } from 'electron'`，
 * 而 node 里没有 electron。`node --test` 也不会像 electron 那样把 'electron' 解析成内置模块。
 *
 * 解法：注册一个解析钩子，把 `electron` 这一个说明符换成 tests/electron-stub.mjs。
 * 只替换这一个名字，其余全部交给 node 自己解析。
 *
 * 2026-12-05 审计：原来 `register()` 是异步 loader（另起线程），Node 26 起弃用（DEP0205）；
 * 换成同步的 `registerHooks()`，钩子本体搬到 tests/electron-stub-register.mjs。
 *
 * 用法（package.json 的 test 脚本里）：node --import ./tests/loader.mjs --test tests/
 */
import './electron-stub-register.mjs'
