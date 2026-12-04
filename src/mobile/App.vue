<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, nextTick, watch } from 'vue'
import { WebRtcClient, type ClientState } from './webrtcClient'
import { KeepAlive } from './keepAlive'
import type { HostInfo, VolumeState } from '../shared/protocol'

const digits = ref(['', '', '', ''])
const inputs = ref<HTMLInputElement[]>([])
const state = ref<ClientState>('idle')
/** 转圈已等待的秒数，便于判断慢在哪一步 */
const connectElapsed = ref(0)
/** 已连接的电脑信息（鉴权成功后由服务端下发） */
const host = ref<HostInfo | null>(null)
const pcState = ref('new')
const remoteAudio = ref(false)
const sessionSeconds = ref(0)
/** 断线自动重连：第几次尝试、多少秒后发起 */
const reconnectAttempt = ref(0)
const reconnectDelay = ref(0)
const errorMsg = ref('')
const cooldown = ref(0)
const volume = ref<VolumeState>({ volume: 0, muted: false })
const latency = ref<number | null>(null)
const micOk = ref<boolean | null>(null)
const micError = ref('')
const dragging = ref(false)

let client: WebRtcClient
const keepAlive = new KeepAlive()
let cooldownTimer: number | null = null
let connectTimer: number | null = null
let volumeTimer: number | null = null
let pendingVolume: VolumeState | null = null

const isConnected = computed(() => state.value === 'connected' || state.value === 'reconnecting')
const isOnline = computed(() => state.value === 'connected')
const code = computed(() => digits.value.join(''))

/** 累计的已连接时长（毫秒）；断线期间不计时 */
let sessionBaseMs = 0
let connectedAt: number | null = null

// 每秒刷新：转圈等待时长 / 已连接会话时长
watch(state, (s) => {
  if (connectTimer !== null) {
    clearInterval(connectTimer)
    connectTimer = null
  }
  if (s === 'connecting') connectElapsed.value = 0
  if (s === 'connected' && connectedAt === null) {
    connectedAt = Date.now()
    reconnectAttempt.value = 0
  }
  if (s === 'reconnecting' && connectedAt !== null) {
    // 断线：把已连接的时间结算进累计值，连接时长在重连期间冻结
    sessionBaseMs += Date.now() - connectedAt
    connectedAt = null
  }
  if (s === 'idle' || s === 'kicked') {
    connectedAt = null
    sessionBaseMs = 0
    sessionSeconds.value = 0
    reconnectAttempt.value = 0
    host.value = null
    remoteAudio.value = false
    pcState.value = 'new'
    return
  }
  if (s !== 'connecting' && s !== 'connected' && s !== 'reconnecting') return
  connectTimer = window.setInterval(() => {
    if (state.value === 'connecting') connectElapsed.value += 1
    if (connectedAt !== null) sessionSeconds.value = Math.floor((sessionBaseMs + Date.now() - connectedAt) / 1000)
  }, 1000)
})

const isOffline = computed(() => state.value === 'reconnecting')

const linkText = computed(() => {
  const s = pcState.value
  if (s === 'connected') return '已建立'
  if (s === 'connecting') return '连接中'
  if (s === 'failed') return '连接失败'
  if (s === 'closed' || s === 'disconnected') return '已断开'
  return '协商中'
})

const sessionText = computed(() => {
  const total = sessionSeconds.value
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const sec = total % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(sec).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
})

const hostAddress = computed(() => host.value?.address || location.host)

function setDigit(i: number, v: string) {
  const ch = v.replace(/\D/g, '').slice(-1)
  digits.value[i] = ch
  if (ch && i < 3) inputs.value[i + 1]?.focus()
  if (code.value.length === 4) void submit()
}

function onKeydown(e: KeyboardEvent, i: number) {
  if (e.key === 'Backspace' && !digits.value[i] && i > 0) {
    digits.value[i - 1] = ''
    inputs.value[i - 1]?.focus()
  }
  // 键盘输入属于用户手势，借机激活保活
  if (isConnected.value) void keepAlive.activate()
}

async function onPaste(e: ClipboardEvent) {
  const text = e.clipboardData?.getData('text')?.replace(/\D/g, '').slice(0, 4) ?? ''
  if (!text) return
  e.preventDefault()
  for (let k = 0; k < 4; k++) digits.value[k] = text[k] ?? ''
  if (text.length === 4) void submit()
}

function resetInputs() {
  digits.value = ['', '', '', '']
  void nextTick(() => inputs.value[0]?.focus())
}

async function submit() {
  if (cooldown.value > 0) return
  errorMsg.value = ''
  void keepAlive.activate()
  client.connect(code.value)
}

