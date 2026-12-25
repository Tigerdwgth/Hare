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

  func testAPageSpeaksOnlyForItsOwnRecord() {
    var known = server(at: plain, "cluster", "alice")
    known.label = "Work"
    let b = server(at: https)
    var book = book(known, b)
    book.identified(b.id, as: info(entries: ["https://laptop-a.example.com", "not an address", "https://laptop-a.example.com/"]))
    XCTAssertEqual(book[known.id], known, "whoever claims to be a server of the user gets nothing from it")
    var identified = b
    (identified.serverId, identified.username, identified.entries) = ("cluster", "alice", [third])
    XCTAssertEqual(book.servers, [known, identified])
    XCTAssertEqual(book.twin(of: known.id)?.id, b.id)
    XCTAssertEqual(book.twin(of: b.id)?.id, known.id)
    let before = book
    book.identified(UUID(), as: info())
    XCTAssertEqual(book, before)
  }

  func testAnotherUserOrAnotherServerIsNoTwin() {
    let (a, b, silent) = (server(at: plain, "cluster", "bob"), server(at: https), server(at: https))
    var book = book(a, server(at: third, "other", "alice"), silent, b)
    book.identified(b.id, as: info())
    XCTAssertNil(book.twin(of: b.id))
    XCTAssertNil(book.twin(of: silent.id), "it has not said who it is")
    book.identified(b.id, as: info("bob"))
    XCTAssertEqual(book.twin(of: b.id)?.id, a.id, "the user of a record may change")
  }

  func testTheUserMakesTwoRecordsOneUnderTheOpenPage() throws {
    var a = server(at: plain, "cluster", "alice")
    a.label = "Work"
    let x = server(at: third, "other", "alice")
    let b = server(at: https, "cluster", "alice")
    var book = book(b, x, a)
    book.join(b.id, with: UUID())
    book.join(UUID(), with: b.id)
    XCTAssertEqual(book.servers, [b, x, a])
    book.join(b.id, with: a.id)
    XCTAssertEqual(book.servers.map(\.id), [b.id, x.id])
    XCTAssertEqual(book.last, b.id, "the app started with the record that is gone")
    let one = try XCTUnwrap(book.servers.first)
    XCTAssertEqual(one.label, "Work")
    XCTAssertEqual(one.origins, [https, plain])
    XCTAssertEqual(one.current, https)
    XCTAssertEqual(one.others(than: https), [plain])
  }

  func testAJoinedRecordTakesThePlaceOfTheFirst() {
    let (a, x, b) = (server(at: plain, "cluster", "alice"), server(at: third), server(at: https, "cluster", "alice"))
    var book = book(a, x, b)
    book.join(b.id, with: a.id)
    XCTAssertEqual(book.servers.map(\.id), [b.id, x.id])
  }

  func testRecordsTheUserKeepsApartStayApart() {
    let (a, b, c) = (server(at: plain, "cluster", "alice"), server(at: https, "cluster", "alice"), server(at: third, "cluster", "alice"))
    var book = book(a, b)
    book.keepApart(b.id, from: a.id)
    XCTAssertNil(book.twin(of: a.id))
    book.identified(b.id, as: info())
    XCTAssertNil(book.twin(of: b.id))
    book.opened(c, at: third)
    XCTAssertEqual(book.twin(of: b.id)?.id, c.id, "the answer was about these two")
    book.join(c.id, with: a.id)
    XCTAssertNil(book.twin(of: c.id), "nor from what the record became part of")
    XCTAssertNil(book.twin(of: b.id))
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
    a.apartFrom = [UUID()]
    let book = book(a)
    XCTAssertEqual(try JSONDecoder().decode(ServerBook.self, from: JSONEncoder().encode(book)), book)
  }

  /// An unreadable file counts as empty, and then the sign-ins would go too.
  func testAFileFromBeforeTheAppAskedIsRead() throws {
    let id = UUID()
    let file = #"{"servers":[{"id":"\#(id)","serverId":"cluster","username":"alice","origins":["https://hare.example.com"],"current":"https://hare.example.com","entries":[]}],"last":"\#(id)"}"#
    let book = try JSONDecoder().decode(ServerBook.self, from: Data(file.utf8))
    XCTAssertEqual(book.lastServer?.origins, [https])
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
