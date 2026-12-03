import AppKit
import HareMenuCore

/// 原生登录框：用户名+ 密码。密码只在内存里交给 /api/login，换到票后即丢弃，不落盘、不进日志。
@MainActor
enum LoginDialog {
  struct Credentials {
    var username: String
    var password: String
  }

  /// 弹框并等用户输入；点「稍后」返回 nil。error 非空时在框里显示上一次失败的原因。
  static func ask(server: String, username: String, error: String?) -> Credentials? {
    let alert = NSAlert()
    alert.messageText = MenuText.get("login.title")
    alert.informativeText = MenuText.get("login.explanation", server)
    if let error, !error.isEmpty { alert.informativeText += "\n\n⚠️ \(error)" }
    alert.addButton(withTitle: MenuText.get("login.submit"))
    alert.addButton(withTitle: MenuText.get("login.later"))

    let user = NSTextField(string: username)
    user.placeholderString = MenuText.get("login.username")
    let pass = NSSecureTextField(string: "")
    pass.placeholderString = MenuText.get("login.password")
    for f in [user, pass] as [NSTextField] {
      f.translatesAutoresizingMaskIntoConstraints = false
      f.widthAnchor.constraint(equalToConstant: 240).isActive = true
    }
    let stack = NSStackView(views: [user, pass])
    stack.orientation = .vertical
    stack.spacing = 8
    stack.frame = NSRect(x: 0, y: 0, width: 240, height: 56)
    alert.accessoryView = stack
    alert.window.initialFirstResponder = username.isEmpty ? user : pass

    // LSUIElement 应用默认不在前台，不激活的话登录框会躲在别的窗口后面
    NSApp.activate(ignoringOtherApps: true)
    alert.window.level = .floating
    guard alert.runModal() == .alertFirstButtonReturn else { return nil }
    let name = user.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
    return Credentials(username: name, password: pass.stringValue)
  }
}
