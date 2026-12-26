import Foundation
import Network

// NWPathMonitor also reports unchanged routes, for example when a UI starts.
// Compare local addresses in memory as the same adapter can change networks.
struct NetworkChangeFilter<Path:Equatable> {
    private var previous: (Path,Set<Data>?)?
    mutating func changed(_ path:Path, addresses:Set<Data>?) -> Bool {
        defer { previous = (path,addresses) }
        guard let previous else { return false }
        return addresses == nil || previous.1 != addresses || previous.0 != path
    }
}

struct NetworkRoute: Equatable {
    let path:NWPath
    let interfaces:[NWInterface]
    let gateways:[NWEndpoint]

    init(_ path:NWPath) {
        self.path = path
        interfaces = path.availableInterfaces
        gateways = path.gateways
    }

    static func addresses() -> Set<Data>? {
        var start:UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&start) == 0, let start else { return nil }
        defer { freeifaddrs(start) }
        var result = Set<Data>()
        for entry in sequence(first:start,next:{ $0.pointee.ifa_next }) {
            let interface = entry.pointee
            guard let addr = interface.ifa_addr, interface.ifa_flags & UInt32(IFF_UP) != 0,
                  interface.ifa_flags & UInt32(IFF_LOOPBACK) == 0,
                  [AF_INET,AF_INET6].contains(Int32(addr.pointee.sa_family)) else { continue }
            var row = Data(String(cString:interface.ifa_name).utf8)
            row.append(0)
            row.append(Data(bytes:addr,count:Int(addr.pointee.sa_len)))
            if let mask = interface.ifa_netmask { row.append(Data(bytes:mask,count:Int(mask.pointee.sa_len))) }
            result.insert(row)
        }
        return result
    }
}

// A slow status API is not evidence that the proxy has stopped listening.
struct EnginePollState {
    private(set) var pending = false
    private(set) var failures = 0
    private(set) var issue: String?
    private var refusals = 0

    mutating func begin() -> Bool {
        guard !pending else {
            if issue == nil { issue = "响应慢" }
            return false
        }
        pending = true
        return true
    }

    mutating func finish(_ error:Error? = nil) {
        pending = false
        guard let error else {
            failures = 0
            refusals = 0
            issue = nil
            return
        }
        failures += 1
        let code = (error as? URLError)?.code
        refusals = code == .cannotConnectToHost ? refusals + 1 : 0
        if refusals >= 2 { issue = "离线" }
        else if code == .timedOut { issue = "响应超时" }
        else if error is DecodingError { issue = "状态异常" }
        else { issue = "重连中" }
    }
}

// Read the same startup configuration as the engine, once per UI launch.
enum EngineLocation {
    private struct Ports: Decodable { let dashboardPort: Int }
    static func dashboard(_ data: Data?) -> URL {
        let configured = data.flatMap { try? JSONDecoder().decode(Ports.self, from: $0) }
        let port = configured?.dashboardPort ?? 17891
        return URL(string: "http://127.0.0.1:\((1...65535).contains(port) ? port : 17891)")!
    }
    static let directory: URL = {
        if let path = ProcessInfo.processInfo.environment["CLAUDEBAN_DATA_DIR"]?.trimmingCharacters(in:.whitespacesAndNewlines),
           !path.isEmpty { return URL(fileURLWithPath:path, isDirectory:true) }
        return FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".claudeban", isDirectory:true)
    }()
    static let base = dashboard(try? Data(contentsOf:directory.appendingPathComponent("config.json")))
}
