import Foundation
import Darwin

// Reviewed Desktop builds use snapshot v11, discovery v1 and start-turn v2.
// Version changes require a fresh read-only compatibility check before enabling dispatch.
enum DesktopCompatibility {
    static func supports(version: String?, build: String?) -> Bool {
        switch (version, build) {
        case ("26.930.61225", "13232"), ("26.1002.52244", "13536"): true
        default: false
        }
    }
}

struct DesktopAutomation: DesktopAutomating {
    let applicationURL: URL
    init(applicationURL: URL = URL(fileURLWithPath: "/Applications/ChatGPT.app")) {
        self.applicationURL = applicationURL
    }

    func inspect(threadID: String, home: URL) async throws -> AutomationTaskSnapshot {
        try await Task.detached {
            let connection = try DesktopIPC(home: home, applicationURL: applicationURL)
            return try connection.snapshot(threadID: threadID)
        }.value
    }

    func inspectDiagnostics(threadID: String, home: URL) async throws -> [String: String] {
        try await Task.detached {
            let connection = try DesktopIPC(home: home, applicationURL: applicationURL)
            _ = try connection.snapshot(threadID: threadID)
            return connection.diagnostics()
        }.value
    }

    func resume(threadID: String, home: URL, expected: AutomationTaskSnapshot, messageID: String, authorize: @escaping @Sendable () async throws -> Void) async throws -> String {
        let task = Task.detached {
            let connection = try DesktopIPC(home: home, applicationURL: applicationURL)
            guard try connection.snapshot(threadID: threadID) == expected, expected.state == .quotaLimited else {
                throw DesktopAutomationError.changed
            }
            // Pending stream events invalidate the snapshot. Never dispatch through a missed patch.
            try await authorize()
            guard !Task.isCancelled else { throw DesktopAutomationError.changed }
            try connection.requireQuiet()
            let reply = try connection.request("thread-follower-start-turn", version: 2, params: [
                "conversationId": threadID,
                "turnStart": ["request": [
                    "threadId": threadID,
                    "clientUserMessageId": messageID,
                    "input": [["type": "text", "text": "Continue the unfinished work in this conversation. Check current progress first, preserve the original scope and permissions, and do not repeat completed steps. If finished or awaiting a user decision, stop and explain.", "text_elements": []]],
                ]],
            ], target: connection.owner)
            guard let turn = reply["result"]?["result"]?["turn"]?["id"]?.stringValue, !turn.isEmpty else {
                throw DesktopAutomationError.uncertain
            }
            return turn
        }
        return try await withTaskCancellationHandler {
            try await task.value
        } onCancel: {
            task.cancel()
        }
    }
}

enum DesktopAutomationError: LocalizedError {
    case unavailable, unsupported, changed, uncertain, duplicate
    var errorDescription: String? {
        switch self {
        case .unavailable: "Desktop connection unavailable. Keep the selected chat open."
        case .unsupported: "Desktop version or state is unsupported; automation stopped."
        case .changed: "Chat state changed; no continuation was sent."
        case .uncertain: "Delivery is unconfirmed; automatic retry is disabled."
        case .duplicate: "This action was already claimed."
        }
    }
}

/// A private, bounded Unix socket connection. Never logs raw states, errors or credentials.
private final class DesktopIPC {
    private var fd: Int32 = -1
    private var clientID = "initializing-client"
    fileprivate var owner: String?
    private var threadID: String?
    private var state: JSONValue?
    private var revision: Int?
    private let timeout: TimeInterval = 5
    private let maximumFrame = 32 * 1024 * 1024

