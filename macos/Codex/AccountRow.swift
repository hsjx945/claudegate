import AppKit
import SwiftUI

struct AccountRow: View {
    let account: AccountProfile
    let usageState: UsageViewState
    let isActive: Bool
    let language: AppLanguage
    let showsFiveHourUsage: Bool
    let tokenActivity: TokenActivity?
    let tokenReportingDate: String?
    let tokenActivityRefreshFinished: Bool
    let showsTokenActivity: Bool
    let warmupStatus: WarmupRecord?
    var tokenRefreshError: String? = nil
    var tokenFetchedAt: Date? = nil
    var tokenRefreshPending: Bool = false

    var quotaIsCached = false
    var quotaUpdated: Date? = nil

    @Environment(\.colorScheme) private var colorScheme
    @State private var isHovering = false

    var body: some View {
        VStack(alignment: .leading, spacing: 11) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 20) {
                    titleRow.frame(minWidth: 310, maxWidth: .infinity)
                    usageContent.frame(minWidth: 422, maxWidth: 494, alignment: .trailing)
                }
                VStack(alignment: .leading, spacing: 14) { titleRow; usageContent }
            }
            .help(usageState.refreshError ?? "")
            if usageState.refreshError != nil {
                Label(L10n.string("usage_cached", language: language), systemImage: "exclamationmark.arrow.triangle.2.circlepath")
                    .font(.system(size: 12)).foregroundStyle(.orange)
            }
            if quotaIsCached && usageState.refreshError == nil && usageState.displayedUsage != nil {
                Text(L10n.string("quota_saved", language: language))
                    .font(.system(size: 12)).foregroundStyle(GateColors.muted)
            }
            if usageState.displayedUsage?.workspaceDepleted == true {
                Label(language == .english ? "Workspace credits exhausted" : "工作区额度已用完", systemImage: "exclamationmark.circle")
                    .font(.caption).foregroundStyle(GateColors.amber)
            }
            if let warmupStatus, warmupStatus.outcome != .confirmed {
                warmupContent(warmupStatus)
            }
        }
        .padding(.horizontal, 20).padding(.vertical, 18)
        .contentShape(Rectangle())
        .background(rowBackground)
        .onHover { isHovering = $0 }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(isActive ? .isSelected : [])
    }

    private var titleRow: some View {
        HStack(spacing: 7) {
            Image(systemName: "person.crop.circle.fill").font(.title2)
                .foregroundStyle(isActive ? GateColors.blue : Color.secondary)
            VStack(alignment: .leading, spacing: 5) {
                Text(account.preferredLabel)
                .font(.system(size: 15, weight: .semibold)).foregroundStyle(GateColors.text)
                .lineLimit(1)
                .truncationMode(.middle)
                .help(account.preferredLabel)
                HStack(spacing: 5) {
                    if let badge = account.subscriptionBadge {
                        StatusTag(title: badge, foreground: planForeground, background: planBackground)
                    }
                    if isActive {
                        StatusTag(title: L10n.string("active", language: language), foreground: activeTagPalette.foreground, background: activeTagPalette.background)
                    }
                    if let updated = quotaUpdated {
                        Text(updated.formatted(date: .omitted, time: .shortened))
                            .monospacedDigit().font(.callout).foregroundStyle(GateColors.muted)
                            .help(language == .english ? "Quota updated" : "额度更新时间")
                    }
                }
            }

            HStack(spacing: 5) {
                if case .unavailable("401") = usageState {
                    StatusTag(title: language == .english ? "Sign in again" : "重新登录", foreground: GateColors.blue, background: GateColors.blue.opacity(0.1))
                } else if !isActive {
                    Text(language == .english ? "Switch" : "切换")
                        .font(.system(size: 12, weight: .semibold)).foregroundStyle(GateColors.text)
                        .padding(.horizontal, 11).frame(height: 27)
                        .background(GateColors.surface, in: RoundedRectangle(cornerRadius: 8))
                        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(GateColors.adaptive(0xd1d5db, 0x334155)))
                }
            }
            .fixedSize()
            Spacer(minLength: 4)
        }
        .frame(minHeight: 20)
    }

    @ViewBuilder
    private var usageContent: some View {
        switch usageState {
        case .idle:
            Text(language == .english ? "Checking limits…" : "正在读取实时额度…")
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(GateColors.text)
        case let .unavailable(message):
            Text(message == "401" ? (language == .english ? "Sign in again (401)" : "登录已失效，请重新登录（401）") : L10n.string("usage_unavailable", language: language))
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(GateColors.amber)
                .help(message)
        case let .loaded(usage), let .stale(usage, _):
            VStack(spacing: 13) {
                if shouldShowFiveHourUsage,
                   let remaining = usage.fiveHourRemainingPercent {
                    limitRow(
                        title: L10n.string("five_hour", language: language),
                        remainingPercent: remaining,
                        resetsAt: usage.pendingFiveHourReset(at: quotaUpdated) ? nil : usage.fiveHourResetsAt
                    )
                }

                limitRow(
                    title: usage.monthlyOnly == true ? (language == .english ? "30 days" : "30 天") : L10n.string("weekly", language: language),
                    remainingPercent: usage.remainingPercent,
                    resetsAt: usage.pendingWeeklyReset(at: quotaUpdated) ? nil : usage.resetsAt
                )
            }
        }
    }

    private func limitRow(
        title: String,
        remainingPercent: Int,
        resetsAt: Date?
    ) -> some View {
        HStack(spacing: 8) {
            Text(title)
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(GateColors.text)
                .frame(width: 56, alignment: .leading)
                .lineLimit(1)

            UsageBar(remainingPercent: remainingPercent)
                .frame(maxWidth: 240)
                .accessibilityLabel(title)
                .accessibilityValue("\(remainingPercent)\(L10n.string("left", language: language))")

            Text("\(remainingPercent)%").foregroundStyle(GateColors.quota(remainingPercent))
                .font(.system(size: 14, weight: .bold).monospacedDigit())
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
                .frame(minWidth: 44, alignment: .trailing)

            Text(resetsAt.map(resetText(for:)) ?? L10n.string("reset_unknown", language: language))
                .font(.system(size: 13).monospacedDigit())
                .foregroundStyle(GateColors.muted)
                .lineLimit(1)
                .frame(width: 130, alignment: .trailing)
                .help("\(L10n.string("resets", language: language)) \(resetsAt.map { $0.formatted(date: .abbreviated, time: .shortened) } ?? "—") (\(TimeZone.current.identifier))")
        }
    }

    private func warmupContent(_ record: WarmupRecord) -> some View {
        let key = switch record.outcome {
        case .attempting: "warmup_attempting"
        case .confirmed: "warmup_confirmed"
        case .unconfirmed: "warmup_unconfirmed"
        case .failed: "warmup_failed"
        }
        return Label(L10n.string(key, language: language), systemImage: "bolt.circle")
            .font(.callout).foregroundStyle(GateColors.amber)
            .help(record.attemptedAt.formatted(date: .abbreviated, time: .shortened))
    }

    private var rowBackground: some View {
        GateColors.surface.overlay(GateColors.blue.opacity(isHovering ? 0.09 : isActive ? 0.045 : 0))
    }

    private var shouldShowFiveHourUsage: Bool {
        showsFiveHourUsage && account.supportsFiveHourUsage
    }

    private var activeTagPalette: TagPalette {
        TagPalette(foreground: GateColors.green, background: GateColors.green.opacity(0.12))
    }

    private var planPalette: TagPalette {
        TagPalette(foreground: GateColors.blue, background: GateColors.blue.opacity(0.1))
    }

    private var planForeground: Color {
        planPalette.foreground
    }

    private var planBackground: Color {
        planPalette.background
    }

    private func resetText(for resetsAt: Date) -> String {
        let interval = resetsAt.timeIntervalSinceNow
        guard interval > 0 else { return L10n.string("reset_pending", language: language) }
        let formatter = DateComponentsFormatter()
        formatter.allowedUnits = interval >= 86400 ? [.day, .hour] : [.hour, .minute]
        var calendar = Calendar.current
        calendar.locale = Locale(identifier: language == .english ? "en_US" : language == .simplifiedChinese ? "zh_CN" : Locale.current.identifier)
        formatter.calendar = calendar
        formatter.maximumUnitCount = 2
        formatter.unitsStyle = .abbreviated
        return String(format: L10n.string("reset_in", language: language), formatter.string(from: interval) ?? "—")
    }


}

