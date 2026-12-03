import Foundation

public enum MenuText {
  public static func get(_ key: String, _ arguments: CVarArg...) -> String {
    let format = Bundle.main.localizedString(forKey: key, value: nil, table: "Menu")
    return String(format: format, arguments: arguments)
  }

  public static func status(_ phase: SessionPhase) -> String {
    Bundle.main.localizedString(forKey: phase.rawValue, value: nil, table: "SessionStatus")
  }
}
