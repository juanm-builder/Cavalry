// Only the account and the network are simulated. Exercise the store's own
// persistence, request validation, record construction and event handling.
private final class TestTransport {
  typealias SendChangesOptions = CKSyncEngine.SendChangesOptions
  enum Event {
    enum SentRecordZoneChanges {
      struct FailedRecordSave {
        let record: CKRecord
        let error: CKError
      }
    }
  }
  final class State {
    var saves: Set<CKRecord.ID> = []
    var deletes: Set<CKRecord.ID> = []
    var pendingRecordZoneChanges: [CKSyncEngine.PendingRecordZoneChange] {
      saves.map { .saveRecord($0) } + deletes.map { .deleteRecord($0) }
    }
    func add(pendingDatabaseChanges: [CKSyncEngine.PendingDatabaseChange]) {}
    func add(pendingRecordZoneChanges: [CKSyncEngine.PendingRecordZoneChange]) {
      for case let .saveRecord(id) in pendingRecordZoneChanges { saves.insert(id) }
      for case let .deleteRecord(id) in pendingRecordZoneChanges { deletes.insert(id) }
    }
    func remove(pendingRecordZoneChanges: [CKSyncEngine.PendingRecordZoneChange]) {
      for case let .saveRecord(id) in pendingRecordZoneChanges { saves.remove(id) }
      for case let .deleteRecord(id) in pendingRecordZoneChanges { deletes.remove(id) }
    }
  }
  let state = State()
}

