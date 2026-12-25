import CoreGraphics
import Foundation

/// 一台显示器。坐标与 NSScreen 相同：原点在左下，y 向上。
public struct IslandScreen: Equatable, Sendable {
  /// 显示器的 UUID，重新插拔也不变
  public var id: String
  public var name: String
  public var frame: CGRect
  public var isBuiltin: Bool
  public var isMain: Bool
  /// 刘海的大小；nil = 没有刘海
  public var notch: CGSize?
  public var menuBarHeight: CGFloat

  public init(id: String, name: String, frame: CGRect, isBuiltin: Bool, isMain: Bool, notch: CGSize?, menuBarHeight: CGFloat) {
    self.id = id
    self.name = name
    self.frame = frame
    self.isBuiltin = isBuiltin
    self.isMain = isMain
    self.notch = notch
    self.menuBarHeight = menuBarHeight
  }

  /// 一台显示器都没接：合着盖子启动。接上以后换成真的那台
  public static let disconnected = IslandScreen(id: "", name: "", frame: .zero, isBuiltin: false, isMain: false, notch: nil, menuBarHeight: 0)

  /// 指定的那台；没指定或没接着就用自带屏幕，自带屏幕也没有（合盖）就用主显示器
  public static func choose(from screens: [IslandScreen], wanted id: String?) -> IslandScreen? {
    screens.first { $0.id == id } ?? screens.first(where: \.isBuiltin) ?? screens.first(where: \.isMain)
  }
}

/// 岛在某一刻的样子：黑色部分的大小和圆角。上面两个圆角往外撇，占在宽度之外。
public struct IslandShape: Equatable, Sendable {
  public var size: CGSize
  public var topRadius: CGFloat
  public var bottomRadius: CGFloat
  /// 没有刘海的显示器上收进屏幕上沿
  public var isTuckedAway = false

  public var outerWidth: CGFloat { size.width + 2 * topRadius }
}

/// 岛的尺寸与位置。圆角、展开的宽高照 Claude Island。
public struct IslandGeometry: Equatable, Sendable {
  public static let markSize: CGFloat = 16
  public static let iconSize: CGFloat = 14
  public static let digitWidth: CGFloat = 7
  public static let gap: CGFloat = 4
  /// 两侧的内容离岛的边缘、离刘海各多远
  public static let edgePadding: CGFloat = 10
  public static let notchPadding: CGFloat = 7
  /// 展开后内容离边缘多远
  public static let inset: CGFloat = 12
  public static let rowHeight: CGFloat = 48
  public static let rowSpacing: CGFloat = 2
  public static let listPadding: CGFloat = 4
  public static let maximumOpened = CGSize(width: 480, height: 320)
  static let messageHeight: CGFloat = 118
  /// 展开、弹动和阴影要多占的地方
  public static let margin: CGFloat = 24
  /// 没有刘海、岛又收着时，鼠标顶到屏幕上沿这么近才把它叫出来
  static let revealHeight: CGFloat = 3

  public let screen: IslandScreen

  public init(screen: IslandScreen) {
    self.screen = screen
  }

  public var hasNotch: Bool { screen.notch != nil }
  /// 收着时的高度，也是展开后标题那一行的高度
  public var barHeight: CGFloat { screen.notch?.height ?? max(24, screen.menuBarHeight) }

  // MARK: - 收着

  /// 左侧：标志，加上等你的标记与个数
  static func leftWidth(_ activity: IslandActivity) -> CGFloat {
    markSize + (activity.waiting > 0 ? gap + iconWidth(activity.waiting) : 0)
  }

  /// 右侧：刚做完的对勾、转圈，或没连上的标记
  static func rightWidth(_ activity: IslandActivity) -> CGFloat {
    if activity.trouble != nil { return iconSize }
    if activity.justFinished > 0 { return iconWidth(activity.justFinished) }
    return activity.working > 0 ? iconWidth(activity.working) : 0
  }

  /// 一个图标，超过一个会话时后面跟着个数
  private static func iconWidth(_ count: Int) -> CGFloat {
    iconSize + (count > 1 ? 3 + CGFloat(String(count).count) * digitWidth : 0)
  }

