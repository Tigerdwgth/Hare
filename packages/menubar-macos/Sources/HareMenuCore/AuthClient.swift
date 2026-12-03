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

public enum AuthError: Error, Equatable, LocalizedError {
  case unauthorized
  case response(Int)
  case invalidResponse

  public var errorDescription: String? {
    switch self {
    case .unauthorized: return MenuText.get("error.credentials")
    case .response(let status): return MenuText.get("error.response", status)
    case .invalidResponse: return MenuText.get("error.invalidResponse")
    }
  }
}

/// URLSession errors sometimes include the WebSocket URL, which contains the login token.
/// Present the cause without copying that URL into the UI or logs.
public func connectionProblem(_ error: Error) -> String {
  guard let error = error as? URLError else { return MenuText.get("error.disconnected") }
  switch error.code {
  case .notConnectedToInternet, .dataNotAllowed: return MenuText.get("error.offline")
  case .timedOut: return MenuText.get("error.timeout")
  case .cannotFindHost, .dnsLookupFailed, .cannotConnectToHost: return MenuText.get("error.unreachable")
  case .secureConnectionFailed, .serverCertificateHasBadDate, .serverCertificateUntrusted,
       .serverCertificateHasUnknownRoot, .serverCertificateNotYetValid: return MenuText.get("error.certificate")
  default: return MenuText.get("error.disconnected")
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
    let (data, response) = try await session.data(for: req)
    guard let http = response as? HTTPURLResponse else { throw AuthError.invalidResponse }
    if http.statusCode == 401 { throw AuthError.unauthorized }
    guard http.statusCode == 200 else { throw AuthError.response(http.statusCode) }
    guard let value = try? JSONDecoder().decode(AuthSession.self, from: data) else { throw AuthError.invalidResponse }
    return value
  }
}
