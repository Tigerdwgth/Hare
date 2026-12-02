import XCTest
@testable import HareMenuCore

/// 与 packages/server/frontend/src/pixel-office/sessionPhase.ts 的规则逐条对照
final class SessionPhaseTests: XCTestCase {
  func testFromRunningMatchesDashboard() {
    XCTAssertEqual(PhaseRules.fromRunning(nil, wasRunning: nil, running: true), .working)
    XCTAssertEqual(PhaseRules.fromRunning(nil, wasRunning: nil, running: false), .idle)
    // 列表自己从在跑变成不在跑才算干完了
    XCTAssertEqual(PhaseRules.fromRunning(.working, wasRunning: true, running: false), .done)
    // hook 点亮之后列表还是旧的 false：不是干完了
    XCTAssertEqual(PhaseRules.fromRunning(.working, wasRunning: false, running: false), .working)
    // 卡在权限上 daemon 把灯熄了：阶段不动
    XCTAssertEqual(PhaseRules.fromRunning(.permission, wasRunning: true, running: false), .permission)
    XCTAssertEqual(PhaseRules.fromRunning(.done, wasRunning: false, running: false), .done)
  }

  func testFromHookMatchesDashboard() {
    func hook(_ e: String, _ t: String? = nil) -> PhaseHook { PhaseHook(hookEvent: e, notificationType: t) }
    XCTAssertEqual(PhaseRules.fromHook(.idle, hook("UserPromptSubmit")), .working)
    XCTAssertEqual(PhaseRules.fromHook(.working, hook("PermissionRequest")), .permission)
    XCTAssertEqual(PhaseRules.fromHook(.working, hook("Notification", "permission_prompt")), .permission)
    XCTAssertEqual(PhaseRules.fromHook(.working, hook("Notification", "elicitation_dialog")), .permission)
    XCTAssertEqual(PhaseRules.fromHook(.working, hook("Notification", "ask_user")), .permission)
    XCTAssertEqual(PhaseRules.fromHook(.working, hook("PreToolUse", "ask_user")), .permission)
    // idle_prompt 不是权限确认
    XCTAssertEqual(PhaseRules.fromHook(.done, hook("Notification", "idle_prompt")), .done)
    // 没带子类型（旧 daemon）：只有正在干活时收到才是权限确认
    XCTAssertEqual(PhaseRules.fromHook(.working, hook("Notification")), .permission)
    XCTAssertEqual(PhaseRules.fromHook(.idle, hook("Notification")), .idle)
    XCTAssertEqual(PhaseRules.fromHook(.working, hook("Stop")), .done)
    XCTAssertEqual(PhaseRules.fromHook(.permission, hook("StopFailure")), .done)
    XCTAssertEqual(PhaseRules.fromHook(.idle, hook("Stop")), .idle)
    XCTAssertEqual(PhaseRules.fromHook(.working, hook("Interrupt")), .idle)
    XCTAssertNil(PhaseRules.fromHook(nil, hook("SessionEnd")))
    XCTAssertEqual(PhaseRules.fromHook(.working, hook("PreToolUse")), .working)
  }

  func testAfterFocusOnlyClearsDone() {
    XCTAssertEqual(PhaseRules.afterFocus(.done), .idle)
    XCTAssertEqual(PhaseRules.afterFocus(.permission), .permission)
    XCTAssertEqual(PhaseRules.afterFocus(.working), .working)
    XCTAssertNil(PhaseRules.afterFocus(nil))
  }

  func testRankOrderMatchesRosterRank() {
    let sorted = SessionPhase.allCases.sorted { $0.rank < $1.rank }
    XCTAssertEqual(sorted, [.permission, .done, .working, .idle])
  }

  func testDaemonPhaseSupplement() {
    // 启动时 / 断线期间卡在权限上
    XCTAssertEqual(PhaseRules.applyDaemonPhase(.idle, daemonPhase: "waiting", running: false), .permission)
    // 断线期间错过了 Stop：daemon 已经不是 waiting
    XCTAssertEqual(PhaseRules.applyDaemonPhase(.permission, daemonPhase: "idle", running: false), .done)
    XCTAssertEqual(PhaseRules.applyDaemonPhase(.permission, daemonPhase: "waiting", running: false), .permission)
    // 在跑时一律以 isRunning 为准
    XCTAssertEqual(PhaseRules.applyDaemonPhase(.working, daemonPhase: "waiting", running: true), .working)
    // 旧 daemon 不带 phase：与 Dashboard 完全一致
    XCTAssertEqual(PhaseRules.applyDaemonPhase(.permission, daemonPhase: nil, running: false), .permission)
    XCTAssertEqual(PhaseRules.applyDaemonPhase(.idle, daemonPhase: "idle", running: false), .idle)
  }
}
