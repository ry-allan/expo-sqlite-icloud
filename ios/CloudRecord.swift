import CloudKit
import CryptoKit

enum CloudRecord {
  static func name(for item: String) -> String {
    SHA256.hash(data: Data(item.utf8)).map { String(format: "%02x", $0) }.joined()
  }

  static func read(_ record: CKRecord) -> [String: Any]? {
    guard let item = record.encryptedValues["item"] as? String,
          let data = record.encryptedValues["data"] as? String,
          let at = record["at"] as? Double else { return nil }
    return ["item": item, "at": at, "data": data]
  }

  static func write(_ record: CKRecord, item: String, at: Double, data: String) throws {
    if let current = record["at"] as? Double, current >= at { throw CKError(.serverRecordChanged) }
    record["at"] = at
    record.encryptedValues["item"] = item
    record.encryptedValues["data"] = data
  }
}
