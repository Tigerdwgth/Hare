/// 登录态：relay 签的 JWT（packages/server/auth.js，30 天有效，滑动续期）与它对应的用户名。
public struct AuthSession: Codable, Equatable, Sendable {
  public var token: String
  public var username: String

  public init(token: String, username: String) {
    self.token = token
    self.username = username
  }
}

/// 打印、断言和崩溃信息里都不能出现票。
extension AuthSession: CustomStringConvertible, CustomDebugStringConvertible {
  public var description: String { "a ticket of \(username)" }
  public var debugDescription: String { description }
}
