/**
 * 严格 ZIP 读取 —— 插件市场装 ZIP 包时用。
 *
 * 为什么不直接用解压库：ZIP slip（`../../` 逃出目录）、解压炸弹（一个 20MB
 * 的包炸出 20GB）、软链接指向系统目录、加密条目骗过校验 —— 这四类都能靠
 * 「库的默认行为」穿过去。这里手工解析 EOCD + 中央目录，逐条核 CRC32 与
 * 声明大小，任何一条对不上就整包拒绝，不留半装状态。
 *
 * 规则（照 Toonflow 那套，见 <外部参考>/2026-11-27_逆向-Toonflow插件市场-report.md §6.4）：
 *   · 非 ZIP64、非分卷
 *   · 条目数 ≤ 2000
 *   · 解压后总量 ≤ 20MB
 *   · 路径段安全（不绝对、不盘符、无 `..`/空段/空字节）
 *   · 禁 `__MACOSX/` 与 `.DS_Store`
 *   · 仅「存储(0)」或「Deflate(8)」，禁加密
 *   · 禁软链接 / 设备文件（靠外部属性里的 Unix mode）
 *   · 逐条核 CRC32 与 uncompressedSize
 *   · 条目数据区不得重叠，本地头与中央目录的 name 必须一致
 */
import zlib from 'node:zlib'

export const MAX_ENTRIES = 2000
export const MAX_TOTAL = 20 * 1024 * 1024

const EOCD_SIG = 0x06054b50
const CD_SIG = 0x02014b50
const LFH_SIG = 0x04034b50

/** CRC32 查表（一次建好，后面每字节一次查表）。 */
const CRC_TABLE = (() => {
  const t = new Int32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[i] = c
  }
  return t
})()

export function crc32(buf) {
  let c = -1
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

/** 找 EOCD：从尾部往前扫，最多回退 65557 字节（注释最长 65535 + 22）。 */
function findEocd(buf) {
  const min = Math.max(0, buf.length - 65557)
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      // 注释长度必须刚好收在文件末尾，否则是巧合命中
      const clen = buf.readUInt16LE(i + 20)
      if (i + 22 + clen === buf.length) return i
    }
  }
  return -1
}

/** 校验并规范化包内相对路径。返回安全相对路径，坏的直接抛。 */
export function safeEntryPath(raw) {
  const p = String(raw ?? '').replace(/\\/g, '/').trim()
  if (!p) throw new Error('ZIP 里有空路径条目')
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.includes('\0')) throw new Error(`非法路径：${p}`)
  const parts = p.split('/')
  if (parts.some((x) => x === '..' || x === '.')) throw new Error(`路径穿越被挡：${p}`)
  if (parts.some((x) => x === '')) throw new Error(`路径里有空段：${p}`)
  const low = p.toLowerCase()
  if (low.startsWith('__macosx/') || low.includes('/__macosx/')) throw new Error(`不收 macOS 垃圾条目：${p}`)
  if (parts[parts.length - 1] === '.DS_Store') throw new Error(`不收 .DS_Store：${p}`)
  return parts.join('/')
}

/** 外部属性里的 Unix mode 是否指向软链接(0xA000)或设备/管道(0x6000/0x2000/0x1000)。 */
function isUnsafeMode(extAttr) {
  const mode = (extAttr >>> 16) & 0xffff
  if (!mode) return false // 0 = 没写 mode（Windows 打的包），按普通文件处理
  const kind = mode & 0xf000
  return kind === 0xa000 || kind === 0x6000 || kind === 0x2000 || kind === 0x1000
}

/**
 * 解开一个 ZIP。成功返回 `[{ path, data:Buffer }]`（只含普通文件，目录条目已跳过）。
 * 任何一条不合规都抛错，调用方拿不到部分结果。
 */
