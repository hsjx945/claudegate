import AppKit
import SwiftUI

struct MenuBarPopover: View {
    @ObservedObject var model: AppModel
    @Environment(\.colorScheme) private var colorScheme
    @State private var page: PopoverPage = .accounts
    @State private var showUsage = false
    @State private var refreshing = false

    var body: some View {
        VStack(spacing: 0) {
            if let error = model.visibleError {
                InlineErrorBanner(
                    title: model.text(error.titleKey),
                    message: error.messageKey.map(model.text) ?? error.message,
                    dismissTitle: model.text("ok"),
                    onDismiss: model.dismissError
                )
            }

            if model.isAddingAccount {
                AddAccountWaitingPage(model: model, onCancel: {
                    model.cancelAddingAccount()
                    page = .accounts
                }, showsHeader: true)
            } else if let account = model.switchingAccount {
                SwitchingPage(model: model, account: account)
            } else if model.checkingTasks {
                ProgressView("正在检查桌面任务…").frame(maxWidth: .infinity, minHeight: 160)
            } else if let account = model.switchedAccount {
                VStack(spacing: 16) {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 42)).foregroundStyle(.green)
                    Text(model.text("switched_reopen_title")).font(.headline)
                    Text(account.preferredLabel).font(.subheadline)
                }
                .frame(maxWidth: .infinity, minHeight: 220)
                .padding(24)
            } else {
                switch page {
                case .accounts:
                    accountPage
                case .manageAccounts:
                    ManageAccountsView(model: model) { page = .accounts }
                }
            }
        }
        .onChange(of: model.switchingAccount?.id) { _, _ in page = .accounts }
        .frame(maxWidth: .infinity)
        .background(GateColors.canvas)
        .onAppear { page = .accounts }
        .task {
            await model.start()
            model.refreshWeeklyUsage()
        }
    }

    private var accountTitle: some View {
        HStack(spacing: 8) {
            Text(model.settings.language == .english ? "Codex accounts" : "Codex 账号")
                .font(.system(size: 24, weight: .semibold)).foregroundStyle(GateColors.text)
            Text(String(model.accounts.count)).font(.system(size: 12, weight: .semibold))
                .foregroundStyle(GateColors.blue).padding(.horizontal, 9).frame(height: 22)
                .background(GateColors.blue.opacity(0.1), in: Capsule())
        }.fixedSize()
    }

    private var accountActions: some View {
        HStack(spacing: 8) {
            Button(model.text("manage")) { page = .manageAccounts }
            Button(model.text("settings")) {
                NotificationCenter.default.post(name: Notification.Name("GateOpenAccountSettings"), object: nil)
            }
            Button(refreshing ? (model.settings.language == .english ? "Refreshing…" : "刷新中…") :
                   (model.settings.language == .english ? "Refresh" : "刷新")) {
                refreshing = true
                model.refreshWeeklyUsage()
                Task { await model.waitForWeeklyUsageRefresh(); refreshing = false }
            }.disabled(refreshing)
            Button(model.text("add_account")) { model.addAccount() }
                .buttonStyle(GateButtonStyle(primary: true))
        }
        .buttonStyle(GateButtonStyle())
        .disabled(model.isMutating || model.isAddingAccount)
    }

    private var accountPage: some View {
        VStack(spacing: 18) {
            ViewThatFits(in: .horizontal) {
                HStack { accountTitle; Spacer(minLength: 16); accountActions }
                VStack(alignment: .leading, spacing: 10) { accountTitle; accountActions }
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            switch model.activeIdentityState {
            case .confirmed:
                EmptyView()
            case .checking:
                ProgressView(model.text("identity_checking"))
                    .controlSize(.small).padding(10)
            case .unavailable:
                IdentityStatusBanner(
                    title: model.text("identity_temporarily_unavailable"),
                    systemImage: "person.crop.circle.badge.questionmark",
                    color: .orange,
                    retryTitle: model.text("retry"),
                    onRetry: model.retryActiveIdentityConfirmation
                )
            case .mismatch:
                Button("保存并关联当前登录") { Task { await model.linkCurrent() } }
                    .buttonStyle(GateButtonStyle(primary: true)).disabled(model.isMutating || model.isAddingAccount)
                if let usage = model.unsavedUsage {
                    VStack(alignment: .leading, spacing: 8) {
                        Label(model.settings.language == .english ? "Current sign-in · not linked" : "当前登录 · 未关联已保存账号", systemImage: "person.crop.circle")
                            .font(.headline)
                        HStack {
                            if let five = usage.fiveHourRemainingPercent {
                                Text("5h   \(five)%").foregroundStyle(GateColors.quota(five))
                            }
                            Text("\(usage.monthlyOnly == true ? "30 天" : model.text("weekly"))   \(usage.remainingPercent)%")
                                .foregroundStyle(GateColors.quota(usage.remainingPercent))
                        }.monospacedDigit()
                        Text(model.settings.language == .english ? "Read only · auto warm-up paused" : "仅显示额度")
                            .font(.caption).foregroundStyle(.secondary)
                    }.frame(maxWidth: .infinity, alignment: .leading).padding(14)
                        .background(GateColors.surface, in: RoundedRectangle(cornerRadius: 12)).padding(.horizontal, 14)
                } else {
                IdentityStatusBanner(
                    title: model.text("identity_mismatch"),
                    systemImage: "person.crop.circle.badge.exclamationmark",
                    color: .red,
                    retryTitle: model.text("retry"),
                    onRetry: model.retryActiveIdentityConfirmation
                )
                }
            }

            if model.accounts.isEmpty {
                ContentUnavailableView(
                    model.text("no_accounts"),
                    systemImage: "person.crop.circle.badge.plus"
                )
                .frame(maxWidth: .infinity, minHeight: 150)
            } else {
                accountRows
            }

            if model.settings.showsTokenActivity {
                DisclosureGroup(isExpanded: $showUsage) {
                TokenTotalRow(
                    title: model.text("token_today_consumed"),
                    usage: model.localTokenSnapshot?.usage,
                    models: model.localTokenSnapshot?.models ?? [],
                    last30DaysUsage: model.localTokenSnapshot?.last30DaysUsage,
                    last30DaysModels: model.localTokenSnapshot?.last30DaysModels ?? [],
                    analytics: model.taskUsageAnalytics,
                    language: model.settings.language,
                    statusText: localTokenStatusText,
                    detailText: model.text("token_total_local_hint"),
                    isRefreshing: model.localTokenSnapshot == nil || model.localTokenSnapshot?.isRefreshing == true
                )
                } label: {
                    HStack {
                        Label(model.text("token_today_consumed"), systemImage: "chart.bar.xaxis")
                        Text(model.localTokenSnapshot?.usage.map { TokenAmountFormatter.compact($0.total) } ?? "—")
                            .monospacedDigit().bold().foregroundStyle(GateColors.blue)
                        Spacer()
                        Text(model.settings.language == .english ? "Usage details" : "用量明细").font(.caption).foregroundStyle(.secondary)
                    }
                    .font(.system(size: 15, weight: .semibold)).foregroundStyle(GateColors.text)
                }.padding(20).gateCard()
            }
        }
    }

    private var localTokenStatusText: String {
        guard let snapshot = model.localTokenSnapshot else { return model.text("token_scanning") }
        switch snapshot.state {
        case .idle, .monitoring:
            guard let latest = snapshot.latestEventAt else { return model.text("token_local_no_events_today") }
            return String(format: model.text("token_local_last_event"), BeijingDateTimeFormatter.stringWithSeconds(from: latest, language: model.settings.language))
        case let .failed(message):
            return String(format: model.text("token_local_failed"), message)
        }
    }

    private var accountRows: some View {
        VStack(spacing: 16) {
            ForEach(model.displayedAccounts) { account in
              let active = account.id == model.activeAccountID && model.activeIdentityConfirmed
              VStack(spacing: 0) {
                Button {
                    if case .unavailable("401") = model.usageStates[account.id] {
                        model.addAccount(replacing: account); return
                    }
                    if account.id != model.activeAccountID {
                        switchAccount(account)
                    }
                } label: {
                    AccountRow(
                        account: account,
                        usageState: model.usageStates[account.id] ?? .idle,
                        isActive: active,
                        language: model.settings.language,
                        showsFiveHourUsage: model.settings.showsFiveHourUsage,
                        tokenActivity: model.tokenActivities[account.id],
                        tokenReportingDate: model.tokenReportingDate,
                        tokenActivityRefreshFinished: model.tokenActivityRefreshFinished,
                        showsTokenActivity: model.settings.showsTokenActivity,
                        warmupStatus: model.warmupStatuses[account.id].flatMap { record in
                            record.isRelevant(for: account, enabled: model.settings.automaticWarmupEnabled || model.settings.warmupAfterResetEnabled)
                                ? record : nil
                        },
                        tokenRefreshError: model.tokenRefreshErrors[account.id],
                        tokenFetchedAt: model.tokenFetchedAt[account.id],
                        tokenRefreshPending: model.tokenRefreshPending.contains(account.id),
                        quotaIsCached: model.cachedQuotaIDs.contains(account.id),
                        quotaUpdated: model.quotaFetchedAt[account.id]
                    )
                }
                .buttonStyle(.plain)
                .disabled(model.isMutating || model.isAddingAccount)
                GateColors.border.frame(height: 1).padding(.horizontal, 20)
                HStack(spacing: 8) {
                    if model.settings.warmupAfterResetEnabled && model.selectedForReset(account.id) {
                        Text(model.resetSummary(account.id)).font(.system(size: 12)).foregroundStyle(GateColors.muted)
                            .lineLimit(1).help(model.resetSummary(account.id))
                    }
                    Spacer()

                    if case let .loaded(quota) = model.usageStates[account.id], !model.cachedQuotaIDs.contains(account.id), model.eligibleForReset(account) {
                        Button(model.settings.language == .english ? "Test request" : "测试预热") {
                            let alert = NSAlert()
                            alert.messageText = "测试预热 · " + account.preferredLabel
                            alert.informativeText = "发送一次真实临时请求，会消耗少量额度。已启动的窗口不会重置。"
                            alert.addButton(withTitle: "取消")
                            alert.addButton(withTitle: "发送测试")
                            if alert.runModal() == .alertSecondButtonReturn {
                                Task { await model.testWarmup(account) }
                            }
                        }
                        .disabled(quota.workspaceDepleted == true || quota.remainingPercent == 0 || (quota.fiveHourRemainingPercent ?? 0) == 0)
                    }
                    Button(model.settings.language == .english ? "Sign in again" : "重新登录") {
                        model.addAccount(replacing: account)
                    }
                }.buttonStyle(GateButtonStyle(small: true)).padding(.horizontal, 20).padding(.vertical, 10)
                .disabled(model.isMutating || model.isAddingAccount)
                if let result = model.testResults[account.id] {
                    Text(result).font(.caption).foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 14).padding(.bottom, 6)
                }
              }
              .gateCard()
              .overlay {
                  if active {
                      RoundedRectangle(cornerRadius: 14, style: .continuous)
                          .stroke(GateColors.blue.opacity(0.65), lineWidth: 1.5)
                          .allowsHitTesting(false)
                  }
              }
            }
        }
    }

    private func switchAccount(_ account: AccountProfile) {
        Task { await model.handleNotificationSwitchRequest(profileID: account.id) }
    }

}

