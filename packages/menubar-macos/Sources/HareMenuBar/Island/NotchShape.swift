// Copyright 2025 Farouq Aldori
// SPDX-License-Identifier: Apache-2.0
//
// 取自 Claude Island（现名 Vibe Notch，https://github.com/farouqaldori/vibe-notch）的
// ClaudeIsland/UI/Components/NotchShape.swift，已修改：去掉默认圆角和预览，改了写法。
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
    path.addLine(to: CGPoint(x: rect.maxX - top - bottom, y: rect.maxY))
    path.addQuadCurve(to: CGPoint(x: rect.maxX - top, y: rect.maxY - bottom),
                      control: CGPoint(x: rect.maxX - top, y: rect.maxY))
    path.addLine(to: CGPoint(x: rect.maxX - top, y: rect.minY + top))
    path.addQuadCurve(to: CGPoint(x: rect.maxX, y: rect.minY),
                      control: CGPoint(x: rect.maxX - top, y: rect.minY))
    path.closeSubpath()
    return path
  }
}
