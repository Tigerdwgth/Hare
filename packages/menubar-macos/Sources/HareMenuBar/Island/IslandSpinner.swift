import SwiftUI
import HareMenuCore

/// 「工作中」的转圈。图只画一次，转动交给系统的动画服务，每秒跳 8 格：
/// 会话常常一工作就是几个小时，不能为它一直唤醒本进程。
struct IslandSpinner: NSViewRepresentable {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  func makeNSView(context: Context) -> SpinnerView { SpinnerView() }
  func updateNSView(_ view: SpinnerView, context: Context) { view.isStill = reduceMotion }
  func sizeThatFits(_ proposal: ProposedViewSize, nsView: SpinnerView, context: Context) -> CGSize? {
    CGSize(width: IslandGeometry.iconSize, height: IslandGeometry.iconSize)
  }
}

final class SpinnerView: NSView {
  private static let spokes = 8
  private let wheel = CALayer()
  var isStill = false { didSet { if isStill != oldValue { restart() } } }

  init() {
    super.init(frame: .zero)
    wantsLayer = true
    layer?.addSublayer(wheel)
    setAccessibilityElement(false)
  }

  required init?(coder: NSCoder) { fatalError("not used") }

  override func layout() {
    super.layout()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    wheel.bounds = CGRect(x: 0, y: 0, width: IslandGeometry.iconSize, height: IslandGeometry.iconSize)
    wheel.position = CGPoint(x: bounds.midX, y: bounds.midY)
    CATransaction.commit()
  }

  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    draw(scale: window?.backingScaleFactor ?? 2)
    restart()
  }

  override func viewDidChangeBackingProperties() {
    super.viewDidChangeBackingProperties()
    draw(scale: window?.backingScaleFactor ?? 2)
  }

  /// 离开窗口时系统会丢掉动画，回来要重新加
  private func restart() {
    wheel.removeAllAnimations()
    guard window != nil, !isStill else { return }
    let turn = CAKeyframeAnimation(keyPath: "transform.rotation.z")
    turn.values = (0..<Self.spokes).map { -Double($0) * 2 * .pi / Double(Self.spokes) }
    turn.keyTimes = (0...Self.spokes).map { NSNumber(value: Double($0) / Double(Self.spokes)) }
    turn.calculationMode = .discrete
    turn.duration = 1
    turn.repeatCount = .infinity
    turn.preferredFrameRateRange = CAFrameRateRange(minimum: 8, maximum: 10, preferred: 8)
    wheel.add(turn, forKey: "turn")
  }

  private func draw(scale: CGFloat) {
    let side = IslandGeometry.iconSize
    let color = StatusIcon.color(for: .working, dark: true)
    let image = NSImage(size: NSSize(width: side, height: side), flipped: false) { _ in
      for index in 0..<Self.spokes {
        let turn = NSAffineTransform()
        turn.translateX(by: side / 2, yBy: side / 2)
        turn.rotate(byDegrees: CGFloat(index) * 360 / CGFloat(Self.spokes))
        let spoke = NSBezierPath()
        spoke.move(to: NSPoint(x: 0, y: 2.9))
        spoke.line(to: NSPoint(x: 0, y: 5.4))
        spoke.lineWidth = 1.7
        spoke.lineCapStyle = .round
        spoke.transform(using: turn as AffineTransform)
        color.withAlphaComponent(1 - 0.8 * CGFloat(index) / CGFloat(Self.spokes - 1)).setStroke()
        spoke.stroke()
      }
      return true
    }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    wheel.contentsScale = scale
    wheel.contents = image.layerContents(forContentsScale: scale)
    CATransaction.commit()
  }
}
