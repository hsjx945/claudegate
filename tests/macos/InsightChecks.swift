import Foundation

@main enum InsightChecks {
    static func main() throws {
        let start = Date(timeIntervalSince1970: 172800)
        let end = start.addingTimeInterval(18000)
        var tracker = QuotaInsights()
        func sample(_ five: Int, _ week: Int, _ minute: Int, disabled: Bool = false, restricted: Bool = false) -> String? {
            var usage = WeeklyUsage(remainingPercent: week, resetsAt: start.addingTimeInterval(604800),
                fiveHourRemainingPercent: five, fiveHourResetsAt: minute < 300 ? end : end.addingTimeInterval(18000))
            usage.workspaceDepleted = restricted
            return tracker.record(usage, at: start.addingTimeInterval(Double(minute * 60)),
                                  threshold: disabled ? 0 : 15, recovery: !disabled)
        }
        // Legacy daily samples must not be written back or reset the warning flag.
        let legacy = Data(#"{"tracks":{"周":{"remaining":10,"warned":true,"lastAt":0,"days":{"1970-01-03":{"used":5,"samples":2,"comparable":1}}}},"blocked":false}"#.utf8)
        var restored = try JSONDecoder().decode(QuotaInsights.self, from: legacy)
        precondition(restored.record(WeeklyUsage(remainingPercent: 9, resetsAt: nil), at: start, threshold: 15, recovery: true) == nil)
        let encoded = try JSONEncoder().encode(restored)
        precondition(!String(decoding: encoded, as: UTF8.self).contains("days"))
        precondition(sample(20, 17, 0) == nil)
        precondition(sample(15, 16, 1) == "5 小时剩余 15%")
        precondition(sample(14, 15, 2) == "周剩余 15%")
        precondition(sample(13, 14, 3) == nil)
        precondition(sample(0, 0, 4) != nil)
        tracker = try JSONDecoder().decode(QuotaInsights.self, from: JSONEncoder().encode(tracker))
        precondition(sample(0, 0, 5) == nil)
        precondition(sample(100, 0, 301) == nil)
        precondition(sample(99, 90, 302, restricted: true) == nil)
        precondition(sample(98, 90, 303) == "账号额度已恢复")
        precondition(sample(97, 90, 304) == nil)
        precondition(sample(0, 0, 305, disabled:true) == nil)
        precondition(sample(50, 90, 306, disabled:true) == nil)
        precondition(sample(45, 85, 1441) == nil)
        var month = WeeklyUsage(remainingPercent: 0, resetsAt: nil)
        month.monthlyOnly = true
        var other = QuotaInsights()
        precondition(other.record(month, at: start, threshold:15, recovery:true) == "30 天剩余 0%")
        precondition(DesktopTaskSafetyPolicy.effectiveState(desktopIsRunning: true, independentlyObservedState: .idle) == .unknown)
        precondition(DesktopTaskSafetyPolicy.effectiveState(desktopIsRunning: true, independentlyObservedState: .active(count: 2)) == .active(count: 2))
        precondition(DesktopTaskSafetyPolicy.effectiveState(desktopIsRunning: false, independentlyObservedState: nil) == .idle)
        var limits = QuotaInsights()
        var value = WeeklyUsage(remainingPercent: 70, resetsAt: end, fiveHourRemainingPercent: 0, fiveHourResetsAt: end)
        precondition(!limits.claimLimit(value, at: end))
        precondition(limits.claimLimit(value, at: start))
        limits = try JSONDecoder().decode(QuotaInsights.self, from: JSONEncoder().encode(limits))
        precondition(!limits.claimLimit(value, at: start))
        precondition(LimitNotice.score(value, now: start) == nil)
        value = WeeklyUsage(remainingPercent: 70, resetsAt: end, fiveHourRemainingPercent: 42, fiveHourResetsAt: end)
        _ = limits.record(value, at: start, threshold: 0, recovery: false)
        precondition(limits.limitNoticeSent == false)
        precondition(LimitNotice.score(value, now: start) == 142)
        precondition(LimitNotice.score(value, now: end) == nil)
        value.workspaceDepleted = true
        precondition(LimitNotice.score(value, now: start) == nil)
        precondition(LimitNotice.score(WeeklyUsage(remainingPercent: 90, resetsAt: end), now: start) == nil)
        precondition(!limits.claimLimit(month, at: start))
        print("Quota reminder and task safety checks passed")
    }
}
