import AVFoundation
import SwiftUI

/// Asks for the relay's address, and before using it when there is a reason to.
struct AddServerView: View {
  let adding: AddServer
  /// Something from another app waits until there is a server to send it to.
  let isShareWaiting: Bool
  /// Nil when there is nowhere to go back to.
  let cancel: (() -> Void)?

  @State private var isScanning = false

  var body: some View {
    if case .confirm(let origin, let isMoved) = adding.step {
      Notice(title: String(localized: "confirm.title \(origin.text)"), systemImage: "exclamationmark.shield") {
        OriginWarnings(origin: origin, isMoved: isMoved)
      } actions: {
        Button("confirm.action") { adding.accept(origin) }
          .buttonStyle(.borderedProminent)
          .accessibilityIdentifier("confirm")
        Button("dialog.cancel", action: adding.cancel)
      }
    } else {
      form
    }
  }

  /// A closure for `set`: with the method itself Swift 6.3 crashes.
  private var address: Binding<String> { Binding { adding.address } set: { adding.type($0) } }

  private var isTrying: Bool { adding.step == .trying }

  private var form: some View {
    NavigationStack {
      Form {
        // Whoever has no server yet learns here what it is and where to get one.
        if cancel == nil {
          if isShareWaiting { Section { Text("add.share") } }
          Section {
            Text("about.hint")
            Link("about.setup", destination: Website.setup).accessibilityIdentifier("setup")
          }
        }
        Section {
          TextField("add.address", text: address, prompt: Text(verbatim: Self.example))
            .keyboardType(.URL)
            .textContentType(.URL)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .submitLabel(.go)
            .onSubmit { if !adding.address.isEmpty { adding.submit() } }
            .disabled(isTrying)
            .accessibilityIdentifier("server-address")
        } footer: {
          footer
        }
        Section {
          if isTrying {
            HStack(spacing: 16) {
              ProgressView()
              Button("dialog.cancel", action: adding.cancel)
            }
          } else {
            Button("add.action", action: adding.submit)
              .disabled(adding.address.isEmpty)
              .accessibilityIdentifier("connect")
            if CodeScanner.isSupported {
              Button("add.scan", systemImage: "qrcode.viewfinder") { Task { await scan() } }.accessibilityIdentifier("scan")
            }
          }
        } footer: {
          Text("add.consent").accessibilityIdentifier("consent")
        }
        AboutLinks()
      }
      .navigationTitle("add.title")
      .toolbar {
        if let cancel {
          ToolbarItem(placement: .cancellationAction) { Button("dialog.cancel", action: cancel) }
        }
      }
    }
    .fullScreenCover(isPresented: $isScanning) {
      CodeScannerScreen { outcome in
        isScanning = false
        switch outcome {
        case .found(let code): adding.fill(AddressInput.fromCode(code))
        case .cancelled: adding.cancel()
        case .cameraNotAvailable: adding.cameraNotAvailable()
        }
      }
    }
  }

  private static let example = "hare.example.com"

  @ViewBuilder
  private var footer: some View {
    switch adding.step {
    case .invalid: problem(String(localized: "add.invalid \(Self.example)"))
    case .noAddress: problem(String(localized: "add.noAddress"))
    case .cameraNotAllowed: problem(String(localized: "camera.notAllowed"))
    case .cameraNotAvailable: problem(String(localized: "camera.notAvailable"))
    case .failed(.untrustedCertificate): problem(String(localized: "certificate.untrusted"))
    case .failed(.unreachable(let reason)):
      VStack(alignment: .leading, spacing: 8) {
        problem(String(localized: "add.unreachable \(reason)"))
        Text("unreachable.hint")
      }
    default: Text("add.hint")
    }
  }

  /// Verbatim: Text would turn an address into a link.
  private func problem(_ text: String) -> some View {
    Text(verbatim: text).foregroundStyle(.red)
  }

  private func scan() async {
    if await AVCaptureDevice.requestAccess(for: .video) {
      if CodeScanner.isAvailable { isScanning = true } else { adding.cameraNotAvailable() }
    } else if AVCaptureDevice.authorizationStatus(for: .video) == .restricted {
      // Screen Time or a device profile forbids it: Settings has nothing to turn on for this app.
      adding.cameraNotAvailable()
    } else {
      adding.cameraNotAllowed()
    }
  }
}
