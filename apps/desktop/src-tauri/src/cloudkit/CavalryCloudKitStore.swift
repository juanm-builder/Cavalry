import CloudKit
import CryptoKit
import Foundation
import Security

private let cavalryContainerIdentifier = "iCloud.com.juanmbuilder.cavalry"
private let cavalryEnvironmentInfoPlistKey = "CavalryCloudKitEnvironment"
// Local migration marker for CKSyncEngine's opaque state. The engine owns the
// actual database-subscription identifier; Apple recommends leaving
// Configuration.subscriptionID unset unless migrating an existing custom
// CloudKit subscription.
private let cavalrySyncStateVersion = "automatic-subscription-v2"
private let cavalryZoneName = "CavalryWorkbooksV1"
private let cavalryRecordType = "CavalryWorkbook"
private let maximumPayloadBytes = 25 * 1024 * 1024
private let maximumConflictReportBytes = 128 * 1024

private struct CloudConflictNotice: Codable, Sendable, Equatable {
  let id: String
  let sourceDevice: String
  let detectedAt: String
  let baseRevision: Int?
  let remoteRevision: Int
  let summary: String
  let report: String
  var resolutionAvailable: Bool? = nil
}

private struct CloudWorkbookMetadata: Codable, Sendable {
  let id: String
  let name: String
  let year: Int?
  let currency: String
  let revision: Int
  let updatedAt: String
  var conflict: Bool? = nil
  var pending: Bool? = nil
  var inCloud: Bool? = nil
  var conflictNotice: CloudConflictNotice? = nil
}

private struct RemoteWorkbook: Codable, Sendable {
  let metadata: CloudWorkbookMetadata
  let payloadFile: String
  let payloadHash: String
  let systemFields: Data
  let conflictPackage: StoredConflictPackage?
}

private struct StoredConflictPackage: Codable, Sendable, Equatable {
  let noticeId: String
  let sourcePayloadFile: String
  let sourcePayloadHash: String
  let basePayloadFile: String?
  let basePayloadHash: String?
}

private struct PendingWorkbook: Codable, Sendable {
  let metadata: CloudWorkbookMetadata
  let payloadFile: String
  let payloadHash: String
  var expectedRevision: Int?
  // A save already sent to CloudKit can finish after the next local edit.
  // Keep only recent fingerprints, never a second copy of the workbook.
  var earlierPayloads: [Int: String]? = nil
  // CloudKit can advance a record's change tag without advancing the workbook
  // revision (for example when another device publishes conflict details). A
  // single retry against those fresh system fields is safe; persisting the
  // count keeps an app restart from turning that bounded retry into a loop.
  var recordChangeRetryCount: Int?
}

private struct PendingConflictNoticeUpdate: Codable, Sendable, Equatable {
  let notice: CloudConflictNotice?
  let clear: Bool
  var retryCount: Int
  let conflictPackage: StoredConflictPackage?
}

private struct WorkbookConflict: Codable, Sendable {
  let remoteRevision: Int?
  let remoteDeleted: Bool
  let detectedAt: String
}

private struct CloudKitDiskState: Codable {
  var syncState: CKSyncEngine.State.Serialization?
  var subscriptionIdentifier: String?
  var accountRecordName: String?
  var zoneReady = false
  var remote: [String: RemoteWorkbook] = [:]
  var pending: [String: PendingWorkbook] = [:]
  var pendingDeletes: Set<String> = []
  var pendingDeleteWorkbookIds: [String: String]?
  var conflicts: [String: WorkbookConflict] = [:]
  var pendingConflictNotices: [String: PendingConflictNoticeUpdate]?
  var rejectedSaves: [String: String]?
  var rejectedSaveCodes: [String: String]?
  var rejectedSaveDetails: [String: String]?
  var rejectedConflictNotices: [String: String]?
  var rejectedConflictNoticeCodes: [String: String]?
  var rejectedConflictNoticeDetails: [String: String]?
  var rejectedDeletes: [String: String]?
  var rejectedDeleteCodes: [String: String]?
  var rejectedDeleteDetails: [String: String]?
  var recordRecovery: CavalryCloudKitRecordRecovery?
  var lastError: String?
  var lastErrorCode: String?
  var lastErrorDetails: String?
  var lastErrorRetryable: Bool?
  var lastErrorOperation: String?
  var lastErrorWorkbookId: String?
  var lastSyncAt: String?
}

private struct CloudKitBridgeRequest: Codable {
  let operation: String
  let workbookId: String?
  let name: String?
  let year: Int?
  let currency: String?
  let updatedAt: String?
  let portableHtml: String?
  let expectedRevision: Int?
  let conflictResolution: String?
  let conflictNotice: CloudConflictNotice?
  let conflictPortableHtml: String?
  let conflictBasePortableHtml: String?
  let conflictNoticeId: String?
  let refresh: Bool?
  let enabled: Bool?
  let expectedAccountId: String?
}

private struct CloudKitAccount: Codable, Sendable {
  let status: String
  let userId: String?
}

private struct CloudKitDownload: Codable, Sendable {
  let metadata: CloudWorkbookMetadata
  let portableHtml: String
}

private struct CloudKitConflictPackageDownload: Codable, Sendable {
  let noticeId: String
  let sourcePortableHtml: String
  let basePortableHtml: String?
}

private struct CloudKitBridgeResponse: Codable, Sendable {
  let ok: Bool
  var containerIdentifier: String?
  var cloudEnvironment: String?
  var syncPaused: Bool?
  var code: String?
  var error: String?
  var errorDetails: String?
  var retryable: Bool?
  var retryAfterSeconds: Double?
  var errorOperation: String?
  var errorWorkbookId: String?
  var conflict: Bool?
  var account: CloudKitAccount?
  var workbooks: [CloudWorkbookMetadata]?
  var workbook: CloudKitDownload?
  var conflictPackage: CloudKitConflictPackageDownload?
  var metadata: CloudWorkbookMetadata?
  var id: String?
  var pending: Bool?
  var pendingCount: Int?
  var lastSyncAt: String?

  static func success() -> Self {
    Self(ok: true)
  }

  static func failure(
    _ code: String,
    _ error: String,
    conflict: Bool = false
  ) -> Self {
    Self(
      ok: false,
      code: code,
      error: error,
      retryable: false,
      conflict: conflict ? true : nil
    )
  }
}

extension CKRecord.FieldKey {
  fileprivate static let schemaVersion = "schemaVersion"
  fileprivate static let workbookId = "workbookId"
  fileprivate static let name = "name"
  fileprivate static let year = "year"
  fileprivate static let currency = "currency"
  fileprivate static let revision = "revision"
  fileprivate static let sourceUpdatedAt = "sourceUpdatedAt"
  fileprivate static let payloadHash = "payloadHash"
  fileprivate static let payloadAsset = "payloadAsset"
  fileprivate static let conflictId = "conflictId"
  fileprivate static let conflictSourceDevice = "conflictSourceDevice"
  fileprivate static let conflictDetectedAt = "conflictDetectedAt"
  fileprivate static let conflictBaseRevision = "conflictBaseRevision"
  fileprivate static let conflictRemoteRevision = "conflictRemoteRevision"
  fileprivate static let conflictSummary = "conflictSummary"
  fileprivate static let conflictReport = "conflictReport"
  fileprivate static let conflictPackageNoticeId = "conflictPackageNoticeId"
  fileprivate static let conflictPayloadHash = "conflictPayloadHash"
  fileprivate static let conflictPayloadAsset = "conflictPayloadAsset"
  fileprivate static let conflictBasePayloadHash = "conflictBasePayloadHash"
  fileprivate static let conflictBasePayloadAsset = "conflictBasePayloadAsset"
}

// CKSyncEngine schedules its own retries. Share Apple's minimum delay between
// foreground fetches and explicit sends while new edits enter the durable outbox.
private struct CloudRequestWindow {
  private var resumeAt: Date?

  mutating func observe(_ error: Error, now: Date = Date()) {
    guard let delay = (error as NSError).userInfo[CKErrorRetryAfterKey] as? NSNumber,
      delay.doubleValue.isFinite, delay.doubleValue > 0
    else { return }
    let deadline = now.addingTimeInterval(delay.doubleValue)
    if let resumeAt, resumeAt >= deadline { return }
    resumeAt = deadline
  }

  func remaining(now: Date = Date()) -> TimeInterval? {
    guard let delay = resumeAt?.timeIntervalSince(now), delay > 0 else { return nil }
    return delay
  }

  func check(now: Date = Date()) throws {
    guard let delay = remaining(now: now) else { return }
    throw NSError(
      domain: CKErrorDomain, code: CKError.Code.requestRateLimited.rawValue,
      userInfo: [CKErrorRetryAfterKey: delay]
    )
  }
}

