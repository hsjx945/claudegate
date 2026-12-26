import Foundation

struct QuotaInsights: Codable, Equatable, Sendable {
    struct Track: Codable, Equatable, Sendable {
        var remaining: Int
        var reset: Date?
        var warned = false
    }
    var tracks: [String: Track] = [:]
    var limitNoticeSent: Bool?
    var blocked = false

    mutating func claimLimit(_ usage: WeeklyUsage, at now: Date) -> Bool {
        guard LimitNotice.exhausted(usage, now: now), limitNoticeSent != true else { return false }
        limitNoticeSent = true
        return true
    }

    mutating func record(_ usage: WeeklyUsage, at now: Date, threshold: Int, recovery: Bool) -> String? {
        if let five = usage.fiveHourRemainingPercent, five > 0 { limitNoticeSent = false }
        var readings = [(usage.monthlyOnly == true ? "30 天" : "周", usage.remainingPercent, usage.resetsAt)]
        if let five = usage.fiveHourRemainingPercent, usage.monthlyOnly != true {
            readings.insert(("5 小时", five, usage.fiveHourResetsAt), at: 0)
        }
        var notices = [String]()
        for (name, value, reset) in readings {
            var track = tracks[name] ?? Track(remaining: value, reset: reset)
            let sameWindow = track.reset == reset && (reset.map { $0 > now } ?? true)
            if value > threshold || threshold == 0 || (!sameWindow && value > track.remaining) {
                track.warned = false
            }
            if threshold > 0 && value <= threshold && (!track.warned || (value == 0 && track.remaining > 0)) {
                notices.append("\(name)剩余 \(value)%")
                track.warned = true
            }
            track.remaining = value
            track.reset = reset
            tracks[name] = track
        }
        let unavailable = usage.workspaceDepleted == true || readings.contains { $0.1 == 0 }
        if blocked && !unavailable && recovery {
            notices.insert("账号额度已恢复", at: 0)
        }
        blocked = unavailable
        guard !notices.isEmpty else { return nil }
        return notices.joined(separator: " · ")
    }
}

enum LimitNotice {
    static func exhausted(_ usage: WeeklyUsage, now: Date) -> Bool {
        usage.monthlyOnly != true && usage.fiveHourRemainingPercent == 0 &&
            (usage.fiveHourResetsAt.map { $0 > now } ?? true)
    }

    static func score(_ usage: WeeklyUsage, now: Date) -> Int? {
        guard QuotaAutomationPolicy.ready(usage, now: now) else { return nil }
        if usage.monthlyOnly == true { return usage.remainingPercent }
        guard let five = usage.fiveHourRemainingPercent, usage.fiveHourResetsAt != nil else { return nil }
        return 100 + min(usage.remainingPercent, five)
    }
}
