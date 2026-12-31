import SwiftUI

/// All servers of this phone.
struct ServersView: View {
  let model: AppModel

  @State private var renaming: Server?
  @State private var label = ""
  @State private var removing: Server?

  var body: some View {
    NavigationStack {
      List {
        ForEach(model.servers.book.servers) { server in
          HStack {
            Button { model.choose(.init(server: server, origin: server.current)) } label: { row(server) }
              .accessibilityIdentifier("server")
            Spacer()
            Menu { actions(server) } label: { Image(systemName: "ellipsis.circle").imageScale(.large) }
              .accessibilityLabel(Text("server.more \(server.name)"))
              .accessibilityIdentifier("server-actions")
          }
          .buttonStyle(.borderless)
        }
        Button("add.title", systemImage: "plus", action: model.add).accessibilityIdentifier("add-server")
        AboutLinks()
      }
      .navigationTitle("servers.title")
      .toolbar {
        if model.page != nil {
          ToolbarItem(placement: .cancellationAction) {
            Button("action.close") { model.screen = .page }.accessibilityIdentifier("close")
          }
        }
      }
    }
    .alert("server.rename", isPresented: isPresent($renaming), presenting: renaming) { server in
      TextField(text: $label, prompt: Text(verbatim: server.current.name)) { Text("server.rename") }
      Button("action.save") { model.rename(server, to: label) }
      Button("dialog.cancel", role: .cancel) {}
    }
    .alert("server.remove.title \(removing?.name ?? "")", isPresented: isPresent($removing), presenting: removing) { server in
      Button("server.remove", role: .destructive) { model.remove(server) }
      Button("dialog.cancel", role: .cancel) {}
    } message: { _ in
      Text("server.remove.hint")
    }
  }

  private func row(_ server: Server) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(verbatim: server.name).font(.headline).foregroundStyle(Color.primary)
      if let username = server.username { Text(verbatim: username).foregroundStyle(Color.primary) }
      Text(verbatim: server.current.text).font(.subheadline).foregroundStyle(Color.secondary)
      if server.id == model.page?.server.id { Text("server.open").font(.subheadline).foregroundStyle(.tint) }
    }
  }

  @ViewBuilder
  private func actions(_ server: Server) -> some View {
    ForEach(server.others(than: server.current), id: \.self) { origin in
      Button { model.choose(.init(server: server, origin: origin)) } label: { Text(verbatim: String(localized: "server.use \(origin.text)")) }
    }
    Button("server.rename", systemImage: "pencil") {
      label = server.label ?? ""
      renaming = server
    }
    Button("server.remove", systemImage: "trash", role: .destructive) { removing = server }
  }
}