  /// 有刘海：以刘海为中心，两侧一样宽，没有动静就缩回刘海里。没有刘海：一个只包住内容的小条。
  func closed(_ activity: IslandActivity) -> IslandShape {
    let left = Self.leftWidth(activity), right = Self.rightWidth(activity)
    let width: CGFloat
    if let notch = screen.notch {
      let side = activity.isEmpty ? 0 : max(left, right) + Self.edgePadding + Self.notchPadding
      width = notch.width + 2 * side
    } else {
      width = left + right + (right > 0 ? 2 * Self.gap : 0) + 2 * Self.edgePadding
    }
    return IslandShape(size: CGSize(width: width, height: barHeight), topRadius: 6, bottomRadius: hasNotch ? 14 : 10)
  }

  public func tuckedAway() -> IslandShape {
    var shape = closed(IslandActivity())
    shape.isTuckedAway = !hasNotch
    return shape
  }

  // MARK: - 展开

  public var openedWidth: CGFloat { min(screen.frame.width * 0.4, Self.maximumOpened.width) }

  /// rows = 列表的行数；0 = 只有一句说明（没有会话、没连上、没登录）
  func openedList(rows: Int) -> IslandShape {
    let list = CGFloat(rows) * (Self.rowHeight + Self.rowSpacing) - Self.rowSpacing + 2 * Self.listPadding
    return opened(contentHeight: rows > 0 ? list : Self.messageHeight)
  }

  func openedMenu() -> IslandShape {
    opened(contentHeight: .infinity)
  }

  private func opened(contentHeight: CGFloat) -> IslandShape {
    let height = min(barHeight + contentHeight + Self.inset, Self.maximumOpened.height)
    return IslandShape(size: CGSize(width: openedWidth, height: height), topRadius: 19, bottomRadius: 24)
  }

  /// 这个状态下岛该是什么样
  public func shape(of state: IslandState, activity: IslandActivity) -> IslandShape {
    if state.panel.isOpen {
      return state.panel.page == .menu ? openedMenu() : openedList(rows: state.rows.count)
    }
    return activity.isEmpty && !state.panel.isPointerInside ? tuckedAway() : closed(activity)
  }

  // MARK: - 屏幕上的位置

  /// 岛占的范围
  public func frame(of shape: IslandShape) -> CGRect {
    CGRect(x: screen.frame.midX - shape.outerWidth / 2, y: screen.frame.maxY - shape.size.height,
           width: shape.outerWidth, height: shape.size.height)
  }

  /// 窗口的范围：左右对称、贴着上沿，所以换大小时里面的内容不会挪位置
  public func windowFrame(of shape: IslandShape, moving: Bool) -> CGRect {
    let frame = frame(of: shape)
    guard moving else { return frame }
    return CGRect(x: frame.minX - Self.margin, y: frame.minY - Self.margin,
                  width: frame.width + 2 * Self.margin, height: frame.height + Self.margin)
  }

  /// 鼠标算不算在岛上。收进屏幕上沿时，只有顶到上沿中间才算
  public func contains(_ point: CGPoint, shape: IslandShape) -> Bool {
    guard screen != .disconnected else { return false }
    var area = frame(of: shape)
    if shape.isTuckedAway {
      area.origin.y = area.maxY - Self.revealHeight
      area.size.height = Self.revealHeight
    }
    return Self.hits(area, point)
  }

  /// 展开时刘海那一块：点它收起
  public func isOnNotch(_ point: CGPoint) -> Bool {
    guard let notch = screen.notch else { return false }
    return Self.hits(CGRect(x: screen.frame.midX - notch.width / 2, y: screen.frame.maxY - notch.height,
                            width: notch.width, height: notch.height), point)
  }

  /// 鼠标顶在屏幕上沿时 y 正好等于 maxY，也算在里面
  private static func hits(_ area: CGRect, _ point: CGPoint) -> Bool {
    point.x >= area.minX && point.x <= area.maxX && point.y >= area.minY && point.y <= area.maxY
  }
}
