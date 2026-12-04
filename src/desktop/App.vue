<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, computed, watch } from 'vue'
import QRCode from 'qrcode'
import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { WebRtcHost, type GlitchStats } from './webrtcHost'
import type { ServerInfo, VolumeState } from '../shared/protocol'

/** 后端 Core Audio 虚拟声卡检测结果 */
interface CableStatus {
  ready: boolean
  hasInput: boolean
  hasOutput: boolean
  renderDevices: string[]
  captureDevices: string[]
}

const AUTO_SHARE_KEY = 'localvox.autoShare'

const info = ref<ServerInfo | null>(null)
const selectedIp = ref('')
const switchingIp = ref(false)
const showQr = ref(false)
const qrDataUrl = ref('')
const copied = ref(false)
const cableOk = ref<boolean | null>(null)
const outputDevices = ref<MediaDeviceInfo[]>([])
const selectedSink = ref('')
const sharing = ref(false)
const shareBusy = ref(false)
const autoShare = ref(localStorage.getItem(AUTO_SHARE_KEY) !== '0')
const errorText = ref('')
const pcState = ref('closed')
const latency = ref<number | null>(null)
const volume = ref<VolumeState>({ volume: 0, muted: false })
const downLevel = ref(0)
const upLevel = ref(0)
const volumeDragging = ref(false)
/** 下行调度异常统计（欠载重同步 / 积压丢块），用于判断手机端杂音来源 */
const glitch = ref<GlitchStats>({ resyncs: 0, dropped: 0 })

let host: WebRtcHost | null = null
let unlisteners: UnlistenFn[] = []
let infoTimer: number | null = null
let volumePushTimer: number | null = null
let pendingVolume: VolumeState | null = null

const statusBadge = computed(() => {
  if (!info.value?.ready) return { cls: 'warn', text: switchingIp.value ? '正在切换…' : '服务启动中…' }
  return { cls: 'ok', text: '服务运行中' }
})

const paired = computed(() => !!info.value?.isPaired)
const cableBadge = computed(() => {
  if (cableOk.value === null) return { cls: 'warn', text: 'VB-CABLE：检测中' }
  return cableOk.value ? { cls: 'ok', text: 'VB-CABLE：已就绪' } : { cls: 'err', text: 'VB-CABLE：未安装' }
})

const p2pBadge = computed(() => {
  const s = pcState.value
  if (s === 'connected' || s === 'completed') return { cls: 'ok', text: 'P2P 已建立' }
  if (s === 'closed') return { cls: '', text: 'P2P 未建立' }
  return { cls: 'warn', text: 'P2P ' + s }
})

async function refreshQr() {
  if (!info.value?.url) return
  qrDataUrl.value = await QRCode.toDataURL(info.value.url, { width: 200, margin: 1, color: { dark: '#0F172A', light: '#FFFFFF' } })
}

async function copyUrl() {
  if (!info.value?.url) return
  try {
    await navigator.clipboard.writeText(info.value.url)
    copied.value = true
    setTimeout(() => (copied.value = false), 1500)
  } catch (e) {
    errorText.value = '复制失败：' + (e as Error).message
  }
}

async function toggleQr() {
  showQr.value = !showQr.value
  if (showQr.value) await refreshQr()
}

async function refreshCode() {
  info.value = await invoke<ServerInfo>('refresh_pairing_code')
  await refreshQr()
}

async function disconnectMobile() {
  info.value = await invoke<ServerInfo>('disconnect_mobile')
}

async function onIpChange() {
  if (!selectedIp.value || selectedIp.value === info.value?.ip) return
  switchingIp.value = true
  errorText.value = ''
  try {
    info.value = await invoke<ServerInfo>('set_local_ip', { ip: selectedIp.value })
    await refreshQr()
    startInfoPolling()
  } catch (e) {
    errorText.value = (e as Error).message
    selectedIp.value = info.value?.ip ?? ''
  } finally {
    switchingIp.value = false
  }
}

function openDownloadPage() {
  invoke('open_download_page').catch((e) => (errorText.value = String(e)))
}

