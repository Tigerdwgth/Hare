import AppKit

/// 菜单栏上那颗灯的显示与隐藏。隐藏时系统会把记下的位置（NSStatusItem Preferred Position）一起删掉，
/// 再显示就排到最左边、被刘海挡住，所以隐藏前后把位置接上。
@MainActor
enum LampSwitch {
  static func set(_ isOn: Bool, for item: NSStatusItem, defaults: UserDefaults = .standard) {
    let positionKey = "NSStatusItem Preferred Position \(item.autosaveName ?? "")"
    let keptKey = "hiddenLampPosition"
    if isOn {
      if let position = defaults.object(forKey: keptKey) { defaults.set(position, forKey: positionKey) }
      defaults.removeObject(forKey: keptKey)
    } else if let position = defaults.object(forKey: positionKey) {
      defaults.set(position, forKey: keptKey)
    }
    item.isVisible = isOn
  }
}
