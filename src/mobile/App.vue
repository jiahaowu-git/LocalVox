<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, nextTick, watch } from 'vue'
import { WebRtcClient, type ClientState } from './webrtcClient'
import { KeepAlive } from './keepAlive'
import type { VolumeState } from '../shared/protocol'

const digits = ref(['', '', '', ''])
const inputs = ref<HTMLInputElement[]>([])
const state = ref<ClientState>('idle')
/** 转圈已等待的秒数，便于判断慢在哪一步 */
const connectElapsed = ref(0)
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
const code = computed(() => digits.value.join(''))

// “正在连接电脑…”期间每秒更新已等待时间
watch(state, (s) => {
  if (connectTimer !== null) {
    clearInterval(connectTimer)
    connectTimer = null
  }
  if (s !== 'connecting') return
  connectElapsed.value = 0
  connectTimer = window.setInterval(() => (connectElapsed.value += 1), 1000)
})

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

onMounted(async () => {
  client = new WebRtcClient({
    onState: (s) => {
      state.value = s
      if (s === 'kicked') {
        keepAlive.release()
        errorMsg.value = '桌面端已断开连接或刷新了匹配码，请重新输入'
        resetInputs()
      }
      if (s === 'connected' && client.hasToken) void keepAlive.activate()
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
      <header class="status">
        <span class="badge" :class="state === 'connected' ? 'ok' : 'warn'">
          <span class="dot"></span>{{ state === 'connected' ? '已连接' : '网络波动，正在重连…' }}
        </span>
        <span v-if="latency !== null" class="muted mono">延迟 {{ latency }} ms</span>
      </header>

      <section class="card vol-card">
        <div class="vol-head">
          <span class="muted">电脑主音量</span>
          <span class="vol-value mono">{{ Math.round(volume.volume) }}</span>
        </div>
        <input
          class="vol-slider"
          type="range"
          min="0"
          max="100"
          step="1"
          :value="Math.round(volume.volume)"
          :style="{ '--p': volume.volume + '%' }"
          @pointerdown="dragging = true"
          @pointerup="dragging = false"
          @pointercancel="dragging = false"
          @input="onSliderInput"
        />
        <div class="vol-actions">
          <button class="mute" :class="{ muted: volume.muted }" @click="toggleMute">
            {{ volume.muted ? '取消静音' : '静音' }}
          </button>
        </div>
      </section>

      <section class="card mic-card">
        <span class="badge" :class="micOk === false ? 'err' : micOk ? 'ok' : 'warn'">
          <span class="dot"></span>{{ micOk === false ? '麦克风不可用' : micOk ? '麦克风已开启' : '麦克风准备中' }}
        </span>
        <p v-if="micError" class="hint err">{{ micError }}</p>
        <p v-else class="hint muted">说话将通过电脑虚拟声卡传入</p>
      </section>

      <button class="danger wide" @click="disconnect">断开连接</button>
    </div>
  </div>
</template>
