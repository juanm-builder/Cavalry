import CloudKit
import CryptoKit
import Foundation

// Compiled once for each device in its own file. The record, asset, field,
// validation and serialization implementations come from that app's store.
// Only disk-state bookkeeping and user-visible error reporting are stubbed.
// Include production declarations here

private enum CloudStoreError: Error { case invalidPayload }
private struct TestState {
  let pending: [String: PendingWorkbook] = [:]
}

final class RecordEndpoint {
  private let payloadsURL: URL
  private var fetchCycleHadError = false
  private let diskState = TestState()
  private var rejected = Set<String>()
  private(set) var issue: String?
  init(_ root: URL) throws {
    payloadsURL = root
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
  }

  private func setStoredIssue(code: String, message: String, details: String?, retryable: Bool, operation: String, workbookId: String?) {
    issue = code
  }
  private func setLastError(message: String, code: String, details: String, retryable: Bool, operation: String, workbookId: String?) {
    issue = code
  }
  private func setLastError(_ error: Error, fallbackCode: String, operation: String, workbookId: String?, itemID: AnyHashable?) {
    issue = fallbackCode
  }
  private func rejectRemoteRecord(_ name: String) { rejected.insert(name) }
  private func resolveRejectedRemoteRecord(_ name: String) { rejected.remove(name) }

  // Include production methods here

  func encode(_ snapshot: Snapshot, other: Snapshot, device: String) throws -> CKRecord {
    let metadata = try JSONDecoder().decode(CloudWorkbookMetadata.self, from: JSONEncoder().encode(snapshot.metadata))
    let bytes = Data(snapshot.portableHtml.utf8)
    let second = Data(other.portableHtml.utf8)
    try bytes.write(to: payloadURL("payload.html"))
    try second.write(to: payloadURL("other.html"))
    let pending = PendingWorkbook(
      metadata: metadata, payloadFile: "payload.html", payloadHash: sha256(bytes),
      expectedRevision: metadata.revision > 1 ? metadata.revision - 1 : nil)
    let zone = CKRecordZone.ID(zoneName: cavalryZoneName)
    let id = CKRecord.ID(recordName: hashedRecordName(metadata.id), zoneID: zone)
    let record = CKRecord(recordType: cavalryRecordType, recordID: id)
    populate(record, from: pending)
    let notice = CloudConflictNotice(
      id: "review-1", sourceDevice: device, detectedAt: metadata.updatedAt, baseRevision: 1,
      remoteRevision: metadata.revision, summary: "One change needs review",
      report: #"{"version":1,"conflictCount":1,"entries":[]}"#)
    populateConflictNotice(record, notice: notice)
    populateConflictPackage(record, package: StoredConflictPackage(
      noticeId: notice.id, sourcePayloadFile: "other.html", sourcePayloadHash: sha256(second),
      basePayloadFile: "payload.html", basePayloadHash: sha256(bytes)))
    return record
  }

  func verify(_ record: CKRecord, expected: Snapshot, other: Snapshot, device: String) throws {
    precondition(record.recordID.zoneID.zoneName == cavalryZoneName)
    precondition(record.recordType == cavalryRecordType && record[.name] == nil)
    precondition(record[.workbookId] == nil && record[.payloadHash] == nil)
    guard let result = decodeRemoteRecord(record),
      let notice = result.metadata.conflictNotice,
      let package = result.conflictPackage, let base = package.basePayloadFile
    else { preconditionFailure("Missing decoded data or review assets") }
    let received = try Data(contentsOf: payloadURL(result.payloadFile))
    let source = try Data(contentsOf: payloadURL(package.sourcePayloadFile))
    let original = try Data(contentsOf: payloadURL(base))
    precondition(received == Data(expected.portableHtml.utf8))
    precondition(source == Data(other.portableHtml.utf8) && original == received)
    precondition(result.metadata.id == expected.metadata.id && result.metadata.name == expected.metadata.name)
    precondition(result.metadata.currency == expected.metadata.currency && result.metadata.year == expected.metadata.year)
    precondition(result.metadata.revision == expected.metadata.revision)
    precondition(result.metadata.updatedAt == normalizedDate(expected.metadata.updatedAt))
    precondition(notice.sourceDevice == device && notice.remoteRevision == result.metadata.revision)
    precondition(notice.resolutionAvailable == true && package.noticeId == notice.id)
    precondition(!fetchCycleHadError && issue == nil && rejected.isEmpty)
    record.encryptedValues[.payloadHash] = sha256(Data("wrong bytes".utf8)) as CKRecordValue
    precondition(decodeRemoteRecord(record) == nil && issue == "cloud_snapshot_invalid")
    precondition(rejected.contains(record.recordID.recordName) && fetchCycleHadError)
    let retained = try Data(contentsOf: payloadURL(result.payloadFile))
    precondition(retained == received)
  }
}
