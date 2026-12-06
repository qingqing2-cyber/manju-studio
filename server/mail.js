/**
 * 极简邮件发送。
 *
 * 只有两种模式：
 *   console  把信打在服务端控制台（本机自用/调试，零配置）
 *   smtp     真发。自己实现 SMTP 会话，不装 nodemailer ——
 *            这个项目一路都是零依赖，多一个包就多一次「换机器装不上」的机会。
 *
 * 支持 465（隐式 TLS）和 587/25（STARTTLS）。只做发信要用的那几条命令：
 * EHLO / AUTH LOGIN / MAIL FROM / RCPT TO / DATA / QUIT。
 *
 * 中文主题与正文一律 base64 编码（RFC 2047 / RFC 2045），
 * 不这么做的话收件箱里会是一串乱码。
 */

import net from 'node:net'
import tls from 'node:tls'

const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64')

/** 折行：SMTP 一行不能太长，base64 正文按 76 字符断行 */
const wrap76 = (s) => String(s).replace(/.{1,76}/g, (m) => `${m}\r\n`).trimEnd()

/**
 * 头部字段净化。
 *
 * 2026-12-05 审计：`From:` / `To:` 原来是直接插值的。地址来自配置和用户输入，
 * 一旦带上 CRLF 就能往头部塞额外的头（Bcc / Reply-To / Content-Type…），
 * 在 SMTP DATA 段里还能靠 `\r\n.\r\n` 提前收尾。既然收件人地址是要拼进
 * `RCPT TO:<...>` 的命令参数，这里干脆一律拒掉控制字符，不静默剥离 ——
 * 静默剥离会让一个畸形地址看起来「发成功了」。
 */
function headerSafe(name, v) {
  const s = String(v == null ? '' : v)
  if (/[\r\n\u0000]/.test(s)) throw new Error(`${name} 含有换行或 NUL，拒绝拼进邮件头`)
  return s
}

function buildMessage({ from, to, subject, text }) {
  const fromSafe = headerSafe('From', from)
  const toSafe = headerSafe('To', to)
  const domain = fromSafe.replace(/^.*<|>.*$/g, '') || 'wishloom.local'
  const msgId = `<${Date.now()}.${Math.random().toString(36).slice(2)}@${domain.split('@')[1] || 'wishloom.local'}>`
  return [
    `From: ${fromSafe}`,
    `To: ${toSafe}`,
    `Subject: =?UTF-8?B?${b64(subject)}?=`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${msgId}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(b64(text)),
  ].join('\r\n')
}