struct TokenTotalRow: View {
    let title: String
    let usage: LocalTokenComponents?
    let models: [LocalModelTokenUsage]
    let last30DaysUsage: LocalTokenComponents?
    let last30DaysModels: [LocalModelTokenUsage]
    let analytics: TaskUsageAnalyticsSnapshot
    let language: AppLanguage
    let statusText: String
    let detailText: String
    let isRefreshing: Bool
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                if isRefreshing { ProgressView().controlSize(.mini) }
                Text(statusText)
                Spacer()
                Text(L10n.string(valuationLabelKey, language: language))
            }.font(.caption).foregroundStyle(.secondary)
            details
        }
        .padding(13)
        .background(GateColors.canvas, in: RoundedRectangle(cornerRadius: 10))
        .padding(.top, 8)
        .help(detailText)
    }

    private var hasUnpricedUsage: Bool {
        models.contains { APITokenValuation.estimate($0) == nil }
    }

    private var todayValue: Decimal? {
        guard let usage else { return nil }
        return usage.total == 0 ? 0 : APITokenValuation.subtotal(models)
    }

    var valuationLabelKey: String {
        if usage != nil, todayValue == nil { return "api_no_priced_data" }
        return hasUnpricedUsage ? "api_partial_value" : "api_estimated_value"
    }

    private var monthHasUnpricedUsage: Bool {
        last30DaysModels.contains { APITokenValuation.estimate($0) == nil }
    }

    private var monthValue: Decimal? {
        guard let last30DaysUsage else { return nil }
        if last30DaysUsage.total == 0 { return 0 }
        return APITokenValuation.subtotal(last30DaysModels)
    }

    var details: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(title).font(.system(size: 17, weight: .bold))
                Spacer()
                Text(usage.map { $0.total.formatted() } ?? "—")
                    .font(.system(size: 17, weight: .bold).monospacedDigit())
            }
            HStack(spacing: 10) {
                component(L10n.string("local_token_uncached_input", language: language), usage?.uncachedInput)
                component(L10n.string("local_token_cached_read", language: language), usage?.cachedInput)
                component(L10n.string("local_token_output", language: language), usage?.output)
            }
            Divider()
            HStack {
                Text(L10n.string("local_token_models", language: language))
                Spacer()
                Text("Token").frame(width: 65, alignment: .trailing)
                Text(L10n.string("api_value", language: language)).frame(width: 105, alignment: .trailing)
            }
            .font(.system(size: 12, weight: .semibold))
            if models.count > 6 {
                ScrollView { modelRows }.frame(height: 190)
            } else { modelRows }
            Divider()
            HStack {
                Text(L10n.string(hasUnpricedUsage ? "api_subtotal" : "api_total", language: language))
                Spacer()
                Text(APITokenValuation.dollars(todayValue)).monospacedDigit()
            }
            .font(.system(size: 15, weight: .semibold))
            Divider()
            HStack {
                Text(L10n.string("token_30_days_consumed", language: language))
                Spacer()
                Text(last30DaysUsage.map { TokenAmountFormatter.compact($0.total) } ?? "—")
                    .monospacedDigit()
            }
            .font(.system(size: 15, weight: .semibold))
            HStack {
                Text(L10n.string(monthHasUnpricedUsage ? "api_30_days_partial" : "api_30_days_value", language: language))
                Spacer()
                Text(APITokenValuation.dollars(monthValue)).monospacedDigit()
            }
            .font(.system(size: 15, weight: .semibold))
            Divider()
            Text(L10n.string("task_efficiency_title", language: language))
                .font(.system(size: 15, weight: .bold))
            comparisonHeader
            if analytics.comparisons.isEmpty {
                Text(L10n.string("task_efficiency_collecting", language: language))
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
            } else {
                comparisonRows
            }
            if analytics.unallocatedWeeklyQuotaPoints > 0 {
                HStack {
                    Text(L10n.string("unattributed_quota_drop", language: language))
                    Spacer()
                    Text(formatQuota(analytics.unallocatedWeeklyQuotaPoints))
                        .monospacedDigit()
                }
                .font(.system(size: 11))
                .foregroundStyle(.secondary)
            }
            Divider()
            Text(L10n.string("recent_tasks_title", language: language))
                .font(.system(size: 15, weight: .bold))
            taskHeader
            if analytics.tasks.isEmpty {
                Text(L10n.string("task_efficiency_collecting", language: language))
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
            } else {
                taskRows
            }
            Text(L10n.string("task_quota_method_note", language: language))
                .font(.system(size: 11))
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .foregroundStyle(.primary)
        .frame(maxWidth: .infinity)
    }

    private var modelRows: some View {
        VStack(spacing: 9) {
            ForEach(models) { item in
                HStack(spacing: 8) {
                    Text(item.model ?? L10n.string("local_token_unknown_model", language: language))
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .help(item.model ?? "")
                    Spacer(minLength: 0)
                    Text(formatTokens(item.usage.total))
                        .monospacedDigit()
                        .frame(width: 65, alignment: .trailing)
                    Text(APITokenValuation.estimate(item).map { APITokenValuation.dollars($0) }
                         ?? L10n.string("api_unpriced", language: language))
                        .monospacedDigit()
                        .frame(width: 105, alignment: .trailing)
                }
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(.primary)
            }
        }
    }

    private var comparisonHeader: some View {
        HStack(spacing: 8) {
            Text(L10n.string("model_effort", language: language))
            Spacer(minLength: 0)
            Text(L10n.string("tasks_short", language: language)).frame(width: 44, alignment: .trailing)
            Text("Token").frame(width: 72, alignment: .trailing)
            Text(L10n.string("quota_burn_10m", language: language)).frame(width: 78, alignment: .trailing)
            Text(L10n.string("vs_sol_medium", language: language)).frame(width: 62, alignment: .trailing)
        }
        .font(.system(size: 11, weight: .semibold))
        .foregroundStyle(.secondary)
    }

    private var comparisonRows: some View {
        VStack(spacing: 7) {
            ForEach(analytics.comparisons.prefix(10)) { item in
                HStack(spacing: 8) {
                    Text(profileLabel(model: item.model, effort: item.effort))
                        .lineLimit(1)
                    Spacer(minLength: 0)
                    Text(item.taskCount.formatted()).frame(width: 44, alignment: .trailing)
                    Text(formatTokens(item.usage.total)).frame(width: 72, alignment: .trailing)
                    Text(formatQuotaRate(item.quotaPointsPer10ActiveMinutes)).frame(width: 78, alignment: .trailing)
                    Text(item.quotaMultiplier.map { String(format: "%.2f×", $0) } ?? "—")
                        .frame(width: 62, alignment: .trailing)
                }
                .font(.system(size: 12, weight: item.model == "gpt-5.6-sol" && item.effort == "medium" ? .semibold : .regular).monospacedDigit())
            }
        }
    }

    private var taskHeader: some View {
        HStack(spacing: 8) {
            Text(language == .english ? "Task" : "任务").frame(width: 64, alignment: .leading)
            Text(L10n.string("model_effort", language: language))
            Spacer(minLength: 0)
            Text(L10n.string("duration", language: language)).frame(width: 58, alignment: .trailing)
            Text("Token").frame(width: 72, alignment: .trailing)
            Text(L10n.string("weekly_drop", language: language)).frame(width: 68, alignment: .trailing)
        }
        .font(.system(size: 11, weight: .semibold))
        .foregroundStyle(.secondary)
    }

    private var taskRows: some View {
        Group {
            if analytics.tasks.count > 7 {
                ScrollView { taskRowList }.frame(height: 210)
            } else {
                taskRowList
            }
        }
    }

    private var taskRowList: some View {
        VStack(spacing: 7) {
            ForEach(Array(analytics.tasks.prefix(20).enumerated()), id: \.element.id) { index, task in
                HStack(spacing: 8) {
                    Text("#\(index + 1)").frame(width: 64, alignment: .leading)
                    Text(profileLabel(model: task.model, effort: task.effort))
                        .lineLimit(1)
                    Spacer(minLength: 0)
                    Text(formatDuration(task.duration)).frame(width: 58, alignment: .trailing)
                    Text(formatTokens(task.usage.total)).frame(width: 72, alignment: .trailing)
                    Text(formatQuota(task.weeklyQuotaPoints))
                        .frame(width: 68, alignment: .trailing)
                }
                .font(.system(size: 12).monospacedDigit())
            }
        }
    }

    private func profileLabel(model: String?, effort: String?) -> String {
        "\(model ?? L10n.string("local_token_unknown_model", language: language)) · \(effort ?? "—")"
    }

    private func formatQuota(_ value: Double?) -> String {
        guard let value else { return "—" }
        return String(format: "%.2f pp", value)
    }

    private func formatQuotaRate(_ value: Double?) -> String {
        guard let value else { return "—" }
        return String(format: "%.2f pp", value)
    }

    private func formatDuration(_ seconds: TimeInterval) -> String {
        if seconds < 60 { return "<1m" }
        if seconds < 3_600 { return "\(Int(seconds / 60))m" }
        return String(format: "%.1fh", seconds / 3_600)
    }

    private func formatTokens(_ tokens: Int) -> String {
        TokenAmountFormatter.compact(tokens)
    }

    private func component(_ label: String, _ value: Int?) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(label).lineLimit(1).minimumScaleFactor(0.85)
            Text(value.map(formatTokens) ?? "—").fontWeight(.semibold).monospacedDigit()
        }
        .font(.system(size: 13))
        .foregroundStyle(.primary)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .background(GateColors.surface, in: RoundedRectangle(cornerRadius: 8))
    }
}

