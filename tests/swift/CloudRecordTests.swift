import CloudKit
import XCTest
@testable import CloudRecord

final class CloudRecordTests: XCTestCase {
  func testRecordNameIsStableAndDoesNotExposeTheKey() {
    XCTAssertEqual(CloudRecord.name(for: "abc"),
                   "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    let samples = ["", "notes/🌍", String(repeating: "k", count: 2_048)]
    let names = samples.map(CloudRecord.name(for:))
    XCTAssertEqual(Set(names).count, samples.count)
    for (sample, name) in zip(samples, names) {
      XCTAssertEqual(name.count, 64)
      XCTAssertEqual(name, CloudRecord.name(for: sample))
      XCTAssertTrue(name.allSatisfy { $0.isHexDigit && !$0.isUppercase })
    }
  }

  func testEncryptedPayloadAndTombstoneRoundTrip() throws {
    let record = CKRecord(recordType: "Item")
    for (offset, data) in ["{\"note\":\"🧱\"}", ""].enumerated() {
      let at = 1_234_567_890_123.25 + Double(offset)
      try CloudRecord.write(record, item: "notes/🌍", at: at, data: data)
      let fields = try XCTUnwrap(CloudRecord.read(record))
      XCTAssertEqual(fields["item"] as? String, "notes/🌍")
      XCTAssertEqual(fields["data"] as? String, data)
      XCTAssertEqual(fields["at"] as? Double, at)
      XCTAssertNil(record["data"])
      XCTAssertNil(record["item"])
    }
  }

  func testIncompleteRecordsAreRejected() {
    let record = CKRecord(recordType: "Item")
    record["at"] = 1.0
    record.encryptedValues["item"] = "notes/a"
    XCTAssertNil(CloudRecord.read(record))
  }

  func testPlaintextAndWronglyTypedFieldsAreRejected() throws {
    let plaintext = CKRecord(recordType: "Item")
    plaintext["at"] = 1.0
    plaintext["item"] = "notes/a"
    plaintext["data"] = "plain"
    XCTAssertNil(CloudRecord.read(plaintext))

    let wrongTimestamp = CKRecord(recordType: "Item")
    try CloudRecord.write(wrongTimestamp, item: "notes/a", at: 1, data: "encrypted")
    wrongTimestamp["at"] = "1"
    XCTAssertNil(CloudRecord.read(wrongTimestamp))

    let wrongPayload = CKRecord(recordType: "Item")
    try CloudRecord.write(wrongPayload, item: "notes/a", at: 1, data: "encrypted")
    wrongPayload.encryptedValues["data"] = NSNumber(value: 1)
    XCTAssertNil(CloudRecord.read(wrongPayload))
  }

  func testStaleAndEqualWritesPreserveTheCurrentPayload() throws {
    let record = CKRecord(recordType: "Item")
    try CloudRecord.write(record, item: "notes/a", at: 2, data: "current")
    for at in [1.0, 2.0] {
      XCTAssertThrowsError(try CloudRecord.write(record, item: "notes/a", at: at, data: "stale")) { error in
        XCTAssertEqual((error as? CKError)?.code, .serverRecordChanged)
      }
    }
    XCTAssertEqual(CloudRecord.read(record)?["data"] as? String, "current")
  }

  func testWriteReplacesNonDoubleTimestampToRecoverCorruptRecord() throws {
    let record = CKRecord(recordType: "Item")
    record["at"] = "corrupt"
    record.encryptedValues["item"] = "notes/a"
    record.encryptedValues["data"] = "old"
    try CloudRecord.write(record, item: "notes/a", at: 5, data: "recovered")
    XCTAssertEqual(CloudRecord.read(record)?["at"] as? Double, 5)
    XCTAssertEqual(CloudRecord.read(record)?["data"] as? String, "recovered")
  }
}