// 音量指令节流合并，避免拖动时频繁 invoke
function pushVolumeSoon(state: VolumeState) {
  pendingVolume = state
  if (volumePushTimer !== null) return
  volumePushTimer = window.setTimeout(async () => {
    volumePushTimer = null
    const v = pendingVolume
    pendingVolume = null
    if (v) await invoke('set_volume', { ...v })
  }, 30)
}

async function refreshDevices() {
  // 后端 Core Audio 检测与前端枚举并行：后端不受浏览器权限影响，任一命中即视为已就绪
  const [devices, backend] = await Promise.all([
    host!.listOutputDevices().catch((e) => {
      console.warn('枚举输出设备失败', e)
      return [] as MediaDeviceInfo[]
    }),
    invoke<CableStatus>('check_virtual_cable').catch((e) => {
      console.warn('后端虚拟声卡检测失败', e)
      return null
    }),
  ])
  outputDevices.value = devices
  const cable = WebRtcHost.findCableInput(devices)
  cableOk.value = !!backend?.ready || !!cable
  if (!cable) {
    selectedSink.value = ''
    return
  }
  const saved = localStorage.getItem('localvox.sinkId')
  const target = devices.find((d) => d.deviceId === saved && /cable/i.test(d.label))?.deviceId ?? cable.deviceId
  if (target !== selectedSink.value) {
    selectedSink.value = target
    try {
      await host!.setSinkId(target)
    } catch (e) {
      errorText.value = '绑定虚拟声卡失败：' + (e as Error).message
    }
  }
}

async function onSinkChange() {
  localStorage.setItem('localvox.sinkId', selectedSink.value)
  try {
    await host!.setSinkId(selectedSink.value || null)
  } catch (e) {
    errorText.value = '切换输出设备失败：' + (e as Error).message
  }
}

async function toggleShare() {
  if (!host) return
  shareBusy.value = true
  errorText.value = ''
  try {
    if (sharing.value) await host.stopSystemAudio()
    else await host.startSystemAudio()
  } catch (e) {
    errorText.value = (e as Error).message || String(e)
  } finally {
    shareBusy.value = false
    await refreshDevices()
  }
}

function onAutoShareChange() {
  localStorage.setItem(AUTO_SHARE_KEY, autoShare.value ? '1' : '0')
}

function dismissError() {
  errorText.value = ''
}

// 主音量变化（本地拖动 / 手机控制 / 系统热键）统一同步到下行链路增益
watch(volume, (v) => host?.setMasterVolume(v))

// ---------- 主音量条：点击/拖动调节 ----------

function volumeFromEvent(e: PointerEvent): number {
  const el = e.currentTarget as HTMLElement
  const rect = el.getBoundingClientRect()
  return Math.max(0, Math.min(100, Math.round(((e.clientX - rect.left) / rect.width) * 100)))
}

function onVolumePointerDown(e: PointerEvent) {
  volumeDragging.value = true
  ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  const v = volumeFromEvent(e)
  volume.value = { volume: v, muted: false }
  pushVolumeSoon(volume.value)
}

function onVolumePointerMove(e: PointerEvent) {
  if (!volumeDragging.value) return
  const v = volumeFromEvent(e)
  volume.value = { volume: v, muted: v === 0 ? volume.value.muted : false }
  pushVolumeSoon(volume.value)
}

function onVolumePointerUp() {
  volumeDragging.value = false
}

function toggleMute() {
  volume.value = { volume: volume.value.volume, muted: !volume.value.muted }
  invoke('set_volume', { ...volume.value }).catch(() => {})
}

function startInfoPolling() {
  if (infoTimer !== null) return
  infoTimer = window.setInterval(async () => {
    try {
      const i = await invoke<ServerInfo>('get_server_info')
      info.value = i
      // 下拉框默认选中当前正在监听的局域网 IP，避免初始显示空白
      if (!switchingIp.value) selectedIp.value = i.ip || i.ips[0] || ''
      if (i.ready) {
        if (infoTimer !== null) clearInterval(infoTimer)
        infoTimer = null
        await refreshQr()
      }
    } catch (e) {
      errorText.value = '读取服务信息失败：' + (e as Error).message
    }
  }, 300)
}

