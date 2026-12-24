import XCTest
@testable import Hare

final class ServerBookTests: XCTestCase {
  private let plain = ServerOrigin(address: "http://100.64.0.10:3000")!
  private let https = ServerOrigin(address: "https://hare.example.com")!
  private let third = ServerOrigin(address: "https://laptop-a.example.com")!

  private func server(at origin: ServerOrigin, _ serverId: String? = nil, _ username: String? = nil) -> Server {
    var server = Server(at: origin)
    server.serverId = serverId
    server.username = username
    return server
  }

  private func book(_ servers: Server...) -> ServerBook {
    var book = ServerBook()
    for server in servers { book.opened(server, at: server.current) }
    return book
  }

  private func info(_ username: String = "alice", entries: [String] = []) -> ServerInfo {
    ServerInfo(serverId: "cluster", username: username, features: [], entries: entries)
  }

  func testAnAnswerSavesTheServerAndMakesItTheFirstToOpen() {
    let a = server(at: plain)
    var book = book(a)
    XCTAssertEqual(book.servers, [a])
    XCTAssertEqual(book.lastServer?.id, a.id)
    book.opened(a, at: https)
    XCTAssertEqual(book.servers.map(\.origins), [[plain, https]])
    XCTAssertEqual(book.servers.first?.current, https)
    XCTAssertEqual(book.server(at: plain)?.id, a.id)
    XCTAssertNil(book.server(at: third))
  }

  func testTheSameServerAndUserBecomeOneRecordUnderTheOpenPage() throws {
    var a = server(at: plain, "cluster", "alice")
    a.label = "Work"
    let x = server(at: third, "other", "alice")
    let b = server(at: https)
    var book = book(a, x, b)
    book.identified(b.id, as: info(entries: ["https://laptop-a.example.com", "not an address", "https://laptop-a.example.com/"]))
    XCTAssertEqual(book.servers.map(\.id), [b.id, x.id])
    let one = try XCTUnwrap(book.servers.first)
    XCTAssertEqual(one.label, "Work")
    XCTAssertEqual(one.origins, [https, plain])
    XCTAssertEqual(one.current, https)
    XCTAssertEqual(one.entries, [third])
    XCTAssertEqual(one.others(than: https), [plain, third])
  }

  func testAnotherUserOrAnotherServerStaysApart() {
    let servers = [server(at: plain, "cluster", "bob"), server(at: third, "other", "alice"), server(at: https), server(at: https)]
    var book = book(servers[0], servers[1], servers[2], servers[3])
    book.identified(servers[3].id, as: info())
    XCTAssertEqual(book.servers.map(\.id), servers.map(\.id))
    let before = book
    book.identified(UUID(), as: info())
    XCTAssertEqual(book, before)
  }

  func testARecordFollowsTheUserWhoSignsIn() {
    let a = server(at: plain, "cluster", "alice")
    var book = book(a, server(at: https, "cluster", "bob"))
    book.identified(a.id, as: info("bob"))
    XCTAssertEqual(book.servers.map(\.id), [a.id])
    XCTAssertEqual(book.servers.first?.username, "bob")
  }

  func testRenamingAndRemoving() {
    let (a, b) = (server(at: plain), server(at: https))
    var book = book(b, a)
    book.rename(a.id, to: " Home ")
    XCTAssertEqual(book[a.id]?.name, "Home")
    book.rename(a.id, to: " ")
    XCTAssertEqual(book[a.id]?.name, "100.64.0.10:3000")
    book.remove(b.id)
    XCTAssertEqual(book.last, a.id)
    book.remove(a.id)
    XCTAssertEqual(book, ServerBook())
  }

  func testTheFileKeepsEverything() throws {
    var a = server(at: plain, "cluster", "alice")
    a.label = "Work"
    a.entries = [https]
    let book = book(a)
    XCTAssertEqual(try JSONDecoder().decode(ServerBook.self, from: JSONEncoder().encode(book)), book)
  }

  @MainActor
  func testTheStoreReadsWhatItWroteAndStartsEmptyFromAFileCutOff() throws {
    let directory = URL.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let file = directory.appending(path: "servers.json")
    let a = server(at: plain)
    let store = ServerStore(file: file)
    XCTAssertEqual(store.book, ServerBook())
    try store.change { $0.opened(a, at: plain) }
    XCTAssertEqual(ServerStore(file: file).book.servers, [a])
    try Data(contentsOf: file).dropLast(5).write(to: file)
    XCTAssertEqual(ServerStore(file: file).book, ServerBook())
  }

  @MainActor
  func testAChangeThatCannotBeWrittenIsNotMade() throws {
    let blocked = URL.temporaryDirectory.appending(path: UUID().uuidString)
    try Data().write(to: blocked)
    defer { try? FileManager.default.removeItem(at: blocked) }
    let store = ServerStore(file: blocked.appending(path: "servers.json"))
    XCTAssertThrowsError(try store.change { $0.opened(server(at: plain), at: plain) })
    XCTAssertEqual(store.book, ServerBook())
  }
}