@available(iOS 17.0, macOS 14.0, *)
actor CavalryCloudKitStore: CKSyncEngineDelegate {
  static let shared = CavalryCloudKitStore()

  private let container = CKContainer(identifier: cavalryContainerIdentifier)
  private let cloudEnvironment: String
  private let zoneID = CKRecordZone.ID(zoneName: cavalryZoneName)
  private let rootURL: URL
  private var payloadsURL: URL
  private var stateURL: URL
  private var diskState: CloudKitDiskState
  private var lastPersistedState: Data?
  private var stateReadFailed = false
  private var legacyState: CloudKitDiskState?
  private var legacyStateReadFailed = false
  private var verifiedAccountId: String?
  private var accountStorageError: String?
  private var ownerEpoch = 0
  private var accountCheckEpoch = 0
  private var accountTask: Task<CloudKitAccount, Never>?
  private var accountTaskId: UUID?
  private var retiredPayloadFiles: Set<String> = []
  private var syncEnabled = true
  private var changingConnection = false
  private var engine: CKSyncEngine?
  private var syncTask: Task<Void, Error>?
  private var sendTask: Task<Void, Error>?
  private var requestWindow = CloudRequestWindow()
  private var fetchCycleHadError = false
  private var eventSink: (@Sendable ([String: String]) -> Void)?

  init() {
    let configuredCloudEnvironment = cavalryConfiguredCloudKitEnvironment()
    cloudEnvironment = configuredCloudEnvironment
    let applicationSupport = FileManager.default.urls(
      for: .applicationSupportDirectory,
      in: .userDomainMask
    ).first!
    rootURL = cavalryCloudKitCacheRoot(
      applicationSupport: applicationSupport,
      bundleIdentifier: Bundle.main.bundleIdentifier,
      environment: configuredCloudEnvironment
    )
    payloadsURL = rootURL.appendingPathComponent("payloads", isDirectory: true)
    stateURL = rootURL.appendingPathComponent("sync-state.json", isDirectory: false)
    syncEnabled = !FileManager.default.fileExists(
      atPath: rootURL.appendingPathComponent("disconnected").path
    )

    diskState = CloudKitDiskState()
    if configuredCloudEnvironment != "Invalid" {
      do {
        try FileManager.default.createDirectory(at: payloadsURL, withIntermediateDirectories: true)
        if FileManager.default.fileExists(atPath: stateURL.path) {
          let data = try Data(contentsOf: stateURL)
          diskState = try JSONDecoder().decode(CloudKitDiskState.self, from: data)
          lastPersistedState = data
        } else if FileManager.default.fileExists(atPath: stateURL.appendingPathExtension("previous").path) {
          let data = try Data(contentsOf: stateURL.appendingPathExtension("previous"))
          diskState = try JSONDecoder().decode(CloudKitDiskState.self, from: data)
          lastPersistedState = data
        }
      } catch {
        // Never turn a locked, unreadable, or incompatible manifest into an
        // empty library. Retain it, and recover only from a verified prior commit.
        do {
          let data = try Data(contentsOf: stateURL.appendingPathExtension("previous"))
          let recovered = try JSONDecoder().decode(CloudKitDiskState.self, from: data)
          if FileManager.default.fileExists(atPath: stateURL.path) {
            try FileManager.default.copyItem(
              at: stateURL,
              to: stateURL.appendingPathExtension("unreadable-\(UUID().uuidString)")
            )
          }
          diskState = recovered
          lastPersistedState = data
        } catch {
          stateReadFailed = true
        }
      }
    }

    legacyState = stateReadFailed ? nil : diskState
    legacyStateReadFailed = stateReadFailed
    stateReadFailed = false

    if configuredCloudEnvironment != "Invalid" {
      // The store owns this observer for its process lifetime. An engine only
      // exists for a verified owner, so it cannot observe a later sign-in
      // when Cavalry starts while the device is signed out.
      Task { [weak self] in
        let changes = NotificationCenter.default.notifications(named: .CKAccountChanged)
          .map { _ in () }
        await self?.prepareEngine()
        for await _ in changes {
          guard let self else { return }
          await self.resumeAfterAccountChange()
        }
      }
    }
  }

  func setEventSink(_ sink: (@Sendable ([String: String]) -> Void)?) {
    eventSink = sink
  }

  func request(_ rawRequest: String) async -> String {
    let response: CloudKitBridgeResponse
    do {
      let request = try JSONDecoder().decode(
        CloudKitBridgeRequest.self,
        from: Data(rawRequest.utf8)
      )
      response = await perform(request)
    } catch {
      response = .failure(
        "invalid_cloudkit_request",
        "Cavalry received an invalid CloudKit request."
      )
    }
    do {
      return String(
        data: try JSONEncoder().encode(response),
        encoding: .utf8
      ) ?? "{\"ok\":false,\"code\":\"cloudkit_encoding_failed\"}"
    } catch {
      return
        "{\"ok\":false,\"code\":\"cloudkit_encoding_failed\",\"error\":\"CloudKit could not encode its response.\"}"
    }
  }

  private func perform(_ request: CloudKitBridgeRequest) async -> CloudKitBridgeResponse {
    guard cloudEnvironment != "Invalid" else {
      return .failure(
        "cloud_configuration_invalid",
        "This Cavalry build is missing its iCloud configuration. Install the latest release to sync. Your local workbooks remain available."
      )
    }
    guard !stateReadFailed else {
      return .failure("cloud_storage_unavailable", "Cavalry could not read its saved iCloud state. Local workbooks are preserved. Restart the app to retry; no cloud data has been replaced.")
    }
    if request.operation == "set_connection" {
      guard let enabled = request.enabled else {
        return .failure("invalid_cloudkit_request", "Choose whether to connect iCloud.")
      }
      return await setConnection(enabled: enabled)
    }
    if !syncEnabled {
      if request.operation == "status" || request.operation == "sync" {
        return await statusResponse()
      }
      return .failure("icloud_disconnected", "Connect iCloud to sync this workbook.")
    }
    let account = await accountState()
    guard syncEnabled else { return accountChangedFailure() }
    let workbookOperation = !["status", "sync"].contains(request.operation)
    if workbookOperation {
      guard account.status == "available", let ownerId = verifiedAccountId,
        account.userId == ownerId, request.expectedAccountId == ownerId
      else { return accountChangedFailure() }
    }
    if account.status == "available", account.userId == verifiedAccountId {
      startIfNeeded()
    }
    let operationEpoch = ownerEpoch
    switch request.operation {
    case "status":
      // Use the identity verified above, with no intervening suspension.
      return checkedStatusResponse(account)
    case "sync":
      guard account.status == "available", account.userId == verifiedAccountId else {
        return checkedStatusResponse(account)
      }
      do {
        try await syncNow()
        guard operationEpoch == ownerEpoch, syncEnabled else { return accountChangedFailure() }
        return await statusResponse()
      } catch {
        guard operationEpoch == ownerEpoch else { return accountChangedFailure() }
        return cloudFailure(error, fallbackCode: "cloud_sync_failed")
      }
    case "list":
      if request.refresh == true {
        do {
          try await syncNow()
          guard operationEpoch == ownerEpoch else { return accountChangedFailure() }
        } catch {
          guard operationEpoch == ownerEpoch else { return accountChangedFailure() }
          // A usable cache is not proof of a successful network refresh.
          setLastError(error, fallbackCode: "cloud_list_failed", operation: "refresh")
          if diskState.remote.isEmpty {
            return cloudFailure(error, fallbackCode: "cloud_list_failed")
          }
        }
      }
      var visible = Dictionary(
        uniqueKeysWithValues: diskState.remote.map { recordName, remote in
          var metadata = remote.metadata
          metadata.inCloud = true
          return (recordName, metadata)
        }
      )
      for (recordName, pending) in diskState.pending {
        var metadata = pending.metadata
        metadata.pending = true
        metadata.inCloud = diskState.remote[recordName] != nil
        metadata.conflictNotice = diskState.remote[recordName]?.metadata.conflictNotice
        visible[recordName] = metadata
      }
      for recordName in diskState.conflicts.keys {
        guard let metadata = visible[recordName] else { continue }
        visible[recordName] = CloudWorkbookMetadata(
          id: metadata.id,
          name: metadata.name,
          year: metadata.year,
          currency: metadata.currency,
          revision: metadata.revision,
          updatedAt: metadata.updatedAt,
          conflict: true,
          pending: metadata.pending,
          inCloud: metadata.inCloud,
          conflictNotice: metadata.conflictNotice
        )
      }
      for (recordName, update) in diskState.pendingConflictNotices ?? [:] {
        guard var metadata = visible[recordName] else { continue }
        metadata.conflictNotice = update.clear ? nil : update.notice
        visible[recordName] = metadata
      }
      for recordName in diskState.pendingDeletes {
        visible.removeValue(forKey: recordName)
      }
      return CloudKitBridgeResponse(
        ok: true,
        code: diskState.lastErrorCode,
        error: diskState.lastError,
        errorDetails: diskState.lastErrorDetails,
        retryable: diskState.lastErrorRetryable,
        retryAfterSeconds: requestWindow.remaining(),
        errorOperation: diskState.lastErrorOperation,
        errorWorkbookId: diskState.lastErrorWorkbookId,
        workbooks: visible.values
          .sorted { $0.updatedAt > $1.updatedAt },
        pendingCount: diskState.pending.count + diskState.pendingDeletes.count
          + (diskState.pendingConflictNotices?.count ?? 0),
        lastSyncAt: diskState.lastSyncAt
      )
    case "download":
      return await download(workbookId: request.workbookId, refresh: request.refresh == true)
    case "download_conflict":
      return downloadConflictPackage(
        workbookId: request.workbookId,
        noticeId: request.conflictNoticeId
      )
    case "save":
      return await save(request)
    case "publish_conflict":
      return await updateConflictNotice(request, clearing: false)
    case "clear_conflict":
      return await updateConflictNotice(request, clearing: true)
    case "delete":
      return await delete(workbookId: request.workbookId)
    default:
      return .failure(
        "unsupported_cloudkit_operation",
        "Cavalry does not support that CloudKit operation."
      )
    }
  }

  // This preference is separate from owner-scoped sync state so an Apple
  // Account change or cache reset cannot silently reconnect Cavalry.
  private func setConnection(enabled: Bool) async -> CloudKitBridgeResponse {
    guard !changingConnection else {
      return .failure("cloud_operation_in_progress", "The iCloud connection is changing.")
    }
    changingConnection = true
    defer { changingConnection = false }
    let marker = rootURL.appendingPathComponent("disconnected")
    do {
      if enabled {
        // Verify the owner before re-seeding pending changes from disk.
        let account = await accountState()
        if FileManager.default.fileExists(atPath: marker.path) {
          try FileManager.default.removeItem(at: marker)
        }
        syncEnabled = true
        if account.status == "available", account.userId == verifiedAccountId {
          startIfNeeded()
        }
      } else {
        try FileManager.default.createDirectory(at: rootURL, withIntermediateDirectories: true)
        try Data().write(to: marker, options: .atomic)
        syncEnabled = false
        syncTask?.cancel()
        sendTask?.cancel()
        let stoppingEngine = engine
        await stoppingEngine?.cancelOperations()
        engine = nil
        // Keep local snapshots and pending changes for this verified owner.
        // Requests already accepted by CloudKit cannot be recalled.
      }
      emit(reason: "account_changed")
      return await statusResponse()
    } catch {
      return .failure("cloud_connection_failed", "Cavalry could not save the iCloud connection setting. Try again.")
    }
  }

  private func startIfNeeded() {
    guard !stateReadFailed, syncEnabled, cloudEnvironment != "Invalid", engine == nil,
      let verifiedAccountId, verifiedAccountId == diskState.accountRecordName else { return }
    var configuration = CKSyncEngine.Configuration(
      database: container.privateCloudDatabase,
      stateSerialization: diskState.syncState,
      delegate: self
    )
    configuration.automaticallySync = true
    let nextEngine = CKSyncEngine(configuration)
    engine = nextEngine
    seedPendingChanges(into: nextEngine)
  }

  private func seedPendingChanges(into nextEngine: CKSyncEngine) {
    guard syncEnabled, engine === nextEngine, let verifiedAccountId,
      verifiedAccountId == diskState.accountRecordName else { return }
    if !diskState.zoneReady {
      nextEngine.state.add(
        pendingDatabaseChanges: [.saveZone(CKRecordZone(zoneID: zoneID))]
      )
    }
    for recordName in diskState.pending.keys {
      nextEngine.state.add(
        pendingRecordZoneChanges: [.saveRecord(recordID(recordName))]
      )
    }
    for recordName in (diskState.pendingConflictNotices ?? [:]).keys {
      nextEngine.state.add(
        pendingRecordZoneChanges: [.saveRecord(recordID(recordName))]
      )
    }
    for recordName in diskState.pendingDeletes {
      nextEngine.state.add(
        pendingRecordZoneChanges: [.deleteRecord(recordID(recordName))]
      )
    }
  }

  private func statusResponse() async -> CloudKitBridgeResponse {
    guard syncEnabled else {
      let account = await accountState()
      var response = CloudKitBridgeResponse.success()
      response.cloudEnvironment = cloudEnvironment
      response.syncPaused = true
      response.error = accountStorageError
      let ownerId = account.status == "available" && account.userId == verifiedAccountId
        ? account.userId : nil
      response.account = CloudKitAccount(status: "disconnected", userId: ownerId)
      response.pendingCount = ownerId != nil && ownerId == diskState.accountRecordName
        ? diskState.pending.count + diskState.pendingDeletes.count + (diskState.pendingConflictNotices?.count ?? 0)
        : 0
      return response
    }
    let account = await accountState()
    // A disconnect can arrive while CloudKit is resolving the account.
    guard syncEnabled else { return await statusResponse() }
    return checkedStatusResponse(account)
  }

  private func checkedStatusResponse(_ account: CloudKitAccount) -> CloudKitBridgeResponse {
    var response = CloudKitBridgeResponse.success()
    response.retryAfterSeconds = requestWindow.remaining()
    response.containerIdentifier = cavalryContainerIdentifier
    response.cloudEnvironment = cloudEnvironment
    response.account = account
    guard account.status == "available", account.userId == verifiedAccountId else {
      if account.status == "available" {
        response.account = CloudKitAccount(status: "could_not_determine", userId: nil)
      }
      response.pendingCount = 0
      response.error = accountStorageError
      return response
    }
    response.pendingCount =
      diskState.pending.count + diskState.pendingDeletes.count
      + (diskState.pendingConflictNotices?.count ?? 0)
    response.lastSyncAt = diskState.lastSyncAt
    response.code = diskState.lastErrorCode
    response.error = diskState.lastError
    response.errorDetails = diskState.lastErrorDetails
    response.retryable = diskState.lastErrorRetryable
    response.errorOperation = diskState.lastErrorOperation
    response.errorWorkbookId = diskState.lastErrorWorkbookId
    return response
  }

  private func stopEngineForOwnerChange() {
    ownerEpoch += 1
    requestWindow = CloudRequestWindow()
    verifiedAccountId = nil
    syncTask?.cancel()
    sendTask?.cancel()
    syncTask = nil
    sendTask = nil
    let previousEngine = engine
    engine = nil
    Task { await previousEngine?.cancelOperations() }
  }

  private func resumeAfterAccountChange() async {
    // A running engine handles changes in its accountChange delegate event.
    guard syncEnabled, !changingConnection, engine == nil else { return }
    accountCheckEpoch += 1
    accountTask?.cancel()
    accountTask = nil
    accountTaskId = nil
    let epoch = accountCheckEpoch
    await prepareEngine()
    guard epoch == accountCheckEpoch, syncEnabled else { return }
    emit(reason: "account_changed")
  }

  private func prepareEngine() async {
    guard syncEnabled else { return }
    let account = await accountState()
    guard account.status == "available", account.userId == verifiedAccountId else { return }
    startIfNeeded()
  }

  private func accountState() async -> CloudKitAccount {
    if let accountTask { return await accountTask.value }
    let generation = accountCheckEpoch
    let taskId = UUID()
    let task = Task { await self.resolveAccountState(generation: generation) }
    accountTask = task
    accountTaskId = taskId
    let result = await task.value
    if accountTaskId == taskId {
      accountTask = nil
      accountTaskId = nil
    }
    return result
  }

  private func resolveAccountState(generation: Int) async -> CloudKitAccount {
    do {
      let status = try await container.accountStatus()
      guard generation == accountCheckEpoch else {
        return CloudKitAccount(status: "could_not_determine", userId: nil)
      }
      switch status {
      case .available:
        let userId = try await container.userRecordID().recordName
        guard generation == accountCheckEpoch, !userId.isEmpty else {
          return CloudKitAccount(status: "could_not_determine", userId: nil)
        }
        if verifiedAccountId != userId {
          stopEngineForOwnerChange()
          do {
            try selectOwnerStorage(userId)
          } catch {
            accountStorageError = "Cavalry could not safely open this account's saved iCloud state. Local workbooks and other account libraries are preserved. Restart Cavalry to retry."
            return CloudKitAccount(status: "could_not_determine", userId: nil)
          }
          accountStorageError = nil
          verifiedAccountId = userId
        }
        return CloudKitAccount(status: "available", userId: userId)
      case .noAccount:
        stopEngineForOwnerChange()
        return CloudKitAccount(status: "no_account", userId: nil)
      case .restricted:
        stopEngineForOwnerChange()
        return CloudKitAccount(status: "restricted", userId: nil)
      case .couldNotDetermine:
        return CloudKitAccount(status: "could_not_determine", userId: nil)
      case .temporarilyUnavailable:
        return CloudKitAccount(status: "temporarily_unavailable", userId: nil)
      @unknown default:
        return CloudKitAccount(status: "could_not_determine", userId: nil)
      }
    } catch {
      // An unknown owner or unreadable account store cannot seed CloudKit.
      return CloudKitAccount(status: "could_not_determine", userId: nil)
    }
  }

  private func selectOwnerStorage(_ ownerId: String) throws {
    let directory = CavalryCloudKitOwnerFiles.directory(root: rootURL, ownerId: ownerId)
    let nextStateURL = directory.appendingPathComponent("sync-state.json")
    let nextPayloadsURL = directory.appendingPathComponent("payloads", isDirectory: true)
    if stateURL == nextStateURL, diskState.accountRecordName == ownerId { return }
    var data = try CavalryCloudKitOwnerFiles.read(directory: directory, ownerId: ownerId) { data in
      let state = try JSONDecoder().decode(CloudKitDiskState.self, from: data)
      try self.validatePayloads(in: state, at: nextPayloadsURL)
    }
    if data == nil {
      guard !legacyStateReadFailed else { throw CloudStoreError.invalidPayload }
      var initial: CloudKitDiskState
      if let legacyState, legacyState.accountRecordName == ownerId {
        initial = legacyState
      } else {
        // Never enroll unidentified or another owner's pending work here.
        initial = CloudKitDiskState()
        initial.accountRecordName = ownerId
      }
      if initial.subscriptionIdentifier != cavalrySyncStateVersion {
        initial.syncState = nil
        initial.zoneReady = false
        initial.subscriptionIdentifier = cavalrySyncStateVersion
      }
      let encoded = try JSONEncoder().encode(initial)
      let sourcePayloads = rootURL.appendingPathComponent("payloads", isDirectory: true)
      try validatePayloads(in: initial, at: sourcePayloads)
      try CavalryCloudKitOwnerFiles.create(
        directory: directory, ownerId: ownerId, data: encoded,
        payloadFiles: referencedPayloadFiles(in: initial), sourcePayloads: sourcePayloads
      )
      data = encoded
    }
    guard let data else { throw CloudStoreError.invalidPayload }
    let nextState = try JSONDecoder().decode(CloudKitDiskState.self, from: data)
    try validatePayloads(in: nextState, at: nextPayloadsURL)
    // No asynchronous work or old engine can mutate a newly selected owner.
    diskState = nextState
    stateURL = nextStateURL
    payloadsURL = nextPayloadsURL
    lastPersistedState = data
    retiredPayloadFiles.removeAll()
    stateReadFailed = false
    try prepareRecordRecovery()
  }

  private func prepareRecordRecovery() throws {
    guard diskState.recordRecovery == nil else { return }
    // Older builds advanced CKSyncEngine's token even when decoding failed,
    // without retaining the rejected ID. Re-fetch once after this upgrade;
    // pending edits, remote payloads, and the diagnostic remain intact.
    let legacyFailure = isRemoteSnapshotIssue(diskState.lastErrorCode, diskState.lastError, diskState.lastErrorOperation)
    diskState.recordRecovery = CavalryCloudKitRecordRecovery(needsFullRefetch: legacyFailure)
    if legacyFailure { diskState.syncState = nil }
    try persist()
  }

  private func rejectRemoteRecord(_ recordName: String) {
    if diskState.recordRecovery == nil {
      diskState.recordRecovery = CavalryCloudKitRecordRecovery()
    }
    diskState.recordRecovery?.rejectedRecordNames.insert(recordName)
    diskState.recordRecovery?.nextRetryAt = Date().addingTimeInterval(60)
  }

  private func resolveRejectedRemoteRecord(_ recordName: String) {
    diskState.recordRecovery?.rejectedRecordNames.remove(recordName)
    guard isRemoteSnapshotIssue(diskState.lastErrorCode, diskState.lastError, diskState.lastErrorOperation),
      diskState.recordRecovery?.rejectedRecordNames.isEmpty == true,
      diskState.recordRecovery?.needsFullRefetch == false
    else { return }
    clearLastError(operation: diskState.lastErrorOperation, workbookId: diskState.lastErrorWorkbookId)
  }

  private func completeRecordRecoveryFetch() {
    guard !fetchCycleHadError, diskState.recordRecovery?.needsFullRefetch == true else { return }
    diskState.recordRecovery?.needsFullRefetch = false
    guard diskState.recordRecovery?.rejectedRecordNames.isEmpty == true,
      isRemoteSnapshotIssue(diskState.lastErrorCode, diskState.lastError, diskState.lastErrorOperation)
    else { return }
    clearLastError(operation: diskState.lastErrorOperation, workbookId: diskState.lastErrorWorkbookId)
  }

  private func retryRejectedRemoteRecords(
    _ recordNames: [String],
    syncEngine: CKSyncEngine,
    operationEpoch: Int
  ) async throws {
    // Explicit sync retries the durable rejection set once. Incremental fetches
    // may never return those unchanged records again. No polling or writes are
    // performed here, and the usual decoder/merge guards still apply.
    for start in stride(from: 0, to: recordNames.count, by: 100) {
      guard operationEpoch == ownerEpoch, engine === syncEngine, syncEnabled else {
        throw CancellationError()
      }
      let names = recordNames[start..<min(start + 100, recordNames.count)].filter {
        diskState.recordRecovery?.rejectedRecordNames.contains($0) == true
      }
      guard !names.isEmpty else { continue }
      let results = try await container.privateCloudDatabase.records(for: names.map(recordID))
      guard operationEpoch == ownerEpoch, engine === syncEngine, syncEnabled else {
        throw CancellationError()
      }
      var changed = false
      var deletedWorkbookIds = Set<String>()
      for name in names {
        // A normal fetch can repair this record while the retry is in flight.
        // Its older result no longer owns the cache or a deletion decision.
        guard diskState.recordRecovery?.rejectedRecordNames.contains(name) == true else { continue }
        guard let result = results[recordID(name)] else { throw CloudStoreError.invalidPayload }
        switch result {
        case .success(let record):
          guard record.recordID == recordID(name) else { throw CloudStoreError.invalidPayload }
          let applied = applyFetchedRecord(record)
          changed = applied || changed
          if applied, diskState.recordRecovery?.rejectedRecordNames.contains(name) != true,
            diskState.pending[name] != nil || diskState.pendingConflictNotices?[name] != nil {
            syncEngine.state.add(pendingRecordZoneChanges: [.saveRecord(recordID(name))])
          }
        case .failure(let error):
          guard (error as? CKError)?.code == .unknownItem else { throw error }
          let workbookId = diskState.pending[name]?.metadata.id ?? diskState.remote[name]?.metadata.id
          changed = applyFetchedDeletion(recordID(name)) || changed
          if let workbookId { deletedWorkbookIds.insert(workbookId) }
        }
      }
      try persist()
      if changed {
        if deletedWorkbookIds.isEmpty { emit(reason: "fetched") }
        else {
          for workbookId in deletedWorkbookIds.sorted() { emit(reason: "deleted", workbookId: workbookId) }
        }
      }
    }
  }

  private func validatePayloads(in state: CloudKitDiskState, at directory: URL) throws {
    var expected: [(String, String)] = state.pending.values.map { ($0.payloadFile, $0.payloadHash) }
    expected += state.remote.values.map { ($0.payloadFile, $0.payloadHash) }
    let packages = state.remote.values.compactMap(\.conflictPackage)
      + (state.pendingConflictNotices ?? [:]).values.compactMap(\.conflictPackage)
    for package in packages {
      expected.append((package.sourcePayloadFile, package.sourcePayloadHash))
      if let file = package.basePayloadFile, let hash = package.basePayloadHash {
        expected.append((file, hash))
      }
    }
    for (name, hash) in expected {
      guard name == URL(fileURLWithPath: name).lastPathComponent,
        !name.isEmpty, name != ".", name != ".."
      else { throw CloudStoreError.invalidPayload }
      let payload = try Data(contentsOf: directory.appendingPathComponent(name))
      guard payload.count <= maximumPayloadBytes, sha256(payload) == hash else {
        throw CloudStoreError.invalidPayload
      }
    }
  }

  private func accountChangedFailure() -> CloudKitBridgeResponse {
    .failure("icloud_account_changed", "The iCloud account changed. This operation stopped; saved workbooks remain attached to their original account.")
  }

  private func syncNow() async throws {
    if let syncTask {
      return try await syncTask.value
    }
    guard let engine else { throw CloudStoreError.engineUnavailable }
    try requestWindow.check()
    fetchCycleHadError = false
    let operationEpoch = ownerEpoch
    let rejectedRecordNames = diskState.recordRecovery?.reserveRetry(at: Date()) ?? []
    if !rejectedRecordNames.isEmpty { try persist() }
    let task = Task {
      try await engine.fetchChanges(.init(scope: .zoneIDs([zoneID])))
      try Task.checkCancellation()
      guard operationEpoch == ownerEpoch, self.engine === engine else { throw CancellationError() }
      try requestWindow.check()
      try await retryRejectedRemoteRecords(
        rejectedRecordNames, syncEngine: engine, operationEpoch: operationEpoch
      )
      try Task.checkCancellation()
      guard operationEpoch == ownerEpoch, self.engine === engine else { throw CancellationError() }
      try requestWindow.check()
      try await sendNow()
    }
    syncTask = task
    defer { if operationEpoch == ownerEpoch { syncTask = nil } }
    do {
      try await task.value
    } catch {
      guard operationEpoch == ownerEpoch else { throw CancellationError() }
      requestWindow.observe(error)
      throw error
    }
    try Task.checkCancellation()
    guard syncEnabled, self.engine === engine else { throw CancellationError() }
    diskState.lastSyncAt = isoDate(Date())
    // A successful fetch/send cycle can contain an item-level terminal failure
    // delivered through the delegate. Keep that diagnosis until a record save
    // actually succeeds or the user starts a new explicit save attempt.
    try persist()
  }

  private func sendNow() async throws {
    if let sendTask {
      return try await sendTask.value
    }
    guard let engine else { throw CloudStoreError.engineUnavailable }
    // Every caller has queued its changes before requesting an immediate send.
    guard requestWindow.remaining() == nil else { return }
    let options = CKSyncEngine.SendChangesOptions(scope: .zoneIDs([zoneID]))
    let task = Task { try await engine.sendChanges(options) }
    sendTask = task
    let operationEpoch = ownerEpoch
    defer { if operationEpoch == ownerEpoch { sendTask = nil } }
    do {
      try await task.value
    } catch {
      guard operationEpoch == ownerEpoch else { throw CancellationError() }
      requestWindow.observe(error)
      throw error
    }
    guard operationEpoch == ownerEpoch else { throw CancellationError() }
  }

  private func save(_ request: CloudKitBridgeRequest) async -> CloudKitBridgeResponse {
    let operationEpoch = ownerEpoch
    guard
      let workbookId = normalizedWorkbookId(request.workbookId),
      let portableHtml = request.portableHtml,
      let name = normalizedName(request.name),
      let currency = normalizedCurrency(request.currency),
      let updatedAt = normalizedDate(request.updatedAt)
    else {
      return .failure(
        "cloud_snapshot_invalid",
        "The workbook is not valid for CloudKit sync."
      )
    }
    let payload = Data(portableHtml.utf8)
    guard !payload.isEmpty, payload.count <= maximumPayloadBytes else {
      return .failure(
        "cloud_quota_exceeded",
        "The workbook is too large to sync with iCloud."
      )
    }
    if let expected = request.expectedRevision, expected < 1 || expected == Int.max {
      return .failure("invalid_revision", "The expected iCloud revision is invalid.")
    }

    let recordName = hashedRecordName(workbookId)
    // This save may have been dispatched before an offline removal. Only
    // allow a new copy once the removal has finished or failed.
    guard !diskState.pendingDeletes.contains(recordName) else {
      return .failure(
        "cloud_delete_pending",
        "Removal from iCloud is still pending. You can save this workbook to iCloud again once removal finishes."
      )
    }
    let remote = diskState.remote[recordName]
    let previousPending = diskState.pending[recordName]
    let expectedRevision = request.expectedRevision
    let explicitlyKeepingLocal = request.conflictResolution == "keep_local"
    if let conflict = diskState.conflicts[recordName] {
      let matchesReviewedState =
        conflict.remoteDeleted
        ? remote == nil && expectedRevision == nil
        : expectedRevision != nil && expectedRevision == remote?.metadata.revision
      guard explicitlyKeepingLocal && matchesReviewedState else {
        return revisionConflict()
      }
      diskState.conflicts.removeValue(forKey: recordName)
    }
    if remote?.metadata.id != workbookId {
      if remote != nil { return revisionConflict() }
    }
    if let previousPending {
      guard expectedRevision == previousPending.metadata.revision else {
        return revisionConflict()
      }
    } else {
      if let remote {
        guard expectedRevision == remote.metadata.revision else {
          return revisionConflict()
        }
      } else if expectedRevision != nil {
        return revisionConflict()
      }
    }

    var earlierPayloads = previousPending?.earlierPayloads ?? [:]
    if let previousPending {
      earlierPayloads[previousPending.metadata.revision] = previousPending.payloadHash
      if earlierPayloads.count > 8, let oldest = earlierPayloads.keys.min() {
        earlierPayloads.removeValue(forKey: oldest)
      }
    }
    let revision = (expectedRevision ?? 0) + 1
    let metadata = CloudWorkbookMetadata(
      id: workbookId,
      name: name,
      year: request.year,
      currency: currency,
      revision: revision,
      updatedAt: updatedAt
    )
    let payloadHash = sha256(payload)
    let fileName = "pending-\(recordName)-\(revision)-\(UUID().uuidString.lowercased()).html"
    do {
      try payload.write(to: payloadURL(fileName), options: [.atomic])
      removePendingPayload(recordName: recordName)
      diskState.pending[recordName] = PendingWorkbook(
        metadata: metadata,
        payloadFile: fileName,
        payloadHash: payloadHash,
        // nil is the original server base for a workbook created offline.
        expectedRevision: previousPending == nil ? expectedRevision : previousPending?.expectedRevision,
        earlierPayloads: earlierPayloads.isEmpty ? nil : earlierPayloads,
        recordChangeRetryCount: previousPending?.recordChangeRetryCount
      )
      diskState.rejectedSaves?.removeValue(forKey: recordName)
      diskState.rejectedSaveCodes?.removeValue(forKey: recordName)
      diskState.rejectedSaveDetails?.removeValue(forKey: recordName)
      clearLastError(workbookId: workbookId)
      try persist()
      guard let engine else { throw CloudStoreError.engineUnavailable }
      if !diskState.zoneReady {
        engine.state.add(
          pendingDatabaseChanges: [.saveZone(CKRecordZone(zoneID: zoneID))]
        )
      }
      engine.state.add(
        pendingRecordZoneChanges: [.saveRecord(recordID(recordName))]
      )
      emit(reason: "state_changed", workbookId: workbookId)
      do {
        try await sendNow()
        guard operationEpoch == ownerEpoch else { return accountChangedFailure() }
      } catch {
        guard operationEpoch == ownerEpoch else { return accountChangedFailure() }
        setLastError(
          error,
          fallbackCode: "cloud_upload_failed",
          operation: "upload",
          workbookId: workbookId,
          itemID: AnyHashable(recordID(recordName))
        )
        try? persist()
      }
    } catch {
      setLastError(
        error,
        fallbackCode: "cloud_upload_failed",
        operation: "upload",
        workbookId: workbookId,
        itemID: AnyHashable(recordID(recordName))
      )
      try? persist()
      return cloudFailure(
        error,
        fallbackCode: "cloud_upload_failed",
        itemID: AnyHashable(recordID(recordName))
      )
    }

    if let rejection = diskState.rejectedSaves?[recordName] {
      let rejectionCode = diskState.rejectedSaveCodes?[recordName] ?? "cloud_change_rejected"
      let rejectionDetails = diskState.rejectedSaveDetails?[recordName]
      diskState.rejectedSaves?.removeValue(forKey: recordName)
      diskState.rejectedSaveCodes?.removeValue(forKey: recordName)
      diskState.rejectedSaveDetails?.removeValue(forKey: recordName)
      try? persist()
      var response = CloudKitBridgeResponse.failure(rejectionCode, rejection)
      response.errorDetails = rejectionDetails
      response.retryable = false
      response.errorOperation = "upload"
      response.errorWorkbookId = workbookId
      return response
    }
    if diskState.conflicts[recordName] != nil { return revisionConflict() }
    if diskState.pending[recordName] != nil {
      return CloudKitBridgeResponse(ok: true, metadata: metadata, pending: true)
    }
    if diskState.remote[recordName]?.metadata.revision == revision {
      return CloudKitBridgeResponse(ok: true, metadata: metadata, pending: false)
    }
    var response = CloudKitBridgeResponse.failure(
      diskState.lastErrorCode ?? "cloud_upload_failed",
      diskState.lastError ?? "The workbook could not be queued for iCloud sync."
    )
    response.errorDetails = diskState.lastErrorDetails
    response.retryable = diskState.lastErrorRetryable ?? false
    response.errorOperation = diskState.lastErrorOperation
    response.errorWorkbookId = diskState.lastErrorWorkbookId
    return response
  }

  private func updateConflictNotice(
    _ request: CloudKitBridgeRequest,
    clearing: Bool
  ) async -> CloudKitBridgeResponse {
    let operationEpoch = ownerEpoch
    guard let workbookId = normalizedWorkbookId(request.workbookId) else {
      return .failure("invalid_workbook_id", "Choose a valid iCloud workbook.")
    }
    let recordName = hashedRecordName(workbookId)
    // This save may have been dispatched before an offline removal. Only
    // allow a new copy once the removal has finished or failed.
    guard !diskState.pendingDeletes.contains(recordName) else {
      return .failure(
        "cloud_delete_pending",
        "Removal from iCloud is still pending. You can save this workbook to iCloud again once removal finishes."
      )
    }
    guard let remote = diskState.remote[recordName], remote.metadata.id == workbookId else {
      return .failure(
        "cloud_conflict_notice_failed",
        "The iCloud workbook is not available for conflict review."
      )
    }
    let notice: CloudConflictNotice?
    var conflictPackage: StoredConflictPackage?
    if clearing {
      notice = nil
    } else {
      guard
        let requested = request.conflictNotice,
        let validated = normalizedConflictNotice(requested, workbookId: workbookId)
      else {
        return .failure(
          "cloud_conflict_notice_invalid",
          "The conflict details could not be shared safely."
        )
      }
      do {
        if let portableHtml = request.conflictPortableHtml {
          conflictPackage = try storePendingConflictPackage(
            recordName: recordName,
            noticeId: validated.id,
            sourcePortableHtml: portableHtml,
            basePortableHtml: request.conflictBasePortableHtml
          )
        }
      } catch {
        return .failure(
          "cloud_conflict_package_invalid",
          "The workbook copies needed for conflict review were invalid."
        )
      }
      notice = noticeWithResolutionAvailability(
        validated,
        resolutionAvailable: conflictPackage != nil
      )
    }

    var updates = diskState.pendingConflictNotices ?? [:]
    removePendingConflictPackage(recordName: recordName)
    updates[recordName] = PendingConflictNoticeUpdate(
      notice: notice,
      clear: clearing,
      retryCount: 0,
      conflictPackage: conflictPackage
    )
    diskState.pendingConflictNotices = updates
    if clearing { diskState.conflicts.removeValue(forKey: recordName) }
    diskState.rejectedConflictNotices?.removeValue(forKey: recordName)
    diskState.rejectedConflictNoticeCodes?.removeValue(forKey: recordName)
    diskState.rejectedConflictNoticeDetails?.removeValue(forKey: recordName)
    clearLastError(workbookId: workbookId)
    do {
      try persist()
      guard let engine else { throw CloudStoreError.engineUnavailable }
      engine.state.add(
        pendingRecordZoneChanges: [.saveRecord(recordID(recordName))]
      )
      emit(reason: "state_changed", workbookId: workbookId)
      do {
        try await sendNow()
        guard operationEpoch == ownerEpoch else { return accountChangedFailure() }
      } catch {
        guard operationEpoch == ownerEpoch else { return accountChangedFailure() }
        setLastError(
          error,
          fallbackCode: "cloud_conflict_notice_failed",
          operation: "conflict",
          workbookId: workbookId,
          itemID: AnyHashable(recordID(recordName))
        )
        try? persist()
      }
    } catch {
      return cloudFailure(
        error,
        fallbackCode: "cloud_conflict_notice_failed",
        itemID: AnyHashable(recordID(recordName))
      )
    }

    if let rejection = diskState.rejectedConflictNotices?[recordName] {
      let rejectionCode =
        diskState.rejectedConflictNoticeCodes?[recordName]
        ?? "cloud_conflict_notice_failed"
      let rejectionDetails = diskState.rejectedConflictNoticeDetails?[recordName]
      diskState.rejectedConflictNotices?.removeValue(forKey: recordName)
      diskState.rejectedConflictNoticeCodes?.removeValue(forKey: recordName)
      diskState.rejectedConflictNoticeDetails?.removeValue(forKey: recordName)
      try? persist()
      var response = CloudKitBridgeResponse.failure(rejectionCode, rejection)
      response.errorDetails = rejectionDetails
      response.retryable = false
      response.errorOperation = "conflict"
      response.errorWorkbookId = workbookId
      return response
    }
    var metadata = diskState.remote[recordName]?.metadata ?? remote.metadata
    let pending = diskState.pendingConflictNotices?[recordName] != nil
    if pending { metadata.conflictNotice = notice }
    return CloudKitBridgeResponse(ok: true, metadata: metadata, pending: pending)
  }

  private func download(
    workbookId rawWorkbookId: String?, refresh: Bool
  ) async -> CloudKitBridgeResponse {
    let operationEpoch = ownerEpoch
    guard let workbookId = normalizedWorkbookId(rawWorkbookId) else {
      return .failure("invalid_workbook_id", "Choose a valid iCloud workbook.")
    }
    let recordName = hashedRecordName(workbookId)
    if let pending = diskState.pending[recordName], pending.metadata.id == workbookId {
      do {
        let data = try Data(contentsOf: payloadURL(pending.payloadFile))
        guard data.count <= maximumPayloadBytes, sha256(data) == pending.payloadHash else {
          throw CloudStoreError.invalidPayload
        }
        guard let portableHtml = String(data: data, encoding: .utf8) else {
          throw CloudStoreError.invalidPayload
        }
        return CloudKitBridgeResponse(
          ok: true,
          workbook: CloudKitDownload(metadata: pending.metadata, portableHtml: portableHtml),
          pending: true
        )
      } catch {
        return .failure(
          "cloud_download_failed",
          "The pending iCloud workbook could not be read safely."
        )
      }
    }
    if refresh || diskState.remote[recordName]?.metadata.id != workbookId {
      do {
        _ = try await recoverRemote(workbookId: workbookId, recordName: recordName)
        guard operationEpoch == ownerEpoch else { return accountChangedFailure() }
      } catch {
        guard operationEpoch == ownerEpoch else { return accountChangedFailure() }
        return cloudFailure(
          error,
          fallbackCode: "cloud_download_failed",
          itemID: AnyHashable(recordID(recordName))
        )
      }
    }
    guard let remote = diskState.remote[recordName], remote.metadata.id == workbookId else {
      return .failure(
        "cloud_workbook_not_found",
        "That workbook is no longer in iCloud. Your copy on this device is unchanged."
      )
    }
    do {
      let data = try Data(contentsOf: payloadURL(remote.payloadFile))
      guard data.count <= maximumPayloadBytes, sha256(data) == remote.payloadHash else {
        throw CloudStoreError.invalidPayload
      }
      guard let portableHtml = String(data: data, encoding: .utf8) else {
        throw CloudStoreError.invalidPayload
      }
      diskState.conflicts.removeValue(forKey: recordName)
      try persist()
      return CloudKitBridgeResponse(
        ok: true,
        workbook: CloudKitDownload(metadata: remote.metadata, portableHtml: portableHtml)
      )
    } catch {
      return .failure(
        "cloud_download_failed",
        "The iCloud workbook could not be read safely."
      )
    }
  }

  private func downloadConflictPackage(
    workbookId rawWorkbookId: String?,
    noticeId rawNoticeId: String?
  ) -> CloudKitBridgeResponse {
    guard
      let workbookId = normalizedWorkbookId(rawWorkbookId),
      let noticeId = normalizedConflictText(rawNoticeId, maximum: 128),
      noticeId.range(of: "^[A-Za-z0-9._:-]+$", options: .regularExpression) != nil
    else {
      return .failure(
        "invalid_conflict_notice",
        "Open the latest conflict review and try again."
      )
    }
    let recordName = hashedRecordName(workbookId)
    let pendingUpdate = diskState.pendingConflictNotices?[recordName]
    let package: StoredConflictPackage?
    if pendingUpdate?.clear == false,
      pendingUpdate?.notice?.id == noticeId,
      pendingUpdate?.conflictPackage?.noticeId == noticeId
    {
      package = pendingUpdate?.conflictPackage
    } else if diskState.remote[recordName]?.metadata.id == workbookId,
      diskState.remote[recordName]?.metadata.conflictNotice?.id == noticeId,
      diskState.remote[recordName]?.conflictPackage?.noticeId == noticeId
    {
      package = diskState.remote[recordName]?.conflictPackage
    } else {
      package = nil
    }
    guard let package else {
      return .failure(
        "cloud_conflict_package_unavailable",
        "The conflict details are still syncing. Try Sync Now again in a moment."
      )
    }
    do {
      let source = try readConflictPayload(
        fileName: package.sourcePayloadFile,
        expectedHash: package.sourcePayloadHash
      )
      let base: String?
      if let fileName = package.basePayloadFile, let expectedHash = package.basePayloadHash {
        base = try readConflictPayload(fileName: fileName, expectedHash: expectedHash)
      } else if package.basePayloadFile == nil && package.basePayloadHash == nil {
        base = nil
      } else {
        throw CloudStoreError.invalidPayload
      }
      return CloudKitBridgeResponse(
        ok: true,
        conflictPackage: CloudKitConflictPackageDownload(
          noticeId: noticeId,
          sourcePortableHtml: source,
          basePortableHtml: base
        )
      )
    } catch {
      return .failure(
        "cloud_conflict_package_invalid",
        "The conflict details failed their integrity check. Sync again before resolving."
      )
    }
  }

  private func delete(workbookId rawWorkbookId: String?) async -> CloudKitBridgeResponse {
    let operationEpoch = ownerEpoch
    guard let workbookId = normalizedWorkbookId(rawWorkbookId) else {
      return .failure("invalid_workbook_id", "Choose a valid iCloud workbook.")
    }
    let recordName = hashedRecordName(workbookId)
    clearLastError(workbookId: workbookId)
    // Deletion is deliberately idempotent. A valid workbook ID is enough to
    // address its deterministic private-record name, even when this device's
    // cache is empty or an upload acknowledgement was interrupted. CloudKit's
    // unknown-item response is handled as a successful deletion below.
    removePendingPayload(recordName: recordName)
    diskState.pending.removeValue(forKey: recordName)
    removePendingConflictPackage(recordName: recordName)
    diskState.pendingConflictNotices?.removeValue(forKey: recordName)
    engine?.state.remove(
      pendingRecordZoneChanges: [.saveRecord(recordID(recordName))]
    )
    diskState.pendingDeletes.insert(recordName)
    var pendingDeleteWorkbookIds = diskState.pendingDeleteWorkbookIds ?? [:]
    pendingDeleteWorkbookIds[recordName] = workbookId
    diskState.pendingDeleteWorkbookIds = pendingDeleteWorkbookIds
    diskState.rejectedDeletes?.removeValue(forKey: recordName)
    diskState.rejectedDeleteCodes?.removeValue(forKey: recordName)
    diskState.rejectedDeleteDetails?.removeValue(forKey: recordName)
    diskState.conflicts.removeValue(forKey: recordName)
    do {
      try persist()
      guard let engine else { throw CloudStoreError.engineUnavailable }
      engine.state.add(
        pendingRecordZoneChanges: [.deleteRecord(recordID(recordName))]
      )
      emit(reason: "state_changed", workbookId: workbookId)
      do {
        try await sendNow()
        guard operationEpoch == ownerEpoch else { return accountChangedFailure() }
      } catch {
        guard operationEpoch == ownerEpoch else { return accountChangedFailure() }
        setLastError(
          error,
          fallbackCode: "cloud_delete_failed",
          operation: "delete",
          workbookId: workbookId,
          itemID: AnyHashable(recordID(recordName))
        )
        try? persist()
      }
      if let rejection = diskState.rejectedDeletes?[recordName] {
        let rejectionCode = diskState.rejectedDeleteCodes?[recordName] ?? "cloud_delete_failed"
        let rejectionDetails = diskState.rejectedDeleteDetails?[recordName]
        diskState.rejectedDeletes?.removeValue(forKey: recordName)
        diskState.rejectedDeleteCodes?.removeValue(forKey: recordName)
        diskState.rejectedDeleteDetails?.removeValue(forKey: recordName)
        try? persist()
        var response = CloudKitBridgeResponse.failure(rejectionCode, rejection)
        response.errorDetails = rejectionDetails
        response.retryable = false
        response.errorOperation = "delete"
        response.errorWorkbookId = workbookId
        return response
      }
      if diskState.pendingDeletes.contains(recordName) {
        return CloudKitBridgeResponse(ok: true, id: workbookId, pending: true)
      }
      guard diskState.remote[recordName] == nil else {
        var response = CloudKitBridgeResponse.failure(
          diskState.lastErrorCode ?? "cloud_delete_failed",
          diskState.lastError ?? "The iCloud workbook could not be removed."
        )
        response.errorDetails = diskState.lastErrorDetails
        response.retryable = diskState.lastErrorRetryable ?? false
        response.errorOperation = diskState.lastErrorOperation ?? "delete"
        response.errorWorkbookId = diskState.lastErrorWorkbookId ?? workbookId
        return response
      }
      return CloudKitBridgeResponse(ok: true, id: workbookId, pending: false)
    } catch {
      setLastError(
        error,
        fallbackCode: "cloud_delete_failed",
        operation: "delete",
        workbookId: workbookId,
        itemID: AnyHashable(recordID(recordName))
      )
      try? persist()
      return cloudFailure(
        error,
        fallbackCode: "cloud_delete_failed",
        itemID: AnyHashable(recordID(recordName))
      )
    }
  }

  func handleEvent(_ event: CKSyncEngine.Event, syncEngine: CKSyncEngine) async {
    guard engine === syncEngine else { return }
    let eventEpoch = ownerEpoch
    switch event {
    case .stateUpdate(let event):
      diskState.syncState = event.stateSerialization
      try? persist()
    case .accountChange(let event):
      let current: String?
      switch event.changeType {
      case .signIn(let currentUser):
        current = currentUser.recordName
      case .signOut:
        current = nil
      case .switchAccounts(_, let currentUser):
        current = currentUser.recordName
      @unknown default:
        return
      }
      if current != verifiedAccountId {
        accountCheckEpoch += 1
        accountTask?.cancel()
        accountTask = nil
        accountTaskId = nil
        stopEngineForOwnerChange()
        // Reverify the system account before selecting or seeding its store.
        // Same-owner startup events do not recreate CKSyncEngine.
        Task { await self.prepareEngine() }
      } else if current != nil {
        // CKSyncEngine clears its pending changes for every account event,
        // including the initial sign-in for this already-verified owner.
        // Re-seed the durable outbox without recreating the engine.
        seedPendingChanges(into: syncEngine)
      }
      emit(reason: "account_changed")
    case .fetchedDatabaseChanges(let event):
      if event.deletions.contains(where: { $0.zoneID == zoneID }) {
        let removed = clearRemoteCache()
        try? persist()
        for workbookId in removed { emit(reason: "deleted", workbookId: workbookId) }
      }
    case .fetchedRecordZoneChanges(let event):
      var changed = false
      var deletedWorkbookIds = Set<String>()
      for modification in event.modifications
      where modification.record.recordType == cavalryRecordType {
        changed = applyFetchedRecord(modification.record) || changed
      }
      for deletion in event.deletions where deletion.recordID.zoneID == zoneID {
        let recordName = deletion.recordID.recordName
        let workbookId =
          diskState.pending[recordName]?.metadata.id
          ?? diskState.remote[recordName]?.metadata.id
        let applied = applyFetchedDeletion(deletion.recordID)
        changed = applied || changed
        if applied, let workbookId {
          deletedWorkbookIds.insert(workbookId)
        }
      }
      if changed {
        diskState.lastSyncAt = isoDate(Date())
        try? persist()
        // A renderer must never infer deletion from a temporarily incomplete
        // library listing. Preserve the exact workbook identity while the
        // record is still present in the native cache and publish an explicit
        // delete signal after the refreshed cache has been persisted.
        if deletedWorkbookIds.isEmpty {
          emit(reason: "fetched")
        } else {
          for workbookId in deletedWorkbookIds.sorted() {
            emit(reason: "deleted", workbookId: workbookId)
          }
        }
      }
    case .sentDatabaseChanges(let event):
      if event.savedZones.contains(where: { $0.zoneID == zoneID }) {
        diskState.zoneReady = true
        clearLastError(operation: "zone")
      }
      if let failed = event.failedZoneSaves.first(where: { $0.zone.zoneID == zoneID }) {
        requestWindow.observe(failed.error)
        diskState.zoneReady = false
        setLastError(
          failed.error,
          fallbackCode: "cloud_zone_unavailable",
          operation: "zone",
          itemID: AnyHashable(zoneID)
        )
      }
      try? persist()
    case .sentRecordZoneChanges(let event):
      var changed = false
      for record in event.savedRecords where record.recordType == cavalryRecordType {
        changed = applySavedRecord(record) || changed
      }
      for recordID in event.deletedRecordIDs where recordID.zoneID == zoneID {
        changed = applySavedDeletion(recordID) || changed
      }
      for failure in event.failedRecordSaves
      where failure.record.recordType == cavalryRecordType && failure.record.recordID.zoneID == zoneID {
        requestWindow.observe(failure.error)
        changed = await handleFailedSave(failure, syncEngine: syncEngine) || changed
        guard eventEpoch == ownerEpoch, engine === syncEngine else { return }
      }
      for (recordID, error) in event.failedRecordDeletes where recordID.zoneID == zoneID {
        requestWindow.observe(error)
        changed = handleFailedDelete(recordID, error: error) || changed
      }
      if changed {
        diskState.lastSyncAt = isoDate(Date())
        try? persist()
        emit(reason: "sent")
      }
    case .didFetchRecordZoneChanges(let event):
      guard event.zoneID == zoneID else { return }
      if let error = event.error {
        requestWindow.observe(error)
        fetchCycleHadError = true
        setLastError(error, fallbackCode: "cloud_fetch_failed", operation: "refresh")
        try? persist()
      }
    case .didFetchChanges:
      completeRecordRecoveryFetch()
      if !fetchCycleHadError, diskState.lastErrorRetryable == true {
        clearLastError(operation: "refresh")
      }
      diskState.lastSyncAt = isoDate(Date())
      try? persist()
    case .didSendChanges:
      diskState.lastSyncAt = isoDate(Date())
      try? persist()
    case .willFetchChanges:
      fetchCycleHadError = false
    case .willFetchRecordZoneChanges, .willSendChanges:
      break
    @unknown default:
      break
    }
  }

  // One private database can contain several zones with identical record names.
  // Intersect the engine's request with the zone this store owns.
  func nextFetchChangesOptions(
    _ context: CKSyncEngine.FetchChangesContext,
    syncEngine: CKSyncEngine
  ) async -> CKSyncEngine.FetchChangesOptions {
    var options = context.options
    let active = syncEnabled && engine === syncEngine && options.scope.contains(zoneID)
    options.scope = .zoneIDs(active ? [zoneID] : [])
    return options
  }

  func nextRecordZoneChangeBatch(
    _ context: CKSyncEngine.SendChangesContext,
    syncEngine: CKSyncEngine
  ) async -> CKSyncEngine.RecordZoneChangeBatch? {
    let account = await accountState()
    guard syncEnabled, engine === syncEngine, account.status == "available",
      account.userId == verifiedAccountId else { return nil }
    let changes = changesToSend(in: syncEngine, scope: context.options.scope)
    guard !changes.isEmpty else { return nil }
    return await CKSyncEngine.RecordZoneChangeBatch(pendingChanges: changes) {
      [weak self] recordID in
      guard let self else { return nil }
      return await self.recordToSave(recordID, syncEngine: syncEngine)
    }
  }

  private func discardObsoleteDeletes(in syncEngine: CKSyncEngine) {
    // The serialized engine state can lag behind the durable outbox if
    // the app stopped between a delete receipt and the next state update.
    let obsolete = syncEngine.state.pendingRecordZoneChanges.filter { change in
      guard case let .deleteRecord(id) = change else { return false }
      return id.zoneID == zoneID && !diskState.pendingDeletes.contains(id.recordName)
    }
    if !obsolete.isEmpty {
      syncEngine.state.remove(pendingRecordZoneChanges: obsolete)
    }
  }

  private func changesToSend(
    in syncEngine: CKSyncEngine,
    scope: CKSyncEngine.SendChangesOptions.Scope
  ) -> [CKSyncEngine.PendingRecordZoneChange] {
    discardObsoleteDeletes(in: syncEngine)
    // Deletions go straight to the engine without passing through recordToSave.
    // Keep the same boundary on automatic sends and on explicitly scoped retries.
    let workbooks = CKSyncEngine.SendChangesOptions.Scope.zoneIDs([zoneID])
    return syncEngine.state.pendingRecordZoneChanges.filter {
      workbooks.contains($0) && scope.contains($0)
    }
  }

  private func recordToSave(_ recordID: CKRecord.ID, syncEngine: CKSyncEngine) async -> CKRecord? {
    guard recordID.zoneID == zoneID else { return nil }
    let account = await accountState()
    guard syncEnabled, engine === syncEngine, account.status == "available",
      account.userId == verifiedAccountId else { return nil }
    let recordName = recordID.recordName
    guard diskState.recordRecovery?.rejectedRecordNames.contains(recordName) != true else {
      syncEngine.state.remove(pendingRecordZoneChanges: [.saveRecord(recordID)])
      return nil
    }
    let pendingWorkbook = diskState.pending[recordName]
    let pendingNotice = diskState.pendingConflictNotices?[recordName]
    let workbookId = pendingWorkbook?.metadata.id ?? diskState.remote[recordName]?.metadata.id
    guard !diskState.pendingDeletes.contains(recordName),
      pendingWorkbook != nil || pendingNotice != nil else {
      engine?.state.remove(
        pendingRecordZoneChanges: [.saveRecord(recordID)]
      )
      return nil
    }
    let record: CKRecord
    if let remote = diskState.remote[recordName],
      let decoded = decodeSystemFields(remote.systemFields), decoded.recordID == recordID
    {
      record = decoded
    } else {
      guard pendingWorkbook != nil else { return nil }
      record = CKRecord(recordType: cavalryRecordType, recordID: recordID)
    }
    if let pendingWorkbook {
      guard FileManager.default.fileExists(atPath: payloadURL(pendingWorkbook.payloadFile).path)
      else {
        setLastError(
          message: "A pending iCloud workbook payload is missing.",
          code: "cloud_snapshot_invalid",
          details: "Technical code: pending_workbook_payload_missing.",
          retryable: false,
          operation: "upload",
          workbookId: workbookId
        )
        return nil
      }
      populate(record, from: pendingWorkbook)
    } else if let remote = diskState.remote[recordName] {
      guard FileManager.default.fileExists(atPath: payloadURL(remote.payloadFile).path) else {
        setLastError(
          message: "The cached iCloud workbook payload is missing.",
          code: "cloud_snapshot_invalid",
          details: "Technical code: cached_workbook_payload_missing.",
          retryable: false,
          operation: pendingNotice == nil ? "upload" : "conflict",
          workbookId: workbookId
        )
        return nil
      }
      populate(record, from: remote)
    }
    if let pendingNotice {
      if let package = pendingNotice.conflictPackage, !conflictPackageFilesExist(package) {
        setLastError(
          message: "The conflict review payload is missing.",
          code: "cloud_snapshot_invalid",
          details: "Technical code: pending_conflict_payload_missing.",
          retryable: false,
          operation: "conflict",
          workbookId: workbookId
        )
        return nil
      }
      populateConflictNotice(
        record,
        notice: pendingNotice.clear ? nil : pendingNotice.notice
      )
      populateConflictPackage(
        record,
        package: pendingNotice.clear ? nil : pendingNotice.conflictPackage
      )
    } else if let remote = diskState.remote[recordName] {
      if let package = remote.conflictPackage, !conflictPackageFilesExist(package) {
        setLastError(
          message: "The cached conflict review payload is missing.",
          code: "cloud_snapshot_invalid",
          details: "Technical code: cached_conflict_payload_missing.",
          retryable: false,
          operation: "conflict",
          workbookId: workbookId
        )
        return nil
      }
      populateConflictNotice(record, notice: remote.metadata.conflictNotice)
      populateConflictPackage(record, package: remote.conflictPackage)
    }
    return record
  }

  private func populate(_ record: CKRecord, from pending: PendingWorkbook) {
    let metadata = pending.metadata
    record[.schemaVersion] = 1 as CKRecordValue
    record.encryptedValues[.workbookId] = metadata.id as CKRecordValue
    record.encryptedValues[.name] = metadata.name as CKRecordValue
    record.encryptedValues[.year] = metadata.year.map(NSNumber.init(value:))
    record.encryptedValues[.currency] = metadata.currency as CKRecordValue
    record.encryptedValues[.revision] = NSNumber(value: metadata.revision)
    record.encryptedValues[.sourceUpdatedAt] = metadata.updatedAt as CKRecordValue
    record.encryptedValues[.payloadHash] = pending.payloadHash as CKRecordValue
    record[.payloadAsset] = CKAsset(
      fileURL: payloadURL(pending.payloadFile)
    )
  }

  private func populate(_ record: CKRecord, from remote: RemoteWorkbook) {
    let metadata = remote.metadata
    record[.schemaVersion] = 1 as CKRecordValue
    record.encryptedValues[.workbookId] = metadata.id as CKRecordValue
    record.encryptedValues[.name] = metadata.name as CKRecordValue
    record.encryptedValues[.year] = metadata.year.map(NSNumber.init(value:))
    record.encryptedValues[.currency] = metadata.currency as CKRecordValue
    record.encryptedValues[.revision] = NSNumber(value: metadata.revision)
    record.encryptedValues[.sourceUpdatedAt] = metadata.updatedAt as CKRecordValue
    record.encryptedValues[.payloadHash] = remote.payloadHash as CKRecordValue
    record[.payloadAsset] = CKAsset(fileURL: payloadURL(remote.payloadFile))
  }

  private func populateConflictNotice(
    _ record: CKRecord,
    notice: CloudConflictNotice?
  ) {
    record.encryptedValues[.conflictId] = notice?.id as CKRecordValue?
    record.encryptedValues[.conflictSourceDevice] = notice?.sourceDevice as CKRecordValue?
    record.encryptedValues[.conflictDetectedAt] = notice?.detectedAt as CKRecordValue?
    record.encryptedValues[.conflictBaseRevision] = notice?.baseRevision.map(NSNumber.init(value:))
    record.encryptedValues[.conflictRemoteRevision] = notice.map {
      NSNumber(value: $0.remoteRevision)
    }
    record.encryptedValues[.conflictSummary] = notice?.summary as CKRecordValue?
    record.encryptedValues[.conflictReport] = notice?.report as CKRecordValue?
  }

  private func populateConflictPackage(
    _ record: CKRecord,
    package: StoredConflictPackage?
  ) {
    record.encryptedValues[.conflictPackageNoticeId] = package?.noticeId as CKRecordValue?
    record.encryptedValues[.conflictPayloadHash] = package?.sourcePayloadHash as CKRecordValue?
    record[.conflictPayloadAsset] = package.map {
      CKAsset(fileURL: payloadURL($0.sourcePayloadFile))
    }
    record.encryptedValues[.conflictBasePayloadHash] = package?.basePayloadHash as CKRecordValue?
    let baseAsset: CKAsset? = package?.basePayloadFile.map {
      CKAsset(fileURL: payloadURL($0))
    }
    record[.conflictBasePayloadAsset] = baseAsset
  }

  // Only a byte-for-byte match with an earlier edit from this queue can
  // advance the server base without resolving an actual competing change.
  private func acceptEarlierEdit(_ decoded: RemoteWorkbook, recordName: String) -> Bool {
    let revision = decoded.metadata.revision
    guard var pending = diskState.pending[recordName],
      pending.metadata.id == decoded.metadata.id,
      pending.metadata.revision > revision,
      revision > (pending.expectedRevision ?? 0),
      revision > (diskState.remote[recordName]?.metadata.revision ?? 0),
      pending.earlierPayloads?[revision] == decoded.payloadHash
    else { return false }
    pending.expectedRevision = revision
    pending.recordChangeRetryCount = nil
    pending.earlierPayloads = pending.earlierPayloads?.filter { $0.key > revision }
    diskState.pending[recordName] = pending
    replaceRemote(recordName: recordName, with: decoded)
    acknowledgeConflictNoticeIfMatched(recordName: recordName, metadata: decoded.metadata)
    engine?.state.add(pendingRecordZoneChanges: [.saveRecord(recordID(recordName))])
    return true
  }

  private func isSupersededRecord(_ record: CKRecord) -> Bool {
    guard let cached = diskState.remote[record.recordID.recordName],
      let incoming = metadata(from: record), incoming.id == cached.metadata.id
    else { return false }
    // A delayed result can arrive after a newer upload or direct fetch. Compare
    // server dates when available, never the two devices' local clocks. A new
    // CloudKit record created after deletion can legitimately restart at 1.
    if let previous = decodeSystemFields(cached.systemFields),
      previous.recordID == record.recordID {
      if let old = previous.creationDate, let new = record.creationDate, old != new {
        return new < old
      }
      if let old = previous.modificationDate, let new = record.modificationDate, old != new {
        return new < old
      }
    }
    return incoming.revision < cached.metadata.revision
  }

  private func applyFetchedRecord(_ record: CKRecord) -> Bool {
    guard record.recordID.zoneID == zoneID, !isSupersededRecord(record) else { return false }
    let wasRejected = diskState.recordRecovery?.rejectedRecordNames.contains(record.recordID.recordName) == true
    guard let decoded = decodeRemoteRecord(record) else { return false }
    let recordName = record.recordID.recordName
    let hadPendingConflictNotice = diskState.pendingConflictNotices?[recordName] != nil
    acknowledgeConflictNoticeIfMatched(recordName: recordName, metadata: decoded.metadata)
    if hadPendingConflictNotice, diskState.pendingConflictNotices?[recordName] == nil {
      clearLastError(operation: "conflict", workbookId: decoded.metadata.id)
    }
    if let pending = diskState.pending[recordName] {
      if pending.metadata.revision == decoded.metadata.revision,
        pending.payloadHash == decoded.payloadHash
      {
        replaceRemote(recordName: recordName, with: decoded)
        removePendingPayload(recordName: recordName)
        diskState.pending.removeValue(forKey: recordName)
        diskState.conflicts.removeValue(forKey: recordName)
        engine?.state.remove(
          pendingRecordZoneChanges: [.saveRecord(recordID(recordName))]
        )
        if diskState.pendingConflictNotices?[recordName] != nil {
          engine?.state.add(
            pendingRecordZoneChanges: [.saveRecord(recordID(recordName))]
          )
        }
        clearLastError(operation: "upload", workbookId: decoded.metadata.id)
        return true
      }
      if acceptEarlierEdit(decoded, recordName: recordName) { return true }
      let remoteRevision = decoded.metadata.revision
      if pending.expectedRevision != remoteRevision {
        latchConflict(
          recordName: recordName,
          workbookId: pending.metadata.id,
          remoteRevision: remoteRevision,
          remoteDeleted: false
        )
      }
    }
    replaceRemote(recordName: recordName, with: decoded)
    if wasRejected, diskState.recordRecovery?.rejectedRecordNames.contains(recordName) != true,
      diskState.pending[recordName] != nil || diskState.pendingConflictNotices?[recordName] != nil {
      // An incremental fetch may repair a suspended save before its retry.
      // Restore the queue entry once the complete record validates.
      engine?.state.add(pendingRecordZoneChanges: [.saveRecord(recordID(recordName))])
    }
    return true
  }

  private func applyFetchedDeletion(_ recordID: CKRecord.ID) -> Bool {
    guard recordID.zoneID == zoneID else { return false }
    let recordName = recordID.recordName
    resolveRejectedRemoteRecord(recordName)
    if let pending = diskState.pending[recordName] {
      latchConflict(
        recordName: recordName,
        workbookId: pending.metadata.id,
        remoteRevision: nil,
        remoteDeleted: true
      )
    }
    removeRemotePayload(recordName: recordName)
    diskState.remote.removeValue(forKey: recordName)
    removePendingConflictPackage(recordName: recordName)
    diskState.pendingConflictNotices?.removeValue(forKey: recordName)
    return true
  }

  private func applySavedRecord(_ record: CKRecord) -> Bool {
    guard record.recordID.zoneID == zoneID else { return false }
    let recordName = record.recordID.recordName
    let pending = diskState.pending[recordName]
    let hadPendingConflictNotice = diskState.pendingConflictNotices?[recordName] != nil
    guard pending != nil || diskState.pendingConflictNotices?[recordName] != nil else { return false }
    if isSupersededRecord(record) {
      // A receipt may have removed the engine entry for a later local edit.
      if !diskState.pendingDeletes.contains(recordName) {
        engine?.state.add(pendingRecordZoneChanges: [.saveRecord(record.recordID)])
      }
      return false
    }
    guard let decoded = decodeRemoteRecord(record) else { return false }
    if let pending, decoded.metadata.revision != pending.metadata.revision
      || decoded.payloadHash != pending.payloadHash {
      if acceptEarlierEdit(decoded, recordName: recordName) { return true }
      retiredPayloadFiles.insert(decoded.payloadFile)
      removeConflictPackageFiles(decoded.conflictPackage)
      engine?.state.add(pendingRecordZoneChanges: [.saveRecord(recordID(recordName))])
      return false
    }
    replaceRemote(recordName: recordName, with: decoded)
    if pending != nil {
      removePendingPayload(recordName: recordName)
      diskState.pending.removeValue(forKey: recordName)
      diskState.conflicts.removeValue(forKey: recordName)
    }
    acknowledgeConflictNoticeIfMatched(recordName: recordName, metadata: decoded.metadata)
    if diskState.pendingConflictNotices?[recordName] != nil {
      engine?.state.add(
        pendingRecordZoneChanges: [.saveRecord(recordID(recordName))]
      )
    }
    if pending != nil {
      clearLastError(operation: "upload", workbookId: decoded.metadata.id)
    }
    if hadPendingConflictNotice, diskState.pendingConflictNotices?[recordName] == nil {
      clearLastError(operation: "conflict", workbookId: decoded.metadata.id)
    }
    return true
  }

  private func acknowledgeConflictNoticeIfMatched(
    recordName: String,
    metadata: CloudWorkbookMetadata
  ) {
    guard let update = diskState.pendingConflictNotices?[recordName] else { return }
    let expected = update.clear ? nil : update.notice
    guard metadata.conflictNotice == expected else { return }
    removePendingConflictPackage(recordName: recordName)
    diskState.pendingConflictNotices?.removeValue(forKey: recordName)
    if diskState.pendingConflictNotices?.isEmpty == true {
      diskState.pendingConflictNotices = nil
    }
  }

  private func applySavedDeletion(_ recordID: CKRecord.ID) -> Bool {
    guard recordID.zoneID == zoneID else { return false }
    let recordName = recordID.recordName
    // A previous delete can be acknowledged again after a restore.
    guard diskState.pendingDeletes.contains(recordName) else { return false }
    resolveRejectedRemoteRecord(recordName)
    let workbookId =
      diskState.pendingDeleteWorkbookIds?[recordName]
      ?? diskState.remote[recordName]?.metadata.id
    removeRemotePayload(recordName: recordName)
    removePendingPayload(recordName: recordName)
    diskState.remote.removeValue(forKey: recordName)
    diskState.pending.removeValue(forKey: recordName)
    removePendingConflictPackage(recordName: recordName)
    diskState.pendingConflictNotices?.removeValue(forKey: recordName)
    diskState.pendingDeletes.remove(recordName)
    diskState.pendingDeleteWorkbookIds?.removeValue(forKey: recordName)
    if diskState.pendingDeleteWorkbookIds?.isEmpty == true {
      diskState.pendingDeleteWorkbookIds = nil
    }
    diskState.conflicts.removeValue(forKey: recordName)
    diskState.rejectedDeletes?.removeValue(forKey: recordName)
    diskState.rejectedDeleteCodes?.removeValue(forKey: recordName)
    diskState.rejectedDeleteDetails?.removeValue(forKey: recordName)
    if let workbookId { clearLastError(operation: "delete", workbookId: workbookId) }
    return true
  }

  private func hydrateConflictingRecord(_ targetID: CKRecord.ID, syncEngine: CKSyncEngine) async -> Bool {
    let operationEpoch = ownerEpoch
    let recordName = targetID.recordName
    let remoteFile = diskState.remote[recordName]?.payloadFile
    let pendingFile = diskState.pending[recordName]?.payloadFile
    let pendingNotice = diskState.pendingConflictNotices?[recordName]
    func ownsLookup() -> Bool {
      guard operationEpoch == ownerEpoch, engine === syncEngine, syncEnabled else { return false }
      // Even a missing-item reply or a network error can arrive after an
      // independent fetch, local edit, deletion or completed upload.
      let edit = diskState.pending[recordName]
      let notice = diskState.pendingConflictNotices?[recordName]
      guard remoteFile == diskState.remote[recordName]?.payloadFile,
        pendingFile == edit?.payloadFile, pendingNotice == notice else {
        if (edit != nil || notice != nil),
          diskState.recordRecovery?.rejectedRecordNames.contains(recordName) != true {
          syncEngine.state.add(pendingRecordZoneChanges: [.saveRecord(targetID)])
        }
        return false
      }
      return true
    }
    do {
      let results = try await container.privateCloudDatabase.records(for: [targetID])
      guard ownsLookup() else { return false }
      guard let result = results[targetID] else { throw CloudStoreError.invalidPayload }
      switch result {
      case .success(let record):
        guard record.recordID == targetID else { throw CloudStoreError.invalidPayload }
        // Keep the newer verified base for the normal bounded change-tag retry.
        if isSupersededRecord(record) { return true }
        guard applyFetchedRecord(record),
          diskState.recordRecovery?.rejectedRecordNames.contains(recordName) != true
        else {
          // The downloaded record is truly invalid. Keep the outbox payload and
          // resume only after a later bounded read validates the cloud copy.
          syncEngine.state.remove(pendingRecordZoneChanges: [.saveRecord(targetID)])
          return false
        }
        return true
      case .failure(let error):
        if (error as? CKError)?.code == .unknownItem {
          let workbookId = diskState.remote[recordName]?.metadata.id ?? diskState.pending[recordName]?.metadata.id
          _ = applyFetchedDeletion(targetID)
          syncEngine.state.remove(pendingRecordZoneChanges: [.saveRecord(targetID)])
          try persist()
          if let workbookId { emit(reason: "deleted", workbookId: workbookId) }
          return false
        }
        throw error
      }
    } catch {
      guard ownsLookup() else { return false }
      // Retry the read later instead of retrying an upload with stale change
      // tags or discarding the durable pending edit as a false conflict.
      rejectRemoteRecord(recordName)
      syncEngine.state.remove(pendingRecordZoneChanges: [.saveRecord(targetID)])
      setLastError(
        error,
        fallbackCode: "cloud_sync_failed",
        operation: "refresh",
        workbookId: diskState.pending[recordName]?.metadata.id ?? diskState.remote[recordName]?.metadata.id,
        itemID: AnyHashable(targetID)
      )
      return false
    }
  }

  private func handleFailedSave(
    _ failure: CKSyncEngine.Event.SentRecordZoneChanges.FailedRecordSave,
    syncEngine: CKSyncEngine
  ) async -> Bool {
    let recordName = failure.record.recordID.recordName
    guard !diskState.pendingDeletes.contains(recordName),
      diskState.pending[recordName] != nil || diskState.pendingConflictNotices?[recordName] != nil
    else { return false }
    // Revision numbers can be reused when a workbook is removed and later
    // added again. A failure belongs only to the exact edit that was sent.
    if let pending = diskState.pending[recordName] {
      let sentRevision = failure.record.encryptedValues[.revision] as? NSNumber
      let sentHash = failure.record.encryptedValues[.payloadHash] as? String
      if (sentRevision != nil && sentRevision?.intValue != pending.metadata.revision)
        || (sentHash != nil && sentHash != pending.payloadHash) {
        syncEngine.state.add(pendingRecordZoneChanges: [.saveRecord(failure.record.recordID)])
        return true
      }
    }
    let workbookId =
      diskState.pending[recordName]?.metadata.id ?? diskState.remote[recordName]?.metadata.id
    let operation = diskState.pending[recordName] != nil ? "upload" : "conflict"
    let fallbackCode =
      operation == "conflict" ? "cloud_conflict_notice_failed" : "cloud_upload_failed"
    let actionableError =
      actionableCloudError(
        failure.error,
        itemID: AnyHashable(failure.record.recordID)
      ) ?? failure.error
    switch actionableError.code {
    case .serverRecordChanged:
      // A serverRecordChanged error carries metadata-only CKAssets whose
      // fileURL is nil (Apple's documented CKAsset contract). Never feed that
      // partial record to the snapshot decoder or make CAS decisions against
      // our stale cache: first download the complete authoritative record.
      guard await hydrateConflictingRecord(failure.record.recordID, syncEngine: syncEngine) else {
        return true
      }
      var shouldRetryRecord = false
      if var pending = diskState.pending[recordName] {
        let remoteRevision = diskState.remote[recordName]?.metadata.revision
        let retryCount = pending.recordChangeRetryCount ?? 0
        if pending.expectedRevision == remoteRevision, retryCount < 1 {
          // The workbook CAS still matches; only CloudKit's record change tag
          // moved. Rebuild from the freshly fetched server system fields and
          // retry exactly once instead of relatching the conflict immediately.
          pending.recordChangeRetryCount = retryCount + 1
          diskState.pending[recordName] = pending
          shouldRetryRecord = true
        } else {
          latchConflict(
            recordName: recordName,
            workbookId: pending.metadata.id,
            remoteRevision: remoteRevision,
            remoteDeleted: false
          )
        }
      }
      if var update = diskState.pendingConflictNotices?[recordName], update.retryCount < 1 {
        update.retryCount += 1
        diskState.pendingConflictNotices?[recordName] = update
        shouldRetryRecord = true
      } else {
        if diskState.pendingConflictNotices?[recordName] != nil {
          let message = "Conflict details could not be shared with your other devices."
          let code = "cloud_conflict_notice_failed"
          let details = "Technical code: conflict_notice_retry_exhausted."
          removePendingConflictPackage(recordName: recordName)
          diskState.pendingConflictNotices?.removeValue(forKey: recordName)
          setLastError(
            message: message,
            code: code,
            details: details,
            retryable: false,
            operation: "conflict",
            workbookId: workbookId
          )
          var rejected = diskState.rejectedConflictNotices ?? [:]
          rejected[recordName] = message
          diskState.rejectedConflictNotices = rejected
          var rejectedCodes = diskState.rejectedConflictNoticeCodes ?? [:]
          rejectedCodes[recordName] = code
          diskState.rejectedConflictNoticeCodes = rejectedCodes
          var rejectedDetails = diskState.rejectedConflictNoticeDetails ?? [:]
          rejectedDetails[recordName] = details
          diskState.rejectedConflictNoticeDetails = rejectedDetails
        }
      }
      if shouldRetryRecord {
        syncEngine.state.add(
          pendingRecordZoneChanges: [.saveRecord(failure.record.recordID)]
        )
      } else {
        syncEngine.state.remove(
          pendingRecordZoneChanges: [.saveRecord(failure.record.recordID)]
        )
      }
      return true
    case .zoneNotFound:
      diskState.zoneReady = false
      setLastError(
        actionableError,
        fallbackCode: "cloud_zone_unavailable",
        operation: operation,
        workbookId: workbookId
      )
      syncEngine.state.add(
        pendingDatabaseChanges: [.saveZone(CKRecordZone(zoneID: zoneID))]
      )
      syncEngine.state.add(
        pendingRecordZoneChanges: [.saveRecord(failure.record.recordID)]
      )
      return true
    case .unknownItem:
      if diskState.pendingConflictNotices?[recordName] != nil {
        let message = "The workbook was removed before its conflict details could be shared."
        let code = "cloud_conflict_notice_failed"
        let details = "Technical code: conflict_notice_workbook_missing."
        removePendingConflictPackage(recordName: recordName)
        diskState.pendingConflictNotices?.removeValue(forKey: recordName)
        setLastError(
          message: message,
          code: code,
          details: details,
          retryable: false,
          operation: "conflict",
          workbookId: workbookId
        )
        var rejected = diskState.rejectedConflictNotices ?? [:]
        rejected[recordName] = message
        diskState.rejectedConflictNotices = rejected
        var rejectedCodes = diskState.rejectedConflictNoticeCodes ?? [:]
        rejectedCodes[recordName] = code
        diskState.rejectedConflictNoticeCodes = rejectedCodes
        var rejectedDetails = diskState.rejectedConflictNoticeDetails ?? [:]
        rejectedDetails[recordName] = details
        diskState.rejectedConflictNoticeDetails = rejectedDetails
      }
      if let pending = diskState.pending[recordName], pending.expectedRevision == nil {
        syncEngine.state.add(
          pendingRecordZoneChanges: [.saveRecord(failure.record.recordID)]
        )
      } else {
        // Do not offer a cached copy of a confirmed deletion on the next
        // library read. An explicit restore must start with no server base.
        let removedId = diskState.remote[recordName]?.metadata.id ?? diskState.pending[recordName]?.metadata.id
        _ = applyFetchedDeletion(failure.record.recordID)
        syncEngine.state.remove(pendingRecordZoneChanges: [.saveRecord(failure.record.recordID)])
        if let removedId { emit(reason: "deleted", workbookId: removedId) }
      }
      return true
    case .networkFailure, .networkUnavailable, .zoneBusy, .serviceUnavailable,
      .notAuthenticated, .accountTemporarilyUnavailable, .requestRateLimited,
      .operationCancelled:
      setLastError(
        actionableError,
        fallbackCode: fallbackCode,
        operation: operation,
        workbookId: workbookId
      )
      return true
    default:
      let message = publicMessage(actionableError)
      setLastError(
        actionableError,
        fallbackCode: fallbackCode,
        operation: operation,
        workbookId: workbookId
      )
      syncEngine.state.remove(
        pendingRecordZoneChanges: [.saveRecord(failure.record.recordID)]
      )
      removePendingPayload(recordName: recordName)
      if diskState.pending[recordName] != nil {
        diskState.pending.removeValue(forKey: recordName)
        var rejectedSaves = diskState.rejectedSaves ?? [:]
        rejectedSaves[recordName] = message
        diskState.rejectedSaves = rejectedSaves
        var rejectedSaveCodes = diskState.rejectedSaveCodes ?? [:]
        rejectedSaveCodes[recordName] = publicCode(
          actionableError,
          fallbackCode: "cloud_change_rejected"
        )
        diskState.rejectedSaveCodes = rejectedSaveCodes
        var rejectedSaveDetails = diskState.rejectedSaveDetails ?? [:]
        rejectedSaveDetails[recordName] = publicDetails(actionableError)
        diskState.rejectedSaveDetails = rejectedSaveDetails
      }
      if diskState.pendingConflictNotices?[recordName] != nil {
        var rejected = diskState.rejectedConflictNotices ?? [:]
        rejected[recordName] = message
        diskState.rejectedConflictNotices = rejected
        var rejectedCodes = diskState.rejectedConflictNoticeCodes ?? [:]
        rejectedCodes[recordName] = publicCode(
          actionableError,
          fallbackCode: "cloud_conflict_notice_failed"
        )
        diskState.rejectedConflictNoticeCodes = rejectedCodes
        var rejectedDetails = diskState.rejectedConflictNoticeDetails ?? [:]
        rejectedDetails[recordName] = publicDetails(actionableError)
        diskState.rejectedConflictNoticeDetails = rejectedDetails
      }
      removePendingConflictPackage(recordName: recordName)
      diskState.pendingConflictNotices?.removeValue(forKey: recordName)
      return true
    }
  }

  private func handleFailedDelete(_ recordID: CKRecord.ID, error: CKError) -> Bool {
    guard diskState.pendingDeletes.contains(recordID.recordName) else { return false }
    let workbookId =
      diskState.pendingDeleteWorkbookIds?[recordID.recordName]
      ?? diskState.remote[recordID.recordName]?.metadata.id
    let actionableError =
      actionableCloudError(error, itemID: AnyHashable(recordID)) ?? error
    if actionableError.code == .unknownItem {
      return applySavedDeletion(recordID)
    }
    let message = publicMessage(actionableError)
    setLastError(
      actionableError,
      fallbackCode: "cloud_delete_failed",
      operation: "delete",
      workbookId: workbookId
    )
    switch actionableError.code {
    case .networkFailure, .networkUnavailable, .zoneBusy, .serviceUnavailable,
      .notAuthenticated, .accountTemporarilyUnavailable, .requestRateLimited,
      .operationCancelled:
      break
    case .zoneNotFound:
      return applySavedDeletion(recordID)
    default:
      diskState.pendingDeletes.remove(recordID.recordName)
      diskState.pendingDeleteWorkbookIds?.removeValue(forKey: recordID.recordName)
      if diskState.pendingDeleteWorkbookIds?.isEmpty == true {
        diskState.pendingDeleteWorkbookIds = nil
      }
      var rejectedDeletes = diskState.rejectedDeletes ?? [:]
      rejectedDeletes[recordID.recordName] = message
      diskState.rejectedDeletes = rejectedDeletes
      var rejectedDeleteCodes = diskState.rejectedDeleteCodes ?? [:]
      rejectedDeleteCodes[recordID.recordName] = publicCode(
        actionableError,
        fallbackCode: "cloud_delete_failed"
      )
      diskState.rejectedDeleteCodes = rejectedDeleteCodes
      var rejectedDeleteDetails = diskState.rejectedDeleteDetails ?? [:]
      rejectedDeleteDetails[recordID.recordName] = publicDetails(actionableError)
      diskState.rejectedDeleteDetails = rejectedDeleteDetails
    }
    return true
  }

  private func decodeRemoteRecord(_ record: CKRecord) -> RemoteWorkbook? {
    let recordName = record.recordID.recordName
    let recoverableWorkbookId = normalizedWorkbookId(
      record.encryptedValues[.workbookId] as? String
    )
    guard
      let metadata = metadata(from: record),
      let payloadHash = record.encryptedValues[.payloadHash] as? String,
      let asset = record[.payloadAsset] as? CKAsset,
      let assetURL = asset.fileURL
    else {
      rejectRemoteRecord(recordName)
      fetchCycleHadError = true
      setLastError(
        message: "An iCloud workbook could not be read safely. Your Mac workbooks are unchanged.",
        code: "cloud_snapshot_invalid",
        details: "CloudKit returned invalid required fields: " + invalidRemoteRecordFields(record).joined(separator: ", ") + ".",
        retryable: false,
        operation: "refresh",
        workbookId: recoverableWorkbookId
      )
      return nil
    }
    do {
      let data = try Data(contentsOf: assetURL)
      guard
        !data.isEmpty,
        data.count <= maximumPayloadBytes,
        sha256(data) == payloadHash
      else { throw CloudStoreError.invalidPayload }
      let fileName = "remote-\(recordName)-\(metadata.revision)-\(UUID().uuidString.lowercased()).html"
      try data.write(to: payloadURL(fileName), options: [.atomic])
      // A valid replacement for this exact workbook resolves a prior
      // snapshot/integrity diagnosis. Conflict assets are decoded afterward,
      // so a fresh package failure can immediately set a new scoped error.
      resolveRejectedRemoteRecord(recordName)
      let conflictPackage = decodeConflictPackage(
        from: record,
        recordName: recordName,
        noticeId: metadata.conflictNotice?.id
      )
      let resolvedMetadata = cloudMetadata(
        metadata,
        conflictResolutionAvailable: conflictPackage != nil
      )
      return RemoteWorkbook(
        metadata: resolvedMetadata,
        payloadFile: fileName,
        payloadHash: payloadHash,
        systemFields: encodeSystemFields(record),
        conflictPackage: conflictPackage
      )
    } catch {
      rejectRemoteRecord(recordName)
      fetchCycleHadError = true
      setLastError(
        error,
        fallbackCode: "cloud_snapshot_invalid",
        operation: "refresh",
        workbookId: metadata.id,
        itemID: AnyHashable(record.recordID)
      )
      return nil
    }
  }

  private func recoverRemote(
    workbookId: String,
    recordName: String
  ) async throws -> RemoteWorkbook? {
    let operationEpoch = ownerEpoch
    let targetRecordID = recordID(recordName)
    let previousFile = diskState.remote[recordName]?.payloadFile
    try requestWindow.check()
    let results: [CKRecord.ID: Result<CKRecord, Error>]
    do {
      results = try await container.privateCloudDatabase.records(for: [targetRecordID])
    } catch {
      guard operationEpoch == ownerEpoch else { throw CancellationError() }
      requestWindow.observe(error)
      throw error
    }
    // A concurrent edit or newer fetch outranks a stale response to this lookup.
    guard operationEpoch == ownerEpoch, syncEnabled,
      previousFile == diskState.remote[recordName]?.payloadFile,
      diskState.pending[recordName] == nil, !diskState.pendingDeletes.contains(recordName)
    else { throw CancellationError() }
    // An omitted result is ambiguous. Only unknownItem proves deletion.
    guard let result = results[targetRecordID] else { throw CloudStoreError.invalidPayload }
    switch result {
    case .success(let record):
      guard record.recordID == targetRecordID, !isSupersededRecord(record),
        let decoded = decodeRemoteRecord(record),
        decoded.metadata.id == workbookId
      else { throw CloudStoreError.invalidPayload }
      replaceRemote(recordName: recordName, with: decoded)
      try persist()
      return decoded
    case .failure(let error):
      if (error as? CKError)?.code == .unknownItem {
        if previousFile != nil {
          _ = applyFetchedDeletion(targetRecordID)
          try persist()
        }
        return nil
      }
      requestWindow.observe(error)
      throw error
    }
  }

  private func invalidRemoteRecordFields(_ record: CKRecord) -> [String] {
    var failures: [String] = []
    if record.recordType != cavalryRecordType { failures.append("recordType") }
    let id = normalizedWorkbookId(record.encryptedValues[.workbookId] as? String)
    let checks: [(CKRecord.FieldKey, Bool)] = [
      (.workbookId, id != nil),
      (.name, normalizedName(record.encryptedValues[.name] as? String) != nil),
      (.currency, normalizedCurrency(record.encryptedValues[.currency] as? String) != nil),
      (.revision, (record.encryptedValues[.revision] as? NSNumber)?.intValue ?? 0 > 0),
      (.sourceUpdatedAt, normalizedDate(record.encryptedValues[.sourceUpdatedAt] as? String) != nil),
      (.payloadHash, record.encryptedValues[.payloadHash] is String)
    ]
    for (key, valid) in checks where !valid {
      // Report schema/type information only, never workbook values or account IDs.
      failures.append("\(key)[encrypted:\(cloudRecordValueType(record.encryptedValues[key])),standard:\(cloudRecordValueType(record[key]))]")
    }
    if let id, hashedRecordName(id) != record.recordID.recordName {
      failures.append("recordName[identity mismatch]")
    }
    if let asset = record[.payloadAsset] as? CKAsset {
      if asset.fileURL == nil { failures.append("payloadAsset[file unavailable]") }
    } else {
      failures.append("payloadAsset[\(cloudRecordValueType(record[.payloadAsset]))]")
    }
    return failures
  }

  private func metadata(from record: CKRecord) -> CloudWorkbookMetadata? {
    guard
      record.recordType == cavalryRecordType,
      let workbookId = normalizedWorkbookId(
        record.encryptedValues[.workbookId] as? String
      ),
      let name = normalizedName(record.encryptedValues[.name] as? String),
      let currency = normalizedCurrency(
        record.encryptedValues[.currency] as? String
      ),
      let revisionNumber = record.encryptedValues[.revision] as? NSNumber,
      let updatedAt = normalizedDate(
        record.encryptedValues[.sourceUpdatedAt] as? String
      )
    else { return nil }
    let revision = revisionNumber.intValue
    guard
      revision > 0,
      hashedRecordName(workbookId) == record.recordID.recordName
    else { return nil }
    let year = (record.encryptedValues[.year] as? NSNumber)?.intValue
    let notice = conflictNotice(from: record)
    return CloudWorkbookMetadata(
      id: workbookId,
      name: name,
      year: year,
      currency: currency,
      revision: revision,
      updatedAt: updatedAt,
      conflictNotice: notice
    )
  }

  private func conflictNotice(from record: CKRecord) -> CloudConflictNotice? {
    guard
      let id = normalizedConflictText(
        record.encryptedValues[.conflictId] as? String,
        maximum: 128
      ),
      let sourceDevice = normalizedConflictText(
        record.encryptedValues[.conflictSourceDevice] as? String,
        maximum: 40
      ),
      let detectedAt = normalizedDate(
        record.encryptedValues[.conflictDetectedAt] as? String
      ),
      let remoteRevisionNumber = record.encryptedValues[.conflictRemoteRevision] as? NSNumber,
      let summary = normalizedConflictText(
        record.encryptedValues[.conflictSummary] as? String,
        maximum: 240
      ),
      let report = normalizedConflictReport(
        record.encryptedValues[.conflictReport] as? String
      )
    else { return nil }
    let remoteRevision = remoteRevisionNumber.intValue
    guard remoteRevision > 0 else { return nil }
    let baseRevision = (record.encryptedValues[.conflictBaseRevision] as? NSNumber)?.intValue
    return CloudConflictNotice(
      id: id,
      sourceDevice: sourceDevice,
      detectedAt: detectedAt,
      baseRevision: baseRevision.flatMap { $0 > 0 ? $0 : nil },
      remoteRevision: remoteRevision,
      summary: summary,
      report: report,
      resolutionAvailable: false
    )
  }

  private func decodeConflictPackage(
    from record: CKRecord,
    recordName: String,
    noticeId: String?
  ) -> StoredConflictPackage? {
    guard
      let noticeId,
      let packageNoticeId = normalizedConflictText(
        record.encryptedValues[.conflictPackageNoticeId] as? String,
        maximum: 128
      ),
      packageNoticeId == noticeId,
      let sourceHash = record.encryptedValues[.conflictPayloadHash] as? String,
      let sourceAsset = record[.conflictPayloadAsset] as? CKAsset,
      let sourceURL = sourceAsset.fileURL
    else { return nil }
    let baseHash = record.encryptedValues[.conflictBasePayloadHash] as? String
    let baseAsset = record[.conflictBasePayloadAsset] as? CKAsset
    guard (baseHash == nil) == (baseAsset == nil) else { return nil }
    do {
      let sourceData = try Data(contentsOf: sourceURL)
      guard
        !sourceData.isEmpty,
        sourceData.count <= maximumPayloadBytes,
        sha256(sourceData) == sourceHash
      else { throw CloudStoreError.invalidPayload }
      let noticeHash = String(sha256(Data(noticeId.utf8)).prefix(20))
      let sourceFile = "remote-conflict-\(recordName)-\(noticeHash)-\(UUID().uuidString.lowercased())-source.html"
      try sourceData.write(to: payloadURL(sourceFile), options: [.atomic])

      var baseFile: String?
      if let baseHash, let baseURL = baseAsset?.fileURL {
        let baseData = try Data(contentsOf: baseURL)
        guard
          !baseData.isEmpty,
          baseData.count <= maximumPayloadBytes,
          sha256(baseData) == baseHash
        else { throw CloudStoreError.invalidPayload }
        let fileName = "remote-conflict-\(recordName)-\(noticeHash)-\(UUID().uuidString.lowercased())-base.html"
        try baseData.write(to: payloadURL(fileName), options: [.atomic])
        baseFile = fileName
      }
      return StoredConflictPackage(
        noticeId: noticeId,
        sourcePayloadFile: sourceFile,
        sourcePayloadHash: sourceHash,
        basePayloadFile: baseFile,
        basePayloadHash: baseHash
      )
    } catch {
      rejectRemoteRecord(recordName)
      fetchCycleHadError = true
      setLastError(
        message: "The shared conflict details failed their integrity check.",
        code: "cloud_snapshot_invalid",
        details: "Technical code: shared_conflict_payload_integrity_failed.",
        retryable: false,
        operation: "refresh",
        workbookId: normalizedWorkbookId(record.encryptedValues[.workbookId] as? String)
      )
      return nil
    }
  }

  private func latchConflict(
    recordName: String,
    workbookId: String,
    remoteRevision: Int?,
    remoteDeleted: Bool
  ) {
    diskState.conflicts[recordName] = WorkbookConflict(
      remoteRevision: remoteRevision,
      remoteDeleted: remoteDeleted,
      detectedAt: isoDate(Date())
    )
    removePendingPayload(recordName: recordName)
    diskState.pending.removeValue(forKey: recordName)
    engine?.state.remove(
      pendingRecordZoneChanges: [.saveRecord(recordID(recordName))]
    )
    if diskState.pendingConflictNotices?[recordName] != nil {
      engine?.state.add(
        pendingRecordZoneChanges: [.saveRecord(recordID(recordName))]
      )
    }
    emit(reason: "conflict", workbookId: workbookId)
  }

  private func revisionConflict() -> CloudKitBridgeResponse {
    .failure(
      "workbook_revision_conflict",
      "This workbook changed on another device. Review the iCloud copy before replacing either version.",
      conflict: true
    )
  }

  @discardableResult
  private func clearRemoteCache() -> [String] {
    // A removed zone is a deletion of its existing records. Treating the
    // cached edits as new uploads would silently recreate deleted workbooks.
    diskState.zoneReady = false
    let known = diskState.remote.mapValues { $0.metadata.id }
    for recordName in known.keys {
      _ = applyFetchedDeletion(recordID(recordName))
    }
    // A new workbook created while offline has no record in the removed zone.
    if !diskState.pending.isEmpty {
      engine?.state.add(pendingDatabaseChanges: [.saveZone(CKRecordZone(zoneID: zoneID))])
    }
    return known.values.sorted()
  }

  private func replaceRemote(recordName: String, with remote: RemoteWorkbook) {
    if let previous = diskState.remote[recordName] {
      if previous.payloadFile != remote.payloadFile {
        retiredPayloadFiles.insert(previous.payloadFile)
      }
      removeConflictPackageFiles(
        previous.conflictPackage,
        except: remote.conflictPackage
      )
    }
    diskState.remote[recordName] = remote
  }

  private func removeRemotePayload(recordName: String) {
    guard let remote = diskState.remote[recordName] else { return }
    retiredPayloadFiles.insert(remote.payloadFile)
    removeConflictPackageFiles(remote.conflictPackage)
  }

  private func removePendingPayload(recordName: String) {
    guard let file = diskState.pending[recordName]?.payloadFile else { return }
    retiredPayloadFiles.insert(file)
  }

  private func removePendingConflictPackage(recordName: String) {
    removeConflictPackageFiles(
      diskState.pendingConflictNotices?[recordName]?.conflictPackage
    )
  }

  private func removeConflictPackageFiles(
    _ package: StoredConflictPackage?,
    except retained: StoredConflictPackage? = nil
  ) {
    guard let package else { return }
    let retainedFiles = Set(
      [retained?.sourcePayloadFile, retained?.basePayloadFile].compactMap { $0 }
    )
    for fileName in [package.sourcePayloadFile, package.basePayloadFile].compactMap({ $0 })
    where !retainedFiles.contains(fileName) {
      retiredPayloadFiles.insert(fileName)
    }
  }

  private func storePendingConflictPackage(
    recordName: String,
    noticeId: String,
    sourcePortableHtml: String,
    basePortableHtml: String?
  ) throws -> StoredConflictPackage {
    let sourceData = Data(sourcePortableHtml.utf8)
    guard !sourceData.isEmpty, sourceData.count <= maximumPayloadBytes else {
      throw CloudStoreError.invalidPayload
    }
    let baseData = basePortableHtml.map { Data($0.utf8) }
    if let baseData {
      guard !baseData.isEmpty, baseData.count <= maximumPayloadBytes else {
        throw CloudStoreError.invalidPayload
      }
    }
    let noticeHash = String(sha256(Data(noticeId.utf8)).prefix(20))
    let generation = UUID().uuidString.lowercased()
    let sourceFile = "pending-conflict-\(recordName)-\(noticeHash)-\(generation)-source.html"
    let baseFile = baseData.map { _ in
      "pending-conflict-\(recordName)-\(noticeHash)-\(generation)-base.html"
    }
    do {
      try sourceData.write(to: payloadURL(sourceFile), options: [.atomic])
      if let baseData, let baseFile {
        try baseData.write(to: payloadURL(baseFile), options: [.atomic])
      }
      return StoredConflictPackage(
        noticeId: noticeId,
        sourcePayloadFile: sourceFile,
        sourcePayloadHash: sha256(sourceData),
        basePayloadFile: baseFile,
        basePayloadHash: baseData.map(sha256)
      )
    } catch {
      try? FileManager.default.removeItem(at: payloadURL(sourceFile))
      if let baseFile { try? FileManager.default.removeItem(at: payloadURL(baseFile)) }
      throw error
    }
  }

  private func readConflictPayload(
    fileName: String,
    expectedHash: String
  ) throws -> String {
    let data = try Data(contentsOf: payloadURL(fileName))
    guard
      !data.isEmpty,
      data.count <= maximumPayloadBytes,
      sha256(data) == expectedHash,
      let value = String(data: data, encoding: .utf8)
    else { throw CloudStoreError.invalidPayload }
    return value
  }

  private func conflictPackageFilesExist(_ package: StoredConflictPackage) -> Bool {
    guard FileManager.default.fileExists(atPath: payloadURL(package.sourcePayloadFile).path) else {
      return false
    }
    if let baseFile = package.basePayloadFile {
      return FileManager.default.fileExists(atPath: payloadURL(baseFile).path)
    }
    return package.basePayloadHash == nil
  }

  private func payloadURL(_ fileName: String) -> URL {
    payloadsURL.appendingPathComponent(fileName, isDirectory: false)
  }

  private func recordID(_ recordName: String) -> CKRecord.ID {
    CKRecord.ID(recordName: recordName, zoneID: zoneID)
  }

  private func referencedPayloadFiles(in state: CloudKitDiskState) -> Set<String> {
    var files = Set(state.pending.values.map(\.payloadFile))
    files.formUnion(state.remote.values.map(\.payloadFile))
    let packages = state.remote.values.compactMap(\.conflictPackage)
      + (state.pendingConflictNotices ?? [:]).values.compactMap(\.conflictPackage)
    for package in packages {
      files.insert(package.sourcePayloadFile)
      if let base = package.basePayloadFile { files.insert(base) }
    }
    return files
  }

  private func persist() throws {
    guard !stateReadFailed, cloudEnvironment != "Invalid" else {
      throw CloudStoreError.invalidPayload
    }
    let data = try JSONEncoder().encode(diskState)
    var retainedFiles = referencedPayloadFiles(in: diskState)
    if let previous = lastPersistedState {
      let previousState = try JSONDecoder().decode(CloudKitDiskState.self, from: previous)
      retainedFiles.formUnion(referencedPayloadFiles(in: previousState))
    }
    try CavalryCloudKitStateFile.commit(
      data: data,
      previousData: lastPersistedState,
      stateURL: stateURL,
      payloadsURL: payloadsURL,
      retainedFiles: retainedFiles,
      retiredFiles: &retiredPayloadFiles
    )
    lastPersistedState = data
  }

  private func clearLastError(
    operation: String? = nil,
    workbookId: String? = nil
  ) {
    if let operation, diskState.lastErrorOperation != operation { return }
    if let workbookId, diskState.lastErrorWorkbookId != workbookId { return }
    diskState.lastError = nil
    diskState.lastErrorCode = nil
    diskState.lastErrorDetails = nil
    diskState.lastErrorRetryable = nil
    diskState.lastErrorOperation = nil
    diskState.lastErrorWorkbookId = nil
  }

  private func setLastError(
    _ error: Error,
    fallbackCode: String,
    operation: String,
    workbookId: String? = nil,
    itemID: AnyHashable? = nil
  ) {
    let diagnosedError: Error = actionableCloudError(error, itemID: itemID) ?? error
    setLastError(
      message: publicMessage(diagnosedError),
      code: publicCode(diagnosedError, fallbackCode: fallbackCode),
      details: publicDetails(diagnosedError),
      retryable: isRetryable(diagnosedError),
      operation: operation,
      workbookId: workbookId
    )
  }

  private func setLastError(
    message: String,
    code: String,
    details: String,
    retryable: Bool,
    operation: String,
    workbookId: String? = nil
  ) {
    if
      ["refresh", "zone"].contains(operation),
      diskState.lastErrorRetryable == false,
      diskState.lastErrorOperation != operation
    {
      // A background read/zone problem must not overwrite an actionable
      // terminal mutation failure that the user still needs to resolve.
      return
    }
    diskState.lastError = message
    diskState.lastErrorCode = code
    diskState.lastErrorDetails = details
    diskState.lastErrorRetryable = retryable
    diskState.lastErrorOperation = operation
    diskState.lastErrorWorkbookId = workbookId
  }

  private func emit(reason: String, workbookId: String? = nil) {
    var payload = ["reason": reason]
    if let workbookId { payload["workbookId"] = workbookId }
    eventSink?(payload)
  }
}

