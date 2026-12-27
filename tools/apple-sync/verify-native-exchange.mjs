import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

// Keep the two stores independent. Each compiles with its own model declarations,
// field names and production method bodies. Never construct an account or database.
function projectStore(template, source, device) {
  function extract(marker) {
    const start = source.indexOf('\n' + marker);
    assert.notEqual(start, -1, device + ' missing ' + marker);
    const close = '\n' + marker.match(/^ */)[0] + '}';
    const end = source.indexOf(close, start + marker.length);
    assert.notEqual(end, -1);
    return source.slice(start + 1, end + close.length);
  }
  const names = [
    'CloudConflictNotice',
    'CloudWorkbookMetadata',
    'RemoteWorkbook',
    'StoredConflictPackage',
    'PendingWorkbook'
  ];
  const helpers = [
    'normalizedWorkbookId',
    'normalizedName',
    'normalizedCurrency',
    'normalizedDate',
    'normalizedConflictText',
    'normalizedConflictReport',
    'sha256',
    'hashedRecordName',
    'encodeSystemFields',
    'cloudMetadata',
    'noticeWithResolutionAvailability',
    'cloudRecordValueType',
    'isoDate'
  ];
  const methods = [
    'populateConflictNotice',
    'populateConflictPackage',
    'payloadURL',
    'decodeRemoteRecord',
    'metadata',
    'conflictNotice',
    'decodeConflictPackage',
    'invalidRemoteRecordFields'
  ];
  const constants = source.match(
    /^private let (cavalryZoneName|cavalryRecordType|maximumPayloadBytes|maximumConflictReportBytes) = .+$/gm
  );
  assert.equal(constants?.length, 4);
  const declarations = [
    ...constants,
    extract('extension CKRecord.FieldKey {'),
    ...names.map((name) => extract('private struct ' + name + ':')),
    ...helpers.map((name) => extract('private func ' + name + '('))
  ];
  const bodies = [
    extract('  private func populate(_ record: CKRecord, from pending: PendingWorkbook)'),
    ...methods.map((name) => extract('  private func ' + name + '('))
  ];
  const code = template
    .replace('class RecordEndpoint', 'class ' + device + 'Endpoint')
    .replace('// Include production declarations here', () => declarations.join('\n\n'))
    .replace('  // Include production methods here', () => bodies.join('\n\n'));
  assert.doesNotMatch(code, /CKContainer|CKDatabase|CKSyncEngine/);
  return code;
}

// Compile the two native outboxes separately, using each target's real
// manifest, bridge validation, record assembly, retirement and event handlers.
function projectQueue(template, source) {
  function between(start, end) {
    const a = source.indexOf(start);
    const b = source.indexOf(end, a + 1);
    assert.ok(a >= 0 && b > a, start + ' .. ' + end);
    return source.slice(a, b);
  }
  const body = [
    between('  private func seedPendingChanges', '  private func statusResponse'),
    between('  private func perform(', '  private func setConnection('),
    between('  private func checkedStatusResponse(', '  private func stopEngineForOwnerChange('),
    between('  private func rejectRemoteRecord', '  private func retryRejectedRemoteRecords'),
    between('  private func validatePayloads', '  private func syncNow'),
    between('  private func save(', '  func handleEvent('),
    between('  private func discardObsoleteDeletes', '  private func hydrateConflictingRecord'),
    between('  private func handleFailedSave', '  private func decodeRemoteRecord'),
    between('  private func decodeRemoteRecord', '  private func recoverRemote'),
    between('  private func invalidRemoteRecordFields', '  private func emit(')
  ]
    .join('\n')
    .replaceAll(': CKSyncEngine', ': TestTransport');
  const code = [
    source.slice(0, source.indexOf('@available(iOS')),
    source.slice(source.indexOf('struct CavalryCloudKitStateFile {')),
    template.replace('  // Include store methods here', () => body)
  ].join('\n');
  assert.doesNotMatch(code, /CKContainer|CKDatabase|CKSyncEngine\(|applicationSupportDirectory/);
  return code;
}

export async function verifyNativeExchange(ios, snapshots, exercise) {
  const scratch = await mkdtemp(path.join(tmpdir(), 'cavalry-ck-records-'));
  try {
    const mac = await readFile(
      path.join(here, '../../apps/desktop/src-tauri/src/cloudkit/CavalryCloudKitStore.swift'),
      'utf8'
    );
    const phone = await readFile(
      path.join(ios, 'modules/cavalry-cloudkit/ios/CavalryCloudKitStore.swift'),
      'utf8'
    );
    const container = mac.match(/let cavalryContainerIdentifier = "([^"]+)"/)?.[1];
    assert.ok(container);
    assert.equal(phone.match(/let cavalryPrimaryContainerIdentifier = "([^"]+)"/)?.[1], container);
    const template = await readFile(path.join(here, 'RecordEndpoint.swift'), 'utf8');
    for (const [device, source] of [
      ['Mac', mac],
      ['Phone', phone]
    ]) {
      await writeFile(
        path.join(scratch, device + '.swift'),
        projectStore(template, source, device)
      );
    }
    await writeFile(path.join(scratch, 'fixtures.json'), JSON.stringify(snapshots));
    const executable = path.join(scratch, 'verify');
    const options = { cwd: scratch, stdio: 'inherit', timeout: 120000 };
    execFileSync(
      'swiftc',
      [
        '-parse-as-library',
        'Mac.swift',
        'Phone.swift',
        path.join(here, 'RecordExchange.swift'),
        '-o',
        executable
      ],
      options
    );
    execFileSync(executable, [scratch], options);
    const queue =
      (await readFile(path.join(here, 'QueueExercise.swift'), 'utf8')) +
      '\n' +
      (await readFile(path.join(here, 'SessionRelay.swift'), 'utf8'));
    const executables = {};
    for (const [device, source] of [
      ['Mac', mac],
      ['Phone', phone]
    ]) {
      const fixture = path.join(scratch, device + 'Queue.swift');
      await writeFile(fixture, projectQueue(queue, source));
      const binary = path.join(scratch, device + 'Queue');
      execFileSync('swiftc', ['-parse-as-library', fixture, '-o', binary], options);
      execFileSync(binary, [scratch, device], options);
      executables[device.toLowerCase()] = binary;
    }
    if (exercise) {
      await exercise((device, payload, paused) =>
        JSON.parse(
          execFileSync(executables[device], [scratch, device, paused ? 'paused' : 'online'], {
            cwd: scratch,
            timeout: 15000,
            maxBuffer: 32 * 1024 * 1024,
            encoding: 'utf8',
            input: JSON.stringify(payload)
          })
        )
      );
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