private enum PopoverPage {
    case accounts
    case manageAccounts
}

private struct IdentityStatusBanner: View {
    let title: String
    let systemImage: String
    let color: Color
    let retryTitle: String
    let onRetry: () -> Void
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: systemImage)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(color)

            Text(title)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(color)
                .lineLimit(2)

            Spacer(minLength: 6)

            Button(retryTitle, action: onRetry)
                .buttonStyle(.plain)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(color)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(bannerBackground)
    }

    private var bannerBackground: Color {
        colorScheme == .dark
            ? Color(red: 0.30, green: 0.105, blue: 0.115)
            : Color(red: 1.0, green: 0.90, blue: 0.90)
    }
}

struct SwitchingPage: View {
    @ObservedObject var model: AppModel
    let account: AccountProfile

    var body: some View {
        VStack(spacing: 18) {
            ProgressView()
                .controlSize(.large)
                .tint(.orange)

            VStack(spacing: 6) {
                Text(model.text("switch_progress_" + model.switchProgress.rawValue))
                    .font(.system(size: 15, weight: .bold))
                Text(account.preferredLabel)
                    .font(.system(size: 15))
                    .foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, minHeight: 190)
        .padding(24)
    }
}

struct InlineErrorBanner: View {
    let title: String
    let message: String
    let dismissTitle: String
    let onDismiss: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 9) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 12))
                .foregroundStyle(.orange)
                .padding(.top, 2)

            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.system(size: 15, weight: .semibold))
                Text(message)
                    .font(.system(size: 13))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            Spacer(minLength: 4)

            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.system(size: 9, weight: .semibold))
                    .frame(width: 22, height: 22)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(dismissTitle)
            .help(dismissTitle)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(Color.orange.opacity(0.08))
    }
}
