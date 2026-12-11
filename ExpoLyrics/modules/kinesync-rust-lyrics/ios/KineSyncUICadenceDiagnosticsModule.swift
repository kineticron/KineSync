import ExpoModulesCore
import Foundation
import ObjectiveC

// ObjC implementation explicitly conforms to this runtime-named protocol.
// A checked protocol metatype cast is required. Never call a guessed IMP.
@objc(KineSyncUICadenceSnapshot)
private protocol KineSyncUICadenceSnapshot: NSObjectProtocol {
  static func uiCadenceSnapshot() -> NSArray
}

public final class KineSyncUICadenceDiagnosticsModule: Module {
  private static let requestLock = NSLock()
  private static var outstanding = false

  public func definition() -> ModuleDefinition {
    Name("KineSyncUICadenceDiagnostics")

    // Do not runOnQueue(.main) here. Admission happens BEFORE enqueueing on main,
    // process-wide across module instances/runtimes. At most one capture is queued.
    AsyncFunction("uiCadenceSnapshot") { (promise: Promise) in
      Self.requestLock.lock()
      let admitted = !Self.outstanding
      if admitted { Self.outstanding = true }
      Self.requestLock.unlock()
      guard admitted else {
        promise.resolve([2, 2])
        return
      }
      DispatchQueue.main.async {
        // No lock is held while main copies fixed aggregate storage or resolves.
        let value = Self.capture()
        promise.resolve(value)
        Self.requestLock.lock()
        Self.outstanding = false
        Self.requestLock.unlock()
      }
    }
  }

  private static func capture() -> NSArray {
    guard Thread.isMainThread,
          let candidate = NSClassFromString("KineSyncUICadenceCollector"),
          let collector = candidate as? KineSyncUICadenceSnapshot.Type,
          let method = class_getClassMethod(candidate, NSSelectorFromString("uiCadenceSnapshot")),
          method_getNumberOfArguments(method) == 2,
          let returnType = method_copyReturnType(method) else { return [2, 3] }
    defer { free(returnType) }
    guard returnType.pointee == 64 else { return [2, 3] } // Objective-C object return, '@'.
    let result = collector.uiCadenceSnapshot()
    // Bound before bridging/iteration. Only finite nonnegative numeric scalars.
    guard result.count <= 164 else { return [2, 4] }
    var out: [NSNumber] = []
    out.reserveCapacity(result.count)
    for item in result {
      guard let number = item as? NSNumber,
            number.doubleValue.isFinite, number.doubleValue >= 0 else { return [2, 4] }
      out.append(number)
    }
    return out as NSArray
  }
}