// Owner storage is independent from CloudKit so migration, isolation, and
// failure boundaries can be tested without accessing a user's account.
struct CavalryCloudKitOwnerFiles {
  enum StorageError: Error { case invalidOwner, invalidManifest, invalidPayload, existingDestination }

  static func directory(root: URL, ownerId: String) -> URL {
    root.appendingPathComponent("accounts", isDirectory: true)
      .appendingPathComponent(sha256(Data(ownerId.utf8)), isDirectory: true)
  }

  static func validateOwner(_ data: Data, ownerId: String) throws {
    guard !ownerId.isEmpty,
      let value = try JSONSerialization.jsonObject(with: data) as? [String: Any],
      value["accountRecordName"] as? String == ownerId
    else { throw StorageError.invalidOwner }
  }

  static func read(
    directory: URL,
    ownerId: String,
    validate: (Data) throws -> Void
  ) throws -> Data? {
    let manifest = directory.appendingPathComponent("sync-state.json")
    let previous = manifest.appendingPathExtension("previous")
    guard FileManager.default.fileExists(atPath: directory.path) else { return nil }
    var primaryFailure: Error?
    for candidate in [manifest, previous] {
      guard FileManager.default.fileExists(atPath: candidate.path) else { continue }
      do {
        let data = try Data(contentsOf: candidate)
        try validateOwner(data, ownerId: ownerId)
        try validate(data)
        if candidate == previous, FileManager.default.fileExists(atPath: manifest.path) {
          // Keep the unreadable original before the next verified commit.
          try FileManager.default.copyItem(
            at: manifest, to: manifest.appendingPathExtension("unreadable-\(UUID().uuidString)")
          )
        }
        return data
      } catch { primaryFailure = primaryFailure ?? error }
    }
    // An existing incomplete directory must not become a blank account.
    throw primaryFailure ?? StorageError.invalidManifest
  }

