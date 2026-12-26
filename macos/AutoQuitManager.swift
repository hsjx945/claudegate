import AppKit
import ApplicationServices
import Foundation

private func axObserverCallback(
    _ observer: AXObserver,
    _ element: AXUIElement,
    _ notification: CFString,
    _ refcon: UnsafeMutableRawPointer?
) {
    guard let refcon = refcon else { return }
    let manager = Unmanaged<AutoQuitManager>.fromOpaque(refcon).takeUnretainedValue()
    var pid: pid_t = 0
    if AXUIElementGetPid(element, &pid) == .success, pid > 0 {
        manager.scheduleCheck(for: pid)
    }
}

final class AutoQuitManager {
    static let shared = AutoQuitManager()

    private(set) var enabled: Bool = false
    private(set) var excludeNames: Set<String> = []

    private let alwaysExcludedBundleIds: Set<String> = [
        "com.apple.finder",
        "com.claudeban.claudegate",
        "com.apple.loginwindow",
        "com.apple.dock",
        "com.apple.systemuiserver",
        "com.apple.controlcenter",
    ]

    private var observers: [pid_t: AXObserver] = [:]
    private var pendingChecks: [pid_t: DispatchWorkItem] = [:]
    private var workspaceObservers: [NSObjectProtocol] = []

    var isAccessibilityTrusted: Bool {
        AXIsProcessTrusted()
    }

