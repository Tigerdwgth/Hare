import Foundation
import HareTicketStore

/// 与 relay 的浏览器协议连接（`ws://host/ws?token=<JWT>&ownOnly=1`），用 URLSessionWebSocketTask，不引第三方依赖。
///
///  · 断线按指数退避重连（1s 起、翻倍、30s 封顶；与前端 relay-reconnect.ts 同一组常数），收到 whoami 即复位；
///  · 握手后还没收到 whoami 就断了 = 可能是票失效（relay 以 4001 关闭，URLSession 报不出自定义关闭码），
///    此时先续期一次：服务端明确回 401 才判定登录失效，其余照常退避重连（前端 onAuthFailed 同一流程）；
///  · 续期时机照 frontend/src/session-refresh.js：启动一次、每 6 小时一次、唤醒后距上次成功超过 1 小时再一次；
///  · 每 30 秒 ping 一次；到下一次该 ping 时既没有 pong、也没收到任何消息，就当连接已死，断开重连
///    （relay 卡死或对端机器消失时，TCP 很久不报错，灯会一直停在旧状态）；
///  · `reconnectNow()` 给睡眠唤醒 / 网络切换用：立刻重连并复位退避。
@MainActor
public final class RelayConnection {
  public enum State: Equatable, Sendable {
    case connecting
    case connected
    /// 断开了，seconds 秒后重连
    case retrying(seconds: Double)
    /// 票失效，需要重新登录
    case unauthorized
    case stopped
  }

  public static let initialReconnectDelay: Double = 1
  public static let maxReconnectDelay: Double = 30
  public static let refreshInterval: Double = 6 * 3600
  public static let wakeRefreshMinGap: Double = 3600
  public nonisolated static let defaultPingInterval: Double = 30
  /// 大型会话快照可能超出 URLSession 默认的 1 MB 消息上限。
  static let maximumMessageSize = 64 * 1024 * 1024

  public private(set) var state: State = .stopped {
    didSet { if state != oldValue { onState?(state) } }
  }
  public private(set) var disconnectReason: String?
  public private(set) var auth: AuthSession
  public var onState: ((State) -> Void)?
  public var onMessage: ((RelayMessage) -> Void)?
  /// 续期换到了新票：调用方负责存钥匙串
  public var onAuthRefreshed: ((AuthSession) -> Void)?

  private let config: MenuBarConfig
  private let authClient: AuthClient
  private let urlSession: URLSession
  private let pingInterval: Double
  private var task: URLSessionWebSocketTask?
  /// 每次建连 +1：旧连接迟到的回调一律作废
  private var generation = 0
  private var delay = RelayConnection.initialReconnectDelay
  private var retryTask: Task<Void, Never>?
  private var pingTimer: Timer?
  private var awaitingPong = false
  private var refreshTimer: Timer?
  private var lastRefreshOkAt: Date?
  private var refreshing = false

  public init(config: MenuBarConfig, auth: AuthSession, pingInterval: Double = RelayConnection.defaultPingInterval) {
    self.config = config
    self.auth = auth
    self.pingInterval = pingInterval
    let cfg = URLSessionConfiguration.default
    cfg.timeoutIntervalForRequest = 20
    cfg.waitsForConnectivity = false
    self.urlSession = URLSession(configuration: cfg)
    self.authClient = AuthClient(config: config, session: urlSession)
  }

  public func start() {
    guard state == .stopped || state == .unauthorized else { return }
    delay = Self.initialReconnectDelay
    connect()
    refresh()
    refreshTimer?.invalidate()
    refreshTimer = Timer.scheduledTimer(withTimeInterval: Self.refreshInterval, repeats: true) { [weak self] _ in
      MainActor.assumeIsolated { self?.refresh() }
    }
  }

  public func stop() {
    generation += 1
    retryTask?.cancel()
    retryTask = nil
    pingTimer?.invalidate()
    pingTimer = nil
    refreshTimer?.invalidate()
    refreshTimer = nil
    task?.cancel(with: .goingAway, reason: nil)
    task = nil
    state = .stopped
  }

  /// 睡眠唤醒 / 网络切换：旧连接多半已经是死的（TCP 不会马上报错），立刻换一条新的
  public func reconnectNow() {
    guard state != .stopped && state != .unauthorized else { return }
    delay = Self.initialReconnectDelay
    connect()
    if let last = lastRefreshOkAt, Date().timeIntervalSince(last) < Self.wakeRefreshMinGap { return }
    refresh()
  }

  /// Opening a menu row acknowledges only the event that row displayed.
  public func markRead(_ receipt: CompletionReceipt) async throws {
    guard let task, state == .connected else { throw URLError(.notConnectedToInternet) }
    let data = try JSONEncoder().encode(receipt)
    try await task.send(.string(String(decoding: data, as: UTF8.self)))
  }

