import SwiftUI

/// Asks for the relay address. The last one used is filled in.
struct ConnectView: View {
  let connect: (ServerOrigin) -> Void

  @AppStorage("server.address") private var savedAddress = ""
  @State private var address = ""
  @State private var invalid = false

  var body: some View {
    NavigationStack {
      Form {
        Section {
          TextField("connect.address", text: $address, prompt: Text(verbatim: "https://hare.example.com"))
            .keyboardType(.URL)
            .textContentType(.URL)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .submitLabel(.go)
            .onSubmit(submit)
            .accessibilityIdentifier("server-address")
        } footer: {
          if invalid {
            // Verbatim: Text would turn the example address into a link.
            Text(verbatim: String(localized: "connect.invalid")).foregroundStyle(.red)
          } else {
            Text("connect.hint")
          }
        }
        Section {
          Button("connect.action", action: submit)
            .disabled(address.isEmpty)
            .accessibilityIdentifier("connect")
        }
      }
      .navigationTitle("connect.title")
    }
    .onAppear { address = savedAddress }
    .onChange(of: address) { invalid = false }
  }

  private func submit() {
    guard let origin = ServerOrigin(address: address) else {
      invalid = true
      return
    }
    savedAddress = origin.text
    connect(origin)
  }
}
