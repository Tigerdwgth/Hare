import SwiftUI
import VisionKit

/// The camera, until it sees a QR code or the user gives up.
struct CodeScannerScreen: View {
  /// Nil when the user gave up.
  let done: (String?) -> Void

  var body: some View {
    CodeScanner(found: done)
      .ignoresSafeArea()
      .overlay(alignment: .top) {
        Text("scan.prompt")
          .padding()
          .background(.regularMaterial, in: .rect(cornerRadius: 12))
          .padding()
      }
      .overlay(alignment: .bottom) {
        Button("dialog.cancel") { done(nil) }
          .buttonStyle(.borderedProminent)
          .padding()
      }
  }
}

struct CodeScanner: UIViewControllerRepresentable {
  let found: (String) -> Void

  /// Not on every device iOS 17 runs on, and not in the simulator.
  static var isSupported: Bool { DataScannerViewController.isSupported }

  func makeCoordinator() -> Coordinator { Coordinator(found: found) }

  func makeUIViewController(context: Context) -> DataScannerViewController {
    let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])], isHighlightingEnabled: true)
    scanner.delegate = context.coordinator
    return scanner
  }

  func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {
    // Throws when another app has the camera; the user sees no picture and can cancel.
    if !scanner.isScanning { try? scanner.startScanning() }
  }

  static func dismantleUIViewController(_ scanner: DataScannerViewController, coordinator: Coordinator) {
    scanner.stopScanning()
  }

  @MainActor
  final class Coordinator: NSObject, DataScannerViewControllerDelegate {
    private var found: ((String) -> Void)?

    init(found: @escaping (String) -> Void) {
      self.found = found
    }

    func dataScanner(_ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]) {
      for case .barcode(let code) in addedItems {
        guard let text = code.payloadStringValue else { continue }
        // Several codes, or the same one again, before the camera is gone.
        found?(text)
        found = nil
        return
      }
    }
  }
}