function startCooldown(seconds: number) {
  cooldown.value = seconds
  if (cooldownTimer !== null) clearInterval(cooldownTimer)
  cooldownTimer = window.setInterval(() => {
    cooldown.value -= 1
    if (cooldown.value <= 0 && cooldownTimer !== null) {
      clearInterval(cooldownTimer)
      cooldownTimer = null
      resetInputs()
    }
  }, 1000)
}

function pushVolume(v: VolumeState) {
  volume.value = v
  pendingVolume = v
  if (volumeTimer !== null) return
  volumeTimer = window.setTimeout(() => {
    volumeTimer = null
    if (pendingVolume) client.sendVolume(pendingVolume)
    pendingVolume = null
  }, 40)
}

function onSliderInput(e: Event) {
  pushVolume({ volume: Number((e.target as HTMLInputElement).value), muted: false })
}

function toggleMute() {
  pushVolume({ volume: volume.value.volume, muted: !volume.value.muted })
}


function disconnect() {
  client.disconnect()
  keepAlive.release()
  state.value = 'idle'
  resetInputs()
}

/** 断线时用户点击“立即重试” */
function retryNow() {
  void keepAlive.activate()
  client.retryNow()
}

/** 断线时放弃重连，回到匹配码输入页 */
function rePair() {
  disconnect()
  errorMsg.value = '已断开连接，请重新输入匹配码'
}

onMounted(async () => {
  client = new WebRtcClient({
    onState: (s) => {
      state.value = s
      if (s === 'kicked') {
        keepAlive.release()
        errorMsg.value = '电脑端已断开连接或刷新了匹配码，请重新输入匹配码'
        resetInputs()
      }
      if (s === 'connected' && client.hasToken) void keepAlive.activate()
    },
    onReconnect: (attempt, delay) => {
      reconnectAttempt.value = attempt
      reconnectDelay.value = Math.round(delay / 1000)
    },
    onAuthError: (reason, message) => {
      errorMsg.value = message
      if (reason === 'RATE_LIMITED') startCooldown(30)
    },
    onVolumeSync: (v) => {
      if (!dragging.value) volume.value = v
    },
    onLatency: (ms) => (latency.value = ms),
    onMic: (ok, err) => {
      micOk.value = ok
      micError.value = err ?? ''
    },
    onHost: (h) => (host.value = h),
    onPcState: (s) => (pcState.value = s),
    onRemoteAudio: (active) => (remoteAudio.value = active),
  })
  // 页面刷新/锁屏后恢复：若已有 sessionToken 则静默重连
  if (client.hasToken) client.reconnectWithToken()
  else void nextTick(() => inputs.value[0]?.focus())
})

onBeforeUnmount(() => {
  keepAlive.release()
  if (connectTimer !== null) clearInterval(connectTimer)
  client?.disconnect()
})
</script>

