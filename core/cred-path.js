/**
 * 许愿台 —— DSH 凭据文件（~/.dsh/.credentials.yaml）的定位与目录准备。
 *
 * 为什么单独抽一个文件：
 *
 *   1) 这份文件是**和 DSH 共用的**（同一个用户在这台机器上既跑 DSH 也跑本软件，
 *      两边读同一份登录态才说得通），所以路径不能各自抄一遍。
 *   2) 以前每个登录模块都写 `const CRED_FILE = join(homedir(),'.dsh','.credentials.yaml')`
 *      然后直接 writeFileSync。**只装了本软件、从没装过 DSH 的机器上没有 ~/.dsh 目录**，
 *      writeFileSync 直接 ENOENT —— 表现为「扫码/授权明明成功了，账号列表还是空的」，
 *      而且错误被 catch 掉之后只剩一句「保存失败」。目录必须先建。
 *   3) 路径按调用时现算，不缓存在模块顶层：homedir() 在部分环境（服务账户、
 *      容器里换了 HOME）会在进程生命周期内变化。
 */
import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** 凭据文件的绝对路径。 */
export function credFile() {
  return join(homedir(), '.dsh', '.credentials.yaml')
}

/**
 * 保证 ~/.dsh 存在。建不出来不抛 —— 让后面真正的写操作去报错，
 * 否则这里的异常会把「磁盘只读 / 权限不足」这类真实原因盖成一句无用的提示。
 */
export function ensureCredDir() {
  try {
    mkdirSync(dirname(credFile()), { recursive: true })
  } catch {
    /* 交给调用方的 writeFileSync 报错 */
  }
}

/**
 * 原子地整体覆盖凭据文件。
 *
 * 为什么不能直接 writeFileSync(credFile(), text)：
 * 这份文件是**和 DSH 共用的** —— 里面除了本软件写的几条账号，还可能有 DSH 自己的
 * 登录态。直接覆盖写，Windows 上是一次「截断 + 写入」，中途断电、进程被杀、
 * 杀毒软件扫到一半把句柄占了，就会留下一个半截的 YAML。后果不是「本软件登录失败」
 * 而是**整个 ~/.dsh/.credentials.yaml 坏掉，DSH 的登录态一起丢**。
 *
 * 做法和 core/store.js 的 saveConfig() 一样：先写同目录的临时文件、再 rename 覆盖。
 * rename 在同一卷内是原子的 —— 要么还是旧文件，要么是完整的新文件，不存在中间态。
 *
 * 权限沿用 600（和 DSH 写这份文件时一致），临时文件也要先 tighten，
 * 否则会出现「临时文件可读 → 被别人读走 → rename 成正式文件」的空窗。
 */
export function writeCredFileSync(text) {
  const f = credFile()
  ensureCredDir()
  const tmp = `${f}.tmp-${process.pid}-${Date.now().toString(36)}`
  try {
    writeFileSync(tmp, text, 'utf8')
    try {
      chmodSync(tmp, 0o600)
    } catch {
      /* Windows 上 chmod 基本是空操作，失败不拦着写 */
    }
    renameSync(tmp, f)
  } catch (e) {
    try {
      unlinkSync(tmp)
    } catch {
      /* 临时文件没建出来就算了 */
    }
    throw e
  }
}