private struct StatusTag: View {
    let title: String
    let foreground: Color
    let background: Color

    var body: some View {
        Text(title)
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(foreground)
            .padding(.horizontal, 7)
            .frame(height: 21)
            .background(background, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
    }
}

private struct TagPalette {
    let foreground: Color
    let background: Color
}

private struct UsageBar: View {
    let remainingPercent: Int

    var body: some View {
        GeometryReader { geometry in
            ZStack(alignment: .leading) {
                Capsule()
                    .fill(GateColors.surfaceAlt)
                Capsule()
                    .fill(LinearGradient(colors: colors, startPoint: .leading, endPoint: .trailing))
                    .frame(width: geometry.size.width * fraction)
            }
        }
        .frame(minWidth: 64, maxWidth: .infinity, minHeight: 7, maxHeight: 7)
    }

    private var colors: [Color] {
        if remainingPercent <= 10 { return [GateColors.adaptive(0xef4444), GateColors.adaptive(0xf87171)] }
        if remainingPercent <= 25 { return [GateColors.adaptive(0xf59e0b), GateColors.adaptive(0xfbbf24)] }
        return [GateColors.adaptive(0x64d6c6), GateColors.adaptive(0x168d85)]
    }

    private var fraction: CGFloat {
        CGFloat(min(max(remainingPercent, 0), 100)) / 100
    }
}
