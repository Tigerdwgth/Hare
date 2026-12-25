import SwiftUI
import HareMenuCore

/// 菜单页：在哪个屏幕上、两个开关，以及状态灯菜单里的那几项。灯关掉以后，这些事都还能在这里做。
struct IslandMenuView: View {
  @ObservedObject var model: IslandModel
  @State var isPickingScreen = false

  var body: some View {
    ScrollView(.vertical, showsIndicators: false) {
      VStack(spacing: 0) {
        screenPicker
        IslandMenuRow(icon: "rectangle.expand.vertical", title: MenuText.get("island.autoOpen"), isOn: model.opensWhenWaiting) {
          model.send(.setOpensWhenWaiting(!model.opensWhenWaiting))
        }
        IslandMenuRow(icon: "menubar.rectangle", title: MenuText.get("island.lamp"), isOn: model.showsLamp) {
          model.send(.setShowsLamp(!model.showsLamp))
        }
        divider
        IslandMenuRow(icon: "macwindow", title: MenuText.get("menu.open")) { model.send(.openDashboard) }
        if model.state.link != .loggedOut {
          IslandMenuRow(icon: "arrow.clockwise", title: MenuText.get("menu.reconnect")) { model.send(.reconnect) }
        }
        IslandMenuRow(icon: "person.crop.circle", title: MenuText.get(model.state.link == .loggedOut ? "menu.login" : "menu.relogin")) {
          model.send(.logIn)
        }
        IslandMenuRow(icon: "line.3.horizontal.decrease.circle", title: MenuText.get("menu.rules")) { model.send(.editRules) }
        IslandMenuRow(icon: "arrow.triangle.2.circlepath", title: MenuText.get("menu.reload")) { model.send(.reloadRules) }
        divider
        IslandMenuRow(icon: "xmark.circle", title: MenuText.get("menu.quit"), isDestructive: true) { model.send(.quit) }
      }
      .padding(.top, 2)
      .padding(.bottom, 7)
    }
    .fadesAtBottom()
  }

  private var divider: some View {
    Rectangle().fill(.white.opacity(0.1)).frame(height: 1).padding(.horizontal, 8).padding(.vertical, 3)
  }

  @ViewBuilder private var screenPicker: some View {
    let missing = model.chosenScreen.flatMap { chosen in
      model.screens.contains { $0.id == chosen.id } ? nil : chosen.name
    }
    IslandMenuRow(icon: "display", title: MenuText.get("island.screen"),
                  value: model.chosenScreen?.name ?? MenuText.get("island.screen.automatic"),
                  valueIcon: isPickingScreen ? "chevron.up" : "chevron.down") {
      withAnimation(.easeInOut(duration: 0.2)) { isPickingScreen.toggle() }
    }
    if isPickingScreen {
      VStack(spacing: 0) {
        option(MenuText.get("island.screen.automatic"), MenuText.get("island.screen.automatic.detail"),
               isSelected: model.chosenScreen == nil, screen: nil)
        ForEach(model.screens, id: \.id) { screen in
          option(screen.name, screen.isBuiltin ? MenuText.get("island.screen.builtin") : screen.isMain ? MenuText.get("island.screen.main") : nil,
                 isSelected: model.chosenScreen?.id == screen.id, screen: screen)
        }
        if let missing {
          Text(MenuText.get("island.screen.missing", missing))
            .font(.system(size: 11)).foregroundStyle(.white.opacity(0.5))
            .frame(maxWidth: .infinity, minHeight: 24, alignment: .leading).padding(.leading, 34)
        }
      }
      .padding(.leading, 28)
      .transition(.opacity)
    }
  }

  private func option(_ name: String, _ detail: String?, isSelected: Bool, screen: IslandScreen?) -> some View {
    IslandMenuRow(icon: isSelected ? "checkmark" : nil, title: name, value: detail) {
      model.send(.chooseScreen(screen))
      withAnimation(.easeInOut(duration: 0.2)) { isPickingScreen = false }
    }
    .accessibilityAddTraits(isSelected ? .isSelected : [])
  }
}

private struct IslandMenuRow: View {
  let icon: String?
  let title: String
  var value: String?
  var valueIcon: String?
  /// 有值 = 这一行是开关
  var isOn: Bool?
  var isDestructive = false
  let action: () -> Void
  @State private var isHovered = false

  var body: some View {
    Button(action: action) {
      HStack(spacing: 10) {
        Group { if let icon { Image(systemName: icon) } else { Color.clear } }
          .font(.system(size: 12))
          .frame(width: 16)
        Text(title).font(.system(size: 12.5, weight: .medium)).lineLimit(1)
        Spacer(minLength: 12)
        HStack(spacing: 5) {
          if let isOn {
            Circle().fill(isOn ? Color(nsColor: StatusIcon.color(for: .done, dark: true)) : .white.opacity(0.3)).frame(width: 6, height: 6)
          }
          if let text = value ?? isOn.map({ MenuText.get($0 ? "island.on" : "island.off") }) { Text(text).lineLimit(1) }
          if let valueIcon { Image(systemName: valueIcon).font(.system(size: 9, weight: .medium)) }
        }
        .font(.system(size: 11))
        .foregroundStyle(.white.opacity(0.5))
      }
      .foregroundStyle(isDestructive ? Color(nsColor: NSColor(hex: 0xF87171)) : .white.opacity(isHovered ? 1 : 0.8))
      .padding(.leading, 8)
      .padding(.trailing, 10)
      .frame(height: 28)
      .background(RoundedRectangle(cornerRadius: 8).fill(.white.opacity(isHovered ? 0.08 : 0)))
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .onHover { isHovered = $0 }
    .accessibilityLabel(title)
    .accessibilityValue(value ?? isOn.map { MenuText.get($0 ? "island.on" : "island.off") } ?? "")
  }
}
