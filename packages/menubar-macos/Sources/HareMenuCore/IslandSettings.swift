import Foundation

/// 岛的菜单页里能改的几项，存在应用的 defaults 里。
public struct IslandSettings {
  private static let screenKey = "islandScreen"
  private static let screenNameKey = "islandScreenName"
  private static let autoOpenKey = "islandOpensWhenWaiting"
  private static let lampKey = "menuBarLamp"

  private let defaults: UserDefaults

  public init(defaults: UserDefaults) {
    self.defaults = defaults
    defaults.register(defaults: [Self.autoOpenKey: true, Self.lampKey: true])
  }

  /// 指定的显示器；nil = 自动。名字一起记着，拔掉时菜单里还能写出是哪台
  public var screen: (id: String, name: String)? {
    get {
      guard let id = defaults.string(forKey: Self.screenKey) else { return nil }
      return (id, defaults.string(forKey: Self.screenNameKey) ?? id)
    }
    nonmutating set {
      defaults.set(newValue?.id, forKey: Self.screenKey)
      defaults.set(newValue?.name, forKey: Self.screenNameKey)
    }
  }

  public var opensWhenWaiting: Bool {
    get { defaults.bool(forKey: Self.autoOpenKey) }
    nonmutating set { defaults.set(newValue, forKey: Self.autoOpenKey) }
  }

  public var showsLamp: Bool {
    get { defaults.bool(forKey: Self.lampKey) }
    nonmutating set { defaults.set(newValue, forKey: Self.lampKey) }
  }
}
