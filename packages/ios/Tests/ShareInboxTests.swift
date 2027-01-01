import UIKit
import UniformTypeIdentifiers
import XCTest
@testable import Hare

/// The extension's own code for what other apps offer, and what the app reads of it.
@MainActor
final class ShareInboxTests: XCTestCase {
  private let temporary = URL.temporaryDirectory.appending(path: UUID().uuidString)
  private var directory: URL { temporary.appending(path: "shares") }
  private var inbox: ShareInbox { ShareInbox(directory: directory) }

  override func setUp() async throws {
    try FileManager.default.createDirectory(at: temporary, withIntermediateDirectories: true)
  }

  override func tearDown() async throws {
    try FileManager.default.removeItem(at: temporary)
  }

  // MARK: What other apps offer

  func testEachKindIsTakenInTheFormThatIsOfUse() async throws {
    let picture = UIImage(systemName: "hare")!
    let png = picture.pngData()!
    let photo = try file("photo.png", png)
    let note = try file("note.txt", Data("from a file".utf8))
    let link = NSURL(string: "https://example.com/a?b=1#c")!
    let url = "https://example.com/a?b=1#c"
    let cases: [(String, NSItemProvider, ShareItem?, Data?)] = [
      ("a file", provider(photo, named: "IMG_1"), pngItem("IMG_1.png", png), png),
      ("the address of a file", NSItemProvider(item: photo as NSURL, typeIdentifier: UTType.image.identifier), pngItem("photo.png", png), png),
      ("bytes", NSItemProvider(item: png as NSData, typeIdentifier: UTType.png.identifier), nil, png),
      ("a picture that is in no file, like from the screenshot editor", NSItemProvider(item: picture, typeIdentifier: UTType.image.identifier), pngItem("image.png", png), png),
      ("text", NSItemProvider(object: "hello 你好" as NSString), text("hello 你好"), nil),
      ("text as an item", NSItemProvider(item: "hello" as NSString, typeIdentifier: UTType.plainText.identifier), text("hello"), nil),
      ("text with a format", NSItemProvider(object: NSAttributedString(string: "hello")), text("hello"), nil),
      ("a text file", provider(note, named: "note"), ShareItem(kind: .file, name: "note.txt", mime: "text/plain", size: 11), Data("from a file".utf8)),
      ("a link", NSItemProvider(object: link), text(url), nil),
      ("a link as text", NSItemProvider(item: link, typeIdentifier: UTType.plainText.identifier), text(url), nil),
    ]
    for (what, provider, item, content) in cases {
      let share = try await inbox.add([provider])
      if let item { XCTAssertEqual(share.items, [item], what) } else { XCTAssertEqual(share.items.map(\.mime), ["image/png"], what) }
      if let content { XCTAssertEqual(try readAll(share, 0), content, what) }
    }
  }

  func testAPictureWithoutHEICIsPreferred() async throws {
    let share = try await inbox.add([NSItemProvider(object: UIImage(systemName: "hare")!)])   // offers HEIC first, then PNG and JPEG
    XCTAssertEqual(share.items.map(\.mime), ["image/png"])
  }

  func testSeveralThingsKeepTheirOrderAndWhatIsUnknownIsLeftOut() async throws {
    let png = UIImage(systemName: "hare")!.pngData()!
    let share = try await inbox.add([
      NSItemProvider(object: "one" as NSString), NSItemProvider(item: Data([1]) as NSData, typeIdentifier: UTType.pdf.identifier),
      provider(try file("two.png", png), named: "two"), NSItemProvider(object: NSURL(string: "https://example.com/")!),
    ])
    XCTAssertEqual(share.items, [text("one"), pngItem("two.png", png), text("https://example.com/")])
    XCTAssertEqual(try readAll(share, 1), png)
  }

