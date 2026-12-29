import AppKit
import OSLog
import Foundation
import ServiceManagement
import SwiftUI

private enum UsageRefreshResult: Sendable {
    case success(UUID, WeeklyUsage?, TokenActivity?, String?, String?, Date?, String?, Date)
    case failure(UUID, String)
    case loginChanged(UUID)
}

enum LaunchAtLoginState: Equatable {
    case disabled
    case enabled
    case requiresApproval
    case unavailable

    init(status: SMAppService.Status) {
        switch status {
        case .notRegistered:
            self = .disabled
        case .enabled:
            self = .enabled
        case .requiresApproval:
            self = .requiresApproval
        case .notFound:
            self = .unavailable
        @unknown default:
            self = .unavailable
        }
    }

    var isOn: Bool {
        self == .enabled || self == .requiresApproval
    }
}

enum ActiveIdentityVerificationState: Equatable {
    case checking
    case confirmed
    case unavailable
    case mismatch
}

@MainActor
final class AppModel: ObservableObject {
    @Published private(set) var insights: [UUID: QuotaInsights] = [:]
    private let banner = GateReminder()
    @Published var limitAlerts = !UserDefaults.standard.bool(forKey: "GateDisableLimitAlerts") {
        didSet { UserDefaults.standard.set(!limitAlerts, forKey: "GateDisableLimitAlerts") }
    }

    func previewLimit() {
        banner.show("演示 · 当前账号已达上限，点击仅测试按钮。", limit: true,
                    button: "模拟切换到备用账号") { [weak self] in
            self?.banner.show("测试完成 · 未切换账号，未重启桌面端")
        }
    }

    private func offerSwitch(source: UUID, fresh: Set<UUID>) {
        guard limitAlerts, activeIdentityConfirmed, activeAccountID == source,
              case let .loaded(usage) = usageStates[source], LimitNotice.exhausted(usage, now: Date()),
              let account = accounts.first(where: { $0.id == source }) else { return }
        let now = Date()
        let options = accounts.compactMap { item -> (AccountProfile, Int)? in
            guard item.id != source, fresh.contains(item.id), !cachedQuotaIDs.contains(item.id),
                  case let .loaded(value) = usageStates[item.id],
                  let score = LimitNotice.score(value, now: now) else { return nil }
            return (item, score)
        }
        let name = account.nickname ?? account.subscriptionBadge ?? "当前账号"
        let reset = usage.fiveHourResetsAt.map { " · " + $0.formatted(date: .omitted, time: .shortened) + " 重置" } ?? ""
        guard let target = options.max(by: { $0.1 < $1.1 })?.0 else {
            banner.show(name + reset + " · 暂无已确认可用的备用账号", limit: true)
            return
        }
        var label = target.nickname ?? target.subscriptionBadge ?? "备用账号"
        if accounts.filter({ ($0.nickname ?? $0.subscriptionBadge ?? "备用账号") == label }).count > 1 {
            label += " · " + String(target.preferredLabel.prefix(4)) + "…"
        }
        banner.show(name + reset + "。切换可能重启桌面端，当前任务不会转移。", limit: true,
                    button: "切换到 " + label) { [weak self] in
            Task { await self?.switchFromLimit(source: source, target: target.id) }
        }
    }

    private func switchFromLimit(source: UUID, target: UUID) async {
        await confirmActiveIdentity(showChecking: false)
        guard activeIdentityConfirmed, activeAccountID == source, !isAddingAccount, !isMutating, !checkingTasks,
              case let .loaded(current) = usageStates[source], LimitNotice.exhausted(current, now: Date()),
              case let .loaded(other) = usageStates[target], LimitNotice.score(other, now: Date()) != nil else {
            banner.show("账号状态已变化或正在操作，未切换。请刷新额度。")
            return
        }
        await handleNotificationSwitchRequest(profileID: target, alreadyConfirmed: true)
    }

    func previewAlert() {
        banner.show("测试提醒 · 5 小时剩余 10% · 不消耗额度")
    }

    func setThreshold(_ value: Int) async { await updateSettings { $0.lowQuotaThreshold = value } }
    func setRecoveryAlerts(_ value: Bool) async { await updateSettings { $0.recoveryAlerts = value } }

    private func recordQuota(_ usage: WeeklyUsage, id: UUID, at date: Date) async {
        guard let account = accounts.first(where: { $0.id == id }) else { return }
        var track = insights[id] ?? QuotaInsights()
        let message = track.record(usage, at: date, threshold: settings.lowQuotaThreshold,
                                   recovery: settings.recoveryAlerts)
        insights[id] = track
        do { try await store.saveInsights(insights) } catch { showError(error) }
        if let message, notificationService is QuotaNotificationService,
           !(id == activeAccountID && activeIdentityConfirmed && limitAlerts && LimitNotice.exhausted(usage, now: date)) {
            let label = account.nickname ?? account.subscriptionBadge ?? "Codex"
            let suffix = accounts.filter { $0.subscriptionBadge == account.subscriptionBadge }.count > 1
                ? " · " + String(account.preferredLabel.prefix(3)) + "…" : ""
            banner.show(label + suffix + " · " + message)
        }
    }

    @Published private(set) var accounts: [AccountProfile] = []
    @Published private(set) var activeAccountID: UUID?
    @Published private(set) var usageStates: [UUID: UsageViewState] = [:]
    @Published private(set) var tokenActivities: [UUID: TokenActivity] = [:]
    @Published private(set) var cachedQuotaIDs: Set<UUID> = []
    @Published private(set) var quotaFetchedAt: [UUID: Date] = [:]
    @Published private(set) var tokenFetchedAt: [UUID: Date] = [:]
    @Published private(set) var tokenRefreshPending: Set<UUID> = []
    @Published private(set) var tokenActivityRefreshFinished = false
    @Published private(set) var tokenRefreshErrors: [UUID: String] = [:]
    @Published private(set) var localTokenSnapshot: LocalTokenUsageSnapshot?
    @Published private(set) var taskUsageAnalytics: TaskUsageAnalyticsSnapshot = .empty
    @Published private(set) var warmupStatuses: [UUID: WarmupRecord] = [:]
    @Published private(set) var settings: AppSettings = .default
    @Published private(set) var switchProgress: SwitchProgress = .stoppingRequests
    @Published private(set) var switchingAccount: AccountProfile?
    @Published private(set) var switchedAccount: AccountProfile?
    @Published private(set) var isMutating = false
    @Published private(set) var isAddingAccount = false
    @Published private(set) var isSavingSettings = false
    @Published var visibleError: OperationError?
    @Published private(set) var activeIdentityState: ActiveIdentityVerificationState = .checking
    @Published private(set) var launchAtLoginState: LaunchAtLoginState = .disabled

    @Published private(set) var automationStatusKey = "automation_off"
    private let automation: any DesktopAutomating
    private var identityMonitorTask: Task<Void, Never>?
    private var lastObservedCredentialRevision: String?
    private var nextIdentityRetry: ContinuousClock.Instant?
    private var retrySeconds = 3
    private var checkingIdentity = 0
    private static let identityLog = Logger(subsystem: "com.claudeban.claudegate", category: "CodexIdentity")
    private let store: AccountStore
    private let codex: CodexClient
    private let loginService: any LoginServicing
    private let switchService: any SwitchServicing
    private let desktop: any DesktopControlling
    private let taskStateReader: any DesktopTaskStateReading
    private let notificationService: any QuotaNotificationServicing
    private let operationGate: AccountOperationGate
    private let localUsageScanner: LocalSessionUsageScanner?
    private let taskUsageTracker: TaskUsageTracker?
    private var hasStarted = false
    private var startTask: Task<Void, Never>?
    private var usageRefreshTask: Task<Void, Never>?
    private var nextUsageRefreshTask: Task<Void, Never>?
    private var addAccountTask: Task<Void, Never>?
    private var backgroundUsageRefreshInterval: Duration = .seconds(30)
    private var isBackgroundUsageRefreshEnabled = false
    private var lastNotifiedFiveHourResetAt: [UUID: Date] = [:]

    init(
        store: AccountStore,
        codex: CodexClient,
        switchService: any SwitchServicing,
        operationGate: AccountOperationGate,
        desktop: any DesktopControlling = DesktopController(),
        taskStateReader: (any DesktopTaskStateReading)? = nil,
        notificationService: any QuotaNotificationServicing = InertQuotaNotificationService(),
        loginService: (any LoginServicing)? = nil,
        localUsageScanner: LocalSessionUsageScanner? = nil,
        taskUsageTracker: TaskUsageTracker? = nil,
        automation: any DesktopAutomating = DesktopAutomation()
    ) {
        self.automation = automation
        self.store = store
        self.codex = codex
        self.loginService = loginService ?? codex
        self.switchService = switchService
        self.operationGate = operationGate
        self.desktop = desktop
        self.taskStateReader = taskStateReader ?? codex
        self.notificationService = notificationService
        self.localUsageScanner = localUsageScanner
        self.taskUsageTracker = taskUsageTracker
    }

