import SwiftUI
import HareMenuCore

/// Hare 的图形标。24 像素以下按 docs/brand 的规定用像素网格版：高分屏用 32 格，普通屏用 16 格，颜色是深底的杏橙。
struct IslandMark: View {
  @Environment(\.displayScale) private var displayScale

  var body: some View {
    PixelGrid(grid: displayScale >= 2 ? 32 : 16, pathData: displayScale >= 2 ? Self.grid32 : Self.grid16)
      .fill(Color(nsColor: NSColor(hex: 0xFFAB7D)))
      .frame(width: IslandGeometry.markSize, height: IslandGeometry.markSize)
  }

  /// docs/brand/mark-16.svg 的 path
  static let grid16 = "M5 3h6v1h-6zM3 4h3v1h-3zM7 4h2v1h-2zM10 4h3v1h-3zM2 5h4v1h-4zM7 5h2v1h-2zM10 5h4v1h-4zM2 6h4v1h-4zM7 6h1v1h-1zM10 6h4v1h-4zM1 7h5v1h-5zM9 7h6v1h-6zM1 8h5v1h-5zM11 8h4v1h-4zM1 9h4v1h-4zM9 9h1v1h-1zM12 9h3v1h-3zM1 10h4v1h-4zM12 10h3v1h-3zM1 11h1v1h-1zM4 11h1v1h-1zM10 11h2v1h-2zM14 11h1v1h-1zM1 12h1v1h-1zM4 12h1v1h-1zM10 12h2v1h-2zM14 12h1v1h-1zM1 13h1v1h-1zM4 13h1v1h-1zM10 13h2v1h-2zM14 13h1v1h-1z"
  /// docs/brand/mark-32.svg 的 path
  static let grid32 = "M13 6h6v1h-6zM10 7h12v1h-12zM8 8h16v1h-16zM7 9h4v1h-4zM12 9h13v1h-13zM6 10h5v1h-5zM13 10h5v1h-5zM20 10h6v1h-6zM5 11h6v1h-6zM13 11h5v1h-5zM20 11h7v1h-7zM4 12h8v1h-8zM14 12h3v1h-3zM19 12h9v1h-9zM4 13h8v1h-8zM14 13h3v1h-3zM19 13h9v1h-9zM3 14h9v1h-9zM15 14h1v1h-1zM19 14h10v1h-10zM3 15h9v1h-9zM19 15h10v1h-10zM2 16h10v1h-10zM19 16h11v1h-11zM2 17h11v1h-11zM20 17h10v1h-10zM2 18h10v1h-10zM21 18h9v1h-9zM2 19h9v1h-9zM18 19h1v1h-1zM22 19h8v1h-8zM2 20h9v1h-9zM23 20h7v1h-7zM2 21h8v1h-8zM23 21h7v1h-7zM2 22h8v1h-8zM22 22h8v1h-8zM2 23h3v1h-3zM7 23h3v1h-3zM20 23h5v1h-5zM27 23h3v1h-3zM2 24h2v1h-2zM8 24h2v1h-2zM20 24h4v1h-4zM28 24h2v1h-2zM2 25h2v1h-2zM8 25h2v1h-2zM20 25h4v1h-4zM28 25h2v1h-2zM2 26h2v1h-2zM8 26h2v1h-2zM20 26h4v1h-4zM28 26h2v1h-2zM2 27h2v1h-2zM8 27h2v1h-2zM20 27h4v1h-4zM28 27h2v1h-2z"
}

/// 网格版 SVG 的 path 全是一行高的小条：`M<x> <y>h<宽>v1h-<宽>z`。
struct PixelGrid: Shape {
  let grid: CGFloat
  let pathData: String

  func path(in rect: CGRect) -> Path {
    let cell = rect.width / grid
    return Path { path in
      for bar in pathData.split(separator: "z") {
        let numbers = bar.dropFirst().split { !$0.isNumber }.compactMap { Double($0) }
        path.addRect(CGRect(x: rect.minX + numbers[0] * cell, y: rect.minY + numbers[1] * cell,
                            width: numbers[2] * cell, height: cell))
      }
    }
  }
}
