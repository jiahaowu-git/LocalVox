import { Channel, invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import type { DataChannelMessage, ServerMessage, VolumeState } from '../shared/protocol'

interface CaptureInfo {
  sampleRate: number
  channels: number
  bitsPerSample: number
  isFloat: boolean
}

/**
 * 目标调度提前量（秒）。用于吸收采集线程定时精度 + Tauri IPC 到达抖动；
 * 过小会频繁欠载重置，在手机端表现为周期性的“电流声 / 咔哒声”。
 */
const TARGET_LEAD = 0.1
/** 允许的最大调度积压（秒），超过则丢弃最旧的未调度块，避免延迟累积 */
const MAX_BACKLOG = 0.25

export interface SignalMessage {
  type: string
  payload: unknown
}

export interface HostCallbacks {
  /** 下行（电脑→手机）与上行（手机→电脑）RMS 电平 0–100 */
  onLevels: (down: number, up: number) => void
  onLatency: (ms: number | null) => void
  onVolumeFromMobile: (state: VolumeState) => void
  onSharingChanged: (sharing: boolean) => void
  onPcState: (state: string) => void
  /** 下行调度异常统计（欠载重同步 / 积压丢块），用于界面诊断 */
  onGlitch?: (stats: GlitchStats) => void
}

export interface GlitchStats {
  /** 欠载后重新同步次数（每次会产生一次短暂停顿） */
  resyncs: number
  /** 因积压过大而丢弃的 PCM 块数 */
  dropped: number
}

function sendSignal(msg: SignalMessage) {
  return invoke('send_signal_to_mobile', { message: JSON.stringify(msg) })
}

export class WebRtcHost {
  readonly remoteAudio: HTMLAudioElement
  private pc: RTCPeerConnection | null = null
  private dc: RTCDataChannel | null = null
  private sysStream: MediaStream | null = null
  private remoteStream = new MediaStream()
  private audioCtx: AudioContext | null = null
  private downAnalyser: AnalyserNode | null = null
  private upAnalyser: AnalyserNode | null = null
  private rafId = 0
  private pingTimer: number | null = null
  private unlisteners: UnlistenFn[] = []
  private captureChannel: Channel<ArrayBuffer> | null = null
  private captureCtx: AudioContext | null = null
  private captureDest: MediaStreamAudioDestinationNode | null = null
  /** 下行主音量增益：环回采集的是系统主音量之前的声音，这里补上主音量/静音后再送手机 */
  private downGain: GainNode | null = null
  private masterVolume = 1
  private masterMuted = false
  private captureInfo: CaptureInfo | null = null
  private pendingChunks: ArrayBuffer[] = []
  private scheduledNodes: AudioBufferSourceNode[] = []
  private nextTime = 0
  private primed = false
  private resyncs = 0
  private dropped = 0

  constructor(private cb: HostCallbacks) {
    this.remoteAudio = document.createElement('audio')
    this.remoteAudio.autoplay = true
    this.remoteAudio.id = 'remoteMicAudio'
    this.remoteAudio.style.display = 'none'
    document.body.appendChild(this.remoteAudio)
  }

  get isSharing() {
    return !!this.sysStream
  }

  get sharing() {
    return this.sysStream
  }

  async init() {
    // 注意：mobile-paired 由 App.vue 统一处理（自动共享模式下等采集就绪后只发一次 offer，避免双重协商拖慢连接）
    this.unlisteners.push(
      await listen('mobile-disconnected', () => this.onDisconnected()),
      await listen<SignalMessage>('signal-from-mobile', (e) => void this.onSignal(e.payload)),
    )
  }

  destroy() {
    this.unlisteners.forEach((u) => u())
    this.close()
    this.remoteAudio.remove()
  }

  // ---------- 设备与虚拟声卡 ----------

  /**
   * 枚举音频输出设备。WebView2 在未获得麦克风授权时 enumerateDevices() 返回空 label，
   * 会把已安装的 VB-CABLE 误判为“未安装”，因此先临时申请一次麦克风权限以解锁设备名。
   */
  async listOutputDevices(): Promise<MediaDeviceInfo[]> {
    await WebRtcHost.unlockDeviceLabels()
    const devices = await navigator.mediaDevices.enumerateDevices()
    return devices.filter((d) => d.kind === 'audiooutput')
  }

  /** 触发一次麦克风授权以解锁设备 label，拿到流后立即释放，不占用麦克风 */
  private static async unlockDeviceLabels() {
    let tempStream: MediaStream | null = null
    try {
      tempStream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch {
      // 用户拒绝或无麦克风：降级为空 label 枚举，由后端 Core Audio 检测兜底
      return
    } finally {
      tempStream?.getTracks().forEach((t) => t.stop())
    }
  }

  static findCableInput(devices: MediaDeviceInfo[]): MediaDeviceInfo | undefined {
    return devices.find((d) => /cable\s*input/i.test(d.label))
  }

  async setSinkId(id: string | null) {
    if (!id) return
    if (typeof this.remoteAudio.setSinkId !== 'function') throw new Error('当前浏览器不支持音频输出设备切换')
    await this.remoteAudio.setSinkId(id)
  }

  // ---------- WebRTC ----------

  private ensurePc(): RTCPeerConnection {
    if (this.pc) return this.pc
    const pc = new RTCPeerConnection({ iceServers: [] })
    pc.onicecandidate = (e) => {
      if (e.candidate) void sendSignal({ type: 'ice-candidate', payload: e.candidate.toJSON() })
    }
    pc.ontrack = (e) => {
      const stream = e.streams[0]
      if (stream) {
        for (const t of stream.getTracks()) if (!this.remoteStream.getTrackById(t.id)) this.remoteStream.addTrack(t)
      } else if (!this.remoteStream.getTrackById(e.track.id)) {
        this.remoteStream.addTrack(e.track)
      }
      this.remoteAudio.srcObject = this.remoteStream
      void this.remoteAudio.play().catch(() => {})
      this.setupAnalysers()
    }
    // 控制通道：RTT 测量 + 音量同步的备用通道，必须在首个 offer 之前创建才会随 offer 协商
    this.bindDataChannel(pc.createDataChannel('control'))
    pc.ondatachannel = (e) => this.bindDataChannel(e.channel)
    pc.oniceconnectionstatechange = () => {
      const s = pc.iceConnectionState
      this.cb.onPcState(s)
      if (s === 'failed') void this.createOffer(true)
    }
    pc.onconnectionstatechange = () => this.cb.onPcState(pc.connectionState)
    this.pc = pc
    return pc
  }

  async createOffer(iceRestart = false) {
    const pc = this.ensurePc()
    if (!pc.getSenders().some((s) => s.track?.kind === 'audio')) {
      if (this.sysStream) pc.addTrack(this.sysStream.getAudioTracks()[0], this.sysStream)
    }
    if (!pc.getTransceivers().length) pc.addTransceiver('audio', { direction: 'recvonly' })
    const offer = await pc.createOffer({ iceRestart })
    await pc.setLocalDescription(offer)
    await sendSignal({ type: 'offer', payload: { sdp: offer.sdp, type: offer.type } })
  }

  private async onSignal(payload: unknown) {
    const msg = payload as SignalMessage
    const pc = this.pc
    if (!pc || !msg) return
    try {
      if (msg.type === 'answer') {
        await pc.setRemoteDescription(msg.payload as RTCSessionDescriptionInit)
      } else if (msg.type === 'ice-candidate') {
        await pc.addIceCandidate(msg.payload as RTCIceCandidateInit)
      } else if (msg.type === 'restart-request') {
        await this.createOffer(true)
      }
    } catch (err) {
      console.warn('处理手机端信令失败', err)
    }
  }

  private bindDataChannel(dc: RTCDataChannel) {
    this.dc = dc
    dc.onopen = () => this.startPing()
    dc.onclose = () => this.stopPing()
    dc.onmessage = (e) => {
      let data: DataChannelMessage
      try {
        data = JSON.parse(e.data)
      } catch {
        return
      }
      if (data.kind === 'ping' && typeof data.t === 'number') dc.send(JSON.stringify({ kind: 'pong', t: data.t }))
      else if (data.kind === 'volume:set') this.cb.onVolumeFromMobile({ volume: data.volume ?? 0, muted: !!data.muted })
      else if (data.kind === 'pong' && typeof data.t === 'number') this.cb.onLatency(Math.round(performance.now() - data.t))
    }
  }

  private startPing() {
    this.stopPing()
    this.pingTimer = window.setInterval(() => {
      const dc = this.dc
      if (dc && dc.readyState === 'open') dc.send(JSON.stringify({ kind: 'ping', t: performance.now() }))
    }, 1000)
  }

  private stopPing() {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
  }

  /** 通过 DataChannel 下发音量同步（WSS 之外的备用通道） */
  sendVolumeSync(state: VolumeState) {
    const dc = this.dc
    if (dc && dc.readyState === 'open') {
      const msg: DataChannelMessage = { kind: 'volume:sync', volume: state.volume, muted: state.muted }
      dc.send(JSON.stringify(msg))
    }
  }

  // ---------- 系统音频捕获 ----------

  /**
   * 同步系统主音量到下行链路。WASAPI 环回采集的是应用混音之后、主音量之前的声音，
   * 若不补上增益，手机端调节电脑音量时听到的响度不会变化。
   */
  setMasterVolume(state: VolumeState) {
    this.masterVolume = state.volume / 100
    this.masterMuted = state.muted
    const gain = this.downGain
    if (!gain) return
    const target = this.downlinkGain()
    // 20ms 平滑过渡，避免拖动音量条时出现爆音
    gain.gain.setTargetAtTime(target, gain.context.currentTime, 0.02)
  }

  /** Windows 主音量是感知曲线（50% 约为 -12dB），用平方曲线近似，使手机听感与扬声器一致 */
  private downlinkGain() {
    return this.masterMuted ? 0 : this.masterVolume * this.masterVolume
  }

  async startSystemAudio(): Promise<void> {
    if (this.captureCtx) return
    // 不做 AEC / NS / AGC 处理，保持 48kHz 双声道高保真；Rust 端以 WASAPI 环回采集原始 PCM
    const channel = new Channel<ArrayBuffer>()
    const info = await invoke<CaptureInfo>('start_capture', { onChunk: channel })
    const ctx = new AudioContext({ sampleRate: info.sampleRate, latencyHint: 'interactive' })
    const dest = ctx.createMediaStreamDestination()
    const gain = ctx.createGain()
    gain.gain.value = this.downlinkGain()
    gain.connect(dest)
    this.captureCtx = ctx
    this.captureDest = dest
    this.downGain = gain
    this.captureInfo = info
    this.nextTime = 0
    this.primed = false
    this.resyncs = 0
    this.dropped = 0
    this.captureChannel = channel
    this.sysStream = dest.stream
    channel.onmessage = (msg) => {
      const buf = msg as ArrayBuffer
      if (!this.captureCtx) return
      this.pendingChunks.push(buf)
      this.flushChunks()
    }
    await ctx.resume()
    this.setupAnalysers()
    this.cb.onSharingChanged(true)
    await this.createOffer()
  }

  /** 将 PCM 块按时间轴调度到 MediaStreamDestination，形成连续的系统声音轨道 */
  private flushChunks() {
    const ctx = this.captureCtx
    const dest = this.downGain ?? this.captureDest
    const info = this.captureInfo
    if (!ctx || !dest || !info) return
    const bytesPerSample = info.bitsPerSample / 8
    const frameBytes = info.channels * bytesPerSample
    while (this.pendingChunks.length) {
      const now = ctx.currentTime
      const backlog = this.nextTime - now
      if (backlog < 0) {
        // 欠载：已排期的时间轴播完了。重新以目标提前量起步（会产生一次短暂停顿）
        if (this.primed) {
          this.resyncs++
          this.reportGlitch()
        }
        this.nextTime = now + TARGET_LEAD
      } else if (backlog > MAX_BACKLOG) {
        // 积压过大：只丢弃最旧的“尚未调度”数据，不打断已在播放的节点（硬停会产生爆音）
        let over = backlog - TARGET_LEAD
        let droppedBytes = 0
        while (over > 0 && this.pendingChunks.length > 1) {
          const b = this.pendingChunks.shift()!
          over -= b.byteLength / frameBytes / info.sampleRate
          droppedBytes += b.byteLength
          this.dropped++
        }
        if (droppedBytes) {
          this.nextTime = Math.max(this.nextTime - droppedBytes / frameBytes / info.sampleRate, now + 0.005)
          this.reportGlitch()
        }
      }
      this.primed = true
      const buf = this.pendingChunks.shift()!
      const frames = Math.floor(buf.byteLength / frameBytes)
      if (frames === 0) continue
      const audioBuf = ctx.createBuffer(info.channels, frames, info.sampleRate)
      const src = info.isFloat ? new Float32Array(buf) : new Int16Array(buf)
      for (let ch = 0; ch < info.channels; ch++) {
        const out = new Float32Array(frames)
        for (let i = 0; i < frames; i++) {
          const v = src[(i * info.channels + ch)]
          out[i] = info.isFloat ? (v as number) : ((v as number) / 32768)
        }
        audioBuf.copyToChannel(out, ch)
      }
      const node = ctx.createBufferSource()
      node.buffer = audioBuf
      node.connect(dest)
      node.onended = () => {
        const i = this.scheduledNodes.indexOf(node)
        if (i >= 0) this.scheduledNodes.splice(i, 1)
      }
      this.scheduledNodes.push(node)
      node.start(this.nextTime)
      this.nextTime += audioBuf.duration
    }
  }

  private reportGlitch() {
    this.cb.onGlitch?.({ resyncs: this.resyncs, dropped: this.dropped })
  }

  /** 停止所有已排期但尚未播完的节点（已过的部分不可撤销，未来部分直接丢弃） */
  private dropScheduled() {
    for (const n of this.scheduledNodes) {
      try {
        n.onended = null
        n.stop()
      } catch {
        // 尚未 start 或已结束的节点会抛错，忽略
      }
    }
    this.scheduledNodes = []
  }

  async stopSystemAudio(renegotiate = true) {
    if (!this.captureChannel && !this.sysStream) return
    invoke('stop_capture').catch(() => {})
    this.captureChannel = null
    this.pendingChunks = []
    this.dropScheduled()
    this.captureInfo = null
    this.primed = false
    this.resyncs = 0
    this.dropped = 0
    this.reportGlitch()
    const ctx = this.captureCtx
    this.captureCtx = null
    this.captureDest = null
    this.downGain = null
    this.sysStream?.getTracks().forEach((t) => t.stop())
    this.sysStream = null
    this.setupAnalysers()
    this.cb.onSharingChanged(false)
    this.cb.onLevels(0, 0)
    if (ctx) await ctx.close().catch(() => {})
    if (renegotiate) {
      for (const s of this.pc?.getSenders() ?? []) if (s.track?.kind === 'audio') await s.replaceTrack(null)
      if (this.pc?.signalingState !== 'closed' && this.remoteAudio.srcObject) await this.createOffer()
    }
  }
  private setupAnalysers() {
    if (!this.audioCtx) {
      this.audioCtx = new AudioContext()
      const loop = () => {
        this.rafId = requestAnimationFrame(loop)
        const down = this.levelOf(this.downAnalyser)
        const up = this.levelOf(this.upAnalyser)
        this.cb.onLevels(down, up)
      }
      loop()
    }
    const ctx = this.audioCtx
    if (this.sysStream && !this.downAnalyser) {
      const src = ctx.createMediaStreamSource(this.sysStream)
      const an = ctx.createAnalyser()
      an.fftSize = 1024
      src.connect(an)
      this.downAnalyser = an
    } else if (!this.sysStream && this.downAnalyser) {
      this.downAnalyser.disconnect()
      this.downAnalyser = null
    }
    if (this.remoteStream.getAudioTracks().length && !this.upAnalyser) {
      const src = ctx.createMediaStreamSource(this.remoteStream)
      const an = ctx.createAnalyser()
      an.fftSize = 1024
      src.connect(an)
      this.upAnalyser = an
    }
    if (ctx.state === 'suspended') void ctx.resume()
  }

  private buf = new Float32Array(1024)
  private levelOf(an: AnalyserNode | null): number {
    if (!an || an.context.state !== 'running') return 0
    const n = Math.min(an.fftSize, this.buf.length)
    const data = this.buf.subarray(0, n)
    an.getFloatTimeDomainData(data)
    let sum = 0
    for (let i = 0; i < n; i++) sum += data[i] * data[i]
    const rms = Math.sqrt(sum / n)
    // 映射到 0–100，-60dB 以下视为静音
    const db = 20 * Math.log10(rms || 1e-6)
    return Math.max(0, Math.min(100, Math.round(((db + 60) / 60) * 100)))
  }

  private onDisconnected() {
    this.close()
  }

  close() {
    cancelAnimationFrame(this.rafId)
    this.stopPing()
    this.dc = null
    this.upAnalyser = null
    this.pc?.close()
    this.pc = null
    this.remoteStream.getTracks().forEach((t) => this.remoteStream.removeTrack(t))
    this.remoteAudio.srcObject = null
    this.upAnalyser = null
    this.cb.onLevels(0, 0)
    this.cb.onLatency(null)
    this.cb.onPcState('closed')
  }

  dispose() {
    invoke('stop_capture').catch(() => {})
    this.stopPing()
    cancelAnimationFrame(this.rafId)
    this.pc?.close()
    this.sysStream?.getTracks().forEach((t) => t.stop())
    void this.audioCtx?.close()
  }
}

export type { ServerMessage }