    static func live() -> AppModel {
        let store = AccountStore()
        let codex = CodexClient()
        let operationGate = AccountOperationGate()
        let recovery = SwitchRecoveryStore()
        let desktop = DesktopController()
        return AppModel(
            store: store,
            codex: codex,
            switchService: SwitchCoordinator(
                desktop: desktop,
                store: store,
                codex: codex,
                recovery: recovery,
                operationGate: operationGate
            ),
            operationGate: operationGate,
            desktop: desktop,
            notificationService: QuotaNotificationService(),
            localUsageScanner: LocalSessionUsageScanner(),
            taskUsageTracker: TaskUsageTracker()
        )
    }

    func text(_ key: String) -> String {
        L10n.string(key, language: settings.language)
    }

    func format(_ key: String, _ argument: String) -> String {
        String(format: text(key), argument)
    }

    var activeShowsFiveHour: Bool {
        accounts.first { $0.id == activeAccountID }?.supportsFiveHourUsage ?? true
    }

    var menuBarQuota: MenuBarQuotaPresentation {
        MenuBarQuotaPresentation(
            state: activeAccountID.flatMap { usageStates[$0] },
            identityConflict: !activeIdentityConfirmed,
            showsFiveHour: activeShowsFiveHour,
            isCached: activeAccountID.map { cachedQuotaIDs.contains($0) } ?? false
        )
    }

    var menuBarTooltip: String {
        guard activeIdentityConfirmed else {
            return text(activeIdentityState == .mismatch ? "identity_mismatch" : "identity_temporarily_unavailable")
        }
        let status = activeAccountID.flatMap { usageStates[$0] }
        var lines = [activeAccountLabel ?? "Codex", text("quota_order_hint")]
        if status?.refreshError != nil { lines.append(text("usage_cached")) }
        else if activeAccountID.map({ cachedQuotaIDs.contains($0) }) == true { lines.append(text("quota_saved")) }
        if let date = activeAccountID.flatMap({ quotaFetchedAt[$0] }) {
            lines.append(text("quota_updated") + " " + date.formatted(date: .abbreviated, time: .standard))
        }
        return lines.joined(separator: "\n")
    }

    var activeRemainingPercent: Int? {
        guard let activeAccountID else { return nil }
        return usageStates[activeAccountID]?.displayedUsage?.remainingPercent
    }

    var activeAccountLabel: String? {
        guard let activeAccountID else { return nil }
        return accounts.first(where: { $0.id == activeAccountID })?.preferredLabel
    }

    var commonTokenDateKey: String? {
        guard !accounts.isEmpty else { return nil }
        let activities = accounts.compactMap { tokenActivities[$0.id] }
        guard activities.count == accounts.count else { return nil }
        return TokenActivity.latestCommonDateKey(in: activities)
    }

    /// The UI's primary Token row always names the current Beijing natural day.
    /// A missing bucket never causes an older server day to replace it.
    var tokenReportingDate: String? {
        TokenActivity.dateKey()
    }

    var reportedTokenTotal: Int? {
        localTokenSnapshot?.todayTokens
    }

    var reportedTokenCoverage: (Int, Int) {
        let today = TokenActivity.dateKey()
        let count = accounts.reduce(into: 0) { count, account in
            guard tokenActivities[account.id]?.tokens(on: today) != nil else { return }
            count += 1
        }
        return (count, accounts.count)
    }

    var activeIdentityConfirmed: Bool {
        activeIdentityState == .confirmed
    }

    var displayedAccounts: [AccountProfile] {
        accounts.sorted { lhs, rhs in
            if lhs.id == rhs.id { return false }
            if lhs.id == activeAccountID { return true }
            if rhs.id == activeAccountID { return false }
            return (lhs.lastUsedAt ?? lhs.createdAt) > (rhs.lastUsedAt ?? rhs.createdAt)
        }
    }

    var launchesAtLogin: Bool {
        launchAtLoginState.isOn
    }

    var launchAtLoginRequiresApproval: Bool {
        launchAtLoginState == .requiresApproval
    }

    var launchAtLoginUnavailable: Bool {
        launchAtLoginState == .unavailable
    }

