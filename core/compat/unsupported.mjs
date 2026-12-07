/**
 * 外部插件兼容层：没实现的外部 `toonflow:*` 模块替身。
 *
 * 只兜底、不假装能用：插件真去调它的任何成员时，错误信息要能让人看懂
 * 「这是对方宿主的私有模块，本宿主没有」，而不是一句 undefined is not a function。
 */
function makeTrap(name) {
  const fail = () => {
    throw new Error(`这个插件要用的 "${name}" 是对方宿主的内置模块，本软件没有对应实现`)
  }
  return new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'default') return undefined
        if (prop === '__esModule') return true
        return fail
      },
      apply: fail,
    },
  )
}

export const unsupported = makeTrap('toonflow:unknown')
export default unsupported