<template>
  <div class="mobile">
    <!-- 未连接态：4 位匹配码输入 -->
    <div v-if="!isConnected && state !== 'connecting'" class="login">
      <div class="hero">
        <div class="logo">LV</div>
        <h1>LocalVox</h1>
        <p class="muted">输入电脑上显示的 4 位匹配码</p>
      </div>

      <div class="code-inputs" :class="{ disabled: cooldown > 0 }">
        <input
          v-for="(_, i) in 4"
          :key="i"
          :ref="(el) => { if (el) inputs[i] = el as HTMLInputElement }"
          type="tel"
          inputmode="numeric"
          autocomplete="one-time-code"
          maxlength="1"
          pattern="[0-9]*"
          :value="digits[i]"
          :disabled="cooldown > 0"
          @input="setDigit(i, ($event.target as HTMLInputElement).value)"
          @keydown="onKeydown($event, i)"
          @paste="onPaste"
        />
      </div>

      <p v-if="cooldown > 0" class="hint warn">尝试过于频繁，请 {{ cooldown }} 秒后再试</p>
      <p v-else-if="errorMsg" class="hint err">{{ errorMsg }}</p>
      <p v-else class="hint muted">输入满 4 位自动连接</p>

      <button class="primary wide" :disabled="code.length !== 4 || cooldown > 0" @click="submit">连接</button>
    </div>

    <!-- 连接中 -->
    <div v-else-if="state === 'connecting'" class="center-box">
      <div class="spinner"></div>
      <p class="muted">正在连接电脑… {{ connectElapsed }} 秒</p>
      <p class="hint muted">请确认已点击“继续访问”信任证书，且手机未开启代理 / VPN</p>
    </div>

    <!-- 已连接态：控制面板 -->
    <div v-else class="panel">
      <!-- 品牌栏 -->
      <header class="top">
        <div class="brand">
          <span class="logo logo-sm">LV</span>
          <div class="brand-text">
            <span class="brand-name">LocalVox</span>
            <span class="brand-sub">无线耳麦 · 局域网直连</span>
          </div>
        </div>
        <span class="badge" :class="isOnline ? 'ok' : 'warn'">
          <span class="dot"></span>{{ isOnline ? '已连接' : '连接中断' }}
        </span>
      </header>

      <!-- 断线提示：电脑已断开/关闭时醒目告知，并提供操作入口 -->
      <section v-if="isOffline" class="card offline-card" role="alert">
        <div class="offline-head">
          <span class="offline-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path d="M2 8.5a15 15 0 0 1 20 0M5 12.5a10 10 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0" /><path d="M12 19.5v.01" /></svg>
          </span>
          <div class="offline-text">
            <span class="offline-title">与电脑的连接已断开</span>
            <span class="offline-sub">
              电脑端可能已关闭或休眠。{{ reconnectDelay > 0 ? `正在自动重连，约 ${reconnectDelay} 秒后进行第 ${reconnectAttempt} 次尝试` : `正在进行第 ${reconnectAttempt} 次重连尝试` }}…
            </span>
          </div>
        </div>
        <div class="offline-actions">
          <button class="primary" @click="retryNow">立即重试</button>
          <button @click="rePair">重新配对</button>
        </div>
      </section>

      <!-- 已连接的电脑 -->
      <section class="card pc-card">
        <div class="pc-main">
          <div class="pc-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></svg>
          </div>
          <div class="pc-meta">
            <span class="pc-name">{{ host?.name || '我的电脑' }}</span>
            <span class="pc-addr mono">{{ hostAddress }}</span>
          </div>
        </div>
        <div class="stats">
          <div class="stat">
            <span class="stat-label">延迟</span>
            <span class="stat-value mono">{{ latency === null ? '--' : latency }}<small v-if="latency !== null">ms</small></span>
          </div>
          <div class="stat">
            <span class="stat-label">音频链路</span>
            <span class="stat-value">{{ linkText }}</span>
          </div>
          <div class="stat">
            <span class="stat-label">已连接</span>
            <span class="stat-value mono">{{ sessionText }}</span>
          </div>
        </div>
      </section>

      <!-- 电脑主音量（断线时置灰并禁用，避免用户操作无效） -->
      <section class="card vol-card" :class="{ dim: isOffline }">
        <div class="card-head">
          <span class="card-title">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4z" /><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12" /></svg>
            电脑主音量
          </span>
          <span v-if="volume.muted" class="badge err"><span class="dot"></span>已静音</span>
        </div>
        <div class="vol-value mono">{{ Math.round(volume.volume) }}<small>%</small></div>
        <input
          class="vol-slider"
          type="range"
          min="0"
          max="100"
          step="1"
          :value="Math.round(volume.volume)"
          :style="{ '--p': volume.volume + '%' }"
          :disabled="isOffline"
          @pointerdown="dragging = true"
          @pointerup="dragging = false"
          @pointercancel="dragging = false"
          @input="onSliderInput"
        />
        <div class="vol-scale mono"><span>0</span><span>50</span><span>100</span></div>
        <button class="mute" :class="{ muted: volume.muted }" :disabled="isOffline" @click="toggleMute">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M4 9v6h4l5 4V5L8 9H4z" />
            <path v-if="volume.muted" d="M16 9l5 6M21 9l-5 6" />
            <path v-else d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12" />
          </svg>
          {{ volume.muted ? '取消静音' : '静音' }}
        </button>
      </section>

      <!-- 音频状态 -->
      <div class="duo" :class="{ dim: isOffline }">
        <section class="card mini">
          <span class="mini-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path d="M12 3a3 3 0 0 1 3 3v5a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3z" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></svg>
          </span>
          <span class="mini-title">手机麦克风</span>
          <span class="badge" :class="micOk === false ? 'err' : micOk ? 'ok' : 'warn'">
            <span class="dot"></span>{{ micOk === false ? '不可用' : micOk ? '已开启' : '准备中' }}
          </span>
        </section>
        <section class="card mini">
          <span class="mini-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path d="M4 9v6h4l5 4V5L8 9H4z" /><path d="M16.5 8.5a5 5 0 0 1 0 7" /></svg>
          </span>
          <span class="mini-title">电脑声音</span>
          <span class="badge" :class="remoteAudio ? 'ok' : ''">
            <span class="dot"></span>{{ remoteAudio ? '接收中' : '未开启' }}
          </span>
        </section>
      </div>
      <p v-if="micError" class="hint err left">{{ micError }}</p>
      <p v-else-if="micOk && !isOffline" class="hint muted left">说话将通过电脑虚拟声卡传入</p>

      <button v-if="isOffline" class="danger wide" @click="rePair">返回并重新配对</button>
      <button v-else class="danger wide" @click="disconnect">断开连接</button>
    </div>
  </div>
</template>
