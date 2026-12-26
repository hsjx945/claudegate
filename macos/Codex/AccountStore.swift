import Foundation
import Darwin

struct AccountRemovalError: LocalizedError, Equatable, Sendable {
    let deletionErrorDescription: String
    let registryRestorationErrorDescription: String

    init(deletionError: any Error, registryRestorationError: any Error) {
        deletionErrorDescription = deletionError.localizedDescription
        registryRestorationErrorDescription = registryRestorationError.localizedDescription
    }

    var errorDescription: String? {
        "The account credential could not be removed (\(deletionErrorDescription)). "
            + "Restoring the account registry also failed (\(registryRestorationErrorDescription))."
    }
}

protocol AccountStoring: Sendable {
    func loadRegistry() async throws -> AccountRegistry
    func profile(id: UUID) async throws -> AccountProfile
    func profileHome(id: UUID) async -> URL
    func activeCodexHome() async -> URL
    func activeCredentialExists() async -> Bool
    func readActiveCredential() async throws -> Data
    func createProfileDirectory(id: UUID) async throws -> URL
    func importCurrentProfile(_ profile: AccountProfile) async throws
    func addProfile(_ profile: AccountProfile) async throws
    func removeAccount(id: UUID) async throws
    func saveCurrentCredential() async throws -> Data
    func activateTargetCredential(id: UUID) async throws
    func restoreActiveCredential(id: UUID) async throws
    func restoreCredential(_ credential: Data) async throws
    func commitActiveAccountID(_ id: UUID) async throws
}

