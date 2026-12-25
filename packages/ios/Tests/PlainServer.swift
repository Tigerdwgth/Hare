import Foundation
import Network

/// A web server on 127.0.0.1, an address outside every tailnet, that gives every request the same answer.
final class PlainServer: Sendable {
  private let listener: NWListener

  init(status: String = "200 OK") async throws {
    let parameters = NWParameters.tcp
    parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
    listener = try NWListener(using: parameters)
    let body = "<!doctype html><title>Plain</title><h1>Plain server</h1>"
    let answer = Data("HTTP/1.1 \(status)\r\nContent-Type: text/html\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)".utf8)
    listener.newConnectionHandler = { connection in
      connection.start(queue: .global())
      connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, _, _ in
        // Anything else is the start of a TLS connection.
        let isHttp = data?.starts(with: Data("GET ".utf8)) == true
        connection.send(content: isHttp ? answer : nil, contentContext: .finalMessage, completion: .contentProcessed { _ in connection.cancel() })
      }
    }
    try await withCheckedThrowingContinuation { (started: CheckedContinuation<Void, any Error>) in
      listener.stateUpdateHandler = { [listener] state in
        switch state {
        case .ready:
          listener.stateUpdateHandler = nil
          started.resume()
        case .failed(let error):
          listener.stateUpdateHandler = nil
          started.resume(throwing: error)
        default: break
        }
      }
      listener.start(queue: .global())
    }
  }

  deinit {
    listener.cancel()
  }

  /// Without a scheme, as people type it.
  var address: String { "127.0.0.1:\(listener.port!.rawValue)" }
}
