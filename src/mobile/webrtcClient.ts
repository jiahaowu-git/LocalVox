import type { AuthErrorReason, DataChannelMessage, HostInfo, ServerMessage, VolumeState } from '../shared/protocol'

export type ClientState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'kicked'

export interface ClientCallbacks {
  onState: (state: ClientState) => void
  onAuthError: (reason: AuthErrorReason, message: string) => void
  onVolumeSync: (state: VolumeState) => void
  onLatency: (ms: number | null) => void
  onMic: (ok: boolean, error?: string) => void
  /** 鉴权成功：电脑名称与地址 */
  onHost: (host: HostInfo) => void
  /** 音视频链路状态（RTCPeerConnection.connectionState） */
  onPcState: (state: string) => void
  /** 是否正在接收电脑声音（远端音轨有数据） */
  onRemoteAudio: (active: boolean) => void
  /** 断线后开始一次自动重连（第 attempt 次，delay 毫秒后发起） */
  onReconnect: (attempt: number, delay: number) => void
}

const TOKEN_KEY = 'localvox.sessionToken'

/** 建立 WSS 并完成鉴权的最长时间，超过则判定为网络不通并给出明确提示 */
const CONNECT_TIMEOUT_MS = 10000
const NETWORK_ERROR_TEXT = '无法建立与电脑的加密连接。请确认手机与电脑在同一 Wi-Fi，关闭手机上的代理/VPN 后重试'
const TIMEOUT_ERROR_TEXT = '连接电脑超时。请确认电脑端 LocalVox 正在运行，且手机与电脑在同一 Wi-Fi'
/** 单次重连尝试的最长等待（电脑休眠/断电时连接可能长时间无响应） */
const RECONNECT_ATTEMPT_TIMEOUT_MS = 8000
/** 自动重连的最大尝试次数（退避到 5s 一次，共约 50s），超过后回到匹配码输入页 */
const MAX_RECONNECT_ATTEMPTS = 12
const GIVE_UP_TEXT = '无法重新连接到电脑。请确认电脑端 LocalVox 已启动，然后重新输入匹配码'
const RECONNECT_REJECTED_TEXT = '电脑端已重启、断开连接或刷新了匹配码，请重新输入匹配码'

export class WebRtcClient {
  readonly remoteAudio: HTMLAudioElement
  private ws: WebSocket | null = null
  private pc: RTCPeerConnection | null = null
  private dc: RTCDataChannel | null = null
  private micStream: MediaStream | null = null
  private pendingCode: string | undefined
  private manualClose = false
  private reconnectAttempts = 0
  private reconnectTimer: number | null = null
  private pingTimer: number | null = null
  private lastVolume: VolumeState | null = null
  private wsUrl: string
  private authed = false
  private connectTimer: number | null = null

  constructor(private cb: ClientCallbacks) {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws'
    this.wsUrl = `${proto}://${location.host}/ws`
    this.remoteAudio = document.createElement('audio')
    this.remoteAudio.autoplay = true
    this.remoteAudio.setAttribute('playsinline', '')
    this.remoteAudio.setAttribute('webkit-playsinline', '')
    document.body.appendChild(this.remoteAudio)
    void this.remoteAudio.play().catch(() => {})
  }

  get hasToken() {
    return !!sessionStorage.getItem(TOKEN_KEY)
  }

  // ---------- 连接 ----------

  connect(code?: string) {
    this.pendingCode = code
    this.manualClose = false
    this.reconnectAttempts = 0
    this.clearReconnect()
    this.openSocket()
  }

  /** 使用已保存的 sessionToken 静默重连 */
  reconnectWithToken(): boolean {
    if (!this.hasToken) return false
    this.connect(undefined)
    return true
  }