  // MARK: - 连接

  private func connect() {
    generation += 1
    let gen = generation
    retryTask?.cancel()
    retryTask = nil
    pingTimer?.invalidate()
    task?.cancel(with: .goingAway, reason: nil)
    state = .connecting
    let url: URL
    do {
      url = try config.relayWebSocketURL(token: auth.token)
    } catch {
      scheduleRetry(reason: error.localizedDescription)
      return
    }
    let t = urlSession.webSocketTask(with: url)
    t.maximumMessageSize = Self.maximumMessageSize
    task = t
    t.resume()
    awaitingPong = false
    Task { [weak self] in await self?.receiveLoop(t, gen) }
    pingTimer = Timer.scheduledTimer(withTimeInterval: pingInterval, repeats: true) { [weak self] _ in
      MainActor.assumeIsolated { self?.ping(t, gen) }
    }
  }

  private func receiveLoop(_ t: URLSessionWebSocketTask, _ gen: Int) async {
    var sawWhoami = false
    while true {
      let frame: URLSessionWebSocketTask.Message
      do {
        frame = try await t.receive()
      } catch {
        guard gen == generation else { return }
        dropped(sawWhoami: sawWhoami, reason: connectionProblem(error))
        return
      }
      guard gen == generation else { return }
      awaitingPong = false   // 慢链路上 pong 会排在别的消息后面：有数据来就说明连接是活的
      let decoded: RelayMessage?
      switch frame {
      case .string(let text): decoded = RelayMessage.decode(text)
      case .data(let data): decoded = RelayMessage.decode(data)
      @unknown default: decoded = nil
      }
      guard let message = decoded else { continue }
      if case .whoami = message {
        sawWhoami = true
        delay = Self.initialReconnectDelay
        disconnectReason = nil
        state = .connected
      }
      onMessage?(message)
    }
  }

  private func ping(_ t: URLSessionWebSocketTask, _ gen: Int) {
    if awaitingPong {
      dropped(sawWhoami: true, reason: connectionProblem(URLError(.timedOut)))
      return
    }
    awaitingPong = true
    t.sendPing { [weak self] error in
      Task { @MainActor [weak self] in
        guard let self, gen == self.generation else { return }
        if let error {
          self.dropped(sawWhoami: true, reason: connectionProblem(error))
        } else {
          self.awaitingPong = false
        }
      }
    }
  }

  private func dropped(sawWhoami: Bool, reason: String) {
    generation += 1   // 这条连接的其余回调（ping 失败、receive 报错）不再处理
    pingTimer?.invalidate()
    pingTimer = nil
    task?.cancel(with: .goingAway, reason: nil)
    task = nil
    if sawWhoami {
      scheduleRetry(reason: reason)
      return
    }
    let gen = generation
    // 握手阶段就断：先确认票还有没有效
    Task { [weak self] in
      guard let self else { return }
      let result = await self.performRefresh()
      guard gen == self.generation else { return }
      switch result {
      case .revoked: self.becomeUnauthorized()
      case .ok, .failed: self.scheduleRetry(reason: reason)
      }
    }
  }

  private func scheduleRetry(reason: String) {
    guard state != .stopped && state != .unauthorized else { return }
    let wait = delay
    delay = min(delay * 2, Self.maxReconnectDelay)
    disconnectReason = reason
    state = .retrying(seconds: wait)
    let gen = generation
    retryTask = Task { [weak self] in
      try? await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000))
      guard !Task.isCancelled, let self, gen == self.generation else { return }
      self.connect()
    }
  }

  private func becomeUnauthorized() {
    generation += 1
    retryTask?.cancel()
    retryTask = nil
    pingTimer?.invalidate()
    pingTimer = nil
    refreshTimer?.invalidate()
    refreshTimer = nil
    task?.cancel(with: .goingAway, reason: nil)
    task = nil
    disconnectReason = nil
    state = .unauthorized
  }

  // MARK: - 续期

  enum RefreshResult { case ok, revoked, failed }

  private func refresh() {
    Task { [weak self] in
      guard let self else { return }
      if await self.performRefresh() == .revoked { self.becomeUnauthorized() }
    }
  }

  private func performRefresh() async -> RefreshResult {
    if refreshing { return .failed }
    refreshing = true
    defer { refreshing = false }
    let sent = auth
    do {
      let fresh = try await authClient.refresh(sent)
      // 请求在路上时票被换掉了（重新登录）：这次的结果基于旧票，作废（session-refresh.js 同一规则）
      guard state != .stopped, state != .unauthorized, auth == sent else { return .ok }
      auth = fresh
      lastRefreshOkAt = Date()
      onAuthRefreshed?(fresh)
      return .ok
    } catch AuthError.unauthorized {
      return state != .stopped && auth == sent ? .revoked : .ok
    } catch {
      return .failed
    }
  }
}
