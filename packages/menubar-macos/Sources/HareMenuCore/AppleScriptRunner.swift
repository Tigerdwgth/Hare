import Foundation
import OSAKit

/// 在主线程以外跑 AppleScript：浏览器卡住时最多等三秒（脚本里的 timeout），等的时候灯和岛照常动。
/// NSAppleScript 只能在主线程用；OSAKit 可以在别的线程用，每次用自己的 OSALanguageInstance 就行。
/// 一次跑一个、按先后：连点两个会话时，后点的那个最后切。
/// 先后按调用的顺序算，所以排队要在调用方所在的 actor 上做（isolation）：不写的话 async 函数先换到别的线程再排，机器忙时两次点击会颠倒。
public enum AppleScriptRunner {
  public struct Failure: Error, Equatable { public let code: Int }

  private static let queue = DispatchQueue(label: "com.hare.menubar.applescript", qos: .userInitiated)

  /// 返回脚本的文字结果
  public static func run(_ source: String, isolation: isolated (any Actor)? = #isolation) async -> Result<String?, Failure> {
    await onQueue(source) { $0.executeAndReturnError(&$1).map(\.stringValue) }
  }

  /// 只编译，不运行
  static func compile(_ source: String, isolation: isolated (any Actor)? = #isolation) async -> Result<Void, Failure> {
    await onQueue(source) { $0.compileAndReturnError(&$1) ? () : nil }
  }

  private static func onQueue<Value: Sendable>(_ source: String, isolation: isolated (any Actor)? = #isolation,
                                               _ work: @escaping @Sendable (OSAScript, inout NSDictionary?) -> Value?) async -> Result<Value, Failure> {
    await withCheckedContinuation { finished in
      queue.async {
        let instance = OSALanguageInstance(language: OSALanguage(forName: "AppleScript")!)
        let script = OSAScript(source: source, from: nil, languageInstance: instance, using: [])
        var error: NSDictionary?
        let value = work(script, &error)
        finished.resume(returning: value.map(Result.success) ?? .failure(Failure(code: error?[OSAScriptErrorNumberKey] as? Int ?? 0)))
      }
    }
  }
}
