import Foundation
import Testing
@testable import HareMenuBar

/// 只看记下的位置怎么接上，不建菜单栏图标
@MainActor
@Test func theLampReturnsToWhereItWasEvenAfterAnUpgradeWhileHidden() throws {
  let suite = "com.hare.menubar.lamp-\(UUID().uuidString)"
  let defaults = try #require(UserDefaults(suiteName: suite))
  defer { defaults.removePersistentDomain(forName: suite) }
  let position = LampSwitch.positionKey("Light")
  defaults.set(412.0, forKey: position)

  LampSwitch.carryPosition(false, of: "Light", in: defaults)
  defaults.removeObject(forKey: position)   // 隐藏图标时系统删掉
  defaults.set(180.0, forKey: position)     // 隐藏期间重装，install.sh 写默认位置
  LampSwitch.carryPosition(false, of: "Light", in: defaults)   // 再启动，灯还是关着
  LampSwitch.carryPosition(true, of: "Light", in: defaults)
  #expect(defaults.double(forKey: position) == 412)

  // 显示以后挪了地方再隐藏，记新的
  defaults.set(300.0, forKey: position)
  LampSwitch.carryPosition(false, of: "Light", in: defaults)
  defaults.removeObject(forKey: position)
  LampSwitch.carryPosition(true, of: "Light", in: defaults)
  #expect(defaults.double(forKey: position) == 300)
}