  private openSocket() {
    this.closeSocket()
    this.authed = false
    this.cb.onState(this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting')
    if (this.reconnectAttempts > 0) this.cb.onReconnect(this.reconnectAttempts, 0)
    const ws = new WebSocket(this.wsUrl)
    this.ws = ws
    this.armConnectTimeout()
    ws.onopen = () => {
      const token = sessionStorage.getItem(TOKEN_KEY)
      const payload: { code?: string; sessionToken?: string } = {}
      if (this.pendingCode) payload.code = this.pendingCode
      if (token) payload.sessionToken = token
      this.send({ type: 'auth', payload })
    }
    ws.onmessage = (e) => this.handleMessage(String(e.data))
    ws.onclose = () => {
      if (this.ws !== ws) return
      this.ws = null
      this.clearConnectTimeout()
      this.teardownPc()
      if (!this.manualClose && this.hasToken) this.scheduleReconnect()
      else {
        // 首次配对阶段连接被直接断开：鉴权尚未通过，说明是网络/代理/证书问题而非匹配码错误
        const networkFail = !this.manualClose && !this.authed
        if (networkFail) this.manualClose = true
        this.cb.onState(this.manualClose ? 'kicked' : 'idle')
        if (networkFail) this.cb.onAuthError('NETWORK', NETWORK_ERROR_TEXT)
      }
    }
    ws.onerror = () => {}
  }

  /** 首次配对时若 WSS 迟迟无法完成鉴权，超时终止并提示，避免无限转圈 */
  private armConnectTimeout() {
    this.clearConnectTimeout()
    this.connectTimer = window.setTimeout(() => {
      this.connectTimer = null
      if (this.reconnectAttempts > 0) {
        // 断线重连尝试超时：记为一次失败，继续按退避重试
        this.closeSocket()
        this.teardownPc()
        this.scheduleReconnect()
        return
      }
      this.manualClose = true
      this.closeSocket()
      this.teardownPc()
      this.cb.onState('idle')
      this.cb.onAuthError('TIMEOUT', TIMEOUT_ERROR_TEXT)
    }, this.reconnectAttempts > 0 ? RECONNECT_ATTEMPT_TIMEOUT_MS : CONNECT_TIMEOUT_MS)
  }

  private clearConnectTimeout() {
    if (this.connectTimer !== null) {
      clearTimeout(this.connectTimer)
      this.connectTimer = null
    }
  }

  private scheduleReconnect() {
    if (this.reconnectTimer !== null) return
    if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      // 重连一段时间后仍连不上电脑：放弃静默重连，回到匹配码输入页并明确告知
      this.manualClose = true
      this.closeSocket()
      this.teardownPc()
      sessionStorage.removeItem(TOKEN_KEY)
      this.cb.onState('idle')
      this.cb.onAuthError('TIMEOUT', GIVE_UP_TEXT)
      return
    }
    const delay = Math.min(5000, 500 * 2 ** Math.min(this.reconnectAttempts, 4))
    this.reconnectAttempts += 1
    this.cb.onState('reconnecting')
    this.cb.onReconnect(this.reconnectAttempts, delay)
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null
      this.openSocket()
    }, delay)
  }

  /** 用户点击“立即重试”：跳过退避等待，马上发起一次重连 */
  retryNow() {
    if (this.reconnectTimer === null) return
    this.clearReconnect()
    this.openSocket()
  }

  private clearReconnect() {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private closeSocket() {
    const ws = this.ws
    this.ws = null
    if (ws) {
      ws.onclose = null
      ws.onmessage = null
      ws.onerror = null
      try {
        ws.close()
      } catch {
        // ignore
      }
    }
  }

  private send(msg: object) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg))
  }

  private async handleMessage(raw: string) {
    let msg: ServerMessage
    try {
      msg = JSON.parse(raw) as ServerMessage
    } catch {
      return
    }
    switch (msg.type) {
      case 'auth:ok': {
        this.authed = true
        this.clearConnectTimeout()
        this.reconnectAttempts = 0
        sessionStorage.setItem(TOKEN_KEY, msg.payload.sessionToken)
        this.pendingCode = undefined
        this.cb.onVolumeSync({ volume: msg.payload.volume, muted: msg.payload.muted })
        if (msg.payload.host) this.cb.onHost(msg.payload.host)
        this.cb.onState('connected')
        await this.ensureMic()
        break
      }
      case 'auth:error': {
        this.clearConnectTimeout()
        const { reason, message } = msg.payload
        const reconnectRejected = !this.pendingCode
        if (reconnectRejected) {
          // 静默重连被拒：无论 BUSY 还是 INVALID_CODE，都是电脑端已重启/刷新匹配码/断开，
          // 令牌已失效，停止重试并提示重新输入匹配码
          this.manualClose = true
          sessionStorage.removeItem(TOKEN_KEY)
          this.closeSocket()
          this.teardownPc()
          this.cb.onState('kicked')
        } else {
          this.manualClose = true
          this.closeSocket()
          this.cb.onState('idle')
        }
        this.cb.onAuthError(reason, reconnectRejected ? RECONNECT_REJECTED_TEXT : message)
        break
      }
      case 'offer':
        await this.onOffer(msg.payload)
        break
      case 'ice-candidate':
        try {
          await this.pc?.addIceCandidate(msg.payload)
        } catch (e) {
          console.warn('addIceCandidate 失败', e)
        }
        break
      case 'volume:sync':
        this.cb.onVolumeSync(msg.payload)
        break
      case 'kicked':
        this.clearConnectTimeout()
        this.manualClose = true
        sessionStorage.removeItem(TOKEN_KEY)
        this.closeSocket()
        this.teardownPc()
        this.cb.onState('kicked')
        break
    }
  }

  // ---------- WebRTC ----------

  private async ensureMic() {
    if (this.micStream) return
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
          sampleRate: 48000,
        },
      })
      this.micStream = stream
      this.cb.onMic(true)
      if (this.pc) {
        const sender = this.pc.getSenders().find((s) => s.track?.kind === 'audio')
        if (sender) await sender.replaceTrack(stream.getAudioTracks()[0])
        else {
          this.pc.addTrack(stream.getAudioTracks()[0], stream)
          if (this.pc.signalingState === 'stable') await this.createAnswer()
        }
      }
    } catch (e) {
      this.cb.onMic(false, (e as DOMException)?.name === 'NotAllowedError' ? '麦克风权限被拒绝' : '无法访问麦克风')
    }
  }

  private ensurePc(): RTCPeerConnection {
    if (this.pc) return this.pc
    const pc = new RTCPeerConnection({ iceServers: [] })
    pc.onicecandidate = (e) => {
      if (e.candidate) this.send({ type: 'ice-candidate', payload: e.candidate.toJSON() })
    }
    pc.ontrack = (e) => {
      // 必须直接赋值给原生 <audio>，禁止使用 AudioContext，否则锁屏后声音会被系统掐断
      const stream = e.streams[0] ?? new MediaStream([e.track])
      this.remoteAudio.srcObject = stream
      void this.remoteAudio.play().catch(() => {})
      // 音轨收到数据 / 暂停 / 结束时同步给 UI
      const track = e.track
      const sync = () => this.cb.onRemoteAudio(track.readyState === 'live' && !track.muted)
      track.onunmute = sync
      track.onmute = sync
      track.onended = sync
      sync()
    }
    pc.ondatachannel = (e) => this.bindDataChannel(e.channel)
    pc.onconnectionstatechange = () => this.cb.onPcState(pc.connectionState)
    pc.oniceconnectionstatechange = () => {
      const s = pc.iceConnectionState
      if (s === 'disconnected' || s === 'failed') {
        this.send({ type: 'restart-request', payload: {} })
      }
    }
    this.pc = pc
    return pc
  }

  private async onOffer(offer: RTCSessionDescriptionInit) {
    const pc = this.ensurePc()
    await pc.setRemoteDescription(offer)
    if (!this.micStream) void this.ensureMic()
    const micTrack = this.micStream?.getAudioTracks()[0]
    if (micTrack && !pc.getSenders().some((s) => s.track?.kind === 'audio')) pc.addTrack(micTrack, this.micStream!)
    await this.createAnswer()
  }

  private async createAnswer() {
    const pc = this.pc
    if (!pc) return
    const answer = await pc.createAnswer()
    await pc.setLocalDescription(answer)
    this.send({ type: 'answer', payload: { sdp: answer.sdp, type: answer.type } })
  }

  private bindDataChannel(dc: RTCDataChannel) {
    this.dc = dc
    dc.onopen = () => {
      if (this.pingTimer !== null) clearInterval(this.pingTimer)
      this.pingTimer = window.setInterval(() => {
        if (dc.readyState === 'open') dc.send(JSON.stringify({ kind: 'ping', t: Date.now() }))
      }, 1000)
      if (this.lastVolume) this.sendVolume(this.lastVolume)
    }
    dc.onmessage = (e) => {
      let data: DataChannelMessage
      try {
        data = JSON.parse(e.data)
      } catch {
        return
      }
      if (data.kind === 'ping' && typeof data.t === 'number') dc.send(JSON.stringify({ kind: 'pong', t: data.t }))
      else if (data.kind === 'pong' && typeof data.t === 'number') this.cb.onLatency(Date.now() - data.t)
      else if (data.kind === 'volume:sync') this.cb.onVolumeSync({ volume: data.volume ?? 0, muted: !!data.muted })
    }
  }

  // ---------- 控制指令 ----------

  /** 音量控制：DataChannel 与 WSS 双通道互备 */
  sendVolume(state: VolumeState) {
    this.lastVolume = state
    const msg: DataChannelMessage = { kind: 'volume:set', volume: state.volume, muted: state.muted }
    if (this.dc && this.dc.readyState === 'open') this.dc.send(JSON.stringify(msg))
    this.send({ type: 'volume:set', payload: state })
  }

  private teardownPc() {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    this.dc = null
    this.pc?.close()
    this.pc = null
    this.remoteAudio.srcObject = null
    this.cb.onLatency(null)
    this.cb.onPcState('closed')
    this.cb.onRemoteAudio(false)
  }

  disconnect() {
    this.manualClose = true
    this.clearReconnect()
    this.clearConnectTimeout()
    sessionStorage.removeItem(TOKEN_KEY)
    this.closeSocket()
    this.micStream?.getTracks().forEach((t) => t.stop())
    this.micStream = null
    this.teardownPc()
    this.cb.onState('idle')
  }
}