  static func create(
    directory: URL,
    ownerId: String,
    data: Data,
    payloadFiles: Set<String>,
    sourcePayloads: URL,
    writeData: (Data, URL) throws -> Void = { data, url in
      try data.write(to: url, options: [.atomic])
    }
  ) throws {
    try validateOwner(data, ownerId: ownerId)
    let parent = directory.deletingLastPathComponent()
    try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true)
    guard !FileManager.default.fileExists(atPath: directory.path) else {
      throw StorageError.existingDestination
    }
    let staging = parent.appendingPathComponent(".migrating-\(UUID().uuidString)", isDirectory: true)
    let targetPayloads = staging.appendingPathComponent("payloads", isDirectory: true)
    try FileManager.default.createDirectory(at: targetPayloads, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: staging) }
    for name in payloadFiles {
      guard name == URL(fileURLWithPath: name).lastPathComponent,
        name != ".", name != "..", !name.isEmpty
      else { throw StorageError.invalidPayload }
      let original = try Data(contentsOf: sourcePayloads.appendingPathComponent(name))
      let target = targetPayloads.appendingPathComponent(name)
      try writeData(original, target)
      guard try Data(contentsOf: target) == original else { throw StorageError.invalidPayload }
    }
    let manifest = staging.appendingPathComponent("sync-state.json")
    try writeData(data, manifest)
    guard try Data(contentsOf: manifest) == data else { throw StorageError.invalidManifest }
    // The directory becomes discoverable only after every copied payload and
    // its manifest have been written and read back. Legacy files stay intact.
    try FileManager.default.moveItem(at: staging, to: directory)
  }
}

