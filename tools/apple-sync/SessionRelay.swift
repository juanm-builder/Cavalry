// Cold-start one native request per process. Both stores share only the
// scratch record and its independent asset. No account or network is opened.
private struct SessionReply: Encodable {
  let response: CloudKitBridgeResponse
  let listing: CloudKitBridgeResponse
  let sent: CloudWorkbookMetadata?
}

extension QueueExercise {
  func request(_ data: Data, relay: URL, paused: Bool) async throws -> Data {
    if FileManager.default.fileExists(atPath: stateURL.path) { try restart() }
    self.relay = relay
    self.paused = paused
    let request = try JSONDecoder().decode(CloudKitBridgeRequest.self, from: data)
    if !paused { try receive() }
    let response = await perform(request)
    let list = try JSONDecoder().decode(
      CloudKitBridgeRequest.self,
      from: Data(#"{"operation":"list","expectedAccountId":"isolated-test-owner"}"#.utf8)
    )
    let listing = await perform(list)
    try persist()
    return try JSONEncoder().encode(SessionReply(response: response, listing: listing, sent: sent))
  }

  private func startIfNeeded() {}
  private func setConnection(enabled: Bool) async -> CloudKitBridgeResponse {
    preconditionFailure("The test must never connect to iCloud")
  }

  private func statusResponse() async -> CloudKitBridgeResponse {
    checkedStatusResponse(await accountState())
  }

  private func syncNow() async throws {
    if paused { return }
    try receive()
    try await sendNow()
    diskState.lastSyncAt = isoDate(Date())
  }

  private func recoverRemote(workbookId: String, recordName: String) async throws -> RemoteWorkbook? {
    guard !paused else { throw CKError(.networkUnavailable) }
    try receive()
    return diskState.remote[recordName]
  }

  private func receive() throws {
    guard let relay, FileManager.default.fileExists(atPath: relay.path) else { return }
    let data = try Data(contentsOf: relay)
    let record = try NSKeyedUnarchiver.unarchivedObject(ofClass: CKRecord.self, from: data)!
    let name = record.recordID.recordName
    let revision = (record.encryptedValues[.revision] as! NSNumber).intValue
    if diskState.remote[name]?.metadata.revision == revision { return }
    let asset = (record[.payloadAsset] as! CKAsset)
    precondition(asset.fileURL != nil)
    precondition(applyFetchedRecord(record))
    precondition(diskState.remote[name]?.metadata.revision == revision)
    diskState.lastSyncAt = isoDate(Date())
  }

  private func sendNow() async throws {
    guard let relay, !paused else { return }
    for (key, item) in diskState.pending {
      precondition(sent == nil && engine!.state.saves.contains(recordID(key)))
      precondition(item.expectedRevision == diskState.remote[key]?.metadata.revision)
      let outgoing = await recordToSave(recordID(key), syncEngine: engine!)!
      let record = try makeCopy(outgoing)
      let bytes = try NSKeyedArchiver.archivedData(withRootObject: record, requiringSecureCoding: true)
      try bytes.write(to: relay, options: .atomic)
      precondition(applySavedRecord(record))
      sent = item.metadata
      diskState.lastSyncAt = isoDate(Date())
    }
  }
}
