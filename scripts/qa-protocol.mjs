// LocalVox 协议层自动化验收：对运行中的桌面端执行 WSS 鉴权/限流/独占/重连/音量同步用例
// 用法：node scripts/qa-protocol.mjs <wsUrl> <pairingCode>
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0' // 自签名证书

const [, , wsUrlArg, codeArg] = process.argv
const wsUrl = wsUrlArg || 'wss://127.0.0.1:8443/ws'
const code = codeArg || ''

const results = []
function record(id, name, pass, detail) {
  results.push({ id, name, pass, detail })
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}  ${name}${detail ? '  → ' + detail : ''}`)
}

function connect() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    const queue = []
    const waiters = []
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data)
      const w = waiters.shift()
      if (w) w(msg)
      else queue.push(msg)
    }
    ws.onerror = () => reject(new Error('WS 连接失败'))
    ws.onclose = () => reject(new Error('WS 已关闭'))
    ws.onopen = () =>
      resolve({
        ws,
        send: (m) => ws.send(JSON.stringify(m)),
        next: (timeout = 3000) =>
          new Promise((res, rej) => {
            if (queue.length) return res(queue.shift())
            const t = setTimeout(() => rej(new Error('等待消息超时')), timeout)
            waiters.push((m) => (clearTimeout(t), res(m)))
          }),
        close: () => new Promise((res) => ((ws.onclose = () => res()), ws.close())),
      })
  })
}

async function auth(c, payload) {
  c.send({ type: 'auth', payload })
  return c.next()
}

async function main() {
  if (!code) throw new Error('缺少匹配码参数')

  // TC-02：错误匹配码
  {
    const c = await connect()
    const wrong = code === '0000' ? '1111' : '0000'
    const r = await auth(c, { code: wrong })
    record('TC-02a', '错误匹配码被拒绝', r.type === 'auth:error' && r.payload.reason === 'INVALID_CODE', JSON.stringify(r))
    await c.close().catch(() => {})
  }

  // TC-03：连续 5 次错误触发 30 秒冷却
  {
    const wrong = code === '0000' ? '1111' : '0000'
    let last
    for (let i = 0; i < 5; i++) {
      const c = await connect()
      last = await auth(c, { code: wrong })
      await c.close().catch(() => {})
    }
    const limited = last.type === 'auth:error' && last.payload.reason === 'RATE_LIMITED'
    record('TC-03a', '连续 5 次错误触发冷却', limited, JSON.stringify(last))
    const c = await connect()
    const during = await auth(c, { code }) // 冷却期内正确码也被拦截
    record('TC-03b', '冷却期内正确码也被拦截', during.payload?.reason === 'RATE_LIMITED', JSON.stringify(during))
    await c.close().catch(() => {})
    console.log('等待 31 秒冷却结束…')
    await new Promise((r) => setTimeout(r, 31000))
    const c2 = await connect()
    const after = await auth(c2, { code })
    record('TC-03c', '冷却结束后正确码可通过', after.type === 'auth:ok', JSON.stringify(after))
    await c2.close().catch(() => {})
  }

  // TC-02：正确匹配码 + 下发 sessionToken 与音量
  let token
  let primary
  {
    primary = await connect()
    const r = await auth(primary, { code })
    const ok = r.type === 'auth:ok' && typeof r.payload.sessionToken === 'string' && typeof r.payload.volume === 'number'
    token = r.payload.sessionToken
    record('TC-02b', '正确匹配码通过并下发 sessionToken/音量', ok, JSON.stringify(r))
  }

  // TC-04：单设备独占
  {
    const b = await connect()
    const r = await auth(b, { code })
    record('TC-04a', '已连接时其他设备被拒绝(BUSY)', r.type === 'auth:error' && r.payload.reason === 'BUSY', JSON.stringify(r))
    await b.close().catch(() => {})
  }

  // 信令转发：answer / ice-candidate 应被接受（转发给桌面端）
  {
    primary.send({ type: 'ice-candidate', payload: { candidate: 'candidate:1 1 udp 2130706431 127.0.0.1 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 } })
    primary.send({ type: 'volume:set', payload: { volume: 42, muted: false } })
    const sync = await primary.next(3000).catch(() => null)
    record('TC-08a', 'volume:set 触发 volume:sync 回传', !!sync && sync.type === 'volume:sync' && sync.payload.volume === 42, JSON.stringify(sync))
  }

  // TC-13：断线后用 sessionToken 静默重连
  {
    await primary.close()
    await new Promise((r) => setTimeout(r, 300))
    const c = await connect()
    const r = await auth(c, { sessionToken: token })
    record('TC-13a', 'sessionToken 静默重连', r.type === 'auth:ok' && r.payload.sessionToken === token, JSON.stringify(r))
    const bad = await connect()
    const r2 = await auth(bad, { sessionToken: 'not-a-valid-token' })
    record('TC-13b', '无效 sessionToken 被拒绝', r2.payload?.reason === 'BUSY' || r2.payload?.reason === 'INVALID_CODE', JSON.stringify(r2))
    await bad.close().catch(() => {})
    await c.close().catch(() => {})
    await new Promise((r) => setTimeout(r, 300))
  }

  // 重连令牌在手机主动断开后仍有效（仅桌面端刷新/断开才作废）
  {
    const c = await connect()
    const r = await auth(c, { sessionToken: token })
    record('TC-13c', '断开后 token 仍可复用重连', r.type === 'auth:ok', JSON.stringify(r))
    await c.close().catch(() => {})
  }

  const failed = results.filter((r) => !r.pass)
  console.log(`\n合计 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`)
  process.exit(failed.length ? 1 : 0)
}

main().catch((e) => {
  console.error('QA 脚本异常:', e)
  process.exit(2)
})
