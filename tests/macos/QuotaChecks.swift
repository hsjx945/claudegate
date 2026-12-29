import AppKit
@main enum Checks {
    @MainActor static func main() {
        let now = Date()
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Asia/Tokyo")!
        let start = calendar.date(from: DateComponents(year: 2026, month: 12, day: 14, hour: 2, minute: 30))!
        let id = UUID()
        var plan = AppSettings.default
        plan.warmupHour = 2
        plan.warmupMinute = 30
        plan.scheduledProfiles = [id]
        func due(_ offset: TimeInterval) -> Date? {
            plan.dueTime(for: id, at: start.addingTimeInterval(offset), calendar: calendar)
        }
        precondition(due(0) == nil)
        plan.automaticWarmupEnabled = true
        plan.warmupAfterResetEnabled = true
        precondition(due(-1) == nil && due(0) == start && due(299) == start)
        precondition(due(300) == nil && due(16200) == nil && due(86400) == start.addingTimeInterval(86400))
        precondition(plan.dueTime(for: UUID(), at: start, calendar: calendar) == nil)
        plan.warmupOnceAt = start
        precondition(due(0) == start && due(299) == start && due(300) == nil && due(86400) == nil)
        precondition(!plan.schedules(id, at: start.addingTimeInterval(300)))
        plan.warmupOnceAt = nil
        plan.warmupHour = 23
        plan.warmupMinute = 59
        precondition(due(-9000) == start.addingTimeInterval(-9060))
        let expired = now.addingTimeInterval(-31)
        func check(_ seconds: Double, _ available: Int?, _ weekly: Int = 50, _ old: Date? = nil) -> Date? {
            let usage = WeeklyUsage(remainingPercent: weekly, resetsAt: now.addingTimeInterval(99000),
                fiveHourRemainingPercent: available, fiveHourResetsAt: now.addingTimeInterval(seconds))
            return QuotaAutomationPolicy.warmupWindow(usage: usage, observedReset: old, now: now)
        }
        precondition(check(18000, 100, 50, expired) == expired)
        precondition(check(18000, 100) == nil)
        precondition(check(17000, 100, 50, expired) == nil)
        precondition(check(-31, 100) == expired)
        precondition(check(-10, 100) == nil)
        precondition(check(-31, 0) == nil)
        precondition(check(-31, nil) == nil)
        precondition(check(-31, 100, 0) == nil)
        let fixed = WeeklyUsage(remainingPercent: 50, resetsAt: now.addingTimeInterval(99000),
            fiveHourRemainingPercent: 100, fiveHourResetsAt: now.addingTimeInterval(18000))
        precondition(!QuotaAutomationPolicy.confirmsWindow(fixed, attempted: now, now: now))
        precondition(QuotaAutomationPolicy.confirmsWindow(fixed, attempted: now, now: now.addingTimeInterval(30)))
        precondition(!QuotaAutomationPolicy.confirmsWindow(fixed, attempted: now.addingTimeInterval(-500), now: now.addingTimeInterval(30)))
        precondition(check(18008, 100, 50, expired) == expired)
        precondition(check(18008, 98, 50, expired) == nil)
        let idle = WeeklyUsage(remainingPercent: 100, resetsAt: now.addingTimeInterval(604805),
            fiveHourRemainingPercent: 100, fiveHourResetsAt: now.addingTimeInterval(18005))
        precondition(GateQuotaSummary(.loaded(idle), fetchedAt: now).windows.allSatisfy { $0.pendingReset })
        precondition(!idle.pendingWeeklyReset(at: now.addingTimeInterval(60)))
        let older = WeeklyUsage(remainingPercent: 70, resetsAt: now.addingTimeInterval(500000),
            fiveHourRemainingPercent: 94, fiveHourResetsAt: now.addingTimeInterval(9000))
        let newer = WeeklyUsage(remainingPercent: 95, resetsAt: now.addingTimeInterval(604100),
            fiveHourRemainingPercent: 68, fiveHourResetsAt: now.addingTimeInterval(17300))
        precondition(!older.conflictsWithRecentWindow(idle, fetchedAt: now, now: now))
        precondition(older.conflictsWithRecentWindow(newer, fetchedAt: now, now: now))
        precondition(!older.conflictsWithRecentWindow(newer, fetchedAt: now, now: now.addingTimeInterval(301)))
        precondition(!newer.conflictsWithRecentWindow(older, fetchedAt: now, now: now))
        var depleted = older
        depleted.workspaceDepleted = true
        precondition(!depleted.conflictsWithRecentWindow(newer, fetchedAt: now, now: now))
        var restricted = fixed
        restricted.workspaceDepleted = true
        precondition(QuotaAutomationPolicy.warmupWindow(usage:restricted, observedReset:expired, now:now) == nil)
        precondition(GateQuotaSummary(.loaded(fixed)).compact == "5h 100% · 周 50%")
        precondition(GateQuotaSummary(.loaded(restricted)).notice == "工作区额度已用完")
        precondition(GateQuotaSummary(.loaded(fixed), cached: true).notice == "缓存")
        precondition(GateQuotaSummary(.stale(fixed, "offline")).notice == "缓存")
        precondition(GateQuotaSummary(.unavailable("401")).detail == "需要重新登录")
        precondition(GateQuotaSummary(.idle).windows.isEmpty)
        var monthly = WeeklyUsage(remainingPercent: 83, resetsAt: nil)
        precondition(GateQuotaSummary(.loaded(monthly)).compact == "周 83%")
        monthly.monthlyOnly = true
        precondition(GateQuotaSummary(.loaded(monthly)).compact == "30天 83%")
        let empty = WeeklyUsage(remainingPercent: 37, resetsAt: nil, fiveHourRemainingPercent: 0)
        precondition(GateQuotaSummary(.loaded(empty)).compact == "5h 0% · 周 37%")
        precondition(GateQuotaSummary(.loaded(empty)).recovery(at: now) == "额度用完 · 待刷新")
        let double = WeeklyUsage(remainingPercent: 0, resetsAt: now.addingTimeInterval(99000),
                                fiveHourRemainingPercent: 0, fiveHourResetsAt: now.addingTimeInterval(3600))
        let later = double.resetsAt!.formatted(date: .omitted, time: .shortened)
        precondition(GateQuotaSummary(.loaded(double)).recovery(at: now)?.contains(later) == true)
        precondition(GateQuotaSummary(.loaded(double), cached: true).recovery(at: now) == nil)
        precondition(GateQuotaSummary(.loaded(fixed)).recovery(at: now) == nil)
        precondition(GateQuotaSummary(.loaded(fixed)).primary == "5h 100% · 周 50%")
        precondition(GateQuotaSummary(.loaded(monthly)).primary == "30天 83%")
        precondition(GateQuotaSummary(.loaded(empty)).primary == "5h 0% · 周 37%")
        precondition(GateQuotaSummary(.loaded(fixed), cached: true).primary == "5h 100% · 周 50% !")
        let weekly = WeeklyUsage(remainingPercent: 0, resetsAt: nil, fiveHourRemainingPercent: 90)
        precondition(GateQuotaSummary(.loaded(weekly)).primary == "5h 90% · 周 0%")
        let row = GateMenuRow(plan: "Free", name: "verylongaccountname@example.com",
                              quota: GateQuotaSummary(.loaded(monthly)), now: now)
        let highlighted = row.title(selected: true)
        precondition(highlighted.string.contains("30天 83%") && highlighted.string.contains("…"))
        precondition(highlighted.size().width == row.title(selected: false).size().width)
        precondition(highlighted.attribute(.foregroundColor, at: 0, effectiveRange: nil) as? NSColor == .selectedMenuItemTextColor)
        let longRow = GateMenuRow(plan: "Pro 20x", name: "a", quota: GateQuotaSummary(.loaded(double)), now: now)
        precondition(longRow.title(selected:false).size().width <= 505)
        let header = row.title(selected:false,heading:true).string
        precondition(header.contains("账号") && header.contains("周期余额") && header.contains("状态"))
        precondition(highlighted.string.contains("—"))
        print("Schedule boundaries, quota and status menu checks passed")
    }
}