    func promptAccessibilityPermission() {
        let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        let options = [key: true] as CFDictionary
        let trusted = AXIsProcessTrustedWithOptions(options)
        if !trusted, let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
            NSWorkspace.shared.open(url)
        }
    }

    func applyConfig(enabled: Bool, excludeApps: [String]) {
        let normalizedExcludes = Set(
            excludeApps
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
                .filter { !$0.isEmpty }
        )

        let wasEnabled = self.enabled
        self.excludeNames = normalizedExcludes
        self.enabled = enabled

        if enabled {
            if !wasEnabled {
                startObservingAll()
            } else {
                refreshObserversForExcludes()
            }
        } else if wasEnabled {
            stopObservingAll()
        }
    }

    private func isExcluded(_ app: NSRunningApplication) -> Bool {
        if let bid = app.bundleIdentifier?.lowercased() {
            if alwaysExcludedBundleIds.contains(bid) || excludeNames.contains(bid) {
                return true
            }
        }
        if let name = app.localizedName?.lowercased(), excludeNames.contains(name) {
            return true
        }
        if let urlName = app.bundleURL?.deletingPathExtension().lastPathComponent.lowercased(),
           excludeNames.contains(urlName) {
            return true
        }
        return false
    }

    private func startObservingAll() {
        guard isAccessibilityTrusted else { return }
        let nc = NSWorkspace.shared.notificationCenter

        let launchObs = nc.addObserver(
            forName: NSWorkspace.didLaunchApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            guard let self = self,
                  self.enabled,
                  let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
            self.attachObserverIfEligible(app)
        }

        let termObs = nc.addObserver(
            forName: NSWorkspace.didTerminateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            guard let self = self,
                  let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
            self.removeObserver(for: app.processIdentifier)
        }

        workspaceObservers = [launchObs, termObs]

        for app in NSWorkspace.shared.runningApplications {
            attachObserverIfEligible(app)
        }
    }

    private func refreshObserversForExcludes() {
        guard isAccessibilityTrusted else {
            stopObservingAll()
            return
        }
        if workspaceObservers.isEmpty {
            startObservingAll()
            return
        }
        for app in NSWorkspace.shared.runningApplications {
            let pid = app.processIdentifier
            if isExcluded(app) || app.activationPolicy != .regular {
                removeObserver(for: pid)
            } else if observers[pid] == nil {
                attachObserverIfEligible(app)
            }
        }
    }

    private func stopObservingAll() {
        let nc = NSWorkspace.shared.notificationCenter
        for obs in workspaceObservers {
            nc.removeObserver(obs)
        }
        workspaceObservers.removeAll()

        for (_, work) in pendingChecks {
            work.cancel()
        }
        pendingChecks.removeAll()

        for pid in Array(observers.keys) {
            removeObserver(for: pid)
        }
    }

    private func attachObserverIfEligible(_ app: NSRunningApplication) {
        guard enabled,
              isAccessibilityTrusted,
              !app.isTerminated,
              app.activationPolicy == .regular,
              !isExcluded(app) else { return }

        let pid = app.processIdentifier
        guard pid > 1, pid != ProcessInfo.processInfo.processIdentifier, observers[pid] == nil else { return }

        var observer: AXObserver?
        let err = AXObserverCreate(pid, axObserverCallback, &observer)
        guard err == .success, let obs = observer else { return }

        let axApp = AXUIElementCreateApplication(pid)
        let refcon = Unmanaged.passUnretained(self).toOpaque()
        let addErr = AXObserverAddNotification(obs, axApp, kAXUIElementDestroyedNotification as CFString, refcon)
        guard addErr == .success || addErr == .notificationAlreadyRegistered else { return }

        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(obs), .defaultMode)
        observers[pid] = obs
    }

    private func removeObserver(for pid: pid_t) {
        pendingChecks[pid]?.cancel()
        pendingChecks.removeValue(forKey: pid)
        guard let obs = observers.removeValue(forKey: pid) else { return }
        CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(obs), .defaultMode)
    }

    fileprivate func scheduleCheck(for pid: pid_t) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.enabled else { return }
            self.pendingChecks[pid]?.cancel()
            let work = DispatchWorkItem { [weak self] in
                self?.evaluateAndQuitIfWindowless(pid: pid)
            }
            self.pendingChecks[pid] = work
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.45, execute: work)
        }
    }

    private func evaluateAndQuitIfWindowless(pid: pid_t) {
        pendingChecks.removeValue(forKey: pid)
        guard enabled,
              isAccessibilityTrusted,
              let app = NSRunningApplication(processIdentifier: pid),
              !app.isTerminated,
              !app.isHidden,
              app.activationPolicy == .regular,
              !isExcluded(app) else { return }

        if axHasStandardWindow(pid: pid) || cgHasStandardWindow(pid: pid) {
            return
        }
        _ = app.terminate()
    }

    private func axHasStandardWindow(pid: pid_t) -> Bool {
        let axApp = AXUIElementCreateApplication(pid)
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &value) == .success,
              let windows = value as? [AXUIElement] else {
            return true // Conservatively assume window exists if AX query fails
        }

        for win in windows {
            var roleVal: CFTypeRef?
            AXUIElementCopyAttributeValue(win, kAXRoleAttribute as CFString, &roleVal)
            let role = roleVal as? String ?? ""
            if role != (kAXWindowRole as String) { continue }

            var subroleVal: CFTypeRef?
            AXUIElementCopyAttributeValue(win, kAXSubroleAttribute as CFString, &subroleVal)
            let subrole = subroleVal as? String ?? ""
            if subrole == (kAXStandardWindowSubrole as String) || subrole == (kAXDialogSubrole as String) || subrole.isEmpty {
                var sizeVal: CFTypeRef?
                if AXUIElementCopyAttributeValue(win, kAXSizeAttribute as CFString, &sizeVal) == .success,
                   let axVal = sizeVal,
                   CFGetTypeID(axVal) == AXValueGetTypeID() {
                    var size = CGSize.zero
                    if AXValueGetValue(axVal as! AXValue, .cgSize, &size), size.width >= 60 && size.height >= 40 {
                        return true
                    }
                } else {
                    return true
                }
            }
        }
        return false
    }

    private func cgHasStandardWindow(pid: pid_t) -> Bool {
        guard let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return true
        }
        for info in list {
            guard let ownerPid = info[kCGWindowOwnerPID as String] as? pid_t, ownerPid == pid else { continue }
            let layer = info[kCGWindowLayer as String] as? Int ?? 0
            if layer != 0 { continue }
            if let bounds = info[kCGWindowBounds as String] as? [String: Any] {
                let w = bounds["Width"] as? Double ?? 0
                let h = bounds["Height"] as? Double ?? 0
                if w >= 60 && h >= 40 {
                    return true
                }
            }
        }
        return false
    }
}
