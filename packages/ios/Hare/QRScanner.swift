import SwiftUI
import VisionKit

/// The camera, until it sees a QR code, the user gives up or the camera is gone.
struct CodeScannerScreen: View {
  enum Outcome: Equatable {
    case found(String)
    case cancelled
    case cameraNotAvailable
  }

  let done: (Outcome) -> Void

  var body: some View {
    CodeScanner(done: done)
      .ignoresSafeArea()
      .overlay(alignment: .top) {
        Text("scan.prompt")
          .dynamicTypeSize(...DynamicTypeSize.accessibility1)   // most of the camera picture stays visible
          .padding()
          .background(.regularMaterial, in: .rect(cornerRadius: 12))
          .padding()
          .besideWindowButtons()
      }
      .overlay(alignment: .bottom) {
        Button("dialog.cancel") { done(.cancelled) }
          .buttonStyle(.borderedProminent)
          .padding()
      }
  }
}

struct CodeScanner: UIViewControllerRepresentable {
  let done: (CodeScannerScreen.Outcome) -> Void

  /// Not on every device iOS 17 runs on, and not in the simulator.
  static var isSupported: Bool { DataScannerViewController.isSupported }

  /// The user lets the app use the camera, and Screen Time does not forbid it.
  static var isAvailable: Bool { DataScannerViewController.isAvailable }

  func makeCoordinator() -> Coordinator { Coordinator(done: done) }

  func makeUIViewController(context: Context) -> DataScannerViewController {
    let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])], isHighlightingEnabled: true)
    scanner.delegate = context.coordinator
    return scanner
  }

  func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {
    if scanner.isScanning { return }
    do {
      try scanner.startScanning()
    } catch {
      // Not from within SwiftUI's update: the answer takes this view away.
      let coordinator = context.coordinator
      Task { coordinator.finish(.cameraNotAvailable) }
    }
  }

  static func dismantleUIViewController(_ scanner: DataScannerViewController, coordinator: Coordinator) {
    scanner.stopScanning()
  }

  @MainActor
  final class Coordinator: NSObject, DataScannerViewControllerDelegate {
    private var done: ((CodeScannerScreen.Outcome) -> Void)?

    init(done: @escaping (CodeScannerScreen.Outcome) -> Void) {
      self.done = done
    }

    /// Once: several codes, or the same one again, may come before the camera is gone.
    func finish(_ outcome: CodeScannerScreen.Outcome) {
      done?(outcome)
      done = nil
    }

    func dataScanner(_ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]) {
      for case .barcode(let code) in addedItems {
        if let text = code.payloadStringValue { return finish(.found(text)) }
      }
    }

    func dataScanner(_ dataScanner: DataScannerViewController, becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) {
      finish(.cameraNotAvailable)
    }
  }
}
