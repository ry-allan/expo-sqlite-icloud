import CloudKit
import ExpoModulesCore
import os

struct Place: Record {
  @Field var container: String = ""
  @Field var zone: String = ""
  @Field var account: String?

  /// CloudKit would otherwise keep trying for up to a week, and everything else waits for it.
  static var patience: CKOperation.Configuration {
    let configuration = CKOperation.Configuration()
    configuration.timeoutIntervalForRequest = 20
    configuration.timeoutIntervalForResource = 50
    return configuration
  }
  func asking<Answer>(_ ask: @Sendable (CKDatabase) async throws -> Answer) async throws -> Answer {
    let target = CKContainer(identifier: container)
    return try await target.configuredWith(configuration: Self.patience) { configured in
      try await verifyAccount(configured)
      let result = try await configured.privateCloudDatabase.configuredWith(configuration: Self.patience, body: ask)
      try await verifyAccount(configured)
      return result
    }
  }
  private func verifyAccount(_ container: CKContainer) async throws {
    if let account, try await container.userRecordID().recordName != account {
      throw CKError(.accountTemporarilyUnavailable)
    }
  }
  var zoneID: CKRecordZone.ID { CKRecordZone.ID(zoneName: zone) }
}

struct Item: Record {
  @Field var item: String = ""
  @Field var at: Double = 0
  @Field var data: String = ""

  /// Apple can read the names of records, so they say nothing. They also have to be short, which a key may not be.
  var name: String { CloudRecord.name(for: item) }
}

/// Fetches from and sends to the person's own database. Which change wins is worked out in JavaScript.
public final class ICloudModule: Module {
  /// Apple says when it has been asked too often.
  private let quietUntil = OSAllocatedUnfairLock(initialState: Date.distantPast)

