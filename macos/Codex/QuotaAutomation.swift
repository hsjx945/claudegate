import CryptoKit
import Foundation

/// Local acceptance evidence; contains no account IDs, messages or credentials.
struct AutomationObservation: Codable, Sendable {
    let at: Date
    let status: String
    let fiveHourResetsAt: Date?
    let weeklyResetsAt: Date?
}

struct AutomationLedger: Codable, Sendable {
    var observedReset: [String: Date] = [:]
    var outcomes: [String: String] = [:]
    static func digest(_ key: String) -> String {
        SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}

struct AutomationTaskSnapshot: Codable, Equatable, Sendable {
    enum State: String, Codable, Sendable { case running, quotaLimited, idle, blocked, unknown }
    let state: State
    let turnID: String?
    let fingerprint: String
}

protocol DesktopAutomating: Sendable {
    func inspect(threadID: String, home: URL) async throws -> AutomationTaskSnapshot
    func resume(threadID: String, home: URL, expected: AutomationTaskSnapshot, messageID: String, authorize: @escaping @Sendable () async throws -> Void) async throws -> String
}

enum QuotaAutomationPolicy {
    static func ready(_ usage: WeeklyUsage, now: Date) -> Bool {
        // Do not infer that an exhausted window reset merely because its timestamp passed.
        guard usage.workspaceDepleted != true, usage.remainingPercent > 0, let weeklyReset = usage.resetsAt, weeklyReset > now,
              usage.fiveHourRemainingPercent.map({ $0 > 0 }) ?? true else { return false }
        return usage.fiveHourResetsAt.map { $0 > now } ?? true
    }

    // An unused window can be reported as now + 300 minutes on each read.
    static func isIdlePlaceholder(_ usage: WeeklyUsage, now: Date) -> Bool {
        guard usage.fiveHourRemainingPercent == 100, let reset = usage.fiveHourResetsAt else { return false }
        // Server clocks can lead local receipt time. An active window counts
        // down, so keep the tolerance on the shorter side narrow.
        return (-5...30).contains(reset.timeIntervalSince(now) - 18000)
    }

    static func confirmsWindow(_ usage: WeeklyUsage, attempted: Date, now: Date) -> Bool {
        guard let reset = usage.fiveHourResetsAt, reset > now, !isIdlePlaceholder(usage, now: now) else { return false }
        return abs(reset.timeIntervalSince(attempted) - 18000) <= 90
    }

    static func warmupWindow(usage: WeeklyUsage, observedReset: Date?, now: Date) -> Date? {
        guard usage.workspaceDepleted != true, usage.remainingPercent > 0, let weeklyReset = usage.resetsAt, weeklyReset > now,
              let remaining = usage.fiveHourRemainingPercent, remaining > 0 else { return nil }
        let placeholder = isIdlePlaceholder(usage, now: now)
        if let current = usage.fiveHourResetsAt, current > now, !placeholder { return nil }
        // Require a real expired deadline. Never infer a reset from a missing bucket.
        guard let reset = observedReset ?? (placeholder ? nil : usage.fiveHourResetsAt),
              reset.addingTimeInterval(30) <= now else { return nil }
        return reset
    }
}

extension AppSettings {
    static let warmupGrace: TimeInterval = 300

    // Old daily schedules applied to all eligible profiles. Preserve their
    // previous disabled state when another automation had taken precedence.
    func schedules(_ id: UUID, at now: Date) -> Bool {
        guard automaticWarmupEnabled,
              scheduledProfiles?.contains(id) ?? (!warmupAfterResetEnabled && !automaticResumeEnabled)
        else { return false }
        return warmupOnceAt.map { now < $0.addingTimeInterval(Self.warmupGrace) } ?? true
    }

    func scheduledTime(at now: Date, calendar: Calendar = .current) -> Date? {
        if let once = warmupOnceAt {
            return now < once.addingTimeInterval(Self.warmupGrace) ? once : nil
        }
        // Include yesterday's 23:59 occurrence during the grace period.
        return calendar.nextDate(after: now.addingTimeInterval(-Self.warmupGrace),
            matching: DateComponents(hour: warmupHour, minute: warmupMinute, second: 0),
            matchingPolicy: .strict, repeatedTimePolicy: .first)
    }

    func dueTime(for id: UUID, at now: Date, calendar: Calendar = .current) -> Date? {
        guard schedules(id, at: now), let time = scheduledTime(at: now, calendar: calendar),
              time <= now else { return nil }
        return time
    }
}

struct ResumeScan {
    var selected: String?
    var snapshots: [String: AutomationTaskSnapshot] = [:]
    var issue: String?

    static func inspect(_ ids: [String], after last: String?, desktop: DesktopAutomating, home: URL) async throws -> Self {
        var result = Self()
        let start = last.flatMap { ids.firstIndex(of:$0) }.map { $0 + 1 } ?? 0
        for id in ids.dropFirst(start) + ids.prefix(start) {
            try Task.checkCancellation()
            do {
                let snapshot = try await desktop.inspect(threadID:id,home:home)
                result.snapshots[id] = snapshot
                switch snapshot.state {
                case .quotaLimited:
                    guard let turn = snapshot.turnID, !turn.isEmpty else { result.issue = "automation_attention"; continue }
                    result.selected = id
                    return result
                case .running: result.issue = "automation_running"
                case .unknown, .blocked: result.issue = "automation_attention"
                case .idle: break
                }
            } catch DesktopAutomationError.unsupported { throw DesktopAutomationError.unsupported }
            catch is CancellationError { throw CancellationError() }
            catch { result.issue = "automation_connection_required" }
        }
        return result
    }
}