    func start() async {
        if let startTask {
            await startTask.value
            return
        }
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.performStart()
        }
        startTask = task
        await task.value
    }

    private func performStart() async {
        guard !hasStarted else { return }
        hasStarted = true
        await localUsageScanner?.start { [weak self] snapshot in
            guard let self else { return }
            self.localTokenSnapshot = snapshot
            Task { @MainActor [weak self] in
                guard let self, let id = self.activeAccountID, let tracker = self.taskUsageTracker else { return }
                self.taskUsageAnalytics = await tracker.snapshot(accountID: id, tasks: snapshot.last30DaysTasks)
            }
        }
        refreshLaunchAtLoginStatus()
        do {
            let recoveryWarning: OperationError?
            do {
                try await switchService.recoverIfNeeded()
                recoveryWarning = nil
            } catch let error as OperationError {
                // A committed target remains authoritative. Its verification,
                // Desktop reopen, or journal cleanup warning must not prevent
                // the account registry and settings from loading.
                recoveryWarning = error
            }
            settings = try await store.loadSettings()
            do { insights = try await store.loadInsights() } catch { showError(error) }
            testResults = (try? await store.loadTestResults()) ?? [:]
            var registry = try await store.loadRegistry()
            if registry.accounts.isEmpty, await store.activeCredentialExists() {
                let credential = try await store.readActiveCredential()
                let identity = try await Self.readLogin(codex: codex, store: store, credential: credential)
                let profile = AccountProfile(
                    id: UUID(),
                    displayName: identity.email ?? identity.suggestedDisplayName,
                    email: identity.email,
                    accountID: identity.accountID,
                    planType: identity.planType,
                    createdAt: Date(),
                    lastUsedAt: Date()
                )
                try await store.importCurrentProfile(profile, credential: credential)
                registry = try await store.loadRegistry()
            }
            apply(registry)
            do {
                apply(try await store.loadUsageCache())
            } catch {
                showError(error)
            }
            do {
                let history = try await store.loadWarmupHistory()
                warmupStatuses = history.lastRecordByProfile.reduce(into: [:]) { values, item in
                    guard let id = UUID(uuidString: item.key) else { return }
                    // An interrupted request must not remain "in progress" after relaunch.
                    guard item.value.outcome != .attempting else { return }
                    values[id] = item.value
                }
            } catch {
                showError(error)
            }
            await confirmActiveIdentity()
            if let recoveryWarning {
                visibleError = recoveryWarning
            }
        } catch {
            showError(error)
        }
    }

    func refreshWeeklyUsage() {
        if isBackgroundUsageRefreshEnabled {
            scheduleNextWeeklyUsageRefresh()
        }
        guard !accounts.isEmpty, !checkingTasks, !isMutating, !isAddingAccount, usageRefreshTask == nil else { return }
        tokenActivityRefreshFinished = false
        tokenRefreshPending = Set(accounts.map(\.id))
        usageRefreshTask = Task { [weak self] in
            guard let self else { return }
            await self.performWeeklyUsageRefresh()
            self.usageRefreshTask = nil
        }
    }

    func refreshLocalTokenUsage() {
        Task { [weak self] in
            guard let self else { return }
            guard let snapshot = await self.localUsageScanner?.refresh() else { return }
            self.localTokenSnapshot = snapshot
            if let id = self.activeAccountID, let tracker = self.taskUsageTracker {
                self.taskUsageAnalytics = await tracker.snapshot(accountID: id, tasks: snapshot.last30DaysTasks)
            }
        }
    }

    func stopLocalTokenMonitoring() async {
        await localUsageScanner?.stop()
    }

    func waitForWeeklyUsageRefresh() async {
        await usageRefreshTask?.value
    }

    func startBackgroundUsageRefresh(every interval: Duration = .seconds(30)) async {
        backgroundUsageRefreshInterval = interval
        isBackgroundUsageRefreshEnabled = true
        await start()
        refreshWeeklyUsage()
        identityMonitorTask?.cancel()
        identityMonitorTask = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
                guard let self else { return }
                if !self.isMutating && !self.isAddingAccount {
                    let revision = try? await self.store.activeCredentialRevision()
                    guard self.checkingIdentity == 0 else { continue }
                    let changed = revision != self.lastObservedCredentialRevision
                    let retryDue = self.nextIdentityRetry.map { ContinuousClock.now >= $0 } ?? false
                    if changed || retryDue {
                        if changed { self.activeIdentityState = .checking }
                        await self.confirmActiveIdentity(showChecking: false)
                        if self.activeIdentityConfirmed { self.refreshWeeklyUsage() }
                    }
                }
            }
        }
    }

    func stopBackgroundUsageRefresh() {
        isBackgroundUsageRefreshEnabled = false
        identityMonitorTask?.cancel()
        identityMonitorTask = nil
        nextUsageRefreshTask?.cancel()
        nextUsageRefreshTask = nil
        Task { [localUsageScanner] in await localUsageScanner?.stop() }
    }

    private func scheduleNextWeeklyUsageRefresh() {
        nextUsageRefreshTask?.cancel()
        var interval = backgroundUsageRefreshInterval
        let now = Date()
        if settings.automaticWarmupEnabled, let next = settings.scheduledTime(at: now), next > now {
            interval = min(interval, .seconds(next.timeIntervalSince(now)))
        }
        let delay = interval
        nextUsageRefreshTask = Task { [weak self] in
            do {
                try await Task.sleep(for: delay)
            } catch {
                return
            }
            guard !Task.isCancelled, let self else { return }
            self.nextUsageRefreshTask = nil
            self.refreshWeeklyUsage()
        }
    }

    @Published private(set) var unsavedUsage: WeeklyUsage?

    private func acceptedQuota(_ usage: WeeklyUsage?, id: UUID, at now: Date) -> WeeklyUsage? {
        guard let usage else { return nil }
        if let previous = usageStates[id]?.displayedUsage,
           usage.conflictsWithRecentWindow(previous, fetchedAt: quotaFetchedAt[id], now: now) {
            usageStates[id] = .stale(previous, text("usage_cached"))
            cachedQuotaIDs.insert(id)
            return nil
        }
        return usage
    }

    private func performWeeklyUsageRefresh() async {
        await confirmActiveIdentity(showChecking: false)
        guard !Task.isCancelled else { return }
        if case .mismatch = activeIdentityState {
            // A third sign-in can be valid without belonging to either saved profile.
            // Display only, never assign its limits to a saved account.
            unsavedUsage = try? await operationGate.run { [codex, store] in
                let before = try await store.activeCredentialRevision()
                let usage = try await codex.readWeeklyUsage(profileHome: await store.activeCodexHome())
                guard before == (try await store.activeCredentialRevision()) else { throw CodexClientError.identityUnavailable }
                return usage
            }
        } else { unsavedUsage = nil }
        // Bind the foreground request to the exact login we just verified.
        // A registry entry alone can outlive a failed identity check.
        let foregroundID = activeAccountID
        let verifiedRevision = activeIdentityConfirmed ? lastObservedCredentialRevision : nil
        let targets = displayedAccounts.filter { $0.id != foregroundID || verifiedRevision != nil }

        var fresh = Set<UUID>()
        var limitSource: UUID?
        await withTaskGroup(of: UsageRefreshResult.self) { group in
            for account in targets {
                let id = account.id
                let foreground = id == foregroundID
                group.addTask { [codex, operationGate, store] in
                    do {
                        let values = try await operationGate.run {
                            let home = foreground ? await store.activeCodexHome() : await store.profileHome(id: id)
                            if foreground, (try? await store.activeCredentialRevision()) != verifiedRevision {
                                throw DesktopAutomationError.changed
                            }
                            let usage: WeeklyUsage?
                            let quotaError: String?
                            do {
                                usage = try await codex.readWeeklyUsage(profileHome: home)
                                quotaError = nil
                            } catch {
                                usage = nil
                                quotaError = error.localizedDescription
                            }
                            let quotaAt = Date()
                            let tokens: TokenActivity?
                            let tokenError: String?
                            let tokenFetchedAt: Date?
                            do {
                                tokens = try await codex.readTokenActivity(profileHome: home)
                                tokenError = nil
                                tokenFetchedAt = Date()
                            } catch {
                                tokens = nil
                                tokenError = error.localizedDescription
                                tokenFetchedAt = nil
                            }
                            let identity = try? await codex.readIdentity(profileHome: home)
                            if foreground, (try? await store.activeCredentialRevision()) != verifiedRevision {
                                throw DesktopAutomationError.changed
                            }
                            if let identity, !identity.matches(account) { throw DesktopAutomationError.changed }
                            return (usage, tokens, identity?.planType, tokenError, tokenFetchedAt, quotaError, quotaAt)
                        }
                        return .success(id, values.0, values.1, values.2, values.3, values.4, values.5, values.6)
                    } catch DesktopAutomationError.changed {
                        return .loginChanged(id)
                    } catch {
                        return .failure(id, error.localizedDescription)
                    }
                }
            }
            for await result in group {
                // Cancellation is a foreground handoff, not a quota failure.
                guard !Task.isCancelled else { continue }
                switch result {
                case let .loginChanged(id):
                    tokenRefreshPending.remove(id)
                    if id == foregroundID { await confirmActiveIdentity() }
                    if usageStates[id]?.displayedUsage != nil { cachedQuotaIDs.insert(id) }
                case let .success(id, usage, activity, planType, tokenError, fetchedAt, quotaError, quotaAt):
                    guard accounts.contains(where: { $0.id == id }) else { continue }
                    if id == foregroundID {
                        guard activeIdentityConfirmed, activeAccountID == id,
                              lastObservedCredentialRevision == verifiedRevision else { continue }
                    }
                    tokenRefreshErrors[id] = tokenError
                    tokenRefreshPending.remove(id)
                    let previousUsage = usageStates[id]?.displayedUsage
                    let usage = acceptedQuota(usage, id: id, at: quotaAt)
                    if let usage {
                        fresh.insert(id)
                        if id == activeAccountID, activeIdentityConfirmed, limitAlerts,
                           LimitNotice.exhausted(usage, now: quotaAt) {
                            if insights[id, default: QuotaInsights()].claimLimit(usage, at: quotaAt) {
                                limitSource = id
                            }
                        }
                        usageStates[id] = .loaded(usage)
                        quotaFetchedAt[id] = quotaAt
                        cachedQuotaIDs.remove(id)
                        await recordQuota(usage, id: id, at: quotaAt)
                        if id == activeAccountID, activeIdentityConfirmed,
                           let snapshot = localTokenSnapshot, let tracker = taskUsageTracker {
                            taskUsageAnalytics = await tracker.record(
                                accountID: id,
                                usage: usage,
                                tasks: snapshot.last30DaysTasks
                            )
                        }
                    } else if let quotaError {
                        usageStates[id] = refreshFailure(quotaError, previous: previousUsage)
                    }
                    if let activity {
                        // Publish each successful token response before cache
                        // persistence and before the remaining accounts finish.
                        tokenActivities[id] = activity
                        if let fetchedAt {
                            tokenFetchedAt[id] = fetchedAt
                        }
                    }
                    do {
                        if let usage { try await store.cacheWeeklyUsage(usage, profileID: id, fetchedAt: quotaAt) }
                        if let activity, let fetchedAt {
                            try await store.cacheTokenActivity(
                                activity,
                                profileID: id,
                                fetchedAt: fetchedAt
                            )
                        }
                        if let planType {
                            try await store.updatePlanType(id: id, planType: planType)
                            if let index = accounts.firstIndex(where: { $0.id == id }) {
                                accounts[index].planType = planType
                            }
                        }
                        if let usage {
                            await notifyIfFiveHourResetReached(
                                profileID: id,
                                previousUsage: previousUsage,
                                currentUsage: usage
                            )
                        }
                    } catch {
                        showError(error)
                    }
                case let .failure(id, message):
                    guard accounts.contains(where: { $0.id == id }) else { continue }
                    tokenRefreshErrors[id] = message
                    tokenRefreshPending.remove(id)
                    usageStates[id] = refreshFailure(message, previous: usageStates[id]?.displayedUsage)
                }
            }
        }
        tokenRefreshPending.removeAll()
        tokenActivityRefreshFinished = true
        if let limitSource, !Task.isCancelled, notificationService is QuotaNotificationService {
            offerSwitch(source: limitSource, fresh: fresh)
        }
        await performQuotaAutomation()
    }

    private func refreshFailure(_ message: String, previous: WeeklyUsage?) -> UsageViewState {
        if message.contains("401") || message.localizedCaseInsensitiveContains("unauthorized") {
            return .unavailable("401")
        }
        let reason = text("usage_unavailable")
        return previous.map { .stale($0, reason) } ?? .unavailable(reason)
    }

    @Published private(set) var resetStatus: [UUID: String] = [:]

    func eligibleForReset(_ account: AccountProfile) -> Bool {
        guard account.supportsFiveHourUsage else { return false }
        if case let .loaded(usage) = usageStates[account.id] { return usage.monthlyOnly != true }
        return true
    }

    func selectedForReset(_ id: UUID) -> Bool {
        if let account = accounts.first(where: { $0.id == id }), !eligibleForReset(account) { return false }
        return settings.resetProfiles?.contains(id) ?? (settings.warmupAfterResetEnabled && activeAccountID == id)
    }

    func selectForReset(_ id: UUID, enabled: Bool) async {
        var ids = settings.warmupAfterResetEnabled ? Set(accounts.filter { selectedForReset($0.id) }.map(\.id)) : Set<UUID>()
        if enabled { ids.insert(id) } else { ids.remove(id) }
        if await updateSettings({ $0.resetProfiles = ids; $0.warmupAfterResetEnabled = !ids.isEmpty }) {
            refreshWeeklyUsage()
        }
    }

    func setWarmupAfterResetEnabled(_ enabled: Bool) async {
        if await updateSettings({
            if enabled && ($0.resetProfiles?.isEmpty ?? true) {
                $0.resetProfiles = Set(accounts.filter { eligibleForReset($0) }.map(\.id))
            }
            $0.warmupAfterResetEnabled = enabled
        }) { refreshWeeklyUsage() }
    }

    private var lastResumeCandidate: String?
    func setAutomaticResumeEnabled(_ enabled: Bool) async {
        if enabled && settings.resumeThreads.isEmpty { automationStatusKey = "automation_select_chat"; return }
        if await updateSettings({ $0.automaticResumeEnabled = enabled }) { refreshWeeklyUsage() }
    }

    func selectResumeThread(_ input: String, enable: Bool = false) async -> Bool {
        let raw = input.trimmingCharacters(in: .whitespacesAndNewlines)
        let value = raw.hasPrefix("codex://threads/") ? String(raw.dropFirst("codex://threads/".count)).components(separatedBy: "?")[0] : raw
        guard let id = UUID(uuidString: value), let accountID = activeAccountID, activeIdentityConfirmed else {
            automationStatusKey = "automation_invalid_chat"
            return false
        }
        do {
            let initial = settings
            let snapshot = try await automation.inspect(threadID: id.uuidString.lowercased(), home: await store.activeCodexHome())
            guard snapshot.state != .unknown else { throw DesktopAutomationError.unsupported }
            guard activeAccountID == accountID, activeIdentityConfirmed else { throw DesktopAutomationError.changed }
            guard initial == settings else { throw DesktopAutomationError.changed }
            guard settings.resumeThreads.isEmpty || settings.resumeAccountID == accountID else {
                automationStatusKey = "automation_account_changed"
                return false
            }
            let thread = id.uuidString.lowercased()
            let saved = await updateSettings {
                if !$0.resumeThreads.contains(thread) { $0.replaceResumeThreads($0.resumeThreads + [thread]) }
                $0.resumeAccountID = accountID
                if enable { $0.automaticResumeEnabled = true }
            }
            if saved { automationStatusKey = "automation_monitoring"; refreshWeeklyUsage() }
            return saved
        } catch DesktopAutomationError.unsupported {
            automationStatusKey = "automation_unsupported"
            return false
        } catch DesktopAutomationError.changed {
            automationStatusKey = "automation_state_changed"
            return false
        } catch {
            automationStatusKey = "automation_connection_required"
            return false
        }
    }

    func clearResumeThread(_ id: String? = nil) async {
        if await updateSettings({ $0.replaceResumeThreads($0.resumeThreads.filter { id != nil && $0 != id }) }) {
            automationStatusKey = settings.automaticResumeEnabled ? "automation_monitoring" : "automation_off"
        }
    }

    func resetSummary(_ id: UUID) -> String {
        let status = resetStatus[id] ?? "automation_waiting_identity"
        if ["automation_waiting_quota", "automation_warmed", "schedule_waiting", "automation_already_attempted"].contains(status),
           case let .loaded(usage) = usageStates[id], !cachedQuotaIDs.contains(id),
           let reset = usage.fiveHourResetsAt, reset > Date(),
           !QuotaAutomationPolicy.isIdlePlaceholder(usage, now: quotaFetchedAt[id] ?? Date()) {
            let time = reset.formatted(date: .omitted, time: .standard)
            let english = settings.language == .english
            let next = (english ? "Next reset " : "下次恢复 ") + time
            if let last = warmupStatuses[id], last.outcome == .confirmed,
               QuotaAutomationPolicy.confirmsWindow(usage, attempted: last.attemptedAt, now: Date()) {
                return (english ? "Warm-up confirmed · " : "本轮预热成功 · ") + next
            }
            return next
        }
        return text(status)
    }

    // Each eligible profile has its own deadline and persistent dispatch claim.
    func performQuotaAutomation(now: Date = Date()) async {
        defer {
            let usage: WeeklyUsage? = activeAccountID.flatMap {
                if case let .loaded(value) = usageStates[$0] { return value }
                return nil
            }
            let observation = AutomationObservation(at: Date(), status: automationStatusKey,
                fiveHourResetsAt: usage?.fiveHourResetsAt, weeklyResetsAt: usage?.resetsAt)
            Task { [store] in try? await store.recordAutomationObservation(observation) }
        }
        guard !Task.isCancelled else { return }
        guard settings.warmupAfterResetEnabled || settings.automaticResumeEnabled || accounts.contains(where: { settings.schedules($0.id, at: now) }) else {
            automationStatusKey = "automation_off"; return
        }
        let targets = accounts.filter {
            (eligibleForReset($0) && settings.schedules($0.id, at: now)) ||
            (settings.warmupAfterResetEnabled && selectedForReset($0.id)) ||
            (settings.automaticResumeEnabled && $0.id == activeAccountID)
        }
        if targets.isEmpty { automationStatusKey = "automation_waiting_identity" }
        for account in targets {
            guard !Task.isCancelled, !isMutating, !isAddingAccount else { return }
            let previous = resetStatus[account.id]
            await processReset(account, now: quotaFetchedAt[account.id] ?? now)
            if previous == "automation_unconfirmed", automationStatusKey == "automation_waiting_quota",
               warmupStatuses[account.id]?.outcome == .confirmed { automationStatusKey = "automation_warmed" }
            resetStatus[account.id] = automationStatusKey
            if settings.fiveHourResetNotificationsEnabled, let service = notificationService as? QuotaNotificationService {
                let notice = noticeForReset(account)
                if lastResetNotice[account.id] != notice {
                    lastResetNotice[account.id] = notice
                    if let notice { try? await service.sendWarmupNotice(account: account, body: notice) }
                }
            }
            if previous != automationStatusKey, ["automation_request_timeout", "automation_request_failed"].contains(automationStatusKey) {
                let record = WarmupRecord(attemptedAt: now, outcome: .failed, model: nil)
                warmupStatuses[account.id] = record
                try? await store.recordWarmupResult(profileID: account.id, record: record)
            }
        }
    }

    private var lastResetNotice: [UUID:String] = [:]
    private func noticeForReset(_ account: AccountProfile) -> String? {
        if case .unavailable("401") = usageStates[account.id] { return "登录失效，请重新登录。" }
        if case let .loaded(usage) = usageStates[account.id], usage.remainingPercent == 0 { return "周额度已用完，预热暂停。" }
        if ["automation_request_timeout","automation_request_failed","automation_warmed","automation_unconfirmed"].contains(automationStatusKey) {
            return text(automationStatusKey)
        }
        return nil
    }

    @Published private(set) var testResults: [UUID:String] = [:]
    func testWarmup(_ account: AccountProfile) async {
        guard !isAddingAccount, !isMutating else { return }
        isMutating = true
        defer { isMutating = false }
        let started = Date().formatted(date: .abbreviated, time: .standard)
        testResults[account.id] = "手动测试 · " + started + " · 核对中，结果待确认"
        do { try await store.saveTestResults(testResults) }
        catch { showError(error); return }
        await usageRefreshTask?.value
        let current = account.id == activeAccountID
        do {
            let home = current ? await store.activeCodexHome() : await store.profileHome(id: account.id)
            let result = try await operationGate.run { [store, codex] in
                let revision = try await store.revisionForDispatch(id: account.id, foreground: current)
                guard try await codex.readIdentity(profileHome: home).matches(account) else { throw DesktopAutomationError.changed }
                let usage = try await codex.readAutomationUsage(profileHome: home)
                guard account.supportsFiveHourUsage, (usage.fiveHourRemainingPercent ?? 0) > 0,
                      usage.remainingPercent > 0 else { throw CodexClientError.weeklyUsageUnavailable }
                let model = try await codex.warmup(profileHome: home) {
                    guard try await store.revisionForDispatch(id: account.id, foreground: current) == revision else {
                        throw DesktopAutomationError.changed
                    }
                }
                return (model, try? await codex.readAutomationUsage(profileHome: home))
            }
            if let updated = acceptedQuota(result.1, id: account.id, at: Date()) {
                usageStates[account.id] = .loaded(updated)
                cachedQuotaIDs.remove(account.id)
                quotaFetchedAt[account.id] = Date()
                try? await store.cacheWeeklyUsage(updated, profileID: account.id)
            }
            testResults[account.id] = "手动请求成功 · \(result.0) · \(started)"
        } catch CodexClientError.weeklyUsageUnavailable {
            testResults[account.id] = "手动测试 · " + started + " · 未发送，请刷新额度后检查 5 小时及周限额"
        } catch { testResults[account.id] = "手动测试 · " + started + " · 未确认成功，请检查登录和额度" }
        do { try await store.saveTestResults(testResults) } catch { showError(error) }
    }

    private var pendingIdle: [UUID: (at: Date, reset: Date)] = [:]
    private func processReset(_ account: AccountProfile, now: Date) async {
        let activeID = account.id
        let foreground = activeAccountID == activeID
        guard (!foreground || activeIdentityConfirmed), !cachedQuotaIDs.contains(activeID),
              account.supportsFiveHourUsage, case let .loaded(usage) = usageStates[activeID] else {
            automationStatusKey = "automation_waiting_identity"; return
        }
        let home = foreground ? await store.activeCodexHome() : await store.profileHome(id: activeID)
        do {
            var ledger = try await store.loadAutomationLedger()
            let accountKey = activeID.uuidString
            // On first enable the service may already be idle. Require two
            // moving deadlines, never a single 100% snapshot.
            if ledger.observedReset[accountKey] == nil,
               let deadline = usage.fiveHourResetsAt,
               QuotaAutomationPolicy.isIdlePlaceholder(usage, now: now) {
                if let first = pendingIdle[activeID], now.timeIntervalSince(first.at) >= 30,
                   deadline.timeIntervalSince(first.reset) >= 20 {
                    ledger.observedReset[accountKey] = first.at
                    try await store.saveAutomationLedger(ledger)
                    pendingIdle[activeID] = nil
                } else if pendingIdle[activeID] == nil {
                    pendingIdle[activeID] = (Date(timeIntervalSince1970: floor(now.timeIntervalSince1970)), deadline)
                }
            } else { pendingIdle[activeID] = nil }
            let oldReset = ledger.observedReset[accountKey]
            if let reset = usage.fiveHourResetsAt, reset <= now, reset > (oldReset ?? .distantPast) {
                ledger.observedReset[accountKey] = reset
                try await store.saveAutomationLedger(ledger)
            }
            // Persist observed service deadlines even while still waiting for recovery.
            if let reset = usage.fiveHourResetsAt, reset > now, !QuotaAutomationPolicy.isIdlePlaceholder(usage, now: now) {
                if let pending = warmupStatuses[activeID], pending.outcome == .unconfirmed,
                   QuotaAutomationPolicy.confirmsWindow(usage, attempted: pending.attemptedAt, now: now) {
                    let record = WarmupRecord(attemptedAt: pending.attemptedAt, outcome: .confirmed, model: pending.model)
                    try await store.recordWarmupResult(profileID: activeID, record: record)
                    warmupStatuses[activeID] = record
                    if let oldReset {
                        let digest = AutomationLedger.digest("warmup:\(accountKey):\(oldReset.timeIntervalSince1970)")
                        if ledger.outcomes[digest] == "automation_unconfirmed" {
                            ledger.outcomes[digest] = "automation_warmed"
                        }
                    }
                }
                ledger.observedReset[accountKey] = reset
                try await store.saveAutomationLedger(ledger)
            }
            let clock = Date()
            let scheduled = settings.schedules(activeID, at: clock)
            let due = settings.dueTime(for: activeID, at: clock)
            let wantsResume = foreground && settings.automaticResumeEnabled
            if scheduled && due == nil && !wantsResume {
                automationStatusKey = "schedule_waiting"; return
            }
            let selectionAtDispatch = settings
            let ids = foreground ? settings.resumeThreads : []
            guard ids.isEmpty || settings.resumeAccountID == activeID else {
                automationStatusKey = "automation_account_changed"; return
            }
            let scan = try await ResumeScan.inspect(ids, after:lastResumeCandidate, desktop:automation, home:home)
            guard settings == selectionAtDispatch, foreground == (activeAccountID == activeID) else { throw DesktopAutomationError.changed }
            let selected = scan.selected
            let snapshot = selected.flatMap { scan.snapshots[$0] }
            if let selected {
                guard wantsResume else { automationStatusKey = "automation_attention"; return }
                lastResumeCandidate = selected
            } else if let issue = scan.issue {
                automationStatusKey = issue; return
            }
            if usage.workspaceDepleted == true {
                automationStatusKey = "workspace_depleted"
                return
            }
            let resume = snapshot?.state == .quotaLimited
            let window = QuotaAutomationPolicy.warmupWindow(usage: usage, observedReset: ledger.observedReset[accountKey], now: now)
            if resume {
                guard QuotaAutomationPolicy.ready(usage, now: now) else {
                    automationStatusKey = "automation_waiting_quota"; return
                }
            } else {
                guard (scheduled ? due != nil : settings.warmupAfterResetEnabled && selectedForReset(activeID)), window != nil else {
                    automationStatusKey = "automation_waiting_quota"; return
                }
            }
            let key = resume
                ? "resume:\(accountKey):\(selected!):\(snapshot!.turnID ?? "unknown")"
                : "warmup:\(accountKey):\(window!.timeIntervalSince1970)"
            let occurrence = resume ? nil : due
            if let occurrence {
                let history = try await store.loadWarmupHistory()
                let last = history.lastAttemptDayByProfile[accountKey]
                if last == String(Int(occurrence.timeIntervalSince1970)) || last == Self.localDayString(occurrence, calendar: .current) {
                    automationStatusKey = "automation_already_attempted"; return
                }
            }
            let dispatchSnapshot = snapshot
            let result: (String, WeeklyUsage?) = try await operationGate.run { [codex, store, automation] in
                try Task.checkCancellation()
                let revision = try await store.revisionForDispatch(id: activeID, foreground: foreground)
                let identity = try await codex.readIdentity(profileHome: home)
                guard identity.matches(account), try await store.revisionForDispatch(id: activeID, foreground: foreground) == revision else {
                    throw DesktopAutomationError.changed
                }
                let fresh = try await codex.readAutomationUsage(profileHome: home)
                if resume {
                    guard QuotaAutomationPolicy.ready(fresh, now: Date()) else { throw DesktopAutomationError.changed }
                } else {
                    guard QuotaAutomationPolicy.warmupWindow(usage: fresh, observedReset: window, now: Date()) != nil else {
                        throw DesktopAutomationError.changed
                    }
                }
                // Disabling automation or changing the selected chat while checks run cancels dispatch.
                let stillEnabled = try await store.loadSettings()
                guard stillEnabled == selectionAtDispatch,
                      try await store.revisionForDispatch(id: activeID, foreground: foreground) == revision else { throw DesktopAutomationError.changed }
                try Task.checkCancellation()
                let claimOwner = UUID().uuidString
                if resume {
                    do {
                        _ = try await automation.resume(threadID: selected!, home: home, expected: dispatchSnapshot!, messageID: UUID().uuidString) {
                            guard try await store.loadSettings() == selectionAtDispatch,
                                  try await store.revisionForDispatch(id: activeID, foreground: foreground) == revision else { throw DesktopAutomationError.changed }
                            try Task.checkCancellation()
                            guard try await store.claimAutomation(key, owner: claimOwner) else { throw DesktopAutomationError.duplicate }
                        }
                    } catch DesktopAutomationError.changed {
                        try await store.releaseAutomation(key, owner: claimOwner)
                        throw DesktopAutomationError.changed
                    }
                    return ("resumed", nil)
                }
                let model = try await codex.warmup(profileHome: home) {
                    for (selected, dispatchSnapshot) in scan.snapshots {
                        guard try await automation.inspect(threadID: selected, home: home) == dispatchSnapshot,
                              dispatchSnapshot.state == .idle else { throw DesktopAutomationError.changed }
                    }
                    guard try await store.loadSettings() == selectionAtDispatch,
                          try await store.revisionForDispatch(id: activeID, foreground: foreground) == revision else { throw DesktopAutomationError.changed }
                    try Task.checkCancellation()
                    guard selectionAtDispatch.dueTime(for: activeID, at: Date()) == occurrence,
                          selectionAtDispatch.schedules(activeID, at: Date()) == scheduled else {
                        throw DesktopAutomationError.changed
                    }
                    guard try await store.claimAutomation(key, owner: claimOwner) else { throw DesktopAutomationError.duplicate }
                    if let occurrence {
                        let stamp = String(Int(occurrence.timeIntervalSince1970))
                        guard try await store.claimAutomation("scheduled:\(accountKey):\(stamp)") else {
                            throw DesktopAutomationError.duplicate
                        }
                        try await store.recordWarmupAttempt(profileID: activeID, day: stamp)
                    }
                }
                let updated = try? await codex.readAutomationUsage(profileHome: home)
                // Archive only to the identity that is still actually signed in.
                if foreground, let current = try? await codex.readIdentity(profileHome: home), current.matches(account),
                   let bytes = try? await store.readActiveCredential() {
                    _ = try? await store.reconcileActiveIdentity(current, credential: bytes)
                }
                return (model, updated)
            }
            if result.0 == "duplicate" { automationStatusKey = "automation_already_attempted"; return }
            if resume { automationStatusKey = "automation_resumed" }
            else {
                let accepted = acceptedQuota(result.1, id: activeID, at: Date())
                let confirmed = accepted.map { usage in
                    QuotaAutomationPolicy.confirmsWindow(usage, attempted: clock, now: Date())
                } ?? false
                automationStatusKey = confirmed ? "automation_warmed" : "automation_unconfirmed"
                let record = WarmupRecord(attemptedAt: Date(), outcome: confirmed ? .confirmed : .unconfirmed, model: result.0)
                warmupStatuses[activeID] = record
                try await store.recordWarmupResult(profileID: activeID, record: record)
                if let updated = accepted {
                    quotaFetchedAt[activeID] = Date()
                    cachedQuotaIDs.remove(activeID)
                    usageStates[activeID] = .loaded(updated)
                    await recordQuota(updated, id: activeID, at: Date())
                    try await store.cacheWeeklyUsage(updated, profileID: activeID)
                    if confirmed, let reset = updated.fiveHourResetsAt { ledger.observedReset[accountKey] = reset }
                }
            }
            ledger.outcomes[AutomationLedger.digest(key)] = automationStatusKey
            try await store.saveAutomationLedger(ledger)
        } catch DesktopAutomationError.duplicate { automationStatusKey = "automation_already_attempted" }
        catch DesktopAutomationError.changed { automationStatusKey = "automation_state_changed" }
        catch DesktopAutomationError.unsupported { automationStatusKey = "automation_unsupported" }
        catch DesktopAutomationError.uncertain { automationStatusKey = "automation_delivery_uncertain" }
        catch is CancellationError { return }
        catch CodexClientError.timeout { automationStatusKey = "automation_request_timeout" }
        catch CodexClientError.warmupFailed { automationStatusKey = "automation_request_failed" }
        catch { automationStatusKey = "automation_connection_required" }
    }

    private func prepareCurrent() async throws {
        let (registry, revision) = try await operationGate.run { [store, codex] in
            let current = try await store.readActiveCredential()
            let identity = try await codex.readIdentity(profileHome: await store.activeCodexHome())
            let registry = try await store.prepareCurrentForSwitch(identity, credential: current)
            return (registry, AccountStore.credentialRevision(current))
        }
        apply(registry)
        activeIdentityState = .confirmed
        lastObservedCredentialRevision = revision
        nextIdentityRetry = nil
        retrySeconds = 3
    }

    func linkCurrent() async {
        guard !isMutating, !isAddingAccount else { return }
        isMutating = true
        defer { isMutating = false; refreshWeeklyUsage() }
        usageRefreshTask?.cancel()
        await usageRefreshTask?.value
        do { try await prepareCurrent(); visibleError = nil }
        catch { showError(LocalizedAppError(message:"无法唯一核对当前登录，未切换账号。请核对桌面登录和重复账号。")) }
    }

    private func updateSwitchProgress(_ phase: SwitchProgress) { switchProgress = phase }

    func switchAccount(to id: UUID) async {
        guard id != activeAccountID, !isMutating, !isAddingAccount else { return }
        guard let target = accounts.first(where: { $0.id == id }) else { return }
        dismissSwitchResult()
        switchProgress = .stoppingRequests
        switchingAccount = target
        visibleError = nil
        isMutating = true
        let interruptedRefresh = usageRefreshTask
        interruptedRefresh?.cancel()
        // Keep the gate until the cancelled request (including any warmup)
        // has stopped. No credential writes may overlap the old process.
        await interruptedRefresh?.value
        defer {
            switchingAccount = nil
            isMutating = false
            refreshWeeklyUsage()
        }
        do {
            do { try await prepareCurrent() }
            catch { throw LocalizedAppError(message:"无法核对当前登录，未关闭桌面端。请先保存并关联当前登录或重新登录。") }
            guard activeAccountID != id else { return }
            let targetHome = await store.profileHome(id: id)
            let targetIdentity: AccountIdentity
            do { targetIdentity = try await codex.readIdentity(profileHome: targetHome) }
            catch { throw LocalizedAppError(message:"无法读取目标账号，请重新登录该账号后再切换。") }
            guard targetIdentity.matches(target) else {
                throw LocalizedAppError(message:"目标登录与已保存账号不匹配，请重新登录目标账号。")
            }
            try await switchService.switchAccount(to: id) { [weak self] phase in
                await self?.updateSwitchProgress(phase)
            }
            apply(try await store.loadRegistry())
            activeIdentityState = .confirmed
            switchedAccount = target
            scheduleSwitchResultDismissal()
        } catch let error as OperationError {
            if error.stage == .reopenDesktop {
                do {
                    apply(try await store.loadRegistry())
                    activeIdentityState = .confirmed
                } catch {
                    showError(error)
                    return
                }
                visibleError = OperationError(
                    stage: .reopenDesktop,
                    titleKey: "switched_reopen_title",
                    messageKey: nil,
                    message: error.message,
                    underlyingDescription: error.underlyingDescription
                )
            } else {
                visibleError = error
                // An error can occur after the switch commits (for example,
                // journal cleanup). Reconcile the saved identity before drawing
                // the current-account badge or menu-bar quota again.
                do {
                    apply(try await store.loadRegistry())
                    await confirmActiveIdentity()
                } catch let refreshError {
                    activeIdentityState = .unavailable
                    visibleError = OperationError(
                        stage: error.stage,
                        titleKey: error.titleKey,
                        messageKey: nil,
                        message: "\(error.localizedDescription) Refreshing account state also failed: \(refreshError.localizedDescription)",
                        underlyingDescription: error.underlyingDescription
                    )
                }
            }
        } catch {
            showError(error)
        }
    }


    private var switchResultTask: Task<Void, Never>?

    private func scheduleSwitchResultDismissal() {
        switchResultTask?.cancel()
        switchResultTask = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(1200)) }
            catch { return }
            guard !Task.isCancelled else { return }
            self?.dismissSwitchResult()
        }
    }

    func dismissSwitchResult() {
        switchResultTask?.cancel()
        switchResultTask = nil
        switchedAccount = nil
    }

    func addAccount(replacing target: AccountProfile? = nil) {
        guard !isMutating, !isAddingAccount else { return }
        isAddingAccount = true
        addAccountTask = Task { [weak self] in
            guard let self else { return }
            self.usageRefreshTask?.cancel()
            await self.usageRefreshTask?.value
            await self.performAddAccount(replacing: target)
            self.isAddingAccount = false
            self.addAccountTask = nil
            self.refreshWeeklyUsage()
        }
    }

    func cancelAddingAccount() {
        addAccountTask?.cancel()
    }

    private func loadLoginQuota(id: UUID, home: URL) async {
        do {
            let usage = try await operationGate.run { [codex] in
                try await codex.readWeeklyUsage(profileHome: home)
            }
            guard !Task.isCancelled else { return }
            usageStates[id] = .loaded(usage)
            cachedQuotaIDs.remove(id)
            quotaFetchedAt[id] = Date()
            await recordQuota(usage, id: id, at: Date())
            try? await store.cacheWeeklyUsage(usage, profileID: id)
            if let reset = usage.fiveHourResetsAt, reset > Date(),
               !QuotaAutomationPolicy.isIdlePlaceholder(usage, now: Date()) {
                var ledger = try await store.loadAutomationLedger()
                ledger.observedReset[id.uuidString] = reset
                try await store.saveAutomationLedger(ledger)
            }
        } catch {
            if !Task.isCancelled { usageStates[id] = refreshFailure(error.localizedDescription, previous:nil) }
        }
    }

    private func performAddAccount(replacing target: AccountProfile?) async {
        let id = UUID()
        var profileCreated = false
        var profileRegistered = false
        do {
            let home = try await store.createProfileDirectory(id: id)
            profileCreated = true
            try Task.checkCancellation()
            let identity = try await operationGate.run { [loginService, codex] in
                _ = try await loginService.login(profileHome: home)
                try Task.checkCancellation()
                return try await codex.readIdentity(profileHome: home)
            }
            try Task.checkCancellation()
            if let target {
                try await store.finishReLogin(staged: id, target: target, identity: identity)
                try await store.removeUnregisteredProfile(id: id)
                usageStates[target.id] = .idle
                resetStatus[target.id] = nil
                await loadLoginQuota(id: target.id, home: await store.profileHome(id: target.id))
                return
            }
            guard !accounts.contains(where: { identity.matches($0) }) else {
                throw LocalizedAppError(message: "该账号已存在，请在对应账号行选择重新登录。")
            }
            let profile = AccountProfile(
                id: id,
                displayName: identity.email ?? identity.suggestedDisplayName,
                email: identity.email,
                accountID: identity.accountID,
                planType: identity.planType,
                createdAt: Date(),
                lastUsedAt: nil
            )
            try await operationGate.run { [store] in
                try await store.addProfile(profile)
            }
            profileRegistered = true
            apply(try await store.loadRegistry())
            await loadLoginQuota(id: id, home: home)
        } catch is CancellationError {
            guard profileCreated, !profileRegistered else { return }
            do {
                try await store.removeUnregisteredProfile(id: id)
            } catch {
                showError(error)
            }
        } catch {
            if profileCreated, !profileRegistered {
                do {
                    try await store.removeUnregisteredProfile(id: id)
                } catch let cleanupError {
                    showError(LocalizedAppError(message: "\(error.localizedDescription) Cleanup also failed: \(cleanupError.localizedDescription)"))
                    return
                }
            }
            showError(error)
        }
    }

    func removeAccount(id: UUID) async {
        guard !isMutating else { return }
        isMutating = true
        defer { isMutating = false }
        do {
            try await operationGate.run { [store] in
                try await store.removeAccount(id: id)
            }
            apply(try await store.loadRegistry())
            insights[id] = nil
            try await store.saveInsights(insights)
            usageStates[id] = nil
            tokenActivities[id] = nil
            tokenFetchedAt[id] = nil
            tokenRefreshPending.remove(id)
            tokenRefreshErrors[id] = nil
        } catch {
            showError(error)
        }
    }

    func updateNickname(id: UUID, nickname: String?) async -> Bool {
        guard !isMutating else { return false }
        isMutating = true
        defer { isMutating = false }
        do {
            try await store.updateNickname(id: id, nickname: nickname)
            apply(try await store.loadRegistry())
            return true
        } catch {
            showError(error)
            return false
        }
    }

    func setLanguage(_ language: AppLanguage) async {
        await updateSettings { $0.language = language }
    }

    func setShowsMenuBarPercentage(_ enabled: Bool) async {
        await updateSettings { $0.showsMenuBarPercentage = enabled }
    }

    func setShowsFiveHourUsage(_ enabled: Bool) async {
        await updateSettings { $0.showsFiveHourUsage = enabled }
    }

    func setAccountNameStyle(_ style: AccountNameStyle) async {
        await updateSettings { $0.accountNameStyle = style }
    }

    func setShowsTokenActivity(_ enabled: Bool) async {
        if await updateSettings({ $0.showsTokenActivity = enabled }), enabled { refreshWeeklyUsage() }
    }

    func cancelSchedule() async {
        if await updateSettings({ $0.automaticWarmupEnabled = false }) { refreshWeeklyUsage() }
    }

    func setFiveHourResetNotificationsEnabled(_ enabled: Bool) async {
        if !enabled {
            await updateSettings { $0.fiveHourResetNotificationsEnabled = false }
            return
        }
        guard !isSavingSettings else { return }
        isSavingSettings = true
        defer { isSavingSettings = false }
        do {
            guard try await notificationService.requestAuthorization() else {
                showError(LocalizedAppError(message: text("notification_permission_denied")))
                return
            }
            let now = Date()
            for (id, state) in usageStates {
                guard accounts.first(where: { $0.id == id })?.supportsFiveHourUsage == true else { continue }
                guard let resetAt = state.displayedUsage?.fiveHourResetsAt, resetAt <= now else { continue }
                lastNotifiedFiveHourResetAt[id] = resetAt
                try await store.markFiveHourResetNotified(profileID: id, resetAt: resetAt)
            }
            var updated = settings
            updated.fiveHourResetNotificationsEnabled = true
            try await store.saveSettings(updated)
            settings = updated
        } catch {
            showError(error)
        }
    }

    func saveSchedule(time: Date, once: Bool, profiles: Set<UUID>) async -> Bool {
        let calendar = Calendar.current
        guard !profiles.isEmpty, let minute = calendar.dateInterval(of: .minute, for: time)?.start,
              !once || minute > Date() else { return false }
        let saved = await updateSettings {
            $0.warmupHour = calendar.component(.hour, from: minute)
            $0.warmupMinute = calendar.component(.minute, from: minute)
            $0.warmupOnceAt = once ? minute : nil
            $0.scheduledProfiles = profiles
            $0.automaticWarmupEnabled = true
        }
        if saved { refreshWeeklyUsage() }
        return saved
    }

    @discardableResult
    private func updateSettings(_ update: (inout AppSettings) -> Void) async -> Bool {
        guard !isSavingSettings else { return false }
        isSavingSettings = true
        defer { isSavingSettings = false }
        var updated = settings
        update(&updated)
        do {
            try await store.saveSettings(updated)
            settings = updated
            return true
        } catch {
            showError(error)
            return false
        }
    }

    func refreshLaunchAtLoginStatus() {
        launchAtLoginState = LaunchAtLoginState(status: SMAppService.mainApp.status)
    }

    func setLaunchAtLogin(_ enabled: Bool) {
        let service = SMAppService.mainApp
        do {
            if enabled {
                try service.register()
            } else {
                try service.unregister()
            }
            refreshLaunchAtLoginStatus()
        } catch {
            refreshLaunchAtLoginStatus()
            showError(error)
        }
    }

    func openLoginItemsSettings() {
        SMAppService.openSystemSettingsLoginItems()
    }

    func dismissError() {
        visibleError = nil
    }

    private func apply(_ registry: AccountRegistry) {
        if activeAccountID != registry.activeAccountID {
            taskUsageAnalytics = .empty
        }
        accounts = registry.accounts
        activeAccountID = registry.activeAccountID
        usageStates = usageStates.filter { id, _ in registry.accounts.contains(where: { $0.id == id }) }
        tokenRefreshErrors = tokenRefreshErrors.filter { id, _ in registry.accounts.contains(where: { $0.id == id }) }
        tokenRefreshPending = tokenRefreshPending.filter { id in
            registry.accounts.contains(where: { $0.id == id })
        }
        cachedQuotaIDs = cachedQuotaIDs.intersection(Set(registry.accounts.map(\.id)))
        quotaFetchedAt = quotaFetchedAt.filter { id, _ in registry.accounts.contains(where: { $0.id == id }) }
        tokenFetchedAt = tokenFetchedAt.filter { id, _ in registry.accounts.contains(where: { $0.id == id }) }
        tokenActivities = tokenActivities.filter { id, _ in registry.accounts.contains(where: { $0.id == id }) }
        warmupStatuses = warmupStatuses.filter { id, _ in registry.accounts.contains(where: { $0.id == id }) }
        lastNotifiedFiveHourResetAt = lastNotifiedFiveHourResetAt.filter {
            id, _ in registry.accounts.contains(where: { $0.id == id })
        }
    }

    private func apply(_ cache: UsageCache) {
        let validAccountIDs = Set(accounts.map(\.id))
        for entry in cache.entries where validAccountIDs.contains(entry.profileID) {
            usageStates[entry.profileID] = .loaded(entry.usage)
            quotaFetchedAt[entry.profileID] = entry.fetchedAt
            cachedQuotaIDs.insert(entry.profileID)
            if let activity = entry.tokenActivity {
                tokenActivities[entry.profileID] = activity
            }
            if let fetchedAt = entry.tokenFetchedAt {
                tokenFetchedAt[entry.profileID] = fetchedAt
            }
            if let resetAt = entry.lastNotifiedFiveHourResetAt {
                lastNotifiedFiveHourResetAt[entry.profileID] = resetAt
            }
        }
        tokenActivityRefreshFinished = false
    }

    @Published private(set) var checkingTasks = false
    func handleNotificationSwitchRequest(profileID: UUID, alreadyConfirmed: Bool = false) async {
        guard !checkingTasks else { return }
        checkingTasks = true
        var resumeRefresh = false
        defer {
            checkingTasks = false
            if resumeRefresh { refreshWeeklyUsage() }
        }
        await start()
        guard accounts.contains(where: { $0.id == profileID }) else { return }
        guard !isAddingAccount, !isMutating else {
            showError(LocalizedAppError(message: text("switch_in_progress")))
            return
        }

        resumeRefresh = usageRefreshTask != nil
        let taskState = await prepareSwitchTaskState()
        guard !Task.isCancelled else { return }

        let warning: String?
        switch NotificationSwitchPolicy.disposition(
            targetID: profileID,
            activeID: activeAccountID,
            isMutating: isMutating,
            isAddingAccount: isAddingAccount,
            taskState: taskState
        ) {
        case .noAction:
            return
        case .operationInProgress:
            showError(LocalizedAppError(message: text("switch_in_progress")))
            return
        case .direct:
            warning = nil
        case let .confirmActive(count):
            warning = format("task_switch_active_body", String(count))
        case .confirmUnknown:
            warning = text("task_switch_unknown_body")
        }

        guard let account = accounts.first(where: { $0.id == profileID }) else { return }
        if !alreadyConfirmed || warning != nil {
            let quota = GateQuotaSummary(usageStates[profileID], cached: cachedQuotaIDs.contains(profileID))
            guard confirmNotificationSwitch(account:account.preferredLabel, quota:quota.switchDetail,
                                            warning:warning) else { return }
        }
        resumeRefresh = true
        await switchAccount(to: profileID)
    }

    func prepareSwitchTaskState(timeout: Duration = .seconds(2)) async -> DesktopTaskState {
        // Drain quota workers before joining their FIFO gate for the desktop probe.
        let refresh = usageRefreshTask
        refresh?.cancel()
        await refresh?.value
        guard await desktop.isDesktopRunning() else { return .idle }
        let home = await store.activeCodexHome()
        return await withTaskGroup(of: DesktopTaskState.self) { group in
            group.addTask { [operationGate, taskStateReader] in
                let observed = try? await operationGate.run {
                    try await taskStateReader.readDesktopTaskState(profileHome: home)
                }
                return DesktopTaskSafetyPolicy.effectiveState(
                    desktopIsRunning: true, independentlyObservedState: observed)
            }
            group.addTask {
                try? await Task.sleep(for: timeout)
                return .unknown
            }
            defer { group.cancelAll() }
            return await group.next() ?? .unknown
        }
    }

    private func notifyIfFiveHourResetReached(
        profileID: UUID,
        previousUsage: WeeklyUsage?,
        currentUsage: WeeklyUsage
    ) async {
        guard settings.fiveHourResetNotificationsEnabled,
              currentUsage.remainingPercent > 0, (currentUsage.fiveHourRemainingPercent ?? 0) > 0,
              currentUsage.workspaceDepleted != true,
              let resetAt = FiveHourResetDetector.resetToNotify(
                previousUsage: previousUsage,
                currentUsage: currentUsage,
                lastNotifiedResetAt: lastNotifiedFiveHourResetAt[profileID],
                now: Date()
              ),
              let account = accounts.first(where: { $0.id == profileID }),
              account.supportsFiveHourUsage
        else { return }

        let label = account.primaryLabel(style: settings.accountNameStyle)
        let previousNotifiedResetAt = lastNotifiedFiveHourResetAt[profileID]
        do {
            lastNotifiedFiveHourResetAt[profileID] = resetAt
            try await store.markFiveHourResetNotified(profileID: profileID, resetAt: resetAt)
            try await notificationService.sendFiveHourResetNotification(
                profileID: profileID,
                accountLabel: label,
                title: text("five_hour_reset_notification_title"),
                body: format("five_hour_reset_notification_body", label),
                resetAt: resetAt
            )
        } catch {
            lastNotifiedFiveHourResetAt[profileID] = previousNotifiedResetAt
            try? await store.markFiveHourResetNotified(
                profileID: profileID,
                resetAt: previousNotifiedResetAt
            )
            showError(error)
        }
    }

    private func confirmNotificationSwitch(account:String, quota:String, warning:String?) -> Bool {
        let alert = NSAlert()
        alert.alertStyle = warning == nil ? .informational : .warning
        alert.messageText = text("switch_title")
        let name = NSTextField(labelWithString:account)
        name.font = .systemFont(ofSize:15,weight:.semibold)
        name.maximumNumberOfLines = 1
        name.lineBreakMode = .byTruncatingMiddle
        name.toolTip = account
        let balance = NSTextField(wrappingLabelWithString:quota)
        balance.font = .monospacedDigitSystemFont(ofSize:13,weight:.medium)
        balance.textColor = .secondaryLabelColor
        let hint = NSTextField(wrappingLabelWithString:warning ?? text("switch_body"))
        hint.font = .systemFont(ofSize:13)
        let content = NSStackView(views:[name,balance,hint])
        content.orientation = .vertical
        content.alignment = .leading
        content.spacing = 6
        content.setCustomSpacing(12,after:balance)
        for label in [name,balance,hint] {
            label.setContentCompressionResistancePriority(.defaultLow,for:.horizontal)
            label.widthAnchor.constraint(equalToConstant:330).isActive = true
        }
        content.frame.size = content.fittingSize
        alert.accessoryView = content
        alert.addButton(withTitle:text("cancel"))
        alert.addButton(withTitle:text(warning == nil ? "confirm_switch" : "switch_anyway"))
        return alert.runSwitchModal() == .alertSecondButtonReturn
    }

    private nonisolated static func readLogin(codex: CodexClient, store: AccountStore,
                                              credential: Data) async throws -> AccountIdentity {
        let home = await store.activeCodexHome()
        do {
            return try await codex.readIdentity(profileHome: home)
        } catch let error as CodexClientError {
            switch error {
            case .connectionClosed, .timeout, .malformedResponse, .processLaunchFailed:
                try await Task.sleep(for: .milliseconds(250))
                guard try await store.readActiveCredential() == credential else {
                    throw CodexClientError.identityUnavailable
                }
                return try await codex.readIdentity(profileHome: home)
            default: throw error
            }
        }
    }

    func retryActiveIdentityConfirmation() {
        guard checkingIdentity == 0, !isMutating, !isAddingAccount else { return }
        Task {
            await confirmActiveIdentity()
            if activeIdentityConfirmed { refreshWeeklyUsage() }
        }
    }

    private func confirmActiveIdentity(showChecking: Bool = true) async {
        checkingIdentity += 1
        defer { checkingIdentity -= 1 }
        if showChecking { activeIdentityState = .checking }
        do {
            let (registry, revision) = try await operationGate.run { [codex, store] in
                let credential = try await store.readActiveCredential()
                let identity = try await Self.readLogin(codex: codex, store: store, credential: credential)
                try Task.checkCancellation()
                let result = try await store.reconcileActiveIdentity(identity, credential: credential)
                return (result, AccountStore.credentialRevision(credential))
            }
            guard !Task.isCancelled else { return }
            apply(registry)
            lastObservedCredentialRevision = revision
            nextIdentityRetry = nil
            retrySeconds = 3
            activeIdentityState = registry.activeAccountID == nil ? .mismatch : .confirmed
        } catch {
            guard !Task.isCancelled else { return }
            // Log only fixed categories. CLI errors can include private account details.
            let reason: String
            switch error {
            case CodexClientError.timeout: reason = "timeout"
            case CodexClientError.connectionClosed: reason = "connection_closed"
            case CodexClientError.executableNotFound: reason = "cli_missing"
            case CodexClientError.identityUnavailable: reason = "identity_unavailable"
            case AccountStoreError.activeCredentialMissing: reason = "login_missing"
            default: reason = "read_failed"
            }
            if activeIdentityState != .unavailable {
                Self.identityLog.warning("Login check failed: \(reason, privacy: .public)")
            }
            lastObservedCredentialRevision = try? await store.activeCredentialRevision()
            guard !Task.isCancelled else { return }
            nextIdentityRetry = ContinuousClock.now + .seconds(retrySeconds)
            retrySeconds = min(30, retrySeconds * 2)
            activeIdentityState = .unavailable
        }
    }

    private func showError(_ error: any Error) {
        visibleError = OperationError(
            stage: nil,
            titleKey: "operation_failed",
            messageKey: nil,
            message: error.localizedDescription,
            underlyingDescription: String(describing: error)
        )
    }

    private static func localDayString(_ date: Date, calendar: Calendar) -> String {
        let components = calendar.dateComponents([.year, .month, .day], from: date)
        return String(
            format: "%04d-%02d-%02d",
            components.year ?? 0,
            components.month ?? 0,
            components.day ?? 0
        )
    }
}

struct LocalizedAppError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

extension NSAlert {
    // Menu and notification requests can arrive from another app's full-screen Space.
    @MainActor func runSwitchModal() -> NSApplication.ModalResponse {
        window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        window.level = .modalPanel
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        return runModal()
    }
}
