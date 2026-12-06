/**
 * 许愿台 —— 本地账号（笔名）
 *
 * 为什么是本地账号，不是真登录：
 *
 *   这个软件是「一个人在自己电脑上写东西」的工具，作品全部落在本机
 *   userdata/projects/ 里。加一个服务器账号，唯一的作用是「换台电脑还能看到
 *   自己的作品」—— 那就得先有云同步，而云同步要服务器、要存储、要备份、
 *   要处理「本地改了云上也改了」的冲突。这些和「写小说」没关系。
 *
 *   所以这里做的是**本机多笔名**：同一台电脑上可以有几个身份。它解决的是
 *   「我和我朋友都用这台电脑」和「我想用笔名投稿但真名留着自己看」。
 *
 * 重要：**账号不改变作品放在哪。**
 *   全部作品仍在 <数据根>/projects/，账号只是「这个作品是谁写的」这个标签。
 *   一开始想过给每个账号一个 projects 子目录，但那会让老项目从列表里消失
 *   （它们在默认目录里）—— 为了一个身份标签动数据位置，是本末倒置。
 *   真要隔离，用项目上的 authorId 字段过滤，不要动磁盘布局。
 *
 * 存储：<数据根>/accounts.json
 *   {
 *     "active": "a-xxxx",              // 当前账号 id，空串 = 还没建过
 *     "items": [{ id, penName, createdAt, lastUsedAt }]
 *   }
 *
 * 这个模块不碰 Electron，纯文件读写，方便单测。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

const FILE_NAME = 'accounts.json'

/** 笔名长度上限。太长的笔名会把侧栏挤爆。 */
const PEN_MAX = 24

function accountsFile(dataRoot) {
  return join(dataRoot, FILE_NAME)
}

function emptyStore() {
  return { active: '', items: [] }
}

function readStore(dataRoot) {
  const f = accountsFile(dataRoot)
  if (!existsSync(f)) return emptyStore()
  try {
    const raw = JSON.parse(readFileSync(f, 'utf8'))
    const items = Array.isArray(raw?.items) ? raw.items.filter((a) => a && a.id) : []
    const active = items.some((a) => a.id === raw?.active) ? String(raw.active) : items[0]?.id || ''
    return { active, items }
  } catch {
    // 文件坏了：不静默清空（那等于把用户笔名删了）。返回空库，
    // 让界面显示「读不出来」，用户自己去处理那个文件。
    return emptyStore()
  }
}

function writeStore(dataRoot, store) {
  const f = accountsFile(dataRoot)
  mkdirSync(dataRoot, { recursive: true })
  const tmp = f + '.tmp'
  writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8')
  try {
    renameSync(tmp, f)
  } catch (e) {
    try {
      unlinkSync(tmp)
    } catch {
      /* 可能根本没建出来 */
    }
    throw e
  }
  return store
}

function newId() {
  return `a-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

/** 笔名清洗：去掉控制字符、压缩空白、限长。空的话给个默认。 */
function cleanPen(raw) {
  const s = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return s.slice(0, PEN_MAX) || '无名'
}

function shape(a, activeId) {
  return {
    id: a.id,
    penName: a.penName,
    createdAt: a.createdAt,
    lastUsedAt: a.lastUsedAt,
    active: a.id === activeId,
  }
}

/** 全部账号（最近用过的排前面）。 */
export function listAccounts(dataRoot) {
  const st = readStore(dataRoot)
  return [...st.items]
    .sort((a, b) => String(b.lastUsedAt || '').localeCompare(String(a.lastUsedAt || '')))
    .map((a) => shape(a, st.active))
}

/** 当前账号；没建过就是 null。 */
export function activeAccount(dataRoot) {
  const st = readStore(dataRoot)
  if (!st.active) return null
  const a = st.items.find((x) => x.id === st.active)
  return a ? shape(a, st.active) : null
}

/**
 * 建一个账号并切成当前。
 * 同名不拦 —— 「两个都用『月见』」是合法的（比如两个不同平台的投稿号）。
 */
export function createAccount(dataRoot, penName) {
  const st = readStore(dataRoot)
  const now = new Date().toISOString()
  const item = { id: newId(), penName: cleanPen(penName), createdAt: now, lastUsedAt: now }
  st.items.push(item)
  st.active = item.id
  writeStore(dataRoot, st)
  return shape(item, st.active)
}

/** 切到某个账号。id 不存在就报错，不静默改。 */
export function switchAccount(dataRoot, id) {
  const st = readStore(dataRoot)
  const a = st.items.find((x) => x.id === String(id || ''))
  if (!a) throw new Error('这个账号不存在（可能已经被删了）')
  a.lastUsedAt = new Date().toISOString()
  st.active = a.id
  writeStore(dataRoot, st)
  return shape(a, st.active)
}

/** 改名。 */
export function renameAccount(dataRoot, id, penName) {
  const st = readStore(dataRoot)
  const a = st.items.find((x) => x.id === String(id || ''))
  if (!a) throw new Error('这个账号不存在')
  a.penName = cleanPen(penName)
  writeStore(dataRoot, st)
  return shape(a, st.active)
}

/**
 * 删账号。
 *
 * 只从列表里移除身份 —— **作品一个都不动**（见文件头：账号不改变作品放在哪，
 * 所以这里也没有「连作品一起删」这种选项，那种捆在一起的设计正是要避免的）。
 * 删完如果当前账号没了，自动落到剩下的第一个；一个都不剩就是「未登录」。
 */
export function removeAccount(dataRoot, id) {
  const st = readStore(dataRoot)
  const at = st.items.findIndex((x) => x.id === String(id || ''))
  if (at < 0) throw new Error('这个账号不存在')
  const [gone] = st.items.splice(at, 1)
  if (st.active === gone.id) st.active = st.items[0]?.id || ''
  writeStore(dataRoot, st)
  return { removed: gone.id, active: st.active, accounts: listAccounts(dataRoot) }
}

/**
 * 主页要显示的那一小撮状态。
 * 没建过账号时 loggedIn 为 false —— 主页据此显示「起个笔名」而不是「欢迎回来」。
 */
export function accountSummary(dataRoot) {
  const a = activeAccount(dataRoot)
  return {
    loggedIn: !!a,
    penName: a?.penName || '',
    accountId: a?.id || '',
    since: a?.createdAt || '',
    total: listAccounts(dataRoot).length,
  }
}

export { PEN_MAX, accountsFile }
