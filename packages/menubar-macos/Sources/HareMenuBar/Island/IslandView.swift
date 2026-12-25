import SwiftUI
import HareMenuCore

/// 整个岛：黑色的底、标题那一行、展开后的列表或菜单。大小和圆角由 IslandModel.shape 决定，变化都走同一条弹簧动画。
struct IslandView: View {
  @ObservedObject var model: IslandModel
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var isOpen: Bool { model.state.panel.isOpen }
  private var hasShadow: Bool { isOpen || model.state.panel.isPointerInside }

  private var motion: Animation {
    if reduceMotion { return .easeOut(duration: 0.12) }
    return isOpen ? .spring(response: 0.42, dampingFraction: 0.8) : .spring(response: 0.45, dampingFraction: 1)
  }

  var body: some View {
    let shape = model.shape
    VStack(spacing: 0) {
      IslandHeader(model: model)
        .frame(height: model.geometry.barHeight)
      if isOpen {
        content
          .frame(width: shape.size.width - 2 * IslandGeometry.inset,
                 height: shape.size.height - model.geometry.barHeight - IslandGeometry.inset)
          .transition(reduceMotion ? .opacity : .asymmetric(
            insertion: .scale(scale: 0.8, anchor: .top).combined(with: .opacity).animation(.spring(response: 0.35, dampingFraction: 1)),
            removal: .opacity.animation(.easeOut(duration: 0.15))))
      }
    }
    .frame(width: shape.size.width + (model.isBouncing ? 16 : 0), height: shape.size.height, alignment: .top)
    .padding(.horizontal, shape.topRadius)
    .background(.black)
    .clipShape(NotchShape(topCornerRadius: shape.topRadius, bottomCornerRadius: shape.bottomRadius))
    .shadow(color: .black.opacity(hasShadow ? 0.7 : 0), radius: 6)
    .offset(y: shape.isTuckedAway ? -shape.size.height - 2 : 0)
    .animation(motion, value: shape)
    .animation(.spring(response: 0.3, dampingFraction: 0.5), value: model.isBouncing)
    .animation(.easeOut(duration: 0.2), value: hasShadow)
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
    .ignoresSafeArea()
    .environment(\.colorScheme, .dark)
  }

  @ViewBuilder private var content: some View {
    if model.state.panel.page == .menu {
      IslandMenuView(model: model)
    } else if model.state.link == .connected, !model.state.rows.isEmpty {
      IslandListView(model: model)
    } else {
      IslandMessageView(model: model)
    }
  }
}

/// 最上面一行。收着时：左边是标志和等你的标记，右边是转圈或对勾。展开时：左边加上各状态的个数，右边是按钮。
private struct IslandHeader: View {
  @ObservedObject var model: IslandModel

  private var isOpen: Bool { model.state.panel.isOpen }
  /// 有刘海又没有动静时，岛就是刘海，上面不画东西
  private var showsMark: Bool { isOpen || !model.activity.isEmpty || !model.geometry.hasNotch }

  var body: some View {
    HStack(spacing: 0) {
      HStack(spacing: IslandGeometry.gap) {
        if showsMark { IslandMark().transition(.opacity) }
        if isOpen {
          IslandCounts(rows: model.state.rows).padding(.leading, 6).transition(.opacity)
        } else if model.activity.waiting > 0 {
          CountedIcon(count: model.activity.waiting) { WaitingIcon() }.transition(.opacity)
        }
      }
      Spacer(minLength: 0)
      if isOpen { buttons.transition(.opacity) } else { closedStatus.transition(.opacity) }
    }
    .padding(.leading, isOpen ? IslandGeometry.inset + 8 : IslandGeometry.edgePadding)
    .padding(.trailing, isOpen ? IslandGeometry.inset : IslandGeometry.edgePadding)
    .frame(maxHeight: .infinity)
    .accessibilityHidden(!isOpen)
    .overlay { if !isOpen { ClosedButton(model: model) } }
  }

  @ViewBuilder private var closedStatus: some View {
    if let trouble = model.activity.trouble {
      Image(systemName: trouble == .loggedOut ? "person.crop.circle.badge.exclamationmark" : "wifi.slash")
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(.white.opacity(0.6))
        .frame(width: IslandGeometry.iconSize, height: IslandGeometry.iconSize)
    } else if model.activity.justFinished > 0 {
      CountedIcon(count: model.activity.justFinished) { FinishedIcon() }
    } else if model.activity.working > 0 {
      CountedIcon(count: model.activity.working) { IslandSpinner() }
    }
  }

  private var buttons: some View {
    let isMenu = model.state.panel.page == .menu
    return HStack(spacing: 2) {
      IslandIconButton(icon: "macwindow", label: MenuText.get("menu.open")) { model.send(.openDashboard) }
      IslandIconButton(icon: isMenu ? "xmark" : "line.3.horizontal", label: MenuText.get(isMenu ? "island.back" : "island.menu")) {
        model.send(.show(isMenu ? .list : .menu))
      }
    }
  }
}

/// 收着的岛对 VoiceOver 是一个按钮，读出各状态的个数。鼠标点击由 IslandController 处理
private struct ClosedButton: View {
  @ObservedObject var model: IslandModel

  var body: some View {
    Color.clear
      .accessibilityElement()
      .accessibilityLabel("Hare")
      .accessibilityValue(summary)
      .accessibilityAddTraits(.isButton)
      .accessibilityAction { model.send(.open) }
  }

  private var summary: String {
    let activity = model.activity
    switch activity.trouble {
    case .disconnected: return MenuText.get("island.disconnected")
    case .loggedOut: return MenuText.get("menu.loggedOut")
    case nil: break
    }
    return [("island.count.waiting", activity.waiting), ("island.count.unread", activity.justFinished),
            ("island.count.working", activity.working)]
      .filter { $0.1 > 0 }.map { MenuText.get($0.0, $0.1) }.joined(separator: ", ")
  }
}

/// 展开后标题里的个数：等你的、做完没看的、工作中的，没有的不显示
private struct IslandCounts: View {
  let rows: [TrackedSession]

  var body: some View {
    let waiting = rows.count(where: \.isWaiting), unread = rows.count(where: \.isUnreadFinish)
    let working = rows.count { $0.phase == .working }
    HStack(spacing: 7) {
      if waiting > 0 { item(waiting, "island.count.waiting", .permission) }
      if unread > 0 { item(unread, "island.count.unread", .done) }
      if working > 0 { item(working, "island.count.working", .working) }
    }
  }

  private func item(_ count: Int, _ key: String, _ phase: SessionPhase) -> some View {
    HStack(spacing: 4) {
      Circle().fill(Color(nsColor: StatusIcon.color(for: phase, dark: true))).frame(width: 6, height: 6)
      IslandCount(count)
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(MenuText.get(key, count))
    .accessibilityAddTraits(.isStaticText)
    .help(MenuText.get(key, count))
  }
}
