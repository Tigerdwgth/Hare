import Foundation

/// 岛的展开与收起规则。只管规则：鼠标在不在岛上由调用方算好传进来，时间也由调用方给。
///  · 鼠标停满 1 秒或点一下就展开；
///  · 点岛外面、点刘海、按 Esc 收起；
///  · 因为有会话在等你而自动展开的，几秒后自动收起，鼠标停在上面时不收；在里面点过一下就当成你自己打开的。
public struct IslandPanel: Equatable, Sendable {
  public enum Cause: Equatable, Sendable { case click, hover, waiting }
  public enum Page: Equatable, Sendable { case list, menu }

  public static let hoverDelay: TimeInterval = 1
  public static let autoCloseDelay: TimeInterval = 6

  /// 为什么展开；nil = 收着
  public private(set) var cause: Cause?
  public private(set) var page = Page.list
  public private(set) var isPointerInside = false
  private var hoverDue: Date?
  private var closeDue: Date?

  public var isOpen: Bool { cause != nil }
  /// 下一次要调用 fire 的时刻；nil = 不用定时
  var deadline: Date? { hoverDue ?? closeDue }

  mutating func pointer(inside: Bool, now: Date) {
    guard inside != isPointerInside else { return }
    isPointerInside = inside
    switch cause {
    case nil: hoverDue = inside ? now + Self.hoverDelay : nil
    case .waiting: closeDue = inside ? nil : now + Self.autoCloseDelay
    case .click, .hover: break
    }
  }

  mutating func press(inside: Bool, onNotch: Bool, now: Date) {
    if !isOpen {
      if inside { open(.click, now: now) }
    } else if !inside || onNotch {
      close()
    } else if cause == .waiting {
      cause = .click
      closeDue = nil
    }
  }

  mutating func open(_ newCause: Cause, now: Date) {
    if !isOpen {
      cause = newCause
      page = .list
      hoverDue = nil
    }
    // 开着的时候又来一个等你的，从头计时
    if cause == .waiting { closeDue = isPointerInside ? nil : now + Self.autoCloseDelay }
  }

  /// 收起后鼠标还停在原处不会马上又展开，要移开再回来
  mutating func close() {
    cause = nil
    page = .list
    hoverDue = nil
    closeDue = nil
  }

  mutating func show(_ newPage: Page) { page = newPage }

  mutating func fire(now: Date) {
    if let due = hoverDue, due <= now { open(.hover, now: now) }
    if let due = closeDue, due <= now { close() }
  }
}
