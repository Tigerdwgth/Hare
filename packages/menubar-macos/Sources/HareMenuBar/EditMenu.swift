import AppKit
import HareMenuCore

/// ⌘V / ⌘C / ⌘A 这些键由主菜单里的「编辑」菜单项分发给正在输入的框；应用没有主菜单时，登录框里全都不起作用。
/// LSUIElement 应用不显示主菜单，只为了这些快捷键。
@MainActor
enum EditMenu {
  static func mainMenu() -> NSMenu {
    let edit = NSMenu(title: MenuText.get("edit.title"))
    for (key, action, shortcut) in [
      ("edit.undo", Selector(("undo:")), "z"),
      ("edit.cut", #selector(NSText.cut(_:)), "x"),
      ("edit.copy", #selector(NSText.copy(_:)), "c"),
      ("edit.paste", #selector(NSText.paste(_:)), "v"),
      ("edit.selectAll", #selector(NSText.selectAll(_:)), "a"),
    ] {
      // target 留空：发给第一响应者，也就是正在输入的框
      edit.addItem(withTitle: MenuText.get(key), action: action, keyEquivalent: shortcut)
    }
    let main = NSMenu()
    main.addItem(NSMenuItem())   // 第一项固定是应用菜单
    let item = NSMenuItem()
    item.submenu = edit
    main.addItem(item)
    return main
  }
}
