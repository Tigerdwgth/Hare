import { useState, useEffect } from 'react'
import type { OfficeState } from '../pixel-office/engine/officeState.js'
import type { OfficeLayout, ToolActivity, AgentPhase } from '../pixel-office/types.js'
import { extractToolName } from '../pixel-office/toolUtils.js'
import { migrateLayoutColors } from '../pixel-office/layout/layoutSerializer.js'
import { vscode } from '../pixel-vscodeApi.js'
import type { LayoutOwner } from './useEditorActions.js'

/**
 * 一个小人对应的真实会话信息（由本项目的集成层 PixelView 通过 agentInfo 下发）。
 * 原版子系统里小人只有一个自增 id，标签就写 `Agent #3` —— 在这个 Dashboard 里
 * 一屏能有十几个会话，没有这组信息就「不知道哪个人在干嘛」。
 */
export interface AgentInfo {
  label: string      // 会话标题（与侧栏同一套取名规则）
  machine: string    // 开发机短名
  cwd: string        // 工作目录
  tool: string       // claude / codex / bash …
  running: boolean   // 正在跑（与侧栏红绿灯同源：hook 驱动的 isRunning）
  offline?: boolean  // 本浏览器还留着标签，但机器上已经没有这个会话了
}

export interface ExtensionMessageState {
  agents: number[]
  selectedAgent: number | null
  agentTools: Record<number, ToolActivity[]>
  agentStatuses: Record<number, string>
  agentInfos: Record<number, AgentInfo>
  /** 小人 id → 会话的工作阶段（名牌颜色、气泡都看它），见 types.ts 的 AgentPhase */
  agentPhases: Record<number, AgentPhase>
  layoutReady: boolean
  /** 每收到一次 layoutLoaded 自增。地图是会在运行中按新的机器/目录结构重建的，
   *  DOM 名牌层（房子/房间名）必须靠它才知道该重新读 places。 */
  layoutVersion: number
}

export function saveAgentSeats(os: OfficeState): void {
  const seats: Record<number, { palette: number; hueShift: number; seatId: string | null }> = {}
  for (const ch of os.characters.values()) {
    seats[ch.id] = { palette: ch.palette, hueShift: ch.hueShift, seatId: ch.seatId }
  }
  vscode.postMessage({ type: 'saveAgentSeats', seats })
}

