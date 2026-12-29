import AppKit

private struct NoSwitch: SwitchServicing {
    func switchAccount(to targetID: UUID) async throws { fatalError() }
    func recoverIfNeeded() async throws {}
}

@main enum IdentityChecks {
    @MainActor static func main() async throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appending(path: UUID().uuidString)
        let active = root.appending(path: "active")
        try fm.createDirectory(at: active, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: root) }
        let store = AccountStore(baseURL: root.appending(path: "store"), activeHomeURL: active)
        let cli = root.appending(path: "mock-cli")
        let script = """
        #!/bin/sh
        cd "$CODEX_HOME" || exit 1
        while IFS= read -r line; do
          case "$line" in
            *initialized*) ;;
            *initialize*) echo '{"id":0,"result":{}}' ;;
            *rateLimits*)
              if test -e limits; then cat limits; echo; continue; fi
              if test -e change; then echo other > auth.json; fi
              echo '{"id":1,"result":{"rateLimits":{"primary":{"windowDurationMins":10080,"usedPercent":42,"resetsAt":2000000000}}}}' ;;
            *usage*) echo '{"id":1,"result":{"dailyUsageBuckets":[]}}' ;;
            *account*)
              if test -e interrupt; then rm interrupt; exit 1; fi
              if test -e down; then exit 1; fi
              echo '{"id":1,"result":{"account":{"accountId":"'"$(cat auth.json)"'"}}}' ;;
          esac
        done
        """
        try Data(script.utf8).write(to: cli)
        try fm.setAttributes([.posixPermissions:0o700],ofItemAtPath:cli.path)
        func put(_ file: String, _ text: String = "") throws {
            try Data(text.utf8).write(to:active.appending(path:file))
        }
        try put("auth.json","first")
        let account = AccountProfile(id: UUID(), displayName:"first",email:nil,accountID:"first",planType:"plus",createdAt:Date())
        do {
            try await store.importCurrentProfile(account, credential: Data("different".utf8))
            fatalError("Imported a login that changed during discovery")
        } catch CodexClientError.identityUnavailable {}
        try await store.importCurrentProfile(account)
        let model = AppModel(store:store,codex:CodexClient(locator:.init(explicitURL:cli),requestTimeout:.seconds(2)),
                             switchService:NoSwitch(),operationGate:AccountOperationGate())
        try put("interrupt")
        await model.start()
        let recovered = model.activeIdentityConfirmed && model.menuIdentityNotice == nil
        print("Recovered from one interrupted identity request:", recovered)
        try put("change")
        model.refreshWeeklyUsage()
        await model.waitForWeeklyUsageRefresh()
        let rejected = model.activeIdentityState == .mismatch && model.usageStates[account.id]?.displayedUsage == nil
        print("Rejected quota after external login change:", rejected)
        guard recovered && rejected else { exit(1) }
        precondition(model.menuQuotaTitle == "Codex 未关联")
        let cache = try await store.loadUsageCache()
        precondition(cache.entries.isEmpty)
        try fm.removeItem(at:active.appending(path:"change"))
        try put("auth.json","first")
        model.refreshWeeklyUsage()
        await model.waitForWeeklyUsageRefresh()
        precondition(model.menuQuotaTitle == "周 58%")
        try put("down")
        await model.startBackgroundUsageRefresh(every:.seconds(300))
        await model.waitForWeeklyUsageRefresh()
        precondition(model.activeIdentityState == .unavailable && model.menuQuotaTitle == "Codex 重试中")
        try fm.removeItem(at:active.appending(path:"down"))
        let deadline = ContinuousClock.now + .seconds(8)
        while !model.activeIdentityConfirmed && ContinuousClock.now < deadline {
            try await Task.sleep(for:.milliseconds(100))
        }
        await model.waitForWeeklyUsageRefresh()
        model.stopBackgroundUsageRefresh()
        precondition(model.menuQuotaTitle == "周 58%" && model.menuIdentityNotice == nil)
        precondition(model.activeIdentityConfirmed && model.activeAccountID == account.id)
        print("PASS: automatic recovery without changing credentials")
        let base = Int(Date().timeIntervalSince1970)
        func sample(_ five: Int, _ week: Int, _ used: Int) async throws {
            try put("limits", """
            {"id":1,"result":{"rateLimits":{"primary":{"windowDurationMins":300,"usedPercent":\(used),"resetsAt":\(base+five)},"secondary":{"windowDurationMins":10080,"usedPercent":7,"resetsAt":\(base+week)}}}}
            """)
            model.refreshWeeklyUsage()
            await model.waitForWeeklyUsageRefresh()
        }
        try await sample(17400, 604200, 46)
        let receipt = model.quotaFetchedAt[account.id]
        precondition(model.menuQuotaTitle == "5h 54% · 周 93%")
        for _ in 0..<2 {
            try await sample(9400, 524000, 6)
            precondition(model.menuQuotaTitle == "5h 54% · 周 93% !")
            precondition(model.quotaFetchedAt[account.id] == receipt)
            let saved = try await store.loadUsageCache()
            precondition(saved.entries.first?.usage.fiveHourRemainingPercent == 54)
        }
        try await sample(17399, 604201, 53)
        precondition(model.menuQuotaTitle == "5h 47% · 周 93%")
        try await sample(18000, 604201, 0)
        precondition(model.menuQuotaTitle == "5h 100% · 周 93%")
        print("PASS: alternating windows, cache integrity and recovery")
    }
}
