// 手机端三重长效保活：WakeLock + 静音音频循环 + MediaSession

function buildSilentWavDataUrl(): string {
  // 1 秒、8kHz、8-bit 单声道，极低音量正弦，避免被系统判定为纯静音而中断
  const sampleRate = 8000
  const numSamples = sampleRate
  const dataSize = numSamples
  const buf = new ArrayBuffer(44 + dataSize)
  const v = new DataView(buf)
  const writeStr = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i))
  }
  writeStr(0, 'RIFF')
  v.setUint32(4, 36 + dataSize, true)
  writeStr(8, 'WAVE')
  writeStr(12, 'fmt ')
  v.setUint32(16, 16, true)
  v.setUint16(20, 1, true) // PCM
  v.setUint16(22, 1, true) // mono
  v.setUint32(24, sampleRate, true)
  v.setUint32(28, sampleRate, true)
  v.setUint16(32, 1, true)
  v.setUint16(34, 8, true)
  writeStr(36, 'data')
  v.setUint32(40, dataSize, true)
  for (let i = 0; i < numSamples; i++) {
    const s = Math.sin((2 * Math.PI * 220 * i) / sampleRate)
    v.setUint8(44 + i, 128 + Math.round(s * 2))
  }
  const bytes = new Uint8Array(buf)
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode(...bytes.subarray(i, i + chunk))
  return 'data:audio/wav;base64,' + btoa(bin)
}

export class KeepAlive {
  private wakeLock: WakeLockSentinel | null = null
  private silentAudio: HTMLAudioElement | null = null
  private onVisibility = () => {
    if (document.visibilityState === 'visible') void this.acquireWakeLock()
  }
  private silentDataUrl = buildSilentWavDataUrl()

  /** 必须在用户手势上下文中调用（点击/按键） */
  async activate() {
    await this.acquireWakeLock()
    this.startSilentLoop()
    this.setMediaSession()
    document.addEventListener('visibilitychange', this.onVisibility)
  }

  private async acquireWakeLock() {
    try {
      if ('wakeLock' in navigator && (this.wakeLock?.released ?? true)) {
        this.wakeLock = await navigator.wakeLock.request('screen')
        this.wakeLock.addEventListener('release', () => (this.wakeLock = null))
      }
    } catch {
      // 浏览器拒绝或不支持时忽略
    }
  }

  private startSilentLoop() {
    if (this.silentAudio) {
      void this.silentAudio.play().catch(() => {})
      return
    }
    const audio = document.createElement('audio')
    audio.loop = true
    audio.setAttribute('playsinline', '')
    audio.setAttribute('webkit-playsinline', '')
    audio.volume = 0.01
    audio.src = this.silentDataUrl
    this.silentAudio = audio
    document.body.appendChild(audio)
    void audio.play().catch(() => {})
  }

  private setMediaSession() {
    if (!('mediaSession' in navigator)) return
    navigator.mediaSession.metadata = new MediaMetadata({
      title: 'LocalVox 无线耳麦运行中',
      artist: 'LocalVox Audio Bridge',
      album: 'LocalVox',
    })
    navigator.mediaSession.setActionHandler('play', () => void this.silentAudio?.play())
    navigator.mediaSession.setActionHandler('pause', () => {})
  }

  release() {
    document.removeEventListener('visibilitychange', this.onVisibility)
    void this.wakeLock?.release().catch(() => {})
    this.wakeLock = null
    this.silentAudio?.pause()
    this.silentAudio?.remove()
    this.silentAudio = null
    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = null
      try {
        navigator.mediaSession.setActionHandler('play', null)
        navigator.mediaSession.setActionHandler('pause', null)
      } catch {
        // ignore
      }
    }
  }
}
