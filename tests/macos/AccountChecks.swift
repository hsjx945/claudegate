import AppKit

private struct SimulatedLogin: LoginServicing {
    func login(profileHome: URL) async throws -> AccountIdentity {
        try Data("third".utf8).write(to: profileHome.appending(path:"auth.json"))
        return AccountIdentity(accountID:"third",email:nil,planType:"team")
    }
}

private struct ClosedDesktop: DesktopControlling {
    func isDesktopRunning() async -> Bool { false }
    func closeDesktop() async throws { fatalError("Should not touch desktop") }
    func reopenDesktop() async throws { fatalError("Should not touch desktop") }
}

private struct NoSwitch: SwitchServicing {
    func switchAccount(to targetID: UUID) async throws { fatalError("Unexpected switch") }
    func recoverIfNeeded() async throws {}
}

private struct RunningDesktop: DesktopControlling, DesktopTaskStateReading {
    func isDesktopRunning() async -> Bool { true }
    func closeDesktop() async throws { fatalError() }
    func reopenDesktop() async throws { fatalError() }
    func readDesktopTaskState(profileHome: URL) async throws -> DesktopTaskState {
        try await Task.sleep(for: .milliseconds(50))
        return .active(count: 2)
    }
}

private actor QueueDesktop: DesktopAutomating {
    let ids: [String]
    var sent = [String]()
    init(ids:[String]) { self.ids = ids }
    func inspect(threadID:String, home:URL) async throws -> AutomationTaskSnapshot {
        let states: [AutomationTaskSnapshot.State] = [.running,.blocked,.quotaLimited,.quotaLimited]
        return AutomationTaskSnapshot(state:states[ids.firstIndex(of:threadID)!],turnID:"turn",fingerprint:"stable")
    }
    func resume(threadID:String,home:URL,expected:AutomationTaskSnapshot,messageID:String,authorize:@escaping @Sendable () async throws -> Void) async throws -> String {
        try await authorize()
        sent.append(threadID)
        return "new"
    }
}