    init(home: URL, applicationURL: URL) throws {
        let plist = try Data(contentsOf: applicationURL.appending(path: "Contents/Info.plist"))
        guard let info = try PropertyListSerialization.propertyList(from: plist, format: nil) as? [String: Any],
              info["CFBundleIdentifier"] as? String == "com.openai.codex",
              DesktopCompatibility.supports(version: info["CFBundleShortVersionString"] as? String,
                                            build: info["CFBundleVersion"] as? String) else { throw DesktopAutomationError.unsupported }
        let directory = home.appending(path: "ipc")
        let endpoint = directory.appending(path: "ipc.sock")
        for (url, kind) in [(directory, S_IFDIR), (endpoint, S_IFSOCK)] {
            var metadata = stat()
            guard lstat(url.path, &metadata) == 0, metadata.st_uid == getuid(),
                  metadata.st_mode & S_IFMT == kind, metadata.st_mode & 0o077 == 0 else {
                throw DesktopAutomationError.unavailable
            }
        }
        fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw DesktopAutomationError.unavailable }
        do {
            var noPipe: Int32 = 1
            guard setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noPipe, socklen_t(MemoryLayout<Int32>.size)) == 0 else {
                throw DesktopAutomationError.unavailable
            }
            var address = sockaddr_un()
            address.sun_family = sa_family_t(AF_UNIX)
            let bytes = Array(endpoint.path.utf8) + [0]
            guard bytes.count <= MemoryLayout.size(ofValue: address.sun_path) else { throw DesktopAutomationError.unavailable }
            withUnsafeMutableBytes(of: &address.sun_path) { target in
                target.copyBytes(from: bytes)
            }
            address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
            let result = withUnsafePointer(to: &address) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
            }
            guard result == 0 else { throw DesktopAutomationError.unavailable }
            // Receive/write calls are bounded even if the peer stops responding midway through a frame.
            var interval = timeval(tv_sec: 5, tv_usec: 0)
            _ = setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &interval, socklen_t(MemoryLayout<timeval>.size))
            _ = setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &interval, socklen_t(MemoryLayout<timeval>.size))
            let reply = try request("initialize", version: 0, params: ["clientType": "codex-account-switcher"])
            guard let id = reply["result"]?["clientId"]?.stringValue else { throw DesktopAutomationError.unsupported }
            clientID = id
        } catch {
            Darwin.close(fd); fd = -1
            throw error
        }
    }
    deinit { if fd >= 0 { Darwin.close(fd) } }

    private func send(_ value: [String: Any]) throws {
        let data = try JSONSerialization.data(withJSONObject: value)
        guard data.count <= maximumFrame else { throw DesktopAutomationError.unsupported }
        var size = UInt32(data.count).littleEndian
        var frame = withUnsafeBytes(of: &size) { Data($0) }
        frame.append(data)
        try frame.withUnsafeBytes { buffer in
            var position = 0
            while position < buffer.count {
                let count = Darwin.write(fd, buffer.baseAddress!.advanced(by: position), buffer.count - position)
                if count < 0 && errno == EINTR { continue }
                guard count > 0 else { throw DesktopAutomationError.unavailable }
                position += count
            }
        }
    }

    private func exact(_ count: Int, deadline: Date) throws -> Data {
        var data = Data(count: count)
        try data.withUnsafeMutableBytes { buffer in
            var position = 0
            while position < count {
                guard Date() < deadline else { throw DesktopAutomationError.unavailable }
                let received = Darwin.read(fd, buffer.baseAddress!.advanced(by: position), count - position)
                if received < 0 && errno == EINTR { continue }
                guard received > 0 else { throw DesktopAutomationError.unavailable }
                position += received
            }
        }
        return data
    }

    @discardableResult private func receive(deadline: Date) throws -> JSONValue {
        let header = try exact(4, deadline: deadline)
        let count = header.withUnsafeBytes { UInt32(littleEndian: $0.loadUnaligned(as: UInt32.self)) }
        guard count > 0, count <= maximumFrame else { throw DesktopAutomationError.unsupported }
        let message = try JSONDecoder().decode(JSONValue.self, from: exact(Int(count), deadline: deadline))
        switch message["type"]?.stringValue {
        case "client-discovery-request":
            if let id = message["requestId"]?.stringValue {
                try send(["type": "client-discovery-response", "requestId": id, "response": ["canHandle": false]])
            }
        case "request":
            if let id = message["requestId"]?.stringValue {
                try send(["type": "response", "requestId": id, "resultType": "error", "error": "unsupported-by-switcher"])
            }
        case "broadcast":
            if message["method"]?.stringValue == "thread-stream-state-changed",
               message["sourceClientId"]?.stringValue == owner,
               message["params"]?["conversationId"]?.stringValue == threadID,
               message["params"]?["hostId"]?.stringValue == "local" {
                guard message["version"]?.intValue == 11 else { throw DesktopAutomationError.unsupported }
                let change = message["params"]?["change"]
                revision = change?["revision"]?.intValue
                state = change?["type"]?.stringValue == "snapshot" ? change?["conversationState"] : nil
            }
        default: break
        }
        return message
    }

    fileprivate func request(_ method: String, version: Int, params: [String: Any], target: String? = nil) throws -> JSONValue {
        let id = UUID().uuidString
        var value: [String: Any] = ["type": "request", "requestId": id, "sourceClientId": clientID,
                                   "method": method, "version": version, "params": params, "timeoutMs": Int(timeout * 1000)]
        if let target { value["targetClientId"] = target }
        try send(value)
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            let reply = try receive(deadline: deadline)
            if reply["type"]?.stringValue == "response", reply["requestId"]?.stringValue == id {
                guard reply["resultType"]?.stringValue == "success", reply["method"]?.stringValue == method else {
                    throw DesktopAutomationError.unavailable
                }
                return reply
            }
        }
        throw DesktopAutomationError.unavailable
    }

    fileprivate func snapshot(threadID: String) throws -> AutomationTaskSnapshot {
        guard UUID(uuidString: threadID) != nil else { throw DesktopAutomationError.unsupported }
        self.threadID = threadID
        let reply = try request("thread-owner-discovery", version: 1, params: ["hostId": "local", "conversationId": threadID])
        guard let owner = reply["handledByClientId"]?.stringValue else { throw DesktopAutomationError.unavailable }
        self.owner = owner
        for following in [false, true] {
            try send(["type": "broadcast", "method": "thread-stream-following-changed", "version": 1,
                      "sourceClientId": clientID, "targetClientIds": [owner],
                      "params": ["hostId": "local", "conversationId": threadID, "following": following]])
            state = nil
        }
        let deadline = Date().addingTimeInterval(timeout)
        while state == nil { try receive(deadline: deadline) }
        guard let state, state["id"]?.stringValue == threadID else { throw DesktopAutomationError.unsupported }
        return DesktopTaskPolicy.assess(state)
    }

    fileprivate func requireQuiet() throws {
        var descriptor = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        // Any unread update requires a new assessment, including cancellation or ownership changes.
        guard poll(&descriptor, 1, 0) == 0, state != nil else { throw DesktopAutomationError.changed }
    }

    fileprivate func diagnostics() -> [String: String] {
        guard let state else { return ["snapshot": "absent"] }
        func category(_ value: JSONValue?, allowed: [String]) -> String {
            guard let text = value?.stringValue else { return "absent" }
            return allowed.contains(text) ? text : "other"
        }
        return [
            "localHost": String(state["hostId"]?.stringValue == "local"),
            "ephemeral": state["ephemeral"]?.boolValue.map(String.init) ?? "absent",
            "resumeState": category(state["resumeState"], allowed: ["resumed", "resuming", "notResumed"]),
            "runtime": category(state["threadRuntimeStatus"]?["type"], allowed: ["active", "idle", "systemError"]),
            "history": category(state["turnHistory"]?["kind"], allowed: ["canonical"]),
            "turnsPresent": String(state["turns"]?.arrayValue != nil),
            "requestsPresent": String(state["requests"]?.arrayValue != nil),
        ]
    }
}