  func testNothingToTakeLeavesNothing() async throws {
    await assertFails([], .nothing)
    await assertFails([NSItemProvider(item: Data([1]) as NSData, typeIdentifier: UTType.pdf.identifier)], .nothing)
    await assertFails([provider(try empty("one.png", ShareInbox.largestFile), named: "one")] + (0..<10).map { _ in
      provider(temporary.appending(path: "one.png"), named: "one")
    }, .tooLarge)
    XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: directory.path), [])
  }

  private func assertFails(_ providers: [NSItemProvider], _ expected: ShareError, line: UInt = #line) async {
    do {
      _ = try await inbox.add(providers)
      XCTFail("it was saved", line: line)
    } catch {
      XCTAssertEqual(error as? ShareError, expected, line: line)
    }
  }

  /// The page does not take files above its limit.
  func testAFileAboveTheLimitIsOnlyNamed() async throws {
    let limit = ShareInbox.largestFile
    let share = try await inbox.add([provider(try empty("large.png", limit + 1), named: "large"), provider(try empty("fits.png", limit), named: "fits")])
    XCTAssertEqual(share.items.map(\.size), [limit + 1, limit])
    XCTAssertEqual(share.items.map(\.name), ["large.png", "fits.png"])
    XCTAssertEqual(try Set(FileManager.default.contentsOfDirectory(atPath: directory.appending(path: share.id).path)), ["1", "share.json"])
    XCTAssertThrowsError(try inbox.read(share.id, 0, from: 0))
  }

  /// iOS ends a share extension that uses more than about 120 MB. Here are 160 MB of files, and each picture is 100 MB
  /// when decoded.
  func testLargePicturesNeedLittleMemory() async throws {
    let picture = try file("large.png", autoreleasepool {
      let format = UIGraphicsImageRendererFormat()
      format.scale = 1
      return UIGraphicsImageRenderer(size: CGSize(width: 5000, height: 5000), format: format).pngData { $0.fill(CGRect(x: 0, y: 0, width: 9, height: 9)) }
    })
    try setSize(of: picture, to: ShareInbox.largestFile)   // what follows the end of a PNG is ignored
    let before = Memory.used
    let watch = Memory.Watch()
    watch.start()
    let share = try await inbox.add((0..<8).map { _ in provider(picture, named: "large") })
    let growth = watch.stop() - before
    XCTAssertEqual(share.items.map(\.size), Array(repeating: ShareInbox.largestFile, count: 8))
    XCTAssertEqual(share.items.map(\.mime), Array(repeating: "image/png", count: 8))
    XCTAssertLessThan(growth, 40 * 1024 * 1024)
  }

  // MARK: What the app reads

  func testAFileComesOutInPiecesByteForByte() async throws {
    for length in [0, 1, 1024 * 1024, 2 * 1024 * 1024 + 5] {
      let bytes = Data((0..<length).map { UInt8(truncatingIfNeeded: $0 &* 31 ^ $0 >> 8) })
      let share = try await inbox.add { folder in
        try bytes.write(to: folder.appending(path: "0"))
        return [ShareItem(kind: .file, name: "../../photo.png", mime: "image/png", size: length)]
      }
      XCTAssertEqual(try readAll(share, 0), bytes)
    }
  }

  func testAShareWaitsUntilThePageIsDoneWithIt() async throws {
    let share = try await inbox.add([NSItemProvider(object: "hello" as NSString)])
    XCTAssertEqual(inbox.unfinished(), [share], "also for another process")
    try inbox.finish("..")
    try inbox.finish("another")
    XCTAssertEqual(inbox.unfinished(), [share])
    try inbox.finish(share.id)
    XCTAssertEqual(inbox.unfinished(), [])
    XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: directory.path), [])
  }

  func testLeftoversGoAfterADay() async throws {
    let old = try await inbox.add([NSItemProvider(object: "old" as NSString)])
    let first = try await inbox.add([NSItemProvider(object: "first" as NSString)])
    let second = try await inbox.add([NSItemProvider(object: "second" as NSString)])
    // What an extension leaves behind when iOS ends it in the middle.
    for name in ["copying", "cut-off"] { try FileManager.default.createDirectory(at: directory.appending(path: name), withIntermediateDirectories: false) }
    for (id, hours) in [(old.id, 25), ("cut-off", 25), (first.id, 2), (second.id, 1)] {
      try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: Double(-hours * 3600))], ofItemAtPath: directory.appending(path: id).path)
    }
    XCTAssertEqual(inbox.unfinished(), [first, second])
    XCTAssertEqual(try Set(FileManager.default.contentsOfDirectory(atPath: directory.path)), [first.id, second.id, "copying"])
    XCTAssertEqual(try directory.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
  }

  func testThePageGetsNothingElse() async throws {
    let share = try await inbox.add([NSItemProvider(object: "hello" as NSString), provider(try file("a.png", UIImage(systemName: "hare")!.pngData()!), named: "a")])
    try Data("private".utf8).write(to: temporary.appending(path: "1"))
    let length = share.items[1].size
    for (id, index, offset) in [
      ("..", 1, 0), (".", 1, 0), ("", 1, 0), ("../shares/\(share.id)", 1, 0), ("another", 1, 0),
      (share.id, 0, 0), (share.id, 2, 0), (share.id, -1, 0), (share.id, 1, -1), (share.id, 1, length + 1),
    ] {
      XCTAssertThrowsError(try inbox.read(id, index, from: offset), "\(id) \(index) \(offset)")
    }
    XCTAssertEqual(try inbox.read(share.id, 1, from: length), ShareChunk(bytes: Data(), isLast: true))
  }

  // MARK: The group

  func testTheGroupIsTheOneTheAppWasSignedWith() throws {
    XCTAssertEqual(ShareGroup.name(in: ["HareAppGroup": "group.a"]), "group.a")
    XCTAssertEqual(ShareGroup.name(in: ["HareAppGroup": "group.a", "ALTAppGroups": ["group.b.TEAM", "group.ab.TEAM", "group.a.TEAM"]]), "group.a.TEAM")
    XCTAssertEqual(ShareGroup.name(in: ["HareAppGroup": "group.a", "ALTAppGroups": ["group.b.TEAM"]]), "group.a")
    XCTAssertEqual(ShareGroup.name, "group.\(try XCTUnwrap(Bundle.main.bundleIdentifier))")
    XCTAssertNotNil(ShareGroup.inbox)
  }

  // MARK: Tools

  private func file(_ name: String, _ content: Data) throws -> URL {
    let file = temporary.appending(path: name)
    try content.write(to: file)
    return file
  }

  /// Takes no room on the disk.
  private func empty(_ name: String, _ size: Int) throws -> URL {
    let file = try file(name, Data())
    try setSize(of: file, to: size)
    return file
  }

  private func setSize(of file: URL, to size: Int) throws {
    let handle = try FileHandle(forWritingTo: file)
    try handle.truncate(atOffset: UInt64(size))
    try handle.close()
  }

  private func provider(_ file: URL, named name: String) -> NSItemProvider {
    let provider = NSItemProvider(contentsOf: file)!
    provider.suggestedName = name
    return provider
  }

  private func text(_ text: String) -> ShareItem { ShareItem(kind: .text, name: "text.txt", mime: "text/plain", size: text.utf8.count, text: text) }

  private func pngItem(_ name: String, _ content: Data) -> ShareItem { ShareItem(kind: .file, name: name, mime: "image/png", size: content.count) }

  private func readAll(_ share: Share, _ index: Int) throws -> Data {
    var all = Data()
    while true {
      let chunk = try inbox.read(share.id, index, from: all.count)
      XCTAssertLessThanOrEqual(chunk.bytes.count, 1024 * 1024)
      all += chunk.bytes
      if chunk.isLast { return all }
    }
  }
}

/// The memory iOS counts against a process.
private enum Memory {
  static var used: Int {
    var info = task_vm_info_data_t()
    var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
    let result = withUnsafeMutablePointer(to: &info) { info in
      info.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
    }
    precondition(result == KERN_SUCCESS)
    return Int(info.phys_footprint)
  }

  /// Notes the most that is used until it is stopped. A thread of its own class: Swift 6.2.4 ties a closure written here to the main actor.
  final class Watch: Thread, @unchecked Sendable {
    private let lock = NSLock()
    private var most = 0
    private var isStopped = false

    override func main() {
      while note() { usleep(500) }
    }

    private func note() -> Bool {
      lock.withLock {
        most = max(most, Memory.used)
        return !isStopped
      }
    }

    func stop() -> Int {
      lock.withLock {
        isStopped = true
        return max(most, Memory.used)
      }
    }
  }
}
