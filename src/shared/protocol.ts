// LocalVox 桌面端 ↔ Rust ↔ 手机端 共享协议类型定义

/** 手机端 → Rust 的 WSS 消息 */
export type MobileMessage =
  | { type: 'auth'; payload: { code?: string; sessionToken?: string } }
  | { type: 'answer'; payload: { sdp: string; type: string } }
  | { type: 'ice-candidate'; payload: RTCIceCandidateInit }
  | { type: 'volume:set'; payload: VolumeState }
  | { type: 'restart-request'; payload?: Record<string, never> }

/** Rust → 手机端的 WSS 消息 */
export type ServerMessage =
  | { type: 'auth:ok'; payload: { sessionToken: string; volume: number; muted: boolean; host?: HostInfo } }
  | { type: 'auth:error'; payload: { reason: AuthErrorReason; message: string } }
  | { type: 'offer'; payload: RTCSessionDescriptionInit }
  | { type: 'ice-candidate'; payload: RTCIceCandidateInit }
  | { type: 'volume:sync'; payload: VolumeState }
  | { type: 'kicked'; payload?: { reason?: string } }

/**
 * 鉴权/连接失败原因。INVALID_CODE | BUSY | RATE_LIMITED 由服务端下发；
 * NETWORK | TIMEOUT 仅由手机端本地产生（WSS 建连失败 / 超时）。
 */
export type AuthErrorReason = 'INVALID_CODE' | 'BUSY' | 'RATE_LIMITED' | 'NETWORK' | 'TIMEOUT'

export interface VolumeState {
  volume: number
  muted: boolean
}

/** 鉴权成功时下发的电脑端信息（用于手机端展示） */
export interface HostInfo {
  name: string
  address: string
}

/** DataChannel 音量指令（与 WSS 双通道互备） */
export interface DataChannelMessage {
  kind: 'volume:set' | 'volume:sync' | 'ping' | 'pong'
  volume?: number
  muted?: boolean
  t?: number
}

export interface ServerInfo {
  ready: boolean
  url: string
  ip: string
  port: number
  pairingCode: string
  isPaired: boolean
  ips: string[]
}

export const VOLUME_SYNC_EVENT = 'volume-sync'
