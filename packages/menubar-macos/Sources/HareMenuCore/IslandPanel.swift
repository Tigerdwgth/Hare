import CoreGraphics
import Foundation

/// 岛的展开与收起规则。只管规则：鼠标在哪里、在不在岛的范围里由调用方算好传进来，时间也由调用方给。
///  · 鼠标停满 1 秒或点一下就展开；
///  · 点岛外面、点刘海、按 Esc 收起；
///  · 鼠标停留展开的，鼠标离开就收起；因为有会话在等你而自动展开的，几秒后自动收起，鼠标移上来就不收；
///    在里面点过一下就当成你自己打开的，不再自动收。
public struct IslandPanel: Equatable, Sendable {
  public enum Cause: Equatable, Sendable { case click, hover, waiting }
  public enum Page: Equatable, Sendable { case list, menu }

  public static let hoverDelay: TimeInterval = 1
  /// 鼠标停留展开的，离开这么久收起：不小心滑出去一点还来得及回来
  public static let leaveDelay: TimeInterval = 0.8
  public static let autoCloseDelay: TimeInterval = 6
  /// 手搭在触控板上会带动一两个点，移开这么远才算动过
  static let restingDistance: CGFloat = 4

  /// 为什么展开；nil = 收着
  public private(set) var cause: Cause?
  public private(set) var page = Page.list
  /// 鼠标在岛的范围里
  public private(set) var isPointerInside = false
  /// 自动展开的那一刻鼠标停在哪里；动过了就是 nil。
  /// 岛是自己盖到鼠标底下来的，鼠标没动之前你还在用下面的窗口：点击要落在下面，岛也照常自动收起
  private var restingPointer: CGPoint?
  private var hoverDue: Date?
  private var closeDue: Date?

  public var isOpen: Bool { cause != nil }
  /// 鼠标算不算在用岛：只有这时岛才接点击
  public var isPointerOnIsland: Bool { isPointerInside && restingPointer == nil }
  /// 下一次要调用 fire 的时刻；nil = 不用定时
  var deadline: Date? { hoverDue ?? closeDue }

  mutating func pointer(at point: CGPoint, inside: Bool, now: Date) {
    let wasOnIsland = isPointerOnIsland
    isPointerInside = inside
    if let start = restingPointer, hypot(point.x - start.x, point.y - start.y) > Self.restingDistance { restingPointer = nil }
    let isOnIsland = isPointerOnIsland
    guard isOnIsland != wasOnIsland else { return }
    switch cause {
    case nil: hoverDue = isOnIsland ? now + Self.hoverDelay : nil
    case .hover: closeDue = isOnIsland ? nil : now + Self.leaveDelay
    case .waiting: closeDue = isOnIsland ? nil : now + Self.autoCloseDelay
    case .click: break
    }
  }

  mutating func press(inside: Bool, onNotch: Bool, now: Date) {
    let isOnIsland = inside && restingPointer == nil
    if !isOpen {
      if isOnIsland { open(.click, pointer: nil, now: now) }
    } else if !isOnIsland || onNotch {
      close()
    } else {
      cause = .click
      closeDue = nil
    }
  }

  /// - Parameter pointer: 自动展开（.waiting）时鼠标在哪里
  mutating func open(_ newCause: Cause, pointer: CGPoint?, now: Date) {
    if !isOpen {
      cause = newCause
      page = .list
      hoverDue = nil
      restingPointer = pointer
    }
    // 开着的时候又来一个等你的，从头计时
    if cause == .waiting { closeDue = isPointerOnIsland ? nil : now + Self.autoCloseDelay }
  }

  /// 收起后鼠标还停在原处不会马上又展开，要移开再回来
  mutating func close() {
    cause = nil
    page = .list
    hoverDue = nil
    closeDue = nil
    restingPointer = nil
  }

  mutating func show(_ newPage: Page) { page = newPage }

  mutating func fire(now: Date) {
    if let due = hoverDue, due <= now { open(.hover, pointer: nil, now: now) }
    if let due = closeDue, due <= now { close() }
  }
}