export function useExtensionMessages(
  getOfficeState: () => OfficeState,
  onLayoutLoaded: (layout: OfficeLayout, owner: LayoutOwner) => void,
): ExtensionMessageState {
  const [agents, setAgents] = useState<number[]>([])
  const [selectedAgent, setSelectedAgent] = useState<number | null>(null)
  const [agentTools, setAgentTools] = useState<Record<number, ToolActivity[]>>({})
  const [agentStatuses, setAgentStatuses] = useState<Record<number, string>>({})
  const [agentInfos, setAgentInfos] = useState<Record<number, AgentInfo>>({})
  const [agentPhases, setAgentPhases] = useState<Record<number, AgentPhase>>({})
  const [layoutReady, setLayoutReady] = useState(false)
  const [layoutVersion, setLayoutVersion] = useState(0)

  useEffect(() => {
    // Buffer agents from existingAgents until layout is loaded
    let pendingAgents: Array<{ id: number; palette?: number; hueShift?: number; seatId?: string }> = []

    const handler = (e: MessageEvent) => {
      const msg = e.data
      // window 的 'message' 是整页共享的事件（浏览器扩展、将来嵌进来的 iframe 都能投递）。
      // 原来直接取 msg.type：收到字符串无害，收到 null 就是一个 TypeError。
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return
      const os = getOfficeState()

      if (msg.type === 'layoutLoaded') {
        const rawLayout = msg.layout as OfficeLayout | null
        const layout = rawLayout && rawLayout.version === 1 ? migrateLayoutColors(rawLayout) : null
        if (layout) {
          os.rebuildFromLayout(layout)
        }
        // Without a usable layout this snapshots whatever OfficeState built
        onLayoutLoaded(os.getLayout(), { machineKey: msg.machineKey as string, signature: msg.signature as string })
        // Add buffered agents now that layout (and seats) are correct
        for (const p of pendingAgents) {
          os.addAgent(p.id, p.palette, p.hueShift, p.seatId, true)
        }
        pendingAgents = []
        setLayoutReady(true)
        setLayoutVersion((n) => n + 1)
      } else if (msg.type === 'agentCreated') {
        const id = msg.id as number
        setAgents((prev) => (prev.includes(id) ? prev : [...prev, id]))
        setSelectedAgent(id)
        // 外观与座位是集成层算好一起发来的（座位 = 这个会话所属机器的房子、所属目录的房间）。
        // 原来这三个参数**被整条丢掉**，新会话一律随机色、随机座位 —— 于是新开一个终端，
        // 小镇上就冒出一个颜色和位置都对不上的人。
        os.addAgent(id, msg.palette as number | undefined, msg.hueShift as number | undefined, msg.seatId as string | undefined)
      } else if (msg.type === 'seatPlan') {
        // 「谁坐哪」的整体安排。地图刚按新的机器/目录结构重建时整体瞬移（walk=false），
        // 只是某个会话换了目录时走过去（walk=true）。
        os.applySeatPlan((msg.plan || {}) as Record<string, string>, !!msg.walk)
        // 只在这里存：每来一批人、每重建一次地图，集成层最后都会发一条座位安排，
        // 前面 agentCreated / layoutLoaded 分到的座位只是临时的
        saveAgentSeats(os)
      } else if (msg.type === 'agentClosed') {
        const id = msg.id as number
        setAgents((prev) => prev.filter((a) => a !== id))
        setSelectedAgent((prev) => (prev === id ? null : prev))
        setAgentTools((prev) => {
          if (!(id in prev)) return prev
          const next = { ...prev }
          delete next[id]
          return next
        })
        setAgentStatuses((prev) => {
          if (!(id in prev)) return prev
          const next = { ...prev }
          delete next[id]
          return next
        })
        setAgentInfos((prev) => {
          if (!(id in prev)) return prev
          const next = { ...prev }
          delete next[id]
          return next
        })
        setAgentPhases((prev) => {
          if (!(id in prev)) return prev
          const next = { ...prev }
          delete next[id]
          return next
        })
        os.removeAgent(id)
      } else if (msg.type === 'existingAgents') {
        const incoming = msg.agents as number[]
        const meta = (msg.agentMeta || {}) as Record<number, { palette?: number; hueShift?: number; seatId?: string }>
        // Buffer agents — they'll be added in layoutLoaded after seats are built
        for (const id of incoming) {
          const m = meta[id]
          pendingAgents.push({ id, palette: m?.palette, hueShift: m?.hueShift, seatId: m?.seatId })
        }
        setAgents((prev) => {
          const ids = new Set(prev)
          const merged = [...prev]
          for (const id of incoming) {
            if (!ids.has(id)) {
              merged.push(id)
            }
          }
          return merged.sort((a, b) => a - b)
        })
      } else if (msg.type === 'agentToolStart') {
        const id = msg.id as number
        const toolId = msg.toolId as string
        const status = msg.status as string
        setAgentTools((prev) => {
          const list = prev[id] || []
          if (list.some((t) => t.toolId === toolId)) return prev
          return { ...prev, [id]: [...list, { toolId, status }] }
        })
        const toolName = extractToolName(status)
        os.setAgentTool(id, toolName)
        os.setAgentActive(id, true)
        os.clearPermissionBubble(id)
      } else if (msg.type === 'agentToolsClear') {
        const id = msg.id as number
        setAgentTools((prev) => {
          if (!(id in prev)) return prev
          const next = { ...prev }
          delete next[id]
          return next
        })
        os.setAgentTool(id, null)
        os.clearPermissionBubble(id)
      } else if (msg.type === 'agentInfo') {
        // 会话的身份信息：标签 / 机器 / 目录 / 在不在跑。改名换目录也走这条。
        const id = msg.id as number
        setAgentInfos((prev) => ({ ...prev, [id]: msg.info as AgentInfo }))
      } else if (msg.type === 'agentStatus') {
        const id = msg.id as number
        const status = msg.status as string
        setAgentStatuses((prev) => {
          if (status === 'active') {
            if (!(id in prev)) return prev
            const next = { ...prev }
            delete next[id]
            return next
          }
          return { ...prev, [id]: status }
        })
        os.setAgentActive(id, status === 'active')
        // 气泡不在这里挂：「等权限」「干完了」各挂什么由 agentPhase 统一决定（集成层总是
        // 把 agentPhase 排在最后发）。提示音统一由 Dashboard 放（它在 hook_event 里已经
        // 响过一次），这里再响就是双响。
      } else if (msg.type === 'agentPhase') {
        // 会话的工作阶段：工作中 / 等权限 / 干完了等你 / 空闲。名牌颜色、气泡、打不打字都跟它走。
        const id = msg.id as number
        const phase = msg.phase as AgentPhase
        setAgentPhases((prev) => (prev[id] === phase ? prev : { ...prev, [id]: phase }))
        os.setAgentPhase(id, phase)
      } else if (msg.type === 'agentToolPermission') {
        const id = msg.id as number
        setAgentTools((prev) => {
          const list = prev[id]
          if (!list) return prev
          return {
            ...prev,
            [id]: list.map((t) => ({ ...t, permissionWait: true })),
          }
        })
        os.showPermissionBubble(id)
      }
    }
    window.addEventListener('message', handler)
    return () => window.removeEventListener('message', handler)
  }, [getOfficeState, onLayoutLoaded])

  return { agents, selectedAgent, agentTools, agentStatuses, agentInfos, agentPhases, layoutReady, layoutVersion }
}
