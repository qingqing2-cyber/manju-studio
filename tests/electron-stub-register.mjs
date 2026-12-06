/**
 * 把 `electron` 这个说明符换成桩。
 *
 * 2026-12-05 审计：原来走 `module.register()`（另起一个 loader 线程），Node 26 起已弃用
 * （DEP0205），官方替代是 `module.registerHooks()`——同步、在当前线程跑，够用且不再告警。
 *
 * 只拦一个说明符。别的一律 `next()` —— 这个文件不该对模块解析有任何别的意见。
 */
import { registerHooks } from 'node:module'

const STUB = new URL('./electron-stub.mjs', import.meta.url).href

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'electron') return { url: STUB, shortCircuit: true }
    return next(specifier, context)
  },
})