@main enum AccountChecks {
    @MainActor static func main() async throws {
        var window: [String: Any] = [kCGWindowOwnerPID as String: Int32(42),
            kCGWindowLayer as String: 0, kCGWindowBounds as String: ["Width": 900.0, "Height": 700.0]]
        precondition(hasDesktopWindow([window], pid: 42))
        precondition(!hasDesktopWindow([window], pid: 43))
        window[kCGWindowBounds as String] = ["Width": 500.0, "Height": 500.0]
        precondition(!hasDesktopWindow([window], pid: 42))
        window[kCGWindowIsOnscreen as String] = true
        precondition(hasDesktopWindow([window], pid: 42))
        window[kCGWindowLayer as String] = 1
        precondition(!hasDesktopWindow([window], pid: 42))
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appending(path: UUID().uuidString)
        let active = root.appending(path: "active")
        try fm.createDirectory(at: active, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: root) }
        let store = AccountStore(baseURL: root.appending(path: "store"), activeHomeURL: active)
        func profile(_ name: String) -> AccountProfile {
            AccountProfile(id: UUID(), displayName: name, email: nil, accountID: name, planType: "plus", createdAt: Date())
        }
        let a = profile("first"), b = profile("second")
        func marker(_ home: URL) -> URL { home.appending(path: "auth.json") }
        try Data().write(to: marker(active))
        try await store.importCurrentProfile(a)
        let second = try await store.createProfileDirectory(id: b.id)
        try Data().write(to: marker(second))
        try await store.addProfile(b)
        let stagedID = UUID()
        let staged = try await store.createProfileDirectory(id: stagedID)
        try Data([1]).write(to: marker(staged))
        do {
            try await store.finishReLogin(staged: stagedID, target: b, identity: AccountIdentity(accountID:"first",email:nil))
            fatalError("Wrong account accepted")
        } catch is LocalizedAppError {}
        let previous = try Data(contentsOf: marker(second))
        precondition(previous.isEmpty)
        try await store.removeUnregisteredProfile(id: stagedID)
        precondition(!fm.fileExists(atPath: staged.path))
        let newID = UUID()
        let replacement = try await store.createProfileDirectory(id: newID)
        try Data([2]).write(to: marker(replacement))
        try await store.finishReLogin(staged: newID, target:b, identity:AccountIdentity(accountID:"second",email:nil))
        try await store.removeUnregisteredProfile(id:newID)
        let restored = try Data(contentsOf: marker(second))
        precondition(restored == Data([2]))
        var settings = AppSettings.default
        settings.resetProfiles = [a.id,b.id]
        settings.warmupAfterResetEnabled = true
        try await store.saveSettings(settings)
        let executable = root.appending(path:"mock-cli")
        let now = Int(Date().timeIntervalSince1970)
        let script = """
        #!/bin/sh
        set -eu
        case "$CODEX_HOME" in
          */active) name=first
            if [ -f "$CODEX_HOME/external" ]; then name=$(cat "$CODEX_HOME/auth.json"); fi ;;
          */fixture) name=external ;;
          *) name=second ;;
        esac
        plan=plus
        if grep -qs '^third$' "$CODEX_HOME/auth.json"; then name=third; plan=team; fi
        if [ "$1" = exec ]; then echo tick >> "$CODEX_HOME/count"; exit 0; fi
        while IFS= read -r line; do
          case "$line" in
            *initialized*) ;;
            *initialize*) echo '{"id":0,"result":{}}' ;;
            *rateLimits*)
              if [ -f "$CODEX_HOME/slow" ]; then
                touch "$CODEX_HOME/busy"
                exec sleep 2
              fi
              if [ "$name" = third ]; then
                echo '{"id":1,"result":{"rateLimits":{"primary":{"windowDurationMins":300,"resetsAt":\(now+180),"usedPercent":100},"secondary":{"windowDurationMins":10080,"usedPercent":16,"resetsAt":\(now+86400)},"rateLimitReachedType":"workspace_member_credits_depleted"}}}'
                continue
              fi
              used=0
              if [ "$name" = second ] && [ ! -f "$CODEX_HOME/recovered" ]; then used=100; fi
              echo '{"id":1,"result":{"rateLimits":{"primary":{"windowDurationMins":300,"resetsAt":\(now-60),"usedPercent":'"$used"'},"secondary":{"windowDurationMins":10080,"usedPercent":30,"resetsAt":\(now+86400)}}}}' ;;
            *usage*) echo '{"id":1,"result":{"dailyUsageBuckets":[]}}' ;;
            *model*) echo '{"id":1,"result":{"data":[{"model":"test-luna"}]}}' ;;
            *account*) echo '{"id":1,"result":{"account":{"accountId":"'"$name"'","planType":"'"$plan"'"}}}' ;;
          esac
        done
        """
        try Data(script.utf8).write(to:executable)
        try fm.setAttributes([.posixPermissions:0o700],ofItemAtPath:executable.path)
        do {
            let queueHome = root.appending(path:"queue/active")
            try fm.createDirectory(at:queueHome,withIntermediateDirectories:true)
            try Data().write(to:marker(queueHome))
            let store = AccountStore(baseURL:root.appending(path:"queue/store"),activeHomeURL:queueHome)
            try await store.importCurrentProfile(a)
            let ids = (0..<4).map { _ in UUID().uuidString.lowercased() }
            let desktop = QueueDesktop(ids:ids)
            let queueCLI = root.appending(path:"queue-cli")
            try Data(script.replacingOccurrences(of:String(now-60),with:String(now+600)).utf8).write(to:queueCLI)
            try fm.setAttributes([.posixPermissions:0o700],ofItemAtPath:queueCLI.path)
            var monitored = AppSettings.default
            monitored.resumeAccountID = a.id
            monitored.replaceResumeThreads(ids)
            monitored.automaticResumeEnabled = true
            try await store.saveSettings(monitored)
            let queue = AppModel(store:store,codex:CodexClient(locator:.init(explicitURL:queueCLI),requestTimeout:.seconds(3)),
                switchService:NoSwitch(),operationGate:AccountOperationGate(),desktop:RunningDesktop(),automation:desktop)
            await queue.start()
            await queue.waitForWeeklyUsageRefresh()
            for _ in 0..<4 {
                queue.refreshWeeklyUsage()
                await queue.waitForWeeklyUsageRefresh()
            }
            let sent = await desktop.sent
            precondition(sent == Array(ids.suffix(2)), "Queue failed: " + queue.automationStatusKey)
            await queue.clearResumeThread(ids[0])
            precondition(queue.settings.resumeThreads == Array(ids.dropFirst()))
            await queue.clearResumeThread()
            precondition(queue.settings.resumeThreads.isEmpty && !queue.settings.automaticResumeEnabled)
            print("PASS: two quota resumptions, no duplicate, running/blocked untouched")
        }
        let model = AppModel(store:store,codex:CodexClient(locator:.init(explicitURL:executable),requestTimeout:.seconds(3)),
                             switchService:NoSwitch(),operationGate:AccountOperationGate())
        await model.start()
        func tick() async { model.refreshWeeklyUsage(); await model.waitForWeeklyUsageRefresh() }
        func count(_ url: URL) -> Int {
            (try? String(contentsOf:url.appending(path:"count"),encoding:.utf8).split(separator:"\n").count) ?? 0
        }
        // A pending one-time schedule takes priority over the reset trigger.
        let scheduled = try await store.loadSettings()
        precondition(scheduled.scheduledProfiles == nil)
        let scheduleSaved = await model.saveSchedule(time: Date().addingTimeInterval(3600), once: true, profiles: [a.id])
        await model.waitForWeeklyUsageRefresh()
        let future = try await store.loadSettings()
        precondition(scheduleSaved && future.warmupOnceAt != nil && future.scheduledProfiles == [a.id])
        precondition(count(active) == 0 && count(second) == 0)
        var due = future
        due.warmupOnceAt = Calendar.current.dateInterval(of: .minute, for: Date())!.start
        try await store.saveSettings(due)
        func restartAndRefresh() async {
            let restarted = AppModel(store:store,codex:CodexClient(locator:.init(explicitURL:executable),requestTimeout:.seconds(3)),
                                     switchService:NoSwitch(),operationGate:AccountOperationGate())
            await restarted.start()
            restarted.refreshWeeklyUsage()
            await restarted.waitForWeeklyUsageRefresh()
        }
        await restartAndRefresh()
        precondition(count(active) == 1 && count(second) == 0)
        let attempts = try await store.loadWarmupHistory()
        precondition(attempts.lastAttemptDayByProfile[a.id.uuidString] != nil)
        await restartAndRefresh()
        precondition(count(active) == 1 && count(second) == 0)
        await model.cancelSchedule()
        await tick()
        precondition(count(active) == 1 && count(second) == 0)
        await model.selectForReset(b.id,enabled:false)
        await model.waitForWeeklyUsageRefresh()
        try Data().write(to:second.appending(path:"recovered"))
        await tick()
        precondition(count(second) == 0)
        await model.selectForReset(b.id,enabled:true)
        await model.waitForWeeklyUsageRefresh()
        await tick()
        precondition(count(active) == 1 && count(second) == 1)
        let registry = try await store.loadRegistry()
        let untouched = try Data(contentsOf:marker(active))
        precondition(registry.activeAccountID == a.id && registry.accounts.count == 2 && untouched.isEmpty)
        await model.testWarmup(a)
        let history = try await store.loadTestResults()
        precondition(history[a.id]?.contains("手动请求成功") == true)
        precondition(count(active) == 2 && count(second) == 1)
        let monthly = try WeeklyUsageNormalizer.normalize([RateLimitWindow(usedPercent: 10, windowDurationMins: 43200, resetsAt: nil)])
        precondition(monthly.monthlyOnly == true && monthly.remainingPercent == 90 && monthly.fiveHourRemainingPercent == nil)
        try Data("external".utf8).write(to:marker(active))
        try Data().write(to:active.appending(path:"external"))
        try Data("second".utf8).write(to:marker(second))
        try await store.saveSettings(.default)
        let client = CodexClient(locator:.init(explicitURL:executable), requestTimeout:.seconds(3))
        let gate = AccountOperationGate()
        let service = SwitchCoordinator(desktop: ClosedDesktop(), store:store, codex:client,
            recovery:SwitchRecoveryStore(baseURL:root.appending(path:"recovery")), operationGate:gate)
        let switching = AppModel(store:store,codex:client,switchService:service,operationGate:gate,desktop:RunningDesktop(),taskStateReader:RunningDesktop(),loginService:SimulatedLogin())
        await switching.start()
        precondition(switching.activeAccountID == nil)
        await switching.switchAccount(to:b.id)
        await switching.waitForWeeklyUsageRefresh()
        let after = try await store.loadRegistry()
        precondition(after.activeAccountID == b.id && after.accounts.count == 3)
        let imported = after.accounts.first { $0.accountID == "external" }!
        let saved = try Data(contentsOf:marker(await store.profileHome(id:imported.id)))
        precondition(saved == Data("external".utf8))
        switching.addAccount()
        while switching.isAddingAccount { try await Task.sleep(for:.milliseconds(30)) }
        let team = switching.accounts.first { $0.accountID == "third" }!
        guard case .loaded(let usage) = switching.usageStates[team.id] else { fatalError("Missing first quota") }
        precondition(usage.fiveHourRemainingPercent == 0 && usage.remainingPercent == 84 && usage.workspaceDepleted == true)
        await switching.waitForWeeklyUsageRefresh()
        let slow = active.appending(path:"slow")
        try Data().write(to:slow)
        switching.refreshWeeklyUsage()
        let deadline = ContinuousClock.now + .seconds(5)
        while !fm.fileExists(atPath:active.appending(path:"busy").path) {
            precondition(ContinuousClock.now < deadline)
            try await Task.sleep(for:.milliseconds(10))
        }
        try fm.removeItem(at:slow)
        let started = ContinuousClock.now
        let observed = await switching.prepareSwitchTaskState()
        precondition(observed == .active(count: 2))
        let elapsed = started.duration(to:.now)
        print("Task check during slow refresh", elapsed)
        precondition(elapsed < .seconds(1.5))
        let timedOut = await switching.prepareSwitchTaskState(timeout:.milliseconds(5))
        precondition(timedOut == .unknown)
        await switching.switchAccount(to:team.id)
        await switching.waitForWeeklyUsageRefresh()
        precondition(switching.activeAccountID == team.id)
        await switching.switchAccount(to:b.id)
        await switching.waitForWeeklyUsageRefresh()
        precondition(switching.activeAccountID == b.id)
        for phase in [SwitchJournalPhase.prepared, .desktopClosed, .rolledBack, .targetActivated] {
            let journal = try await service.recovery.prepare(originalCredential:Data("before-close".utf8),
                originalAccountID:b.id, targetAccountID:team.id, desktopWasRunning:false)
            if phase == .targetActivated {
                let closed = try await service.recovery.update(journal, phase:.desktopClosed)
                try await service.recovery.refreshBackup(closed, credential:Data("second".utf8))
            }
            _ = try await service.recovery.update(journal, phase:phase)
            try Data("third".utf8).write(to:marker(active))
            try await service.recoverIfNeeded()
            let contents = try Data(contentsOf:marker(active))
            precondition(contents == Data((phase == .targetActivated ? "second" : "third").utf8))
            let residual = try await service.recovery.loadJournal()
            precondition(residual == nil)
        }
        print("PASS: interrupted switch keeps newer login before activation and rolls back after activation")
        print("PASS: new Team quota on login, depleted state, switch in and back")
        print("PASS: 30-day display and switch from unlinked desktop")
        print("PASS: add, rejected mismatch, staging cleanup, re-login, staggered resets, opt-out, deduplication, unchanged desktop")
    }
}
