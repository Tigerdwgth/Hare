// hare-menubar-probe：菜单栏应用的核心（登录 → relay 连接 → 灯色状态机 → 归属过滤）原样跑在命令行里，
// 每次状态变化往 stdout 打一行 JSON。端到端测试（e2e/relay-e2e.test.js）靠它在 laptop-a 上连真 relay。
// 与应用的差别只有界面：应用把同样的 light / sessions 画成菜单栏图标与下拉菜单，见到 island 这一行时岛会展开或弹一下。
//
// 用法：
//   HARE_PROBE_PASSWORD=… hare-menubar-probe --server http://host:port/ --username alice [--config path.json] [--ping-interval 秒]
// stdin: `menu`, `open machineId::sessionId`, `reconnect`, `quit`.
// 密码只从环境变量读，不进命令行参数（ps 看得到）。

import Foundation
import HareMenuCore
import HareTicketStore

struct ProbeArgs {
  var server: String?
  var username = ""
  var configPath: String?
  var pingInterval = RelayConnection.defaultPingInterval

  init(_ argv: [String]) throws {
    var it = argv.dropFirst().makeIterator()
    while let a = it.next() {
      switch a {
      case "--server": server = it.next()
      case "--username": username = it.next() ?? username
      case "--config": configPath = it.next()
      case "--ping-interval": pingInterval = it.next().flatMap(Double.init) ?? pingInterval
      default: throw ProbeError.usage("未知参数 \(a)")
      }
    }
  }
}

enum ProbeError: Error { case usage(String) }

func emit(_ obj: [String: Any]) {
  let data = try! JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys, .withoutEscapingSlashes])
  FileHandle.standardOutput.write(data + Data("\n".utf8))
}

func stateName(_ s: RelayConnection.State) -> String {
  switch s {
  case .connecting: return "connecting"
  case .connected: return "connected"
  case .retrying: return "retrying"
  case .unauthorized: return "unauthorized"
  case .stopped: return "stopped"
  }
}

@MainActor
final class Probe {
  var tracker: SessionTracker
  let connection: RelayConnection
  var lastSnapshot = ""
  var island = IslandState(link: .connecting)

  init(config: MenuBarConfig, auth: AuthSession, pingInterval: Double) {
    tracker = SessionTracker(config: config)
    connection = RelayConnection(config: config, auth: auth, pingInterval: pingInterval)
    connection.onState = { [weak self] s in
      emit(["event": "state", "state": stateName(s)])
      if s == .unauthorized { exit(3) }
      self?.island.linkChanged(s == .connected ? .connected : .connecting)
    }
    connection.onMessage = { [weak self] m in self?.handle(m) }
  }

  func handle(_ m: RelayMessage) {
    if case .openPages(let origins) = m { emit(["event": "pages", "origins": origins]) }
    let flash = tracker.apply(m)
    report(flash: flash, force: !flash.isEmpty)
    for event in island.received(m, sessions: tracker.sessions, now: Date()) {
      switch event {
      case .waiting(let key): emit(["event": "island", "kind": "waiting", "key": key])
      case .finished(let key): emit(["event": "island", "kind": "finished", "key": key])
      }
    }
  }

  func report(flash: [String], force: Bool) {
    let sessions = tracker.sessions.map { s -> [String: Any] in
      ["key": s.key, "name": s.menuName, "islandName": s.islandName, "phase": s.phase.rawValue]
    }
    let needsYou = tracker.needsYou.map(\.key)
    let snapshot = "\(tracker.light.rawValue)|\(sessions.map { "\($0["key"]!)=\($0["phase"]!)" })|\(needsYou)"
    guard force || snapshot != lastSnapshot else { return }
    lastSnapshot = snapshot
    emit(["event": "light", "light": tracker.light.rawValue, "flash": flash, "sessions": sessions,
          "user": tracker.selfUsername ?? NSNull(), "summary": tracker.summary, "needsYou": needsYou])
  }

  func command(_ line: String) {
    let command = line.trimmingCharacters(in: .whitespacesAndNewlines)
    switch command {
    case let value where value.hasPrefix("open "):
      let key = String(value.dropFirst(5))
      if let receipt = tracker.sessions.first(where: { $0.key == key })?.receipt {
        Task {
          do { try await connection.markRead(receipt) }
          catch { emit(["event": "error", "error": connectionProblem(error)]) }
        }
      }
    case "menu":
      report(flash: [], force: true)
    case "reconnect":
      connection.reconnectNow()
    case "quit":
      connection.stop()
      exit(0)
    default:
      break
    }
  }
}

let args: ProbeArgs
do { args = try ProbeArgs(CommandLine.arguments) } catch ProbeError.usage(let m) {
  FileHandle.standardError.write(Data("\(m)\n".utf8)); exit(2)
}
var config = try args.configPath.map { try JSONDecoder().decode(MenuBarConfig.self, from: Data(contentsOf: URL(fileURLWithPath: $0))) }
  ?? MenuBarConfig.defaults
if let server = args.server { config.serverURL = server }
guard let password = ProcessInfo.processInfo.environment["HARE_PROBE_PASSWORD"] else {
  FileHandle.standardError.write(Data("需要环境变量 HARE_PROBE_PASSWORD\n".utf8)); exit(2)
}

let probeConfig = config
let probeUser = args.username
let probePingInterval = args.pingInterval
Task { @MainActor in
  do {
    let auth = try await AuthClient(config: probeConfig).login(username: probeUser, password: password)
    emit(["event": "login", "username": auth.username])
    let probe = Probe(config: probeConfig, auth: auth, pingInterval: probePingInterval)
    ProbeHolder.shared = probe
    probe.connection.start()
    FileHandle.standardInput.readabilityHandler = { h in
      let data = h.availableData
      if data.isEmpty { h.readabilityHandler = nil; Task { @MainActor in exit(0) }; return }
      let text = String(decoding: data, as: UTF8.self)
      Task { @MainActor in for line in text.split(separator: "\n") { ProbeHolder.shared?.command(String(line)) } }
    }
  } catch {
    emit(["event": "error", "error": "\(error)"])
    exit(1)
  }
}

@MainActor enum ProbeHolder { static var shared: Probe? }

RunLoop.main.run()
