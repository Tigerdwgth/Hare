import Foundation

/// 登录态：relay 签的 JWT（packages/server/auth.js，30 天有效，滑动续期）与它对应的用户名。
public struct AuthSession: Codable, Equatable, Sendable {
  public var token: String
  public var username: String

  public init(token: String, username: String) {
    self.token = token
    self.username = username
  }
}

public enum AuthError: Error, Equatable, CustomStringConvertible {
  /// 401：账号密码错 / 票已过期或被撤销（改密码会让 token_version +1）
  case unauthorized(String)
  /// 网络或服务端故障：不代表票失效，按退避重试即可
  case transport(String)

  public var description: String {
    switch self {
    case .unauthorized(let m): return m
    case .transport(let m): return m
    }
  }
}

/// `POST /api/login` 与 `POST /api/session/refresh`（packages/server/index.js）。
public struct AuthClient: Sendable {
  public var config: MenuBarConfig
  private let session: URLSession

  public init(config: MenuBarConfig, session: URLSession = .shared) {
    self.config = config
    self.session = session
  }

  public func login(username: String, password: String) async throws -> AuthSession {
    let body = try JSONSerialization.data(withJSONObject: ["username": username, "password": password])
    return try await post("/api/login", body: body, bearer: nil)
  }

  /// 凭一张仍有效的票换一张新的 30 天票
  public func refresh(_ current: AuthSession) async throws -> AuthSession {
    try await post("/api/session/refresh", body: Data("{}".utf8), bearer: current.token)
  }

  private func post(_ path: String, body: Data, bearer: String?) async throws -> AuthSession {
    var req = URLRequest(url: try config.apiURL(path))
    req.httpMethod = "POST"
    req.httpBody = body
    req.timeoutInterval = 15
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    if let bearer { req.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization") }
    let data: Data
    let response: URLResponse
    do {
      (data, response) = try await session.data(for: req)
    } catch {
      throw AuthError.transport("连不上 Dashboard：\(error.localizedDescription)")
    }
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    // 只有 401 才算登录失效（与前端 session-refresh.js 同一判据）；断网、5xx 都只是「这次没成」
    if status == 401 {
      throw AuthError.unauthorized(obj?["error"] as? String ?? "登录已失效")
    }
    guard status == 200, let token = obj?["token"] as? String, let username = obj?["username"] as? String else {
      throw AuthError.transport("Dashboard 返回 \(status)：\(obj?["error"] as? String ?? "无法解析")")
    }
    return AuthSession(token: token, username: username)
  }
}