export function readZip(buf, { maxEntries = MAX_ENTRIES, maxTotal = MAX_TOTAL } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('这不是一个 ZIP（文件太小）')
  const eocd = findEocd(buf)
  if (eocd < 0) throw new Error('找不到 ZIP 结尾标记（可能不是 ZIP，或被截断了）')

  const diskNum = buf.readUInt16LE(eocd + 4)
  const cdDisk = buf.readUInt16LE(eocd + 6)
  const nThisDisk = buf.readUInt16LE(eocd + 8)
  const nTotal = buf.readUInt16LE(eocd + 10)
  const cdSize = buf.readUInt32LE(eocd + 12)
  const cdOffset = buf.readUInt32LE(eocd + 16)

  if (diskNum !== 0 || cdDisk !== 0) throw new Error('不收分卷 ZIP')
  if (nThisDisk !== nTotal) throw new Error('分卷 ZIP 条目数不一致')
  if (nTotal === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) throw new Error('不收 ZIP64')
  if (nTotal === 0) throw new Error('ZIP 是空的')
  if (nTotal > maxEntries) throw new Error(`ZIP 条目太多（${nTotal} > ${maxEntries}）`)
  if (cdOffset + cdSize > eocd) throw new Error('中央目录越界，包被改过')

  const out = []
  const seen = new Set()
  const spans = []
  let total = 0
  let p = cdOffset

  for (let i = 0; i < nTotal; i++) {
    if (p + 46 > eocd) throw new Error(`中央目录第 ${i + 1} 条越界`)
    if (buf.readUInt32LE(p) !== CD_SIG) throw new Error(`中央目录第 ${i + 1} 条签名不对`)

    const flags = buf.readUInt16LE(p + 8)
    const method = buf.readUInt16LE(p + 10)
    const crcWant = buf.readUInt32LE(p + 16)
    const csize = buf.readUInt32LE(p + 20)
    const usize = buf.readUInt32LE(p + 24)
    const fnLen = buf.readUInt16LE(p + 28)
    const exLen = buf.readUInt16LE(p + 30)
    const cmLen = buf.readUInt16LE(p + 32)
    const extAttr = buf.readUInt32LE(p + 38)
    const lfhOff = buf.readUInt32LE(p + 42)

    const rawName = buf.subarray(p + 46, p + 46 + fnLen).toString('utf8')
    p += 46 + fnLen + exLen + cmLen

    if (flags & 0x0001) throw new Error(`不收加密条目：${rawName}`)
    if (method !== 0 && method !== 8) throw new Error(`不支持的压缩方式 ${method}：${rawName}`)
    if (isUnsafeMode(extAttr)) throw new Error(`不收软链接/设备文件：${rawName}`)
    if (usize > maxTotal) throw new Error(`单个条目就超过 ${Math.round(maxTotal / 1048576)}MB：${rawName}`)
    if (csize > buf.length) throw new Error(`条目声明大小越界：${rawName}`)

    // 目录条目（以 / 结尾，或外部属性标了目录）跳过，但仍要吃掉它的头
    const isDir = /\/$/.test(rawName) || (extAttr & 0x10) !== 0
    if (isDir) continue

    const rel = safeEntryPath(rawName)
    if (seen.has(rel)) throw new Error(`ZIP 里有重名条目：${rel}`)
    seen.add(rel)

    if (lfhOff + 30 > buf.length) throw new Error(`本地头越界：${rel}`)
    if (buf.readUInt32LE(lfhOff) !== LFH_SIG) throw new Error(`本地头签名不对：${rel}`)
    const lfnLen = buf.readUInt16LE(lfhOff + 26)
    const lexLen = buf.readUInt16LE(lfhOff + 28)
    const lname = buf.subarray(lfhOff + 30, lfhOff + 30 + lfnLen).toString('utf8')
    if (lname.replace(/\\/g, '/') !== rawName.replace(/\\/g, '/')) throw new Error(`本地头与中央目录名字不一致：${rel}`)

    const dataStart = lfhOff + 30 + lfnLen + lexLen
    const dataEnd = dataStart + csize
    if (dataEnd > buf.length) throw new Error(`条目数据越界：${rel}`)
    spans.push([dataStart, dataEnd])

    const raw = buf.subarray(dataStart, dataEnd)
    let data
    if (method === 0) {
      data = Buffer.from(raw)
      if (data.length !== usize) throw new Error(`存储条目大小不符：${rel}`)
    } else {
      try {
        data = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, usize) })
      } catch (e) {
        throw new Error(`解压失败（可能被改过或超限）：${rel} · ${e?.message || e}`)
      }
      if (data.length !== usize) throw new Error(`解压后大小不符：${rel}（${data.length} ≠ ${usize}）`)
    }
    if (crc32(data) !== crcWant) throw new Error(`CRC32 校验失败：${rel}`)

    total += data.length
    if (total > maxTotal) throw new Error(`解压后总量超过 ${Math.round(maxTotal / 1048576)}MB`)

    out.push({ path: rel, data })
  }

  // 数据区不得重叠：重叠说明同一段字节被两个条目共用，是改包留下的痕迹
  spans.sort((a, b) => a[0] - b[0])
  for (let i = 1; i < spans.length; i++) {
    if (spans[i][0] < spans[i - 1][1]) throw new Error('ZIP 里有条目数据区重叠')
  }

  if (!out.length) throw new Error('ZIP 里没有文件（只有目录）')
  return out
}

/** 只看包内清单，不解压内容（给「安装前预览」用）。 */
export function zipListing(buf) {
  const files = readZip(buf)
  return files.map((f) => ({ path: f.path, bytes: f.data.length }))
}
