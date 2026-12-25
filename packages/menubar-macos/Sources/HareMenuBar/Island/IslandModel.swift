import SwiftUI
import HareMenuCore

/// 岛要应用去做的事。岛只管显示和展开收起，不碰连接、浏览器和钥匙串。
@MainActor
struct IslandActions {
  var openSession: (TrackedSession) -> Void
  var markRead: (TrackedSession) -> Void
  var openDashboard: () -> Void
  var addMachine: () -> Void
  var logIn: () -> Void
  var reconnect: () -> Void
  var editRules: () -> Void
  var reloadRules: () -> Void
  var quit: () -> Void
  var showLamp: (Bool) -> Void
  /// 最前面的窗口就是 Hare 页面：人正看着，不必再展开
  var isHarePageInFront: () async -> Bool
}

/// 界面上能做的事，交给 IslandController 处理。
enum IslandCommand {
  case open
  case show(IslandPanel.Page)
  case openSession(TrackedSession)
  case markRead(TrackedSession)
  case openDashboard, addMachine, logIn, reconnect, editRules, reloadRules, quit
  case chooseScreen(IslandScreen?)
  case setOpensWhenWaiting(Bool)
  case setShowsLamp(Bool)
}

/// 界面显示的内容
@MainActor
final class IslandModel: ObservableObject {
  @Published var state: IslandState
  @Published var geometry: IslandGeometry
  @Published var shape: IslandShape
  @Published var activity = IslandActivity()
  @Published var isBouncing = false
  @Published var isAdmin = false
  @Published var server = ""
  @Published var screens: [IslandScreen] = []
  @Published var chosenScreen: (id: String, name: String)?
  @Published var opensWhenWaiting: Bool
  @Published var showsLamp: Bool
  var send: (IslandCommand) -> Void = { _ in }

  init(state: IslandState, geometry: IslandGeometry, settings: IslandSettings) {
    self.state = state
    self.geometry = geometry
    shape = geometry.tuckedAway()
    chosenScreen = settings.screen
    opensWhenWaiting = settings.opensWhenWaiting
    showsLamp = settings.showsLamp
  }
}
