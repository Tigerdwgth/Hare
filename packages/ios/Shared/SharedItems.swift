import ImageIO
import UIKit
import UniformTypeIdentifiers

extension ShareInbox {
  /// Copies text, links and pictures that another app offers.
  @MainActor
  func add(_ providers: [NSItemProvider]) async throws -> Share {
    try await add { folder in
      var items: [ShareItem] = []
      var room = Self.mostInOneShare
      // One after the other: a share extension may use little memory.
      for provider in providers {
        guard let item = try await provider.item(copiedTo: folder.appending(path: String(items.count))) else { continue }
        items.append(item)
        if item.size <= Self.largestFile { room -= item.size }
        if room < 0 { throw ShareError.tooLarge }
      }
      if items.isEmpty { throw ShareError.nothing }
      return items
    }
  }
}

@MainActor
private extension NSItemProvider {
  /// Nil for something Hare does not take. An app may offer one thing in several forms: a picture together with its address.
  func item(copiedTo target: URL) async throws -> ShareItem? {
    let types = registeredContentTypes
    let pictures = types.filter { $0.conforms(to: .image) }
    // Few programs on a dev machine read HEIC, so another form is better if there is one.
    if let type = pictures.first(where: { $0 != .heic && $0 != .heif }) ?? pictures.first { return try await picture(type, copiedTo: target) }
    let isFile = types.contains(.fileURL)
    if !isFile, types.contains(where: { $0.conforms(to: .url) }), let link = try await object({ (link: NSURL) in link as URL }) {
      return link.isFileURL ? nil : .text(link.absoluteString)
    }
    guard let type = types.first(where: { $0.conforms(to: .plainText) }) ?? types.first(where: { $0.conforms(to: .text) }) else { return nil }
    return isFile ? try await file(type, copiedTo: target) : try await text(type, copiedTo: target)
  }

  private func picture(_ type: UTType, copiedTo target: URL) async throws -> ShareItem {
    let copy: Result<ShareItem, any Error>
    do { copy = .success(try await file(type, copiedTo: target)) } catch { copy = .failure(error) }
    if case .success(let item) = copy, item.size > ShareInbox.largestFile || pictureType(of: target) != nil { return item }
    // Some apps give a UIImage, which is in no file yet. The file iOS makes of it holds the archived object.
    if case .picture(let picture) = try await given(type) {
      let png = picture.pngData()!
      try png.write(to: target)
      return .file(suggestedName ?? "image", .png, png.count)
    }
    return try copy.get()
  }

  private func text(_ type: UTType, copiedTo target: URL) async throws -> ShareItem? {
    switch try await given(type) {
    case .text(let text): .text(text)
    case .link(let link): link.isFileURL ? try await file(type, copiedTo: target) : .text(link.absoluteString)
    case .picture, .other: try await object { (text: NSString) in text as String }.map(ShareItem.text)
    }
  }

  /// Copied as a file, never decoded: a large picture would need more memory than an extension gets.
  private func file(_ type: UTType, copiedTo target: URL) async throws -> ShareItem {
    try await withCheckedThrowingContinuation { copied in
      // The file is only there until the handler returns.
      _ = loadFileRepresentation(forTypeIdentifier: type.identifier) { file, error in
        copied.resume(with: Result {
          guard let file else { throw error! }
          let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize!
          if size <= ShareInbox.largestFile { try FileManager.default.copyItem(at: file, to: target) }
          return .file(file.lastPathComponent, pictureType(of: file) ?? type, size)
        })
      }
    }
  }

  private func given(_ type: UTType) async throws -> Given {
    try await withCheckedThrowingContinuation { loaded in
      loadItem(forTypeIdentifier: type.identifier) { item, error in
        if let error { loaded.resume(throwing: error) } else { loaded.resume(returning: Given(item)) }
      }
    }
  }

  /// Nil when the other app has no such object.
  private func object<Object: NSItemProviderReading & SendableMetatype, Value: Sendable>(_ value: @escaping @Sendable (Object) -> Value) async throws -> Value? {
    guard canLoadObject(ofClass: Object.self) else { return nil }
    return try await withCheckedThrowingContinuation { loaded in
      _ = loadObject(ofClass: Object.self) { object, error in
        if let error { loaded.resume(throwing: error) } else { loaded.resume(returning: (object as? Object).map(value)) }
      }
    }
  }
}

/// What the other app handed over, before iOS turns it into something else.
private enum Given {
  case text(String), link(URL), picture(UIImage), other

  init(_ item: (any NSSecureCoding)?) {
    self = switch item {
    case let text as String: .text(text)
    case let text as NSAttributedString: .text(text.string)
    case let link as URL: .link(link)
    case let picture as UIImage: .picture(picture)
    default: .other
    }
  }
}

/// What kind of picture the file holds, by its first bytes. Nil for anything else.
private func pictureType(of file: URL) -> UTType? {
  CGImageSourceCreateWithURL(file as CFURL, nil).flatMap(CGImageSourceGetType).flatMap { UTType($0 as String) }
}

private extension ShareItem {
  static func text(_ text: String) -> ShareItem {
    ShareItem(kind: .text, name: "text.txt", mime: "text/plain", size: text.utf8.count, text: text)
  }

  /// The name gets an ending if it has none: programs on the dev machine go by it.
  static func file(_ name: String, _ type: UTType, _ size: Int) -> ShareItem {
    let ending = (name as NSString).pathExtension.isEmpty ? type.preferredFilenameExtension : nil
    return ShareItem(kind: .file, name: ending.map { "\(name).\($0)" } ?? name, mime: type.preferredMIMEType ?? "application/octet-stream", size: size)
  }
}
