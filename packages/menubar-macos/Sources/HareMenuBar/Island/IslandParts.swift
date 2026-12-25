import SwiftUI
import HareMenuCore

/// 等你确认（!）或等你回答（?）
struct WaitingIcon: View {
  var isQuestion = false

  var body: some View {
    Image(systemName: isQuestion ? "questionmark.circle.fill" : "exclamationmark.circle.fill")
      .symbolRenderingMode(.palette)
      .foregroundStyle(.white, Color(nsColor: StatusIcon.color(for: .permission, dark: true)))
      .font(.system(size: 13, weight: .semibold))
      .frame(width: IslandGeometry.iconSize, height: IslandGeometry.iconSize)
  }
}

/// 做完了你还没看
struct FinishedIcon: View {
  var body: some View {
    Image(systemName: "checkmark.circle.fill")
      .symbolRenderingMode(.palette)
      .foregroundStyle(.black, Color(nsColor: StatusIcon.color(for: .done, dark: true)))
      .font(.system(size: 13, weight: .semibold))
      .frame(width: IslandGeometry.iconSize, height: IslandGeometry.iconSize)
  }
}

struct IslandCount: View {
  let count: Int

  init(_ count: Int) { self.count = count }

  var body: some View {
    Text(verbatim: String(count))
      .font(.system(size: 11, weight: .semibold, design: .rounded).monospacedDigit())
      .foregroundStyle(.white.opacity(0.85))
      .fixedSize()
  }
}

/// 收着时的图标，超过一个会话才写个数
struct CountedIcon<Icon: View>: View {
  let count: Int
  @ViewBuilder let icon: Icon

  var body: some View {
    HStack(spacing: 3) {
      icon
      if count > 1 { IslandCount(count) }
    }
  }
}

struct IslandIconButton: View {
  let icon: String
  let label: String
  /// 平时也垫一块底，看得出是按钮
  var isBacked = false
  let action: () -> Void
  @State private var isHovered = false

  var body: some View {
    Button(action: action) {
      Image(systemName: icon)
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(Color(white: isHovered ? 0.95 : 0.6))
        .frame(width: 24, height: 24)
        .background(RoundedRectangle(cornerRadius: 6).fill(.white.opacity(isHovered ? 0.18 : isBacked ? 0.08 : 0)))
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .onHover { isHovered = $0 }
    .help(label)
    .accessibilityLabel(label)
  }
}

extension View {
  /// 要滚动的界面，下面还有的行渐隐，不是齐刷刷切断
  func fadesAtBottom() -> some View {
    mask {
      VStack(spacing: 0) {
        Color.black
        LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom).frame(height: 14)
      }
    }
  }
}
