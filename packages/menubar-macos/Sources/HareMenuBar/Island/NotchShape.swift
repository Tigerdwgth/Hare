// Copyright 2025 Farouq Aldori
// SPDX-License-Identifier: Apache-2.0
//
// 取自 Claude Island（现名 Vibe Notch，https://github.com/farouqaldori/vibe-notch）的
// ClaudeIsland/UI/Components/NotchShape.swift，已修改：去掉默认圆角和预览，左右两半改成同一段代码镜像着画。
// 许可证全文在 packages/menubar-macos/LICENSES/Apache-2.0.txt。

import SwiftUI

/// 刘海的轮廓：上面两角往外撇，下面两角往里收。
struct NotchShape: Shape {
  var topCornerRadius: CGFloat
  var bottomCornerRadius: CGFloat

  var animatableData: AnimatablePair<CGFloat, CGFloat> {
    get { .init(topCornerRadius, bottomCornerRadius) }
    set {
      topCornerRadius = newValue.first
      bottomCornerRadius = newValue.second
    }
  }

  func path(in rect: CGRect) -> Path {
    let top = topCornerRadius, bottom = bottomCornerRadius
    var path = Path()
    path.move(to: CGPoint(x: rect.minX, y: rect.minY))
    path.addQuadCurve(to: CGPoint(x: rect.minX + top, y: rect.minY + top),
                      control: CGPoint(x: rect.minX + top, y: rect.minY))
    path.addLine(to: CGPoint(x: rect.minX + top, y: rect.maxY - bottom))
    path.addQuadCurve(to: CGPoint(x: rect.minX + top + bottom, y: rect.maxY),
                      control: CGPoint(x: rect.minX + top, y: rect.maxY))
    path.addLine(to: CGPoint(x: rect.midX, y: rect.maxY))
    path.addLine(to: CGPoint(x: rect.midX, y: rect.minY))
    path.closeSubpath()

    let mirrored = path.applying(CGAffineTransform(translationX: 2 * rect.midX, y: 0).scaledBy(x: -1, y: 1))
    path.addPath(mirrored)
    return path
  }
}