// File commit is separate from CloudKit/account state so its crash boundaries
// can be exercised on temporary directories without contacting iCloud.
struct CavalryCloudKitStateFile {
  static func commit(
    data: Data,
    previousData: Data?,
    stateURL: URL,
    payloadsURL: URL,
    retainedFiles: Set<String>,
    retiredFiles: inout Set<String>,
    writeData: (Data, URL) throws -> Void = { data, url in
      try data.write(to: url, options: [.atomic])
    }
  ) throws {
    try FileManager.default.createDirectory(at: payloadsURL, withIntermediateDirectories: true)
    if let previousData {
      try writeData(previousData, stateURL.appendingPathExtension("previous"))
    }
    try writeData(data, stateURL)
    // No retirement can run before both manifests are committed. Protect all
    // files referenced by either manifest so the previous commit can be opened.
    for file in retiredFiles.subtracting(retainedFiles) {
      do {
        try FileManager.default.removeItem(at: payloadsURL.appendingPathComponent(file))
        retiredFiles.remove(file)
      } catch {
        // A later commit can retry cleanup; failure cannot discard a workbook.
      }
    }
  }
}

private enum CloudStoreError: Error {
  case engineUnavailable
  case invalidPayload
}

private func noticeWithResolutionAvailability(
  _ notice: CloudConflictNotice,
  resolutionAvailable: Bool
) -> CloudConflictNotice {
  CloudConflictNotice(
    id: notice.id,
    sourceDevice: notice.sourceDevice,
    detectedAt: notice.detectedAt,
    baseRevision: notice.baseRevision,
    remoteRevision: notice.remoteRevision,
    summary: notice.summary,
    report: notice.report,
    resolutionAvailable: resolutionAvailable
  )
}

