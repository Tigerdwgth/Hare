/// The relay supplies the same phase to every client.
public enum SessionPhase: String, Sendable, Codable, CaseIterable {
  case permission, question, done, working, idle

  public static let ranked: [Self] = [.permission, .question, .done, .working, .idle]
  public var needsAttention: Bool { self == .permission || self == .question || self == .done }
}
