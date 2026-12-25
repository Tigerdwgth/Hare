import AppKit

/// 菜单栏上那颗灯的显示与隐藏。隐藏时系统会把记下的位置（NSStatusItem Preferred Position）一起删掉，
/// 再显示就排到最左边、被刘海挡住，所以隐藏前后把位置接上。
@MainActor
enum LampSwitch {
  static let keptKey = "hiddenLampPosition"

  static func set(_ isOn: Bool, for item: NSStatusItem) {
    carryPosition(isOn, of: item.autosaveName, in: .standard)
    item.isVisible = isOn
  }

  static func positionKey(_ name: String) -> String { "NSStatusItem Preferred Position \(name)" }

  static func carryPosition(_ isOn: Bool, of name: String, in defaults: UserDefaults) {
    if isOn {
      if let position = defaults.object(forKey: keptKey) { defaults.set(position, forKey: positionKey(name)) }
      defaults.removeObject(forKey: keptKey)
    } else if defaults.object(forKey: keptKey) == nil, let position = defaults.object(forKey: positionKey(name)) {
      // 已经记着的不改：隐藏期间重装，install.sh 会写一个默认位置
      defaults.set(position, forKey: keptKey)
    }
  }
}