private func cloudMetadata(
  _ metadata: CloudWorkbookMetadata,
  conflictResolutionAvailable: Bool
) -> CloudWorkbookMetadata {
  CloudWorkbookMetadata(
    id: metadata.id,
    name: metadata.name,
    year: metadata.year,
    currency: metadata.currency,
    revision: metadata.revision,
    updatedAt: metadata.updatedAt,
    conflict: metadata.conflict,
    pending: metadata.pending,
    inCloud: metadata.inCloud,
    conflictNotice: metadata.conflictNotice.map {
      noticeWithResolutionAvailability(
        $0,
        resolutionAvailable: conflictResolutionAvailable
      )
    }
  )
}

// CKSyncEngine tokens, downloaded assets and pending changes belong to one
// app installation and environment. Keep the original Mac app's paths stable.
func cavalryCloudKitCacheRoot(
  applicationSupport: URL, bundleIdentifier: String?, environment: String
) -> URL {
  let bundle = bundleIdentifier ?? "com.juanmbuilder.cavalry.mac.unbundled"
  let cache = applicationSupport
    .appendingPathComponent(bundle, isDirectory: true)
    .appendingPathComponent("CloudKit", isDirectory: true)
  if environment == "Development" { return cache }
  return cache
    .appendingPathComponent("environments", isDirectory: true)
    .appendingPathComponent(environment == "Production" ? "production" : "invalid", isDirectory: true)
}

