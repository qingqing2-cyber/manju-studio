/**
 * 外部插件兼容层：`toonflow:tool-zod` 的替身。
 *
 * 来历（2026-12-06）：市场里有 13 个外部宿主格式的工具插件，它们把 zod 写成
 * 自定义协议 `import { z } from "toonflow:tool-zod"`。Node 不认识这个协议，
 * 直接 import 会报 ERR_UNSUPPORTED_ESM_URL_SCHEME。宿主的加载器会把这条
 * specifier 改写成指向本文件的绝对路径，于是它们照常拿到一个 zod。
 *
 * 用仓库自带的 zod（4.x）而不是自己写一套假 API：这些插件在 `execute` 里
 * 真的用 `schema.parse(input)` 做校验，假实现会把非法输入放过去。
 */
import { z } from 'zod'

export { z }
export default { z }