onMounted(async () => {
  host = new WebRtcHost({
    onLevels: (d, u) => {
      downLevel.value = d
      upLevel.value = u
    },
    onLatency: (ms) => (latency.value = ms),
    onVolumeFromMobile: (s) => {
      if (!volumeDragging.value) volume.value = s
      pushVolumeSoon(s)
    },
    onSharingChanged: (v) => (sharing.value = v),
    onPcState: (s) => (pcState.value = s),
    onGlitch: (g) => (glitch.value = g),
  })
  await host.init()
  unlisteners = [
    await listen<VolumeState>('volume-sync', (e) => {
      if (!volumeDragging.value) volume.value = e.payload
      host?.sendVolumeSync(e.payload)
    }),
    await listen<ServerInfo>('server-info', (e) => {
      info.value = e.payload
      if (!switchingIp.value) selectedIp.value = e.payload.ip || e.payload.ips[0] || ''
      if (e.payload.ready) void refreshQr()
    }),
    // 手机鉴权通过：按设置自动开启系统音频共享。
    // 协商统一在此发起一次（采集就绪后随音轨一起 offer），避免先发空 offer 再重协商拖慢连接
    await listen('mobile-paired', async () => {
      if (!host) return
      if (!autoShare.value) {
        void host.createOffer()
        return
      }
      if (sharing.value) {
        // 手机断线重连：采集仍在进行，直接重新协商
        void host.createOffer()
        return
      }
      try {
        await host.startSystemAudio()
      } catch (e) {
        errorText.value = '自动开启系统音频共享失败：' + (e as Error).message
      }
    }),
  ]
  volume.value = await invoke<VolumeState>('get_volume')
  host.setMasterVolume(volume.value)
  startInfoPolling()
  await refreshDevices()
  navigator.mediaDevices.addEventListener?.('devicechange', refreshDevices)
})

onBeforeUnmount(() => {
  unlisteners.forEach((u) => u())
  if (infoTimer !== null) clearInterval(infoTimer)
  host?.dispose()
})
</script>