private func cavalryConfiguredCloudKitEnvironment() -> String {
  // CloudKit uses the signed entitlement, not our Info.plist. Resolve the same
  // environment before choosing a cache directory or displaying an identity,
  // including when an app was re-signed with a different environment.
  if let task = SecTaskCreateFromSelf(nil),
    let signed = SecTaskCopyValueForEntitlement(
      task,
      "com.apple.developer.icloud-container-environment" as CFString,
      nil
    ) as? String
  {
    return signed == "Development" || signed == "Production" ? signed : "Invalid"
  }
  // Unsigned development/test tools can still use an explicit configuration;
  // never guess Production when the setting is absent or malformed.
  guard let configured = Bundle.main.object(
    forInfoDictionaryKey: cavalryEnvironmentInfoPlistKey
  ) as? String,
    configured == "Development" || configured == "Production"
  else { return "Invalid" }
  return configured
}

private func normalizedWorkbookId(_ value: String?) -> String? {
  guard let value else { return nil }
  let normalized = value.trimmingCharacters(in: .whitespacesAndNewlines)
  guard
    normalized == value,
    !normalized.isEmpty,
    normalized.utf8.count <= 128,
    normalized.range(of: "^[A-Za-z0-9._:-]+$", options: .regularExpression) != nil
  else { return nil }
  return normalized
}

