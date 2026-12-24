import Foundation

/// Why a web view could not load an address.
extension Error {
  /// A newer navigation replaced this one (-999), or the app itself said no (WebKit's "frame load interrupted").
  var isAboutAStoppedLoad: Bool {
    let error = self as NSError
    return (error.domain == NSURLErrorDomain && error.code == NSURLErrorCancelled) || (error.domain == "WebKitErrorDomain" && error.code == 102)
  }

  /// Plain http on an https address is another error, NSURLErrorSecureConnectionFailed.
  var isAboutTheCertificate: Bool {
    let error = self as NSError
    return error.domain == NSURLErrorDomain && [
      NSURLErrorServerCertificateHasBadDate, NSURLErrorServerCertificateUntrusted,
      NSURLErrorServerCertificateHasUnknownRoot, NSURLErrorServerCertificateNotYetValid,
    ].contains(error.code)
  }
}