<template>
  <div class="app">
    <header class="topbar">
      <div class="brand">
        <span class="logo">LV</span>
        <span class="title">LocalVox</span>
        <select v-if="(info?.ips.length ?? 0) > 0" class="ip-select" :value="selectedIp" :disabled="switchingIp" title="切换局域网 IPv4" @change="onIpChange">
          <option v-for="ip in info?.ips" :key="ip" :value="ip">{{ ip }}</option>
        </select>
      </div>
      <div class="badges">
        <span class="badge" :class="statusBadge.cls"><span class="dot"></span>{{ statusBadge.text }}</span>
        <span class="badge" :class="cableBadge.cls"><span class="dot"></span>{{ cableBadge.text }}</span>
      </div>
    </header>

    <div v-if="errorText" class="banner err">
      <span>{{ errorText }}</span>
      <button class="ghost" @click="dismissError">关闭</button>
    </div>
    <div v-else-if="cableOk === false" class="banner warn">
      <span>未检测到 VB-CABLE 虚拟声卡，安装 VB-CABLE 后点击右侧“重新检测”即可生效。</span>
      <div class="banner-actions">
        <button @click="openDownloadPage">下载驱动</button>
        <button @click="refreshDevices">重新检测</button>
      </div>
    </div>
    <div v-else-if="info?.ready" class="banner info">
      <span>关闭窗口将最小化到系统托盘，音频桥接保持运行；右键托盘图标可“彻底退出”。</span>
    </div>

    <main class="grid">
      <!-- 左栏：连接配对 -->
      <section class="card panel">
        <h2 class="panel-title">手机连接</h2>
        <div class="field">
          <label>在手机浏览器中打开</label>
          <code class="url mono" :title="info?.url">{{ info?.url || '正在获取局域网地址…' }}</code>
          <div class="url-actions">
            <button @click="copyUrl">{{ copied ? '已复制' : '复制' }}</button>
            <button :class="{ active: showQr }" @click="toggleQr">{{ showQr ? '收起二维码' : '二维码' }}</button>
          </div>
          <div v-if="showQr" class="qr-wrap">
            <img v-if="qrDataUrl" :src="qrDataUrl" alt="手机访问地址二维码" />
            <p class="muted small">首次访问需点击“继续访问”信任证书</p>
          </div>
        </div>

        <div class="field">
          <label>4 位匹配码</label>
          <div class="code-row">
            <div class="code mono" aria-label="匹配码">
              <span v-for="(d, i) in (info?.pairingCode ?? '----')" :key="i">{{ d }}</span>
            </div>
            <button title="刷新匹配码" @click="refreshCode">刷新匹配码</button>
          </div>
        </div>

        <div class="field">
          <label>已连接设备</label>
          <div v-if="paired" class="device-row">
            <span class="badge ok"><span class="dot"></span>手机已连接</span>
            <span class="badge" :class="p2pBadge.cls">{{ p2pBadge.text }}</span>
            <span class="muted small mono" title="通过 DataChannel ping/pong 测得">RTT {{ latency ?? '--' }} ms</span>
          </div>
          <div v-else class="device-row">
            <span class="badge"><span class="dot"></span>等待手机连接</span>
          </div>
          <button v-if="paired" class="danger" @click="disconnectMobile">断开连接</button>
        </div>
      </section>

      <!-- 右栏：音频与音量 -->
      <section class="card panel">
        <h2 class="panel-title">音频与音量</h2>
        <button class="primary share-btn" :class="{ active: sharing }" :disabled="shareBusy" @click="toggleShare">
          {{ sharing ? '停止系统音频共享' : '开启系统音频共享' }}
        </button>
        <label class="checkbox">
          <input v-model="autoShare" type="checkbox" @change="onAutoShareChange" />
          手机配对后自动开启共享
        </label>

        <div class="field">
          <label for="sink">虚拟声卡输出设备</label>
          <select id="sink" v-model="selectedSink" :disabled="!cableOk" @change="onSinkChange">
            <option v-if="!cableOk" value="">未检测到虚拟声卡（仅支持单向听音）</option>
            <template v-else>
              <option v-for="d in outputDevices" :key="d.deviceId" :value="d.deviceId">{{ d.label || '未知设备' }}</option>
            </template>
          </select>
        </div>

        <div class="vu-group">
          <div class="vu">
            <span class="vu-label">下行</span>
            <div class="vu-track"><div class="vu-fill" :style="{ width: downLevel + '%' }"></div></div>
            <span class="vu-value mono">{{ downLevel }}</span>
          </div>
          <div class="vu">
            <span class="vu-label">上行</span>
            <div class="vu-track"><div class="vu-fill" :style="{ width: upLevel + '%' }"></div></div>
            <span class="vu-value mono">{{ upLevel }}</span>
          </div>
          <p v-if="glitch.resyncs || glitch.dropped" class="muted small" title="下行调度异常：欠载重同步 / 积压丢块，会在手机端表现为短暂停顿">
            缓冲重同步 {{ glitch.resyncs }} 次 / 丢帧 {{ glitch.dropped }} 块
          </p>
          <p v-else class="muted small">下行：电脑 → 手机　上行：手机 → 电脑</p>
        </div>

        <div class="master">
          <div class="master-head">
            <span>电脑主音量</span>
            <span class="mono">{{ Math.round(volume.volume) }}%</span>
          </div>
          <div
            class="master-track"
            :class="{ dragging: volumeDragging }"
            title="点击或拖动调节系统音量"
            @pointerdown="onVolumePointerDown"
            @pointermove="onVolumePointerMove"
            @pointerup="onVolumePointerUp"
            @pointercancel="onVolumePointerUp"
          >
            <div class="master-fill" :class="{ muted: volume.muted }" :style="{ width: volume.volume + '%' }"></div>
          </div>
          <button class="badge badge-btn" :class="volume.muted ? 'err' : 'ok'" title="点击切换静音" @click="toggleMute">
            {{ volume.muted ? '已静音' : '未静音' }}
          </button>
        </div>
      </section>
    </main>

    <footer class="steps">
      <div class="step"><b>1</b>手机浏览器打开左侧地址</div>
      <div class="step"><b>2</b>输入 4 位匹配码完成配对</div>
      <div class="step"><b>3</b>开启系统音频共享</div>
    </footer>
  </div>
</template>