private func normalizedName(_ value: String?) -> String? {
  let normalized = (value ?? "")
    .replacingOccurrences(
      of: "[\\u{0000}-\\u{001F}\\u{007F}]", with: " ", options: .regularExpression
    )
    .trimmingCharacters(in: .whitespacesAndNewlines)
  guard !normalized.isEmpty else { return nil }
  return String(normalized.prefix(160))
}

private func normalizedCurrency(_ value: String?) -> String? {
  let normalized = (value ?? "")
    .trimmingCharacters(in: .whitespacesAndNewlines)
    .uppercased()
  guard normalized.range(of: "^[A-Z]{3,12}$", options: .regularExpression) != nil else {
    return nil
  }
  return normalized
}

private func normalizedDate(_ value: String?) -> String? {
  let normalized = (value ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
  guard !normalized.isEmpty, normalized.count <= 64 else { return nil }

  let fractionalFormatter = ISO8601DateFormatter()
  fractionalFormatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  let standardFormatter = ISO8601DateFormatter()
  if fractionalFormatter.date(from: normalized) != nil
    || standardFormatter.date(from: normalized) != nil {
    return normalized
  }
  // Earlier Web Services writers accepted Date.parse input unchanged. Its
  // ISO date-only form has defined UTC semantics, and an explicit-zone date
  // with a space separator is equally unambiguous. Read those existing
  // records without weakening identity or payload validation. Datetimes with
  // no zone, locale-dependent dates, and arbitrary strings remain rejected.
  if normalized.range(of: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$", options: .regularExpression) != nil {
    let candidate = normalized + "T00:00:00Z"
    guard let date = standardFormatter.date(from: candidate),
      standardFormatter.string(from: date).hasPrefix(normalized + "T")
    else { return nil }
    return candidate
  }
  if normalized.range(
    of: "^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,9})?(Z|[+-][0-9]{2}:?[0-9]{2})$",
    options: .regularExpression
  ) != nil {
    let candidate = normalized.replacingOccurrences(of: " ", with: "T")
    if fractionalFormatter.date(from: candidate) != nil
      || standardFormatter.date(from: candidate) != nil {
      return candidate
    }
  }
  return nil
}

private func normalizedConflictText(
  _ value: String?,
  maximum: Int
) -> String? {
  let normalized = (value ?? "")
    .replacingOccurrences(of: "[\\u0000-\\u001F\\u007F]", with: " ", options: .regularExpression)
    .trimmingCharacters(in: .whitespacesAndNewlines)
  guard !normalized.isEmpty, normalized.count <= maximum else { return nil }
  return normalized
}

private func normalizedConflictReport(_ value: String?) -> String? {
  guard let value, !value.isEmpty else { return nil }
  let data = Data(value.utf8)
  guard data.count <= maximumConflictReportBytes else { return nil }
  guard
    let decoded = try? JSONSerialization.jsonObject(with: data),
    decoded is [String: Any]
  else { return nil }
  return value
}

private func normalizedConflictNotice(
  _ notice: CloudConflictNotice,
  workbookId: String
) -> CloudConflictNotice? {
  guard
    let id = normalizedConflictText(notice.id, maximum: 128),
    id.range(of: "^[A-Za-z0-9._:-]+$", options: .regularExpression) != nil,
    let sourceDevice = normalizedConflictText(notice.sourceDevice, maximum: 40),
    let detectedAt = normalizedDate(notice.detectedAt),
    notice.remoteRevision > 0,
    notice.baseRevision == nil || notice.baseRevision! > 0,
    let summary = normalizedConflictText(notice.summary, maximum: 240),
    let report = normalizedConflictReport(notice.report),
    let reportData = report.data(using: .utf8),
    let reportObject = try? JSONSerialization.jsonObject(with: reportData) as? [String: Any],
    reportObject["workbookId"] as? String == workbookId
  else { return nil }
  return CloudConflictNotice(
    id: id,
    sourceDevice: sourceDevice,
    detectedAt: detectedAt,
    baseRevision: notice.baseRevision,
    remoteRevision: notice.remoteRevision,
    summary: summary,
    report: report,
    resolutionAvailable: notice.resolutionAvailable == true
  )
}

private func hashedRecordName(_ workbookId: String) -> String {
  "workbook_" + sha256(Data(workbookId.utf8))
}

private func sha256(_ data: Data) -> String {
  SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

private func isoDate(_ date: Date) -> String {
  ISO8601DateFormatter().string(from: date)
}

private func encodeSystemFields(_ record: CKRecord) -> Data {
  let archiver = NSKeyedArchiver(requiringSecureCoding: true)
  record.encodeSystemFields(with: archiver)
  archiver.finishEncoding()
  return archiver.encodedData
}

private func decodeSystemFields(_ data: Data) -> CKRecord? {
  do {
    let unarchiver = try NSKeyedUnarchiver(forReadingFrom: data)
    unarchiver.requiresSecureCoding = true
    defer { unarchiver.finishDecoding() }
    return CKRecord(coder: unarchiver)
  } catch {
    return nil
  }
}

private func cloudFailure(
  _ error: Error,
  fallbackCode: String,
  itemID: AnyHashable? = nil
) -> CloudKitBridgeResponse {
  let diagnosedError: Error = actionableCloudError(error, itemID: itemID) ?? error
  if (diagnosedError as? CKError)?.code == .serverRecordChanged {
    return .failure(
      "workbook_revision_conflict",
      "This workbook changed on another device. Review the iCloud copy before replacing either version.",
      conflict: true
    )
  }
  var response = CloudKitBridgeResponse.failure(
    publicCode(diagnosedError, fallbackCode: fallbackCode),
    publicMessage(diagnosedError)
  )
  response.errorDetails = publicDetails(diagnosedError)
  response.retryable = isRetryable(diagnosedError)
  if let delay = (diagnosedError as NSError).userInfo[CKErrorRetryAfterKey] as? NSNumber,
    delay.doubleValue.isFinite, delay.doubleValue > 0 {
    response.retryAfterSeconds = delay.doubleValue
  }
  return response
}

// CKSyncEngine reports a batch as `partialFailure`, while the actionable code
// lives on the failed record. Always unwrap that record error before deciding
// whether an operation can be retried or needs a database deployment.
private func actionableCloudError(
  _ error: Error,
  itemID: AnyHashable? = nil
) -> CKError? {
  guard var cloudError = error as? CKError else { return nil }
  for _ in 0..<4 where cloudError.code == .partialFailure {
    guard let partialErrors = cloudError.partialErrorsByItemID else { break }
    let nestedError: Error?
    if let itemID, let itemError = partialErrors[itemID] {
      nestedError = itemError
    } else if partialErrors.count == 1 {
      nestedError = partialErrors.values.first
    } else {
      // A multi-item wrapper must never borrow another record's diagnosis.
      // Callers handling a record pass its exact CKRecord.ID above.
      nestedError = nil
    }
    guard let nestedCloudError = nestedError as? CKError else { break }
    cloudError = nestedCloudError
  }
  return cloudError
}

private func publicCode(_ error: Error, fallbackCode: String) -> String {
  guard let cloudError = actionableCloudError(error) else { return fallbackCode }
  switch cloudError.code {
  case .notAuthenticated, .accountTemporarilyUnavailable:
    return "icloud_account_unavailable"
  case .quotaExceeded, .limitExceeded:
    return "cloud_quota_exceeded"
  case .serverRejectedRequest where cavalryConfiguredCloudKitEnvironment() == "Production":
    return "cloud_database_update_required"
  case .missingEntitlement, .badContainer, .badDatabase:
    return "icloud_configuration_error"
  case .permissionFailure, .managedAccountRestricted:
    return "icloud_access_denied"
  case .invalidArguments, .constraintViolation, .referenceViolation:
    return "cloud_record_invalid"
  case .assetFileNotFound, .assetFileModified, .assetNotAvailable:
    return "cloud_asset_unavailable"
  case .serverRecordChanged:
    return "workbook_revision_conflict"
  default:
    return fallbackCode
  }
}

private func publicDetails(_ error: Error) -> String {
  guard let cloudError = actionableCloudError(error) else {
    switch error {
    case CloudStoreError.engineUnavailable:
      return "Technical code: cloud_sync_engine_unavailable."
    case CloudStoreError.invalidPayload:
      return "Technical code: cloud_snapshot_integrity_failed."
    default:
      return "Technical code: cloud_request_failed."
    }
  }
  switch cloudError.code {
  case .serverRejectedRequest where cavalryConfiguredCloudKitEnvironment() == "Production":
    return
      "Technical code: CKError.serverRejectedRequest. The current CavalryWorkbook schema must be deployed to the Production CloudKit database."
  case .partialFailure:
    return "Technical code: CKError.partialFailure. CloudKit did not provide an item-level error."
  case .missingEntitlement:
    return "Technical code: CKError.missingEntitlement."
  case .badContainer:
    return "Technical code: CKError.badContainer."
  case .badDatabase:
    return "Technical code: CKError.badDatabase."
  case .permissionFailure:
    return "Technical code: CKError.permissionFailure."
  case .managedAccountRestricted:
    return "Technical code: CKError.managedAccountRestricted."
  case .invalidArguments:
    return "Technical code: CKError.invalidArguments."
  case .constraintViolation:
    return "Technical code: CKError.constraintViolation."
  case .referenceViolation:
    return "Technical code: CKError.referenceViolation."
  case .notAuthenticated:
    return "Technical code: CKError.notAuthenticated."
  case .accountTemporarilyUnavailable:
    return "Technical code: CKError.accountTemporarilyUnavailable."
  case .quotaExceeded:
    return "Technical code: CKError.quotaExceeded."
  case .limitExceeded:
    return "Technical code: CKError.limitExceeded."
  case .networkUnavailable:
    return "Technical code: CKError.networkUnavailable."
  case .networkFailure:
    return "Technical code: CKError.networkFailure."
  case .serviceUnavailable:
    return "Technical code: CKError.serviceUnavailable."
  case .zoneBusy:
    return "Technical code: CKError.zoneBusy."
  case .requestRateLimited:
    return "Technical code: CKError.requestRateLimited."
  case .serverRecordChanged:
    return "Technical code: CKError.serverRecordChanged."
  default:
    return "Technical CloudKit code: \(cloudError.code.rawValue)."
  }
}

private func isRetryable(_ error: Error) -> Bool {
  guard let cloudError = actionableCloudError(error) else {
    if case CloudStoreError.engineUnavailable = error { return true }
    return false
  }
  switch cloudError.code {
  case .networkFailure, .networkUnavailable, .zoneBusy, .serviceUnavailable,
    .accountTemporarilyUnavailable, .requestRateLimited, .operationCancelled,
    .serverResponseLost, .zoneNotFound:
    return true
  default:
    return false
  }
}

private func publicMessage(_ error: Error) -> String {
  guard let cloudError = actionableCloudError(error) else {
    switch error {
    case CloudStoreError.engineUnavailable:
      return "The iCloud sync engine is not available yet."
    case CloudStoreError.invalidPayload:
      return "The iCloud workbook failed its integrity check."
    default:
      return "iCloud sync is temporarily unavailable. Cavalry will try again automatically."
    }
  }
  switch cloudError.code {
  case .notAuthenticated:
    return "Sign in to iCloud in Apple Settings to sync Cavalry."
  case .networkUnavailable, .networkFailure:
    return "Cavalry is offline. Your changes are saved locally and will sync later."
  case .quotaExceeded, .limitExceeded:
    return "Your iCloud storage cannot accept this workbook right now."
  case .serverRejectedRequest where cavalryConfiguredCloudKitEnvironment() == "Production":
    return
      "iCloud needs a Cavalry database update before it can save this workbook. Your Mac copy is safe."
  case .missingEntitlement, .badContainer, .badDatabase:
    return "This Cavalry build cannot access its iCloud container. Your Mac copy is safe."
  case .permissionFailure, .managedAccountRestricted:
    return "This Apple Account cannot save Cavalry workbooks to iCloud. Your Mac copy is safe."
  case .invalidArguments, .constraintViolation, .referenceViolation:
    return "iCloud rejected this workbook snapshot. Your Mac copy is safe."
  case .serverRecordChanged:
    return "This workbook changed on another device. Review both versions before continuing."
  case .accountTemporarilyUnavailable, .serviceUnavailable, .zoneBusy,
    .requestRateLimited:
    return "iCloud is temporarily unavailable. Cavalry will retry automatically."
  default:
    return "iCloud sync could not finish. Your local workbook is unchanged."
  }
}

// Codable state lives inside the verified owner's manifest. An absent value is
// the one-time migration boundary for releases that discarded rejected IDs.
struct CavalryCloudKitRecordRecovery: Codable {
  var rejectedRecordNames: Set<String> = []
  var needsFullRefetch = false
  var nextRetryAt: Date?

  mutating func reserveRetry(at now: Date) -> [String] {
    guard !rejectedRecordNames.isEmpty, nextRetryAt == nil || nextRetryAt! <= now else { return [] }
    nextRetryAt = now.addingTimeInterval(60)
    return rejectedRecordNames.sorted()
  }
}

private func cloudRecordValueType(_ value: Any?) -> String {
  guard let value else { return "missing" }
  switch value {
  case is String: return "String"
  case is NSNumber: return "Number"
  case is Data: return "Bytes"
  case is CKAsset: return "Asset"
  case is Date: return "Date"
  default: return "unsupported"
  }
}

private func isRemoteSnapshotIssue(_ code: String?, _ message: String?, _ operation: String?) -> Bool {
  guard code == "cloud_snapshot_invalid", let message else { return false }
  // Older manifests have no record ID. Their fixed user-safe messages identify
  // remote decoding failures, including failures recorded during an upload.
  // Missing local queued payloads must never be cleared by a successful fetch.
  return message.hasPrefix("An iCloud workbook")
    || message.hasPrefix("The shared conflict details")
    || (operation == "refresh" && message == "The iCloud workbook failed its integrity check.")
}
