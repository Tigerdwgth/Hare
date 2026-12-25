import SwiftUI
import HareMenuCore

/// 会话列表。「多久了」半分钟刷新一次，岛收着时这个界面不存在，也就没有定时器。
struct IslandListView: View {
  @ObservedObject var model: IslandModel

  var body: some View {
    TimelineView(.periodic(from: .now, by: 30)) { timeline in
      ScrollView(.vertical, showsIndicators: false) {
        LazyVStack(spacing: IslandGeometry.rowSpacing) {
          ForEach(model.state.rows, id: \.key) { session in
            IslandRow(session: session, now: timeline.date) { model.send($0) }
          }
        }
        .padding(.vertical, IslandGeometry.listPadding)
        .animation(.spring(response: 0.35, dampingFraction: 1), value: model.state.rows.map(\.key))
      }
      // 下面还有的行渐隐，不是齐刷刷切断
      .mask {
        VStack(spacing: 0) {
          Color.black
          LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom).frame(height: 14)
        }
      }
    }
  }
}

struct IslandRow: View {
  let session: TrackedSession
  let now: Date
  let send: (IslandCommand) -> Void
  @State private var isHovered = false

  var body: some View {
    HStack(spacing: 4) {
      Button { send(.openSession(session)) } label: {
        HStack(spacing: 10) {
          indicator.frame(width: 16)
          VStack(alignment: .leading, spacing: 2) {
            Text(session.menuName)
              .font(.system(size: 13, weight: .medium))
              .foregroundStyle(.white.opacity(isQuiet ? 0.75 : 1))
              .truncationMode(.middle)
            HStack(spacing: 5) {
              Text(MenuText.status(session.phase)).foregroundStyle(statusColor).fixedSize()
              Text(details).foregroundStyle(.white.opacity(0.55))
            }
            .font(.system(size: 11))
          }
          .lineLimit(1)
          Spacer(minLength: 0)
        }
        .padding(.leading, 8)
        .frame(maxHeight: .infinity)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("\(session.menuName), \(MenuText.status(session.phase)), \(details)")
      .accessibilityHint(MenuText.get("island.openSession"))
      if session.isUnreadFinish {
        IslandIconButton(icon: "checkmark", label: MenuText.get("island.markRead"), isBacked: true) { send(.markRead(session)) }
          .padding(.trailing, 8)
      }
    }
    .frame(height: IslandGeometry.rowHeight)
    .background(RoundedRectangle(cornerRadius: 12).fill(.white.opacity(isHovered ? 0.08 : 0)))
    .onHover { isHovered = $0 }
  }

  /// 空闲的和看过的，不用你理会
  private var isQuiet: Bool { !session.needsAttention && session.phase != .working }
  private var details: String { IslandRowText.details(session, now: now) }

  private var statusColor: Color {
    if session.isWaiting { return Color(nsColor: NSColor(hex: 0xF87171)) }
    return session.isUnreadFinish ? Color(nsColor: StatusIcon.color(for: .done, dark: true)) : .white.opacity(0.55)
  }

  @ViewBuilder private var indicator: some View {
    switch session.phase {
    case .permission: WaitingIcon()
    case .question: WaitingIcon(isQuestion: true)
    case .working: IslandSpinner()
    case .done where session.completionUnread: FinishedIcon()
    case .done: Circle().fill(Color(nsColor: StatusIcon.color(for: .done, dark: true)).opacity(0.55)).frame(width: 6, height: 6)
    case .idle: Circle().fill(.white.opacity(0.25)).frame(width: 6, height: 6)
    }
  }
}

/// 没有会话可列时的一句话：没连上、没登录、没有会话
struct IslandMessageView: View {
  @ObservedObject var model: IslandModel

  var body: some View {
    VStack(spacing: 5) {
      Text(title)
        .font(.system(size: 13, weight: .medium))
        .foregroundStyle(.white.opacity(0.85))
      if let explanation {
        Text(explanation)
          .font(.system(size: 11))
          .foregroundStyle(.white.opacity(0.55))
          .multilineTextAlignment(.center)
          .lineLimit(2)
      }
      if let button {
        IslandCapsuleButton(title: button.title) { model.send(button.command) }.padding(.top, 7)
      }
    }
    .padding(.horizontal, 24)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }

  private var title: String {
    switch model.state.link {
    case .connecting: MenuText.get("menu.connecting", model.server)
    case .connected: MenuText.get("menu.empty")
    case .disconnected: MenuText.get("island.disconnected")
    case .loggedOut: MenuText.get("menu.loggedOut")
    }
  }

  private var explanation: String? {
    switch model.state.link {
    case .connecting: nil
    case .connected: MenuText.get(model.isAdmin ? "menu.empty.admin" : "menu.empty.user")
    case .disconnected(let reason): reason
    case .loggedOut: MenuText.get("island.loggedOut.explanation")
    }
  }

  private var button: (title: String, command: IslandCommand)? {
    switch model.state.link {
    case .connecting: nil
    case .connected: model.isAdmin ? (MenuText.get("menu.addMachine"), .addMachine) : nil
    case .disconnected: (MenuText.get("menu.reconnect"), .reconnect)
    case .loggedOut: (MenuText.get("menu.login"), .logIn)
    }
  }
}

private struct IslandCapsuleButton: View {
  let title: String
  let action: () -> Void
  @State private var isHovered = false

  var body: some View {
    Button(action: action) {
      Text(title)
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(.black)
        .padding(.horizontal, 12)
        .padding(.vertical, 5)
        .background(Capsule().fill(.white.opacity(isHovered ? 1 : 0.88)))
    }
    .buttonStyle(.plain)
    .onHover { isHovered = $0 }
  }
}
