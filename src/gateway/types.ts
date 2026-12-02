// Gateway 类型定义

export interface SessionInfo {
  id: string
  status: 'starting' | 'ready' | 'busy' | 'stopped'
  createdAt: number
  lastActiveAt: number
  model: string
  cwd: string
  title?: string
  lastUserMessage?: string
  permissionMode: 'ask' | 'craft' | 'plan'
}

export interface CreateSessionRequest {
  model?: string
  provider?: string
  apiKey?: string
  baseUrl?: string
  /** 权限模式：ask / craft / plan */
  permissionMode?: 'ask' | 'craft' | 'plan'
  cwd?: string
  resume?: string  // 恢复已有会话 ID
  title?: string   // 会话标题
}

export interface CreateSessionResponse {
  session_id: string
  ws_url: string
}

// 客户端 → 服务端（通过 WebSocket 发送）
export type ClientMessage =
  | { type: 'message'; content: string; attachments?: Array<{ name: string; data: string; mediaType: string }> }
  | { type: 'resume'; content?: string }
  | { type: 'steer'; content: string; attachments?: Array<{ name: string; data: string; mediaType: string }> }
  | { type: 'queue' }
  | { type: 'status' }
  | { type: 'abort' }
  | { type: 'user_reply'; answer: string }
  | { type: 'set_cwd'; cwd: string }
  // 回复权限询问：key 对应 permission_request 中的 key，granted 表示是否允许
  // session=true 时会话内批准；permanent=true 时永久批准；ruleContent 由前端从 permission_request 回传
  | { type: 'permission_reply'; key: string; granted: boolean; session?: boolean; permanent?: boolean; ruleContent?: string }
  // 运行时切换当前会话的权限模式
  | { type: 'set_permission_mode'; mode: 'ask' | 'craft' | 'plan' }

// 服务端 → 客户端（通过 WebSocket 推送，即 StreamEvent 的超集）
export type ServerMessage =
  | { type: 'ready' }
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_start'; id: string; name: string; input: unknown }
  | { type: 'tool_log'; id: string; name: string; line: string }
  | { type: 'tool_end'; id: string; name: string; result: unknown }
  | { type: 'permission_denied'; id: string; toolName: string; description: string }
  // 服务端向客户端发起权限询问（ask 模式下）
  | { type: 'permission_request'; toolName: string; description: string; isReadonly: boolean; isDestructive?: boolean; ruleContent?: string; key: string }
  | { type: 'usage'; inputTokens: number; outputTokens: number; costUsd: number }
  | { type: 'turn_limit'; turns: number }
  | { type: 'budget_exceeded'; costUsd: number; limitUsd: number }
  | { type: 'compact_start' }
  | { type: 'compact_done'; summary: string }
  | { type: 'ask_user'; question: string; options: string[] }
  | { type: 'cwd_changed'; cwd: string }
  | { type: 'todos_updated'; todos: Array<{ id: string; content: string; status: string; priority: string }> }
  | { type: 'done' }
  | { type: 'error'; message: string }
  // 权限模式切换确认
  | { type: 'permission_mode_changed'; mode: 'ask' | 'craft' | 'plan' }
  // Inbox 队列 / 插话
  | { type: 'queued'; position: number }
  | { type: 'steer_queued'; content: string }
  | { type: 'queue_status'; nextTurn: number; nextStep: number; inject: number; notify?: number }
  | { type: 'session_status'; status: SessionInfo['status']; busy: boolean; queue: { nextTurn: number; nextStep: number; inject: number; notify?: number } }
  | { type: 'queue_cleared' }
  // 后台子智能体完成通知
  | { type: 'agent_notification'; taskId: string; content: string }
