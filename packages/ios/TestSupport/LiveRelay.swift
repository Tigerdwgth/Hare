import Foundation
import Network
import XCTest

/// The relay that packages/mobile-e2e/serve.mts started: its state file, passed in as TEST_RUNNER_HARE_E2E.
struct LiveRelay: Decodable {
  let origin: String
  let otherOrigin: String
  let untrustedOrigin: String
  let redirectOrigin: String
  let silentOrigin: String
  let entryOrigin: String
  let controlUrl: String
  let username: String
  let password: String
  let machineId: String
  let sessionId: String
  let previewUrl: String

  static func fromEnvironment() throws -> LiveRelay {
    let text = try XCTUnwrap(ProcessInfo.processInfo.environment["HARE_E2E"], "start packages/mobile-e2e/serve.mts and pass its state file")
    return try JSONDecoder().decode(LiveRelay.self, from: Data(text.utf8))
  }

  /// `/relay/restart`, `/entry/close` or `/entry/open`; returns when it is done.
  func control(_ command: String) async throws {
    let answer = try await Self.request("POST", XCTUnwrap(URL(string: controlUrl + command)))
    XCTAssertTrue(answer.hasPrefix("HTTP/1.1 204"), "\(command): \(answer)")
  }

  struct Upload: Decodable, Equatable {
    let name: String
    let size: Int
    let sha256: String
  }

  /// The files that have reached the dev machine under a name that ends in `name`.
  func uploads(named name: String) async throws -> [Upload] {
    let answer = try await Self.request("POST", XCTUnwrap(URL(string: controlUrl + "/uploads")))
    let body = try XCTUnwrap(answer.range(of: "\r\n\r\n"), answer)
    return try JSONDecoder().decode([Upload].self, from: Data(answer[body.upperBound...].utf8)).filter { $0.name.hasSuffix(name) }
  }

  /// A file next to the page behind `previewUrl`, in the folder where the session runs.
  func projectFile(_ name: String) async throws -> String {
    try await Self.request("GET", XCTUnwrap(URL(string: previewUrl)).deletingLastPathComponent().appending(path: name))
  }

  /// One HTTP exchange, head and body; in version 1.0 the body comes in one piece. Over a plain connection: App Transport Security blocks URLSession on http.
  private static func request(_ method: String, _ url: URL) async throws -> String {
    let host = try XCTUnwrap(url.host())
    let port = try XCTUnwrap(url.port.flatMap { NWEndpoint.Port(rawValue: UInt16($0)) })
    let connection = NWConnection(host: NWEndpoint.Host(host), port: port, using: .tcp)
    defer { connection.cancel() }
    connection.start(queue: .global())
    let request = "\(method) \(url.path(percentEncoded: true)) HTTP/1.0\r\nHost: \(host):\(port)\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    try await withCheckedThrowingContinuation { (sent: CheckedContinuation<Void, any Error>) in
      connection.send(content: Data(request.utf8), completion: .contentProcessed { error in
        if let error { sent.resume(throwing: error) } else { sent.resume() }
      })
    }
    var answer = Data()
    while true {
      let (part, isLast) = try await withCheckedThrowingContinuation { (received: CheckedContinuation<(Data, Bool), any Error>) in
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, isLast, error in
          if let error { received.resume(throwing: error) } else { received.resume(returning: (data ?? Data(), isLast)) }
        }
      }
      answer += part
      if isLast { return String(decoding: answer, as: UTF8.self) }
    }
  }
}