actor AccountStore: AccountStoring {
    let baseURL: URL
    let activeHomeURL: URL

    private let fileManager: FileManager
    private let legacyBaseURL: URL?
    private var registry: AccountRegistry?
    private var usageCache: UsageCache?

    init(
        baseURL: URL? = nil,
        legacyBaseURL: URL? = nil,
        activeHomeURL: URL? = nil,
        fileManager: sending FileManager = .default
    ) {
        self.fileManager = fileManager
        let applicationSupportURL = fileManager.urls(
            for: .applicationSupportDirectory,
            in: .userDomainMask
        )[0]
        if let baseURL {
            self.baseURL = baseURL
            self.legacyBaseURL = legacyBaseURL
        } else {
            self.baseURL = applicationSupportURL.appending(
                path: "Codex Account Switcher",
                directoryHint: .isDirectory
            )
            self.legacyBaseURL = applicationSupportURL.appending(
                path: "Codex Account Switcher Lite",
                directoryHint: .isDirectory
            )
        }
        self.activeHomeURL = activeHomeURL
            ?? fileManager.homeDirectoryForCurrentUser.appending(path: ".codex", directoryHint: .isDirectory)
    }

    private var accountsURL: URL { baseURL.appending(path: "accounts.json") }
    private var settingsURL: URL { baseURL.appending(path: "claudegate-settings.json") }
    private var usageCacheURL: URL { baseURL.appending(path: "usage-cache.json") }
    private var warmupHistoryURL: URL { baseURL.appending(path: "warmup-history.json") }
    private var profilesURL: URL { baseURL.appending(path: "accounts", directoryHint: .isDirectory) }

    func loadRegistry() throws -> AccountRegistry {
        try prepareDirectories()
        if let registry { return registry }
        guard fileManager.fileExists(atPath: accountsURL.path) else {
            registry = .empty
            return .empty
        }
        let loaded = try Self.decoder.decode(AccountRegistry.self, from: Data(contentsOf: accountsURL))
        registry = loaded
        return loaded
    }

    func loadInsights() throws -> [UUID: QuotaInsights] {
        let url = baseURL.appending(path: "claudegate-quota-days.json")
        guard fileManager.fileExists(atPath: url.path) else { return [:] }
        return try Self.decoder.decode([UUID: QuotaInsights].self, from: Data(contentsOf: url))
    }

    func saveInsights(_ history: [UUID: QuotaInsights]) throws {
        try prepareDirectories()
        try writeJSON(history, to: baseURL.appending(path: "claudegate-quota-days.json"))
    }

    func loadSettings() throws -> AppSettings {
        try prepareDirectories()
        guard fileManager.fileExists(atPath: settingsURL.path) else { return .default }
        return try Self.decoder.decode(AppSettings.self, from: Data(contentsOf: settingsURL))
    }

    func saveSettings(_ settings: AppSettings) throws {
        try prepareDirectories()
        try writeJSON(settings, to: settingsURL)
    }

    /// Reconcile the live login without ever installing another credential.
    /// The bytes used for identity discovery must still be current at commit time.
    func reconcileActiveIdentity(_ identity: AccountIdentity, credential: Data) throws -> AccountRegistry {
        guard try readActiveCredential() == credential else { throw CodexClientError.identityUnavailable }
        var current = try loadRegistry()
        var metadataChanged = false
        for index in current.accounts.indices where current.accounts[index].accountID == nil {
            let profile = current.accounts[index]
            if let data = try? Data(contentsOf: profileHome(id: profile.id).appending(path: "auth.json")),
               let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let tokens = object["tokens"] as? [String: Any],
               let id = tokens["account_id"] as? String, !id.isEmpty {
                current.accounts[index] = AccountProfile(id: profile.id, displayName: profile.displayName,
                    nickname: profile.nickname, email: profile.email, accountID: id, planType: profile.planType,
                    createdAt: profile.createdAt, lastUsedAt: profile.lastUsedAt)
                metadataChanged = true
            }
        }
        let matches = current.accounts.filter { identity.matches($0) }
        guard matches.count == 1, let match = matches.first else {
            current.activeAccountID = nil
            try saveRegistry(current)
            return current
        }
        let destination = profileHome(id: match.id).appending(path: "auth.json")
        if (try? Data(contentsOf: destination)) != credential {
            try secureAtomicWrite(credential, to: destination)
        }
        guard try readActiveCredential() == credential else { throw CodexClientError.identityUnavailable }
        if current.activeAccountID != match.id {
            current.activeAccountID = match.id
            if let index = current.accounts.firstIndex(where: { $0.id == match.id }) {
                current.accounts[index].lastUsedAt = Date()
            }
            metadataChanged = true
        }
        if metadataChanged { try saveRegistry(current) }
        return current
    }

    // Only called after the user confirms switching or explicitly saves this login.
    func prepareCurrentForSwitch(_ identity: AccountIdentity, credential: Data) throws -> AccountRegistry {
        try Task.checkCancellation()
        registry = nil
        let current = try reconcileActiveIdentity(identity, credential: credential)
        if current.activeAccountID != nil { return current }
        guard let key = identity.accountID, !key.isEmpty,
              !current.accounts.contains(where: { identity.matches($0) }),
              try readActiveCredential() == credential else { throw CodexClientError.identityUnavailable }
        let profile = AccountProfile(id: UUID(), displayName: identity.email ?? identity.suggestedDisplayName,
            email: identity.email, accountID: key, planType: identity.planType, createdAt: Date(), lastUsedAt: Date())
        let directory = try createProfileDirectory(id: profile.id)
        do {
            try secureAtomicWrite(credential, to: directory.appending(path: "auth.json"))
            guard try readActiveCredential() == credential else { throw CodexClientError.identityUnavailable }
            var next = current
            next.accounts.append(profile)
            next.activeAccountID = profile.id
            try saveRegistry(next)
            return next
        } catch {
            try? removeUnregisteredProfile(id: profile.id)
            throw error
        }
    }

    func loadTestResults() throws -> [UUID:String] {
        let url = baseURL.appending(path:"claudegate-tests.json")
        guard fileManager.fileExists(atPath:url.path) else { return [:] }
        return try Self.decoder.decode([UUID:String].self, from: Data(contentsOf:url))
    }

    func saveTestResults(_ results: [UUID:String]) throws {
        try writeJSON(results, to: baseURL.appending(path:"claudegate-tests.json"))
    }

    func loadAutomationLedger() throws -> AutomationLedger {
        try prepareDirectories()
        let url = baseURL.appending(path: "automation-ledger.json")
        guard fileManager.fileExists(atPath: url.path) else { return AutomationLedger() }
        return try Self.decoder.decode(AutomationLedger.self, from: Data(contentsOf: url))
    }

    func revisionForDispatch(id: UUID, foreground: Bool) throws -> String {
        let registry = try loadRegistry()
        guard registry.accounts.contains(where: { $0.id == id }),
              (registry.activeAccountID == id) == foreground else { throw DesktopAutomationError.changed }
        if foreground { return try activeCredentialRevision() }
        let data = try Data(contentsOf: profileHome(id: id).appending(path: "auth.json"))
        return AutomationLedger.digest(data.base64EncodedString())
    }

    func finishReLogin(staged: UUID, target: AccountProfile, identity: AccountIdentity) throws {
        try Task.checkCancellation()
        let registry = try loadRegistry()
        guard staged != target.id, !registry.accounts.contains(where: { $0.id == staged }),
              let saved = registry.accounts.first(where: { $0.id == target.id }),
              saved.accountID == target.accountID, identity.matches(saved),
              saved.accountID == nil || identity.accountID == saved.accountID,
              registry.accounts.filter({ identity.matches($0) }).count == 1 else {
            throw LocalizedAppError(message: "登录账号与所选账号不匹配，原账号已保留。请重新登录或选择添加账号。")
        }
        let source = profileHome(id: staged).appending(path: "auth.json")
        let destination = profileHome(id: target.id).appending(path: "auth.json")
        if registry.activeAccountID == target.id {
            let previous = try readActiveCredential()
            guard (try? Data(contentsOf: destination)) == previous else { throw DesktopAutomationError.changed }
            try copyCredential(from: source, to: destination)
            do { try installCredential(id: target.id) }
            catch { try secureAtomicWrite(previous, to: destination); throw error }
        } else {
            try copyCredential(from: source, to: destination)
        }
    }

    static func credentialRevision(_ bytes: Data) -> String {
        AutomationLedger.digest(String(decoding: bytes, as: UTF8.self))
    }

    func activeCredentialRevision() throws -> String {
        Self.credentialRevision(try readActiveCredential())
    }

    /// Exclusive creation prevents two switcher processes from dispatching the same action.
    func claimAutomation(_ key: String, owner: String? = nil) throws -> Bool {
        try prepareDirectories()
        let directory = baseURL.appending(path: "automation-claims", directoryHint: .isDirectory)
        try fileManager.createDirectory(at: directory, withIntermediateDirectories: true,
                                        attributes: [.posixPermissions: 0o700])
        let url = directory.appending(path: AutomationLedger.digest(key))
        let fd = open(url.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        guard fd >= 0 else {
            if errno == EEXIST { return false }
            throw CocoaError(.fileWriteUnknown)
        }
        if let owner {
            let bytes = Array(owner.utf8)
            guard bytes.withUnsafeBytes({ Darwin.write(fd, $0.baseAddress, $0.count) }) == bytes.count else {
                close(fd); throw CocoaError(.fileWriteUnknown)
            }
        }
        guard fsync(fd) == 0 else { close(fd); throw CocoaError(.fileWriteUnknown) }
        close(fd)
        return true
    }

    /// Only the dispatch that created a claim can release a proven pre-send cancellation.
    func releaseAutomation(_ key: String, owner: String) throws {
        let url = baseURL.appending(path: "automation-claims").appending(path: AutomationLedger.digest(key))
        guard (try? Data(contentsOf: url)) == Data(owner.utf8) else { return }
        try fileManager.removeItem(at: url)
    }

    func saveAutomationLedger(_ ledger: AutomationLedger) throws {
        try writeJSON(ledger, to: baseURL.appending(path: "automation-ledger.json"))
    }

    func recordAutomationObservation(_ observation: AutomationObservation) throws {
        try prepareDirectories()
        let url = baseURL.appending(path: "automation-observations.jsonl")
        if !fileManager.fileExists(atPath: url.path) {
            guard fileManager.createFile(atPath: url.path, contents: nil, attributes: [.posixPermissions: 0o600]) else {
                throw CocoaError(.fileWriteUnknown)
            }
        }
        var bytes = try Self.encoder.encode(observation)
        // JSONL must remain one record per line, regardless of the shared encoder's formatting.
        let value = try JSONSerialization.jsonObject(with: bytes)
        bytes = try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
        bytes.append(0x0a)
        let descriptor = open(url.path, O_WRONLY | O_APPEND | O_NOFOLLOW)
        guard descriptor >= 0 else { throw CocoaError(.fileWriteUnknown) }
        defer { close(descriptor) }
        guard bytes.withUnsafeBytes({ Darwin.write(descriptor, $0.baseAddress, $0.count) }) == bytes.count else {
            throw CocoaError(.fileWriteUnknown)
        }
    }

    func loadWarmupHistory() throws -> WarmupHistory {
        try prepareDirectories()
        guard fileManager.fileExists(atPath: warmupHistoryURL.path) else { return .empty }
        return try Self.decoder.decode(WarmupHistory.self, from: Data(contentsOf: warmupHistoryURL))
    }

    func recordWarmupAttempt(profileID: UUID, day: String, attemptedAt: Date = Date()) throws {
        var history = try loadWarmupHistory()
        history.lastAttemptDayByProfile[profileID.uuidString] = day
        history.lastRecordByProfile[profileID.uuidString] = WarmupRecord(
            attemptedAt: attemptedAt,
            outcome: .attempting,
            model: nil
        )
        try writeJSON(history, to: warmupHistoryURL)
    }

    func recordWarmupResult(profileID: UUID, record: WarmupRecord) throws {
        var history = try loadWarmupHistory()
        history.lastRecordByProfile[profileID.uuidString] = record
        try writeJSON(history, to: warmupHistoryURL)
    }

    func loadUsageCache() throws -> UsageCache {
        try prepareDirectories()
        if let usageCache { return usageCache }
        guard fileManager.fileExists(atPath: usageCacheURL.path) else {
            usageCache = .empty
            return .empty
        }
        let loaded = try Self.decoder.decode(UsageCache.self, from: Data(contentsOf: usageCacheURL))
        usageCache = loaded
        return loaded
    }

    func cacheWeeklyUsage(_ usage: WeeklyUsage, profileID: UUID, fetchedAt: Date = Date()) throws {
        let registry = try loadRegistry()
        guard registry.accounts.contains(where: { $0.id == profileID }) else { return }
        var cache = try loadUsageCache()
        let existing = cache.entries.first(where: { $0.profileID == profileID })
        let entry = UsageCacheEntry(
            profileID: profileID,
            usage: usage,
            fetchedAt: fetchedAt,
            tokenActivity: existing?.tokenActivity,
            tokenFetchedAt: existing?.tokenFetchedAt,
            lastNotifiedFiveHourResetAt: existing?.lastNotifiedFiveHourResetAt
        )
        if let index = cache.entries.firstIndex(where: { $0.profileID == profileID }) {
            cache.entries[index] = entry
        } else {
            cache.entries.append(entry)
        }
        try saveUsageCache(cache)
    }

    func markFiveHourResetNotified(profileID: UUID, resetAt: Date?) throws {
        var cache = try loadUsageCache()
        guard let index = cache.entries.firstIndex(where: { $0.profileID == profileID }) else { return }
        cache.entries[index].lastNotifiedFiveHourResetAt = resetAt
        try saveUsageCache(cache)
    }

    func cacheTokenActivity(
        _ activity: TokenActivity,
        profileID: UUID,
        fetchedAt: Date = Date()
    ) throws {
        let registry = try loadRegistry()
        guard registry.accounts.contains(where: { $0.id == profileID }) else { return }
        var cache = try loadUsageCache()
        if let index = cache.entries.firstIndex(where: { $0.profileID == profileID }) {
            cache.entries[index].tokenActivity = activity
            cache.entries[index].tokenFetchedAt = fetchedAt
        } else {
            return
        }
        try saveUsageCache(cache)
    }

    func profile(id: UUID) throws -> AccountProfile {
        let registry = try loadRegistry()
        guard let profile = registry.accounts.first(where: { $0.id == id }) else {
            throw AccountStoreError.profileNotFound
        }
        return profile
    }

    func profileHome(id: UUID) -> URL {
        profilesURL.appending(path: id.uuidString, directoryHint: .isDirectory)
    }

    func activeCodexHome() -> URL { activeHomeURL }

    func activeCredentialExists() -> Bool {
        fileManager.fileExists(atPath: activeHomeURL.appending(path: "auth.json").path)
    }

    func readActiveCredential() throws -> Data {
        let source = activeHomeURL.appending(path: "auth.json")
        guard fileManager.fileExists(atPath: source.path) else {
            throw AccountStoreError.activeCredentialMissing
        }
        return try Data(contentsOf: source)
    }

    func createProfileDirectory(id: UUID) throws -> URL {
        try prepareDirectories()
        let directory = profileHome(id: id)
        try fileManager.createDirectory(at: directory, withIntermediateDirectories: false)
        try fileManager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
        return directory
    }

    func importCurrentProfile(_ profile: AccountProfile) throws {
        try importCurrentProfile(profile, credential: readActiveCredential())
    }

    func importCurrentProfile(_ profile: AccountProfile, credential: Data) throws {
        guard try readActiveCredential() == credential else { throw CodexClientError.identityUnavailable }
        var current = try loadRegistry()
        let directory = try createProfileDirectory(id: profile.id)
        do {
            try secureAtomicWrite(credential, to: directory.appending(path: "auth.json"))
            guard try readActiveCredential() == credential else { throw CodexClientError.identityUnavailable }
            current.accounts.append(profile)
            current.activeAccountID = profile.id
            try saveRegistry(current)
        } catch {
            try? removeUnregisteredProfile(id: profile.id)
            throw error
        }
    }

    func addProfile(_ profile: AccountProfile) throws {
        let authURL = profileHome(id: profile.id).appending(path: "auth.json")
        guard fileManager.fileExists(atPath: authURL.path) else {
            throw AccountStoreError.targetCredentialMissing
        }
        try fileManager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: authURL.path)
        var current = try loadRegistry()
        if current.accounts.isEmpty, current.activeAccountID == nil, activeCredentialExists() {
            throw AccountStoreError.activeProfileMissing
        }
        let shouldBecomeActive = current.accounts.isEmpty
            && current.activeAccountID == nil
            && !activeCredentialExists()
        if shouldBecomeActive {
            // The first browser login establishes the active credential before the
            // registry advertises the profile as active. This keeps an empty
            // registry and an empty active CODEX_HOME consistent on every path.
            let bytes = try Data(contentsOf: authURL)
            try fileManager.createDirectory(at: activeHomeURL, withIntermediateDirectories: true)
            try secureAtomicWrite(bytes, to: activeHomeURL.appending(path: "auth.json"))
        }
        current.accounts.append(profile)
        if shouldBecomeActive {
            current.activeAccountID = profile.id
            current.accounts[current.accounts.count - 1].lastUsedAt = Date()
        }
        do {
            try saveRegistry(current)
        } catch {
            // A failed registry write must not leave a newly installed first
            // credential pointing at an unregistered profile.
            if shouldBecomeActive {
                let activeAuthURL = activeHomeURL.appending(path: "auth.json")
                try? fileManager.removeItem(at: activeAuthURL)
            }
            throw error
        }
    }

    func removeUnregisteredProfile(id: UUID) throws {
        let current = try loadRegistry()
        guard !current.accounts.contains(where: { $0.id == id }) else { return }
        let directory = profileHome(id: id)
        guard fileManager.fileExists(atPath: directory.path) else { return }
        try fileManager.removeItem(at: directory)
    }

    func updateNickname(id: UUID, nickname: String?) throws {
        var current = try loadRegistry()
        guard let index = current.accounts.firstIndex(where: { $0.id == id }) else {
            throw AccountStoreError.profileNotFound
        }
        let normalized = nickname?.trimmingCharacters(in: .whitespacesAndNewlines)
        current.accounts[index].nickname = normalized?.isEmpty == false ? normalized : nil
        try saveRegistry(current)
    }

    func updatePlanType(id: UUID, planType: String) throws {
        var current = try loadRegistry()
        guard let index = current.accounts.firstIndex(where: { $0.id == id }) else {
            throw AccountStoreError.profileNotFound
        }
        guard current.accounts[index].planType != planType else { return }
        current.accounts[index].planType = planType
        try saveRegistry(current)
    }

    func removeAccount(id: UUID) throws {
        var current = try loadRegistry()
        guard current.activeAccountID != id else {
            throw AccountStoreError.cannotRemoveActiveAccount
        }
        guard current.accounts.contains(where: { $0.id == id }) else {
            throw AccountStoreError.profileNotFound
        }
        let original = current
        current.accounts.removeAll(where: { $0.id == id })
        try saveRegistry(current)

        do {
            try fileManager.removeItem(at: profileHome(id: id))
        } catch let deletionError {
            // Keep the credential recoverable whenever physical deletion fails.
            // If restoring the registry fails too, surface both failures while
            // leaving the credential on disk as recoverable evidence.
            do {
                try saveRegistry(original)
            } catch let registryRestorationError {
                throw AccountRemovalError(
                    deletionError: deletionError,
                    registryRestorationError: registryRestorationError
                )
            }
            throw deletionError
        }

        // These records are derived metadata. Once registry removal and
        // credential deletion have both committed, stale entries are harmless
        // and filtered by profile ID on load, so cleanup must not turn a
        // successful account removal into a reported failure.
        if var cache = try? loadUsageCache() {
            cache.entries.removeAll(where: { $0.profileID == id })
            try? saveUsageCache(cache)
        }
        if var warmupHistory = try? loadWarmupHistory() {
            warmupHistory.lastAttemptDayByProfile.removeValue(forKey: id.uuidString)
            warmupHistory.lastRecordByProfile.removeValue(forKey: id.uuidString)
            try? writeJSON(warmupHistory, to: warmupHistoryURL)
        }
    }

    func saveCurrentCredential() throws -> Data {
        let current = try loadRegistry()
        guard let activeID = current.activeAccountID else {
            throw AccountStoreError.activeProfileMissing
        }
        guard current.accounts.contains(where: { $0.id == activeID }) else {
            throw AccountStoreError.activeProfileMissing
        }
        let source = activeHomeURL.appending(path: "auth.json")
        guard fileManager.fileExists(atPath: source.path) else {
            throw AccountStoreError.activeCredentialMissing
        }
        let credential = try Data(contentsOf: source)
        if let object = try? JSONSerialization.jsonObject(with: credential) as? [String: Any],
           let tokens = object["tokens"] as? [String: Any],
           let actual = tokens["account_id"] as? String {
            guard current.accounts.first(where: { $0.id == activeID })?.accountID == actual else {
                throw CodexClientError.identityUnavailable
            }
        }
        try secureAtomicWrite(credential, to: profileHome(id: activeID).appending(path: "auth.json"))
        return credential
    }

    func activateTargetCredential(id: UUID) throws {
        try installCredential(id: id)
    }

    func restoreActiveCredential(id: UUID) throws {
        try installCredential(id: id)
    }

    func restoreCredential(_ credential: Data) throws {
        try fileManager.createDirectory(at: activeHomeURL, withIntermediateDirectories: true)
        try secureAtomicWrite(credential, to: activeHomeURL.appending(path: "auth.json"))
    }

    private func installCredential(id: UUID) throws {
        _ = try profile(id: id)
        let source = profileHome(id: id).appending(path: "auth.json")
        guard fileManager.fileExists(atPath: source.path) else {
            throw AccountStoreError.targetCredentialMissing
        }

        try fileManager.createDirectory(at: activeHomeURL, withIntermediateDirectories: true)
        let destination = activeHomeURL.appending(path: "auth.json")
        let bytes = try Data(contentsOf: source)
        try secureAtomicWrite(bytes, to: destination)
    }

    func commitActiveAccountID(_ id: UUID) throws {
        var current = try loadRegistry()
        guard let index = current.accounts.firstIndex(where: { $0.id == id }) else {
            throw AccountStoreError.profileNotFound
        }
        current.activeAccountID = id
        current.accounts[index].lastUsedAt = Date()
        try saveRegistry(current)
    }

    private func saveRegistry(_ value: AccountRegistry) throws {
        try writeJSON(value, to: accountsURL)
        registry = value
    }

    private func saveUsageCache(_ value: UsageCache) throws {
        try writeJSON(value, to: usageCacheURL)
        usageCache = value
    }

    private func prepareDirectories() throws {
        if !fileManager.fileExists(atPath: baseURL.path),
           let legacyBaseURL,
           fileManager.fileExists(atPath: legacyBaseURL.path) {
            try fileManager.moveItem(at: legacyBaseURL, to: baseURL)
        }
        try fileManager.createDirectory(at: baseURL, withIntermediateDirectories: true)
        try fileManager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: baseURL.path)
        try fileManager.createDirectory(at: profilesURL, withIntermediateDirectories: true)
        try fileManager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: profilesURL.path)
    }

    private func copyCredential(from source: URL, to destination: URL) throws {
        let bytes = try Data(contentsOf: source)
        try secureAtomicWrite(bytes, to: destination)
    }

    private func secureAtomicWrite(_ bytes: Data, to destination: URL) throws {
        let temporary = destination
            .deletingLastPathComponent()
            .appending(path: "\(destination.lastPathComponent).switcher-\(UUID().uuidString).tmp")
        let descriptor = Darwin.open(
            temporary.path,
            O_WRONLY | O_CREAT | O_EXCL,
            S_IRUSR | S_IWUSR
        )
        guard descriptor >= 0 else { throw currentPOSIXError() }

        do {
            try bytes.withUnsafeBytes { rawBuffer in
                guard let baseAddress = rawBuffer.baseAddress else { return }
                var offset = 0
                while offset < rawBuffer.count {
                    let count = Darwin.write(
                        descriptor,
                        baseAddress.advanced(by: offset),
                        rawBuffer.count - offset
                    )
                    guard count > 0 else { throw currentPOSIXError() }
                    offset += count
                }
            }
            guard Darwin.fsync(descriptor) == 0 else { throw currentPOSIXError() }
            guard Darwin.close(descriptor) == 0 else { throw currentPOSIXError() }
        } catch {
            _ = Darwin.close(descriptor)
            try? fileManager.removeItem(at: temporary)
            throw error
        }

        if Darwin.rename(temporary.path, destination.path) != 0 {
            let error = currentPOSIXError()
            try? fileManager.removeItem(at: temporary)
            throw error
        }
    }

    private func currentPOSIXError() -> POSIXError {
        POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }

    private func writeJSON<T: Encodable>(_ value: T, to destination: URL) throws {
        let bytes = try Self.encoder.encode(value)
        try secureAtomicWrite(bytes, to: destination)
    }

    private static let encoder: JSONEncoder = {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        return encoder
    }()

    private static let decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return decoder
    }()
}