  public func definition() -> ModuleDefinition {
    Name("ExpoSqliteIcloud")

    // Expo sends an event to every module that has one of that name.
    Events("onICloudChange", "onICloudAccountChange")

    OnCreate {
      NotificationCenter.default.addObserver(self, selector: #selector(self.changed), name: .iCloudChanged, object: nil)
      NotificationCenter.default.addObserver(self, selector: #selector(self.accountChanged), name: .CKAccountChanged, object: nil)
    }

    OnDestroy {
      NotificationCenter.default.removeObserver(self)
    }

    /// Who is signed in, or nothing. Another answer means another iCloud.
    AsyncFunction("account") { (place: Place) async throws -> String? in
      try await self.asking {
        try await CKContainer(identifier: place.container).configuredWith(configuration: Place.patience) { container in
          switch try await container.accountStatus() {
          case .available: return try await container.userRecordID().recordName
          case .noAccount, .restricted: return nil
          // It has one, which has to be checked again or isn't ready yet.
          default: throw CKError(.accountTemporarilyUnavailable)
          }
        }
      }
    }

    /// Does nothing to what is already there.
    AsyncFunction("prepare") { (place: Place) async throws in
      try await self.asking(place) { database in
        let zones = try await database.modifyRecordZones(saving: [CKRecordZone(zoneID: place.zoneID)], deleting: [])
        _ = try zones.saveResults[place.zoneID]?.get()
      }
    }

    /// Has iOS wake the app when another device sends something.
    AsyncFunction("subscribe") { (place: Place) async throws in
      try await self.asking(place) { database in
        let subscription = CKRecordZoneSubscription(zoneID: place.zoneID, subscriptionID: ICloudAppDelegateSubscriber.subscription + place.zone)
        let quietly = CKSubscription.NotificationInfo()
        quietly.shouldSendContentAvailable = true
        subscription.notificationInfo = quietly
        let subscriptions = try await database.modifySubscriptions(saving: [subscription], deleting: [])
        _ = try subscriptions.saveResults[subscription.subscriptionID]?.get()
      }
    }

    AsyncFunction("remove") { (place: Place) async throws in
      try await self.asking(place) { database in
        _ = try await database.modifyRecordZones(saving: [], deleting: [place.zoneID]).deleteResults[place.zoneID]?.get()
      }
    }

    AsyncFunction("pull") { (place: Place, token: String?) async throws -> [String: Any] in
      try await self.asking(place) { database in
        let since = try token.flatMap { Data(base64Encoded: $0) }.flatMap { try NSKeyedUnarchiver.unarchivedObject(ofClass: CKServerChangeToken.self, from: $0) }
        let page = try await database.recordZoneChanges(inZoneWith: place.zoneID, since: since)
        var malformed = 0
        let items = try page.modificationResultsByID.values.compactMap { result -> [String: Any]? in
          let record = try result.get().record
          guard let fields = CloudRecord.read(record) else {
            malformed += 1
            return nil
          }
          return fields
        }
        let next = try NSKeyedArchiver.archivedData(withRootObject: page.changeToken, requiringSecureCoding: true)
        return ["items": items, "token": next.base64EncodedString(), "more": page.moreComing, "malformed": malformed]
      }
    }

    /// All of them, or none when another device sent something newer first.
    AsyncFunction("push") { (place: Place, items: [Item]) async throws in
      try await self.asking(place) { database in
        let ids = items.map { CKRecord.ID(recordName: $0.name, zoneID: place.zoneID) }
        let there = try await database.records(for: ids, desiredKeys: ["at"])
        let records = try zip(items, ids).map { item, id -> CKRecord in
          let record: CKRecord
          do {
            record = try there[id]?.get() ?? CKRecord(recordType: "Item", recordID: id)
          } catch let error as CKError where error.code == .unknownItem {
            record = CKRecord(recordType: "Item", recordID: id)
          }
          try CloudRecord.write(record, item: item.item, at: item.at, data: item.data)
          return record
        }
        let results = try await database.modifyRecords(saving: records, deleting: [], savePolicy: .ifServerRecordUnchanged, atomically: true).saveResults
        try Self.check(results.values.compactMap { result -> Error? in if case .failure(let error) = result { error } else { nil } })
      }
    }

    AsyncFunction("finish") { (outcome: String) in
      ICloudAppDelegateSubscriber.finish(outcome == "newData" ? .newData : outcome == "failed" ? .failed : .noData)
    }.runOnQueue(.main)
  }

  @objc private func changed() { sendEvent("onICloudChange") }
  @objc private func accountChanged() { sendEvent("onICloudAccountChange") }

  /// Throws the one that matters: the others only say that something else in the batch failed.
  private static func check(_ errors: [Error]) throws {
    if let error = errors.first(where: { ($0 as? CKError)?.code != .batchRequestFailed }) ?? errors.first { throw error }
  }

  /// Apple's own words for an error can name records and people, so only its number goes on.
  private func asking<Answer>(_ ask: () async throws -> Answer) async throws -> Answer {
    guard Date() >= quietUntil.withLock({ $0 }) else { throw Self.exception(.requestRateLimited) }
    do {
      do {
        return try await ask()
      } catch let error as CKError where error.code == .partialFailure {
        try Self.check(Array(error.partialErrorsByItemID?.values ?? [:].values))
        throw error
      }
    } catch let error as CKError {
      if let seconds = error.retryAfterSeconds {
        quietUntil.withLock { $0 = Date().addingTimeInterval(seconds) }
      }
      throw Self.exception(error.code, name: error.userInfo[CKErrorUserDidResetEncryptedDataKey] == nil ? nil : "Reset")
    }
  }

  private func asking<Answer>(_ place: Place, _ ask: @Sendable (CKDatabase) async throws -> Answer) async throws -> Answer {
    try await asking { try await place.asking(ask) }
  }

  private static func exception(_ code: CKError.Code, name: String? = nil) -> Exception {
    Exception(name: "ICloudException", description: "CloudKit error \(code.rawValue)", code: name ?? Self.name(code))
  }

  private static func name(_ code: CKError.Code) -> String {
    switch code {
    case .zoneNotFound, .userDeletedZone: "Gone"
    case .changeTokenExpired: "Expired"
    case .serverRecordChanged: "Changed"
    case .limitExceeded: "TooLarge"
    case .quotaExceeded: "Full"
    case .networkUnavailable, .networkFailure, .serviceUnavailable, .requestRateLimited, .zoneBusy, .serverResponseLost,
      .notAuthenticated, .accountTemporarilyUnavailable, .operationCancelled: "Later"
    default: "Unexpected"
    }
  }
}