/** 一条 SMTP 会话。返回 Promise，成功即 resolve。 */
function smtpSend({ host, port, secure, user, pass, from, to, subject, text }) {
  return new Promise((resolve, reject) => {
    const msg = buildMessage({ from, to, subject, text })
    const fromAddr = headerSafe('MAIL FROM', String(from).replace(/^.*<|>.*$/g, ''))
    let sock = null
    let step = 'connect'
    let buf = ''
    let done = false
    const log = []

    const fail = (e) => {
      if (done) return
      done = true
      try {
        sock?.destroy()
      } catch {
        /* ignore */
      }
      reject(new Error(`发信失败（${step}）：${e?.message || e}${log.length ? `\n${log.join('\n')}` : ''}`))
    }

    const write = (line) => {
      log.push(`C: ${line.startsWith('AUTH') || step === 'auth-user' || step === 'auth-pass' ? '（略）' : line}`)
      sock.write(`${line}\r\n`)
    }

    const onLine = (line) => {
      log.push(`S: ${line}`)
      const code = line.slice(0, 3)
      // 多行响应（250-...）要继续等，直到带空格的最后一行
      if (/^\d{3}-/.test(line)) return

      if (step === 'connect') {
        if (code !== '220') return fail(new Error(line))
        step = 'ehlo'
        return write(`EHLO ${fromAddr.split('@')[1] || 'localhost'}`)
      }
      if (step === 'ehlo') {
        if (code !== '250') return fail(new Error(line))
        if (!secure && /STARTTLS/.test(buf)) {
          step = 'starttls'
          return write('STARTTLS')
        }
        if (user && pass) {
          step = 'auth'
          return write('AUTH LOGIN')
        }
        step = 'mail'
        return write(`MAIL FROM:<${fromAddr}>`)
      }
      if (step === 'starttls') {
        if (code !== '220') return fail(new Error(line))
        step = 'tls-handshake'
        buf = ''
        sock.removeAllListeners('data')
        sock = tls.connect({ socket: sock, servername: host, rejectUnauthorized: true }, () => {
          step = 'ehlo2'
          sock.on('data', onData)
          sock.write(`EHLO ${fromAddr.split('@')[1] || 'localhost'}\r\n`)
        })
        sock.on('error', fail)
        return
      }
      if (step === 'ehlo2') {
        if (code !== '250') return fail(new Error(line))
        if (user && pass) {
          step = 'auth'
          return write('AUTH LOGIN')
        }
        step = 'mail'
        return write(`MAIL FROM:<${fromAddr}>`)
      }
      if (step === 'auth') {
        if (code !== '334') return fail(new Error(line))
        step = 'auth-user'
        return write(b64(user))
      }
      if (step === 'auth-user') {
        if (code !== '334') return fail(new Error(line))
        step = 'auth-pass'
        return write(b64(pass))
      }
      if (step === 'auth-pass') {
        if (code !== '235') return fail(new Error(line))
        step = 'mail'
        return write(`MAIL FROM:<${fromAddr}>`)
      }
      if (step === 'mail') {
        if (code !== '250') return fail(new Error(line))
        step = 'rcpt'
        return write(`RCPT TO:<${headerSafe('RCPT TO', to)}>`)
      }
      if (step === 'rcpt') {
        if (code !== '250' && code !== '251') return fail(new Error(line))
        step = 'data'
        return write('DATA')
      }
      if (step === 'data') {
        if (code !== '354') return fail(new Error(line))
        step = 'body'
        sock.write(`${msg}\r\n.\r\n`)
        return
      }
      if (step === 'body') {
        if (code !== '250') return fail(new Error(line))
        step = 'quit'
        done = true
        try {
          sock.write('QUIT\r\n')
          sock.end()
        } catch {
          /* ignore */
        }
        return resolve({ ok: true })
      }
    }

    const onData = (chunk) => {
      buf += chunk.toString('utf8')
      let i
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 2)
        onLine(line)
      }
    }

    const opts = secure
      ? { host, port, servername: host, rejectUnauthorized: true }
      : { host, port }
    sock = secure ? tls.connect(opts) : net.connect(opts)
    sock.setTimeout(20000, () => fail(new Error('超时（20 秒没有回应）')))
    sock.on('error', fail)
    // 465 隐式 TLS：TCP connect 和 TLS secureConnect 两个事件都会触发。
    // 只能在 secureConnect 之后挂 data —— 两个都挂的话每行响应会被处理两遍，
    // 220 greeting 读第二遍时 step 已经走到 ehlo，会话直接废掉。
    if (secure) {
      sock.once('secureConnect', () => sock.on('data', onData))
    } else {
      sock.on('data', onData)
    }
  })
}

/**
 * 发一封信。
 *
 * 返回 { console: true } 表示「只打在控制台没真发」——
 * 调用方靠这个决定要不要把验证码回传给客户端（单机自用时必须回，否则功能废了）。
 */
export async function send({ to, subject, text, cfg }) {
  const m = cfg || {}
  if (m.transport !== 'smtp' || !m.smtp?.host) {
    console.log('\n──────── 邮件（未配置 SMTP，只打在这里）────────')
    console.log(`  收件人：${to}`)
    console.log(`  主  题：${subject}`)
    console.log(
      text
        .split('\n')
        .map((l) => `  ${l}`)
        .join('\n')
    )
    console.log('────────────────────────────────────────────\n')
    return { console: true }
  }
  await smtpSend({
    host: m.smtp.host,
    port: Number(m.smtp.port || 465),
    secure: m.smtp.secure !== false,
    user: m.smtp.user || '',
    pass: m.smtp.pass || '',
    from: m.from || 'no-reply@example.com',
    to,
    subject,
    text,
  })
  return { console: false }
}
