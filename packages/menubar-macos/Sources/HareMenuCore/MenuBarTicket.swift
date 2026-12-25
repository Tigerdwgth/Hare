import Foundation
import HareTicketStore

extension TokenStore {
  /// 菜单栏的登录票：service 是 `com.hare.menubar`，account 是 Dashboard 地址。改了哪一项，已登录的人都要重新登录。
  public static func menuBar(account: String) -> TokenStore {
    TokenStore(service: "com.hare.menubar", account: account, label: MenuText.get("keychain.label"), access: .afterFirstUnlock)
  }
}

extension TokenStore.StoreError: LocalizedError {
  public var errorDescription: String? {
    switch self {
    case .keychain(let status): return MenuText.get("error.keychain", Int(status))
    }
  }
}