private actor QueueExercise {
  private var diskState = CloudKitDiskState()
  private let engine: TestTransport? = TestTransport()
  private let zoneID = CKRecordZone.ID(zoneName: cavalryZoneName)
  private let cloudEnvironment = "Development"
  private let verifiedAccountId = "isolated-test-owner" as String?
  private let containerIdentifier = "in-memory"
  private let accountStorageError: String? = nil
  private let requestWindow = CloudRequestWindow()
  private var relay: URL?
  private var paused = false
  private var sent: CloudWorkbookMetadata?
  private let stateURL: URL
  private let payloadsURL: URL
  private var lastPersistedState: Data?
  private var retiredPayloadFiles: Set<String> = []
  private var fetchCycleHadError = false
  private var ownerEpoch = 0
  private var syncEnabled = true
  private var stateReadFailed = false
  private func emit(reason: String, workbookId: String? = nil) {}
  private func accountState() async -> CloudKitAccount {
    CloudKitAccount(status: "available", userId: verifiedAccountId)
  }

  init(_ url: URL) throws {
    stateURL = url.appendingPathComponent("manifest.json")
    payloadsURL = url.appendingPathComponent("payloads", isDirectory: true)
    try FileManager.default.createDirectory(at: payloadsURL, withIntermediateDirectories: true)
    diskState.accountRecordName = verifiedAccountId
  }

  private func hydrateConflictingRecord(_ id: CKRecord.ID, syncEngine: TestTransport) async -> Bool {
    preconditionFailure("Server conflicts are covered by the standalone native record tests")
  }

  // Include store methods here

  private func enqueue(_ fixture: [String: Any], revision: Int?) async throws {
    var body = fixture
    body["expectedRevision"] = revision
    body["operation"] = "save"
    let request = try JSONDecoder().decode(
      CloudKitBridgeRequest.self, from: JSONSerialization.data(withJSONObject: body)
    )
    let response = await save(request)
    precondition(response.ok && response.pending == true)
    precondition(response.metadata?.revision == (revision ?? 0) + 1)
  }

  private func restart() throws {
    let data = try Data(contentsOf: stateURL)
    let restored = try JSONDecoder().decode(CloudKitDiskState.self, from: data)
    try validatePayloads(in: restored, at: payloadsURL)
    diskState = restored
    lastPersistedState = data
    engine!.state.saves.removeAll()
    engine!.state.deletes.removeAll()
    seedPendingChanges(into: engine!)
  }

  private func makeCopy(_ record: CKRecord) throws -> CKRecord {
    // A sent record has a server asset independent of the retired outbox file.
    let asset = record[.payloadAsset] as! CKAsset
    let copy = payloadsURL.appendingPathComponent("receipt-\(UUID()).html")
    try FileManager.default.copyItem(at: asset.fileURL!, to: copy)
    record[.payloadAsset] = CKAsset(fileURL: copy)
    return record
  }

  func exercise(fixtures: URL, scenario: String) async throws {
    let raw = try JSONSerialization.jsonObject(with: Data(contentsOf: fixtures)) as! [[String: Any]]
    let requests = raw.map { item -> [String: Any] in
      var body = item["metadata"] as! [String: Any]
      body["workbookId"] = body["id"]
      body["portableHtml"] = item["portableHtml"]
      return body
    }
    let key = hashedRecordName(requests[0]["workbookId"] as! String)
    let id = recordID(key)
    let firstHash = sha256(Data((requests[0]["portableHtml"] as! String).utf8))
    let secondHash = sha256(Data((requests[1]["portableHtml"] as! String).utf8))
    precondition(firstHash != secondHash)

    try await enqueue(requests[0], revision: nil)
    let first = try makeCopy(await recordToSave(id, syncEngine: engine!)!)
    if scenario == "other-zone" {
      // A test library can have the same workbook ID and payload as a second
      // zone in the private database. Its receipt must not settle this save.
      let otherID = CKRecord.ID(recordName: key, zoneID: CKRecordZone.ID(zoneName: "AnotherZone"))
      let unrelated = CKRecord(recordType: cavalryRecordType, recordID: otherID)
      populate(unrelated, from: diskState.pending[key]!)
      precondition(!applyFetchedRecord(unrelated), "A different CloudKit zone cleared our queued edit")
      precondition(!applySavedRecord(unrelated), "A different zone supplied a save receipt")
      precondition(!applyFetchedDeletion(otherID), "A different zone removed a workbook")
      let crossZone = await recordToSave(otherID, syncEngine: engine!)
      precondition(crossZone == nil, "A workbook was offered to a different zone")
      engine!.state.add(pendingRecordZoneChanges: [.saveRecord(otherID), .deleteRecord(otherID)])
      let eligible = changesToSend(in: engine!, scope: .all)
      precondition(eligible.count == 1, "A foreign save or deletion escaped to CloudKit")
      guard case let .saveRecord(ownID) = eligible[0], ownID == id else {
        preconditionFailure("Only the local zone's queued save belongs in the batch")
      }
      precondition(changesToSend(in: engine!, scope: .recordIDs([otherID])).isEmpty)
      precondition(changesToSend(in: engine!, scope: .allExcluding([zoneID])).isEmpty)
      try persist()
      try restart()
      precondition(diskState.pending[key]?.payloadHash == firstHash)
      precondition(diskState.remote[key] == nil && diskState.conflicts[key] == nil)
      precondition(applyFetchedRecord(first), "A valid same-zone receipt was lost")
      return
    }
    if scenario == "removal" || scenario == "restored" {
      precondition(applySavedRecord(first))
      let result = await delete(workbookId: requests[0]["workbookId"] as? String)
      precondition(result.ok && result.pending == true && diskState.pendingDeletes.contains(key))
      try restart()
      discardObsoleteDeletes(in: engine!)
      precondition(engine!.state.deletes == [id])
      if scenario == "removal" {
        // An edit dispatched before an offline removal can arrive afterwards.
        var body = requests[1]
        body["expectedRevision"] = 1
        body["operation"] = "save"
        let request = try JSONDecoder().decode(
          CloudKitBridgeRequest.self, from: JSONSerialization.data(withJSONObject: body)
        )
        let reply = await save(request)
        precondition(!reply.ok && reply.code == "cloud_delete_pending" && diskState.pendingDeletes.contains(key), "A stale upload reversed an offline removal")
        precondition(diskState.pending[key] == nil && !engine!.state.saves.contains(id))
        precondition(handleFailedDelete(id, error: CKError(.unknownItem)))
        try persist()
        try restart()
        precondition(diskState.remote[key] == nil && diskState.pendingDeletes.isEmpty)
        return
      }
      precondition(applySavedDeletion(id))
      try persist()
      try restart()
      try await enqueue(requests[1], revision: nil)
      engine!.state.deletes.insert(id)
      discardObsoleteDeletes(in: engine!)
      precondition(engine!.state.deletes.isEmpty && engine!.state.saves == [id])
      let delayedFailure = await handleFailedSave(
        .init(record: first, error: CKError(.invalidArguments)), syncEngine: engine!
      )
      precondition(delayedFailure && diskState.pending[key]?.payloadHash == secondHash,
        "Rejection of a removed payload erased a newly created copy at revision one")
      precondition(!applySavedDeletion(id), "Replayed removal erased a newer save")
      precondition(!handleFailedDelete(id, error: CKError(.unknownItem)))
      precondition(!handleFailedDelete(id, error: CKError(.invalidArguments)))
      try persist()
      try restart()
      precondition(diskState.rejectedDeletes?[key] == nil)
      precondition(diskState.pending[key]?.payloadHash == secondHash && engine!.state.saves == [id])
      return
    }
    if scenario == "missing" || scenario == "zone" {
      precondition(applySavedRecord(first))
      try await enqueue(requests[1], revision: 1)
      if scenario == "zone" {
        var other = requests[1]
        other["workbookId"] = "fresh-local-workbook"
        try await enqueue(other, revision: nil)
        let otherKey = hashedRecordName("fresh-local-workbook")
        diskState.zoneReady = true
        clearRemoteCache()
        precondition(!diskState.zoneReady && diskState.pending[otherKey] != nil)
      } else {
        let change = try makeCopy(await recordToSave(id, syncEngine: engine!)!)
        let absent = await handleFailedSave(
          .init(record: change, error: CKError(.unknownItem)), syncEngine: engine!
        )
        precondition(absent)
      }
      try persist()
      try restart()
      precondition(diskState.remote[key] == nil, "The deleted record is still available in cache")
      precondition(diskState.pending[key] == nil && !engine!.state.saves.contains(id))
      precondition(diskState.conflicts[key]?.remoteDeleted == true)
      return
    }
    if scenario == "collision" {
      first[.payloadAsset] = try otherAsset(requests[1])
      first.encryptedValues[.payloadHash] = secondHash as CKRecordValue
      precondition(applyFetchedRecord(first))
      precondition(diskState.conflicts[key] != nil && diskState.pending[key] == nil)
      precondition(diskState.remote[key]?.payloadHash == secondHash)
      try persist()
      try restart()
      precondition(!engine!.state.saves.contains(id))
      return
    }
    if scenario == "deletion" {
      precondition(applyFetchedDeletion(id))
      precondition(diskState.conflicts[key]?.remoteDeleted == true)
      precondition(diskState.pending[key] == nil && diskState.remote[key] == nil)
      return
    }
    try await enqueue(requests[1], revision: 1)
    try restart()
    precondition(diskState.pending[key]?.expectedRevision == nil, "An offline creation has no server base")
    precondition(engine!.state.saves == [id])
    if scenario == "other-device" {
      // Same proposed revision as the first local change, different content.
      first[.payloadAsset] = try otherAsset(requests[1])
      first.encryptedValues[.payloadHash] = secondHash as CKRecordValue
      precondition(applyFetchedRecord(first))
      precondition(diskState.conflicts[key] != nil && diskState.pending[key] == nil)
      precondition(diskState.remote[key]?.payloadHash == secondHash)
      return
    }
    if scenario == "failed" {
      let result = await handleFailedSave(.init(record: first, error: CKError(.invalidArguments)), syncEngine: engine!)
      precondition(result && diskState.pending[key]?.payloadHash == secondHash)
      precondition(diskState.rejectedSaves?[key] == nil)
      precondition(engine!.state.saves.contains(id))
      try persist()
      try restart()
    }
    if scenario == "saved" || scenario == "fetched" {
      engine!.state.saves.remove(id)
      let applied = scenario == "saved" ? applySavedRecord(first) : applyFetchedRecord(first)
      precondition(applied, "The receipt for the first edit was lost")
      precondition(diskState.remote[key]?.payloadHash == firstHash)
      precondition(diskState.pending[key]?.expectedRevision == 1)
      precondition(diskState.pending[key]?.payloadHash == secondHash)
      precondition(diskState.conflicts[key] == nil)
      precondition(engine!.state.saves == [id], "The second edit must still be scheduled")
      try persist()
      try restart()
    }
    let latest = try makeCopy(await recordToSave(id, syncEngine: engine!)!)
    engine!.state.saves.remove(id)
    if scenario == "rejected" {
      let result = await handleFailedSave(.init(record: latest, error: CKError(.invalidArguments)), syncEngine: engine!)
      precondition(result && diskState.pending[key] == nil)
      precondition(diskState.rejectedSaves?[key] != nil)
      precondition(engine!.state.saves.isEmpty)
      return
    }
    precondition(applySavedRecord(latest))
    try persist()
    try restart()
    precondition(diskState.remote[key]?.metadata.revision == 2)
    precondition(diskState.remote[key]?.payloadHash == secondHash)
    precondition(diskState.pending.isEmpty && diskState.conflicts.isEmpty)
    precondition(engine!.state.saves.isEmpty)
    if scenario == "stale-fetch" {
      precondition(!applyFetchedRecord(first), "A delayed fetch replaced a newer acknowledged workbook")
      precondition(diskState.remote[key]?.payloadHash == secondHash)
    }
    if scenario == "recreated" {
      precondition(applyFetchedDeletion(id))
      try persist()
      try restart()
      precondition(applyFetchedRecord(first), "A recreated record can restart at revision one")
      precondition(diskState.remote[key]?.payloadHash == firstHash)
      return
    }
    try await enqueue(requests[0], revision: 2)
    try await enqueue(requests[1], revision: 3)
    try restart()
    precondition(diskState.pending[key]?.expectedRevision == 2, "Offline edits changed the server base")
    engine!.state.saves.remove(id)
    precondition(!applySavedRecord(first))
    precondition(engine!.state.saves == [id], "A delayed receipt stranded the latest queued edit")
    if scenario == "stale-fetch" {
      precondition(!applyFetchedRecord(first), "An old fetch must not turn an offline edit into a conflict")
      try persist()
      try restart()
      precondition(diskState.conflicts.isEmpty && engine!.state.saves == [id])
    }
    precondition(diskState.pending[key]?.metadata.revision == 4)
    precondition(diskState.remote[key]?.metadata.revision == 2)
  }

  private func otherAsset(_ request: [String: Any]) throws -> CKAsset {
    let file = payloadsURL.appendingPathComponent("other.html")
    try Data((request["portableHtml"] as! String).utf8).write(to: file)
    return CKAsset(fileURL: file)
  }
}

@main
enum QueuedChanges {
  static func main() async throws {
    let scratch = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
    let label = CommandLine.arguments[2]
    if CommandLine.arguments.count == 4 {
      let test = try QueueExercise(scratch.appendingPathComponent(label + "-session"))
      let output = try await test.request(
        FileHandle.standardInput.readDataToEndOfFile(),
        relay: scratch.appendingPathComponent("relay.record"),
        paused: CommandLine.arguments[3] == "paused"
      )
      FileHandle.standardOutput.write(output)
      return
    }
    for scenario in ["other-zone", "stale-fetch", "recreated", "collision", "deletion", "offline", "saved", "fetched", "failed", "other-device", "rejected", "removal", "restored", "missing", "zone"] {
      let test = try QueueExercise(scratch.appendingPathComponent(label + "-" + scenario))
      try await test.exercise(fixtures: scratch.appendingPathComponent("fixtures.json"), scenario: scenario)
    }
    print("PASS  \(label) native queue, zone isolation, restart, collision, offline removal, restore, delayed replies, edits, acknowledgements and rejections")
  }
}
