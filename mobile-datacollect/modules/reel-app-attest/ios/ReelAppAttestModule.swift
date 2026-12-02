import CryptoKit
import DeviceCheck
import ExpoModulesCore
import Foundation

public final class ReelAppAttestModule: Module {
  public func definition() -> ModuleDefinition {
    Name("ReelAppAttest")

    AsyncFunction("readLegacyRating") { (key: String) throws -> String? in
      guard key.hasPrefix("reel-ratings:outbox:"), key.utf8.count < 160,
        let bundleID = Bundle.main.bundleIdentifier,
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
      else { return nil }
      // AsyncStorage puts large values in files named after the MD5 hash of the key.
      let filename = Insecure.MD5.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
      let file = support.appendingPathComponent(bundleID)
        .appendingPathComponent("RCTAsyncLocalStorage_V1")
        .appendingPathComponent(filename)
      do {
        return try String(contentsOf: file, encoding: .utf8)
      } catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError {
        return nil
      }
    }

    AsyncFunction("attest") { (challenge: String) async -> [String: String] in
      let service = DCAppAttestService.shared
      guard service.isSupported else {
        return ["error": "UNSUPPORTED"]
      }
      let key: String
      do {
        key = try await service.generateKey()
      } catch {
        return ["error": "KEY-\((error as NSError).code)"]
      }
      let hash = Data(SHA256.hash(data: Data(challenge.utf8)))
      do {
        let attestation = try await service.attestKey(key, clientDataHash: hash)
        return ["key_id": key, "attestation": attestation.base64EncodedString()]
      } catch {
        return ["error": "ATTEST-\((error as NSError).code)"]
      }
    }
  }
}
