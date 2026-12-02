import AppKit
import HareMenuCore

/// 菜单栏上那颗灯要画成什么样。颜色与 Dashboard 同源（packages/server/frontend/src/theme.js）：
///  · 工作中 = T.working（深色菜单栏 #facc15，浅色 #ca8a04）
///  · 空闲 / 完成 · 等你 = T.success #10b981，「完成」叠一个 ✓（SessionRoster.jsx PHASE_LOOK.mark）
///  · 等你确认 = T.danger #ef4444，叠一个 !
///  · 没有我的会话 = 灰色实心小点；未连上 / 未登录 = 灰色空心圈
enum IconLook: Equatable {
  case light(AggregateLight)
  case disconnected
  case loggedOut

  var tooltip: String {
    switch self {
    case .light(.permission): return "Hare：有会话等你确认"
    case .light(.done): return "Hare：有会话完成了，等你"
    case .light(.working): return "Hare：工作中"
    case .light(.idle): return "Hare：空闲"
    case .light(.empty): return "Hare：没有你的会话"
    case .disconnected: return "Hare：未连接，正在重连"
    case .loggedOut: return "Hare：未登录"
    }
  }
}

enum StatusIcon {
  static let size = NSSize(width: 18, height: 18)

  static func color(for phase: SessionPhase, dark: Bool) -> NSColor {
    switch phase {
    case .working: return dark ? NSColor(hex: 0xFACC15) : NSColor(hex: 0xCA8A04)
    case .idle, .done: return NSColor(hex: 0x10B981)
    case .permission: return NSColor(hex: 0xEF4444)
    }
  }

  static var mutedColor: NSColor { NSColor(hex: 0x9CA3AF) }

  /// dimmed = 闪烁的「暗」帧
  static func image(_ look: IconLook, dark: Bool, dimmed: Bool = false) -> NSImage {
    let img = NSImage(size: size, flipped: false) { rect in
      let alpha: CGFloat = dimmed ? 0.22 : 1
      switch look {
      case .disconnected, .loggedOut:
        let ring = NSBezierPath(ovalIn: rect.insetBy(dx: 4.5, dy: 4.5))
        ring.lineWidth = 1.6
        mutedColor.withAlphaComponent(alpha).setStroke()
        ring.stroke()
        if look == .loggedOut {
          // 空心圈里一道斜杠：与「重连中」区分开
          let slash = NSBezierPath()
          slash.move(to: NSPoint(x: rect.minX + 5.5, y: rect.minY + 5.5))
          slash.line(to: NSPoint(x: rect.maxX - 5.5, y: rect.maxY - 5.5))
          slash.lineWidth = 1.6
          slash.stroke()
        }
      case .light(.empty):
        mutedColor.withAlphaComponent(0.8 * alpha).setFill()
        NSBezierPath(ovalIn: rect.insetBy(dx: 5.5, dy: 5.5)).fill()
      case .light(let agg):
        let phase: SessionPhase = switch agg {
        case .permission: .permission
        case .done: .done
        case .working: .working
        default: .idle
        }
        color(for: phase, dark: dark).withAlphaComponent(alpha).setFill()
        let inset: CGFloat = phase.needsAttention ? 2.5 : 4
        NSBezierPath(ovalIn: rect.insetBy(dx: inset, dy: inset)).fill()
        if phase == .done { drawCheck(in: rect, alpha: alpha) }
        if phase == .permission { drawBang(in: rect, alpha: alpha) }
      }
      return true
    }
    img.isTemplate = false
    return img
  }

  private static func drawCheck(in rect: NSRect, alpha: CGFloat) {
    let p = NSBezierPath()
    p.move(to: NSPoint(x: rect.minX + 5.6, y: rect.midY + 0.2))
    p.line(to: NSPoint(x: rect.minX + 8.0, y: rect.midY - 2.4))
    p.line(to: NSPoint(x: rect.maxX - 5.2, y: rect.midY + 2.8))
    p.lineWidth = 1.9
    p.lineCapStyle = .round
    p.lineJoinStyle = .round
    NSColor.white.withAlphaComponent(alpha).setStroke()
    p.stroke()
  }

  private static func drawBang(in rect: NSRect, alpha: CGFloat) {
    NSColor.white.withAlphaComponent(alpha).setFill()
    let bar = NSBezierPath(roundedRect: NSRect(x: rect.midX - 1, y: rect.midY - 1.2, width: 2, height: 5.6),
                           xRadius: 1, yRadius: 1)
    bar.fill()
    NSBezierPath(ovalIn: NSRect(x: rect.midX - 1.1, y: rect.midY - 4.4, width: 2.2, height: 2.2)).fill()
  }

  /// 菜单项前面的小色点（与 SessionRoster.jsx StatusDot 同色）
  static func dot(for phase: SessionPhase, dark: Bool) -> NSImage {
    let img = NSImage(size: NSSize(width: 12, height: 12), flipped: false) { rect in
      color(for: phase, dark: dark).setFill()
      NSBezierPath(ovalIn: rect.insetBy(dx: 2, dy: 2)).fill()
      return true
    }
    img.isTemplate = false
    return img
  }

  static func folder(for light: AggregateLight, dark: Bool) -> NSImage {
    let symbol = NSImage(systemSymbolName: "folder", accessibilityDescription: nil)!
    guard light != .empty else { return symbol }
    let glyph = symbol.withSymbolConfiguration(.init(paletteColors: [.labelColor]))!
    let lamp = image(.light(light), dark: dark)
    return NSImage(size: NSSize(width: 29, height: 16), flipped: false) { _ in
      glyph.draw(in: NSRect(x: 0, y: 1, width: 15, height: 14))
      lamp.draw(in: NSRect(x: 14, y: 0, width: 15, height: 15))
      return true
    }
  }
}

extension NSColor {
  convenience init(hex: UInt32) {
    self.init(srgbRed: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255,
              blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
  }
}