// Only structured state authorizes a send. Assistant prose is never a completion signal.
enum DesktopTaskPolicy {
    static func assess(_ state: JSONValue) -> AutomationTaskSnapshot {
        func result(_ status: AutomationTaskSnapshot.State, turn: JSONValue? = nil) -> AutomationTaskSnapshot {
            var fields = [String: JSONValue]()
            for key in ["id", "hostId", "cwd", "latestModel", "latestReasoningEffort", "latestCollaborationMode", "currentPermissions", "latestThreadSettings", "threadGoal", "threadGoalResumeConfirmation", "requests", "queuedFollowUps", "threadRuntimeStatus", "resumeState"] {
                fields[key] = state[key] ?? .null
            }
            fields["turn"] = turn ?? .null
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys]
            let fingerprint = (try? encoder.encode(JSONValue.object(fields))) ?? Data()
            return AutomationTaskSnapshot(state: status, turnID: turn?["turnId"]?.stringValue,
                                          fingerprint: AutomationLedger.digest(String(decoding: fingerprint, as: UTF8.self)))
        }
        // Reviewed Desktop builds omit ephemeral on ordinary stored threads;
        // their isEphemeralConversation policy requires explicit true.
        let regularThread = state["ephemeral"] == nil || state["ephemeral"]?.isNull == true
            || state["ephemeral"]?.boolValue == false
        guard state["hostId"]?.stringValue == "local", regularThread,
              state["resumeState"]?.stringValue == "resumed" else { return result(.unknown) }
        guard let requests = state["requests"]?.arrayValue, requests.isEmpty,
              state["threadGoalResumeConfirmation"] == nil || state["threadGoalResumeConfirmation"]?.isNull == true,
              (state["queuedFollowUps"]?.arrayValue ?? []).isEmpty else { return result(.blocked) }
        if let goal = state["threadGoal"], !goal.isNull, goal["status"]?.stringValue != "active" { return result(.blocked) }
        guard let runtime = state["threadRuntimeStatus"]?["type"]?.stringValue else { return result(.unknown) }
        if runtime == "active" { return result((state["threadRuntimeStatus"]?["activeFlags"]?.arrayValue ?? []).isEmpty ? .running : .blocked) }
        guard ["idle", "systemError"].contains(runtime) else { return result(.unknown) }
        let turn: JSONValue?
        if state["turnHistory"]?["kind"]?.stringValue == "canonical" {
            let history = state["turnHistory"]?["history"]
            let tail = history?["islands"]?.arrayValue?.last
            guard tail?["newerBoundary"]?["status"]?.stringValue == "exhausted",
                  let key = tail?["entries"]?.arrayValue?.last?["value"]?.stringValue else { return result(.unknown) }
            turn = history?["entitiesByKey"]?[key]
        } else { turn = state["turns"]?.arrayValue?.last }
        guard let turn, let turnID = turn["turnId"]?.stringValue, !turnID.isEmpty else { return result(.unknown) }
        switch turn["status"]?.stringValue {
        case "inProgress": return result(.running, turn: turn)
        case "completed": return result(state["threadGoal"]?["status"]?.stringValue == "active" ? .running : .idle, turn: turn)
        case "failed":
            return result(["UsageLimitExceeded", "usageLimitExceeded"].contains(turn["error"]?["codexErrorInfo"]?.stringValue ?? "") ? .quotaLimited : .blocked, turn: turn)
        default: return result(.blocked, turn: turn)
        }
    }
}

extension JSONValue: Encodable {
    var isNull: Bool { if case .null = self { return true }; return false }
    func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null: try container.encodeNil()
        case .object(let v): try container.encode(v)
        case .array(let v): try container.encode(v)
        case .string(let v): try container.encode(v)
        case .number(let v): try container.encode(v)
        case .bool(let v): try container.encode(v)
        }
    }
}
