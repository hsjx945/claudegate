import Foundation

struct RateLimitWindow: Codable, Equatable, Sendable {
    let usedPercent: Double
    let windowDurationMins: Int
    let resetsAt: TimeInterval?
}

enum WeeklyUsageNormalizer {
    static let fiveHourMinutes = 5 * 60
    static let minimumWeeklyMinutes = 6 * 24 * 60
    static let maximumWeeklyMinutes = 8 * 24 * 60

    static func normalize(_ windows: [RateLimitWindow]) throws -> WeeklyUsage {
        guard let weekly = windows
            .filter({ minimumWeeklyMinutes...maximumWeeklyMinutes ~= $0.windowDurationMins })
            .max(by: { $0.windowDurationMins < $1.windowDurationMins })
        else {
            if windows.count == 1, let month = windows.first, month.windowDurationMins == 43200 {
                var usage = WeeklyUsage(remainingPercent: try remainingPercent(for: month),
                    resetsAt: month.resetsAt.map(Date.init(timeIntervalSince1970:)))
                usage.monthlyOnly = true
                return usage
            }
            throw CodexClientError.weeklyUsageUnavailable
        }

        let fiveHour = windows.first { $0.windowDurationMins == fiveHourMinutes }

        return WeeklyUsage(
            remainingPercent: try remainingPercent(for: weekly),
            resetsAt: weekly.resetsAt.map(Date.init(timeIntervalSince1970:)),
            fiveHourRemainingPercent: try fiveHour.map { try remainingPercent(for: $0) },
            fiveHourResetsAt: fiveHour?.resetsAt.map(Date.init(timeIntervalSince1970:)),
            weeklyUsedPercent: weekly.usedPercent
        )
    }

    private static func remainingPercent(for window: RateLimitWindow) throws -> Int {
        guard window.usedPercent.isFinite else { throw CodexClientError.malformedResponse }
        // Clamp while still floating point; converting an unbounded server value traps.
        return Int((100 - min(100, max(0, window.usedPercent))).rounded())
    }
}

extension WeeklyUsage {
    // A full, sliding window has no confirmed deadline. Compare with receipt
    // time, never the view's clock (a cached placeholder does not become fixed).
    func pendingFiveHourReset(at receipt: Date?) -> Bool {
        guard let receipt else { return false }
        return QuotaAutomationPolicy.isIdlePlaceholder(self, now: receipt)
    }

    func pendingWeeklyReset(at receipt: Date?) -> Bool {
        guard let receipt, let resetsAt, remainingPercent == 100,
              (weeklyUsedPercent ?? 0) == 0 else { return false }
        let duration: TimeInterval = monthlyOnly == true ? 2592000 : 604800
        return (-5...30).contains(resetsAt.timeIntervalSince(receipt) - duration)
    }

    // Treat a simultaneous backwards jump as conflicting evidence. A single
    // deadline can legitimately change independently. Bound the hold so a
    // persistent server correction cannot strand the account on cached data.
    func conflictsWithRecentWindow(_ previous: WeeklyUsage?, fetchedAt: Date?, now: Date) -> Bool {
        guard let previous, let fetchedAt, (0..<300).contains(now.timeIntervalSince(fetchedAt)),
              workspaceDepleted != true, monthlyOnly != true, previous.monthlyOnly != true,
              !previous.pendingFiveHourReset(at: fetchedAt),
              !previous.pendingWeeklyReset(at: fetchedAt),
              let five = fiveHourResetsAt, let week = resetsAt,
              let priorFive = previous.fiveHourResetsAt, let priorWeek = previous.resetsAt,
              priorFive > now, priorWeek > now else { return false }
        return priorFive.timeIntervalSince(five) > 30 && priorWeek.timeIntervalSince(week) > 30
    }
}
