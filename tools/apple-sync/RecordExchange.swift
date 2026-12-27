import Foundation

struct Snapshot: Decodable {
  struct Metadata: Codable {
    let id: String
    let name: String
    let year: Int?
    let currency: String
    let revision: Int
    let updatedAt: String
  }
  let metadata: Metadata
  let portableHtml: String
}

@main
enum RecordExchange {
  static func main() throws {
    let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
    let input = try Data(contentsOf: root.appendingPathComponent("fixtures.json"))
    let snapshots = try JSONDecoder().decode([Snapshot].self, from: input)
    precondition(snapshots.count == 2 && snapshots[0].metadata.id == snapshots[1].metadata.id)
    let mac = try MacEndpoint(root.appendingPathComponent("Mac"))
    let phone = try PhoneEndpoint(root.appendingPathComponent("iPhone"))
    let fromMac = try mac.encode(snapshots[0], other: snapshots[1], device: "Mac")
    let fromPhone = try phone.encode(snapshots[1], other: snapshots[0], device: "iPhone")
    try phone.verify(fromMac, expected: snapshots[0], other: snapshots[1], device: "Mac")
    try mac.verify(fromPhone, expected: snapshots[1], other: snapshots[0], device: "iPhone")
    print("PASS  Native CKRecord in both directions, encrypted fields, CKAssets, conflict copies and corrupt data recovery")
  }
}
