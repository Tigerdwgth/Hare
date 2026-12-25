import Foundation

public enum MenuText {
  /// 词表所在的包。应用里就是应用本身；测试进程的主包是测试程序，由测试换成 Resources 里的那份。
  @TaskLocal public static var bundle: Bundle = .main

  public static func get(_ key: String, _ arguments: CVarArg...) -> String {
    let format = bundle.localizedString(forKey: key, value: nil, table: "Menu")
    return String(format: format, arguments: arguments)
  }

  public static func status(_ phase: SessionPhase) -> String {
    bundle.localizedString(forKey: phase.rawValue, value: nil, table: "SessionStatus")
  }
}
