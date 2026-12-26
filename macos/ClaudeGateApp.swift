import SwiftUI
import Network
import AppKit
import Foundation
import WebKit

// MARK: - API Models

struct GateStatusPayload: Decodable {
    struct GateInfo: Decodable {
        struct GateStats: Decodable {
            let totalRequests: Int
            let protectedRequests: Int
            let blockedRequests: Int
        }
        let proxyAddress: String
        let dashboardAddress: String
        let upstreamAddress: String
        let stats: GateStats
        let dbBlockedTotal: Int
    }

    struct ClashInfo: Decodable {
        let connected: Bool
        let version: String
        let mode: String
        let tunEnabled: Bool
        let primaryGroup: String
        let primaryLeafNode: String
        let rulesCount: Int
        let lastError: String?
    }

    struct ExitIpWrapper: Decodable {
        struct ExitIpCurrent: Decodable {
            let ip: String
            let countryCode: String
            let country: String
            let isp: String?
        }
        let current: ExitIpCurrent?
        let lastError: String?
    }

    struct SystemProxyInfo: Decodable {
        let activeService: String?
        let pointingToGate: Bool
        let pointingToUpstream: Bool
    }

    struct NodeChange: Decodable { let id: String; let from: String; let to: String }
    struct RegionPolicy: Decodable { let expected: String; let actual: String; let blocked: Bool }
    struct AutoQuitConfigPayload: Decodable { let enabled: Bool; let excludeApps: [String] }
    struct Coverage: Decodable { let locked: Bool; let systemRouted: Bool; let observed: Bool }
    let coverage: Coverage?
    let regionPolicy: RegionPolicy?
    let nodeChange: NodeChange?
    let autoQuit: AutoQuitConfigPayload?
    let health: String
    let networkHealth: String?
    let verifyingNetwork: Bool?
    var shieldHealth: String {
        if verifyingNetwork == true && coverage?.locked != true { return "loading" }
        if coverage?.locked == true || regionPolicy?.blocked == true || nodeChange != nil || health == "danger" { return "danger" }
        return networkHealth ?? health
    }
    var shieldMessage: String {
        if coverage?.locked == true { return "受管访问已锁定" }
        if shieldHealth == "loading" { return "核验中，访问暂停" }
        if !clash.connected { return "Clash 状态核验失败" }
        if regionPolicy?.blocked == true {
            if regionPolicy?.actual.isEmpty == false { return "出口地区不匹配" }
            return exitIp?.lastError?.isEmpty == false ? "出口探测失败，访问暂停" : "出口待核验，访问暂停"
        }
        if nodeChange != nil { return "节点待核验，访问暂停" }
        if shieldHealth == "danger" { return "路由风险，访问受限" }
        if shieldHealth == "warn" { return "请检查代理和路由" }
        return "出口与路由正常"
    }
    let gate: GateInfo
    let clash: ClashInfo
    let exitIp: ExitIpWrapper?
    let systemProxy: SystemProxyInfo?
    let hasFixableIssues: Bool?
}

struct SystemOverviewLite: Decodable {
    struct MemLite: Decodable {
        let totalBytes: Double
        let usedBytes: Double
        let usedPercent: Double
        let pressureLevel: String
    }
    struct CpuLite: Decodable {
        let loadAvg: [Double]
    }
    let memory: MemLite
    let cpu: CpuLite
    let uptimeDays: Int
}

struct AutoFixResponse: Decodable {
    struct Step: Decodable {
        let id: String
        let title: String
        let status: String
        let detail: String
    }
    struct Report: Decodable {
        let ok: Bool
        let fixedCount: Int
        let skippedCount: Int
        let failedCount: Int
        let steps: [Step]
    }
    let ok: Bool
    let report: Report
}

struct StatsPayload: Decodable {
    let totalUpBytes: Double
    let totalDownBytes: Double
    let claudeUpBytes: Double
    let claudeDownBytes: Double
}

// MARK: - High-Contrast Menu Status Card

final class StatusMenuCardView: NSView {
    private let cardBox = NSView()
    private let dotView = NSView()
    private let titleLabel = NSTextField(labelWithString: "正在启动...")
    private let modeBadge = NSTextField(labelWithString: "-")

    private let exitVal = NSTextField(labelWithString: "-")
    private let nodeVal = NSTextField(labelWithString: "-")
    private let trafficVal = NSTextField(labelWithString: "-")
    private let proxyVal = NSTextField(labelWithString: "-")

    override init(frame frameRect: NSRect) {
        super.init(frame: NSRect(x: 0, y: 0, width: 326, height: 146))
        setupUI()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    private func makeKeyLabel(_ text: String) -> NSTextField {
        let lbl = NSTextField(labelWithString: text)
        lbl.font = NSFont.systemFont(ofSize: 11.5, weight: .regular)
        lbl.textColor = NSColor.secondaryLabelColor
        return lbl
    }

    private func makeValLabel() -> NSTextField {
        let lbl = NSTextField(labelWithString: "-")
        lbl.font = NSFont.systemFont(ofSize: 12, weight: .semibold)
        lbl.textColor = NSColor.labelColor
        lbl.alignment = .right
        lbl.lineBreakMode = .byTruncatingMiddle
        lbl.maximumNumberOfLines = 1
        return lbl
    }

    private func setupUI() {
        cardBox.wantsLayer = true
        cardBox.layer?.cornerRadius = 9
        cardBox.layer?.backgroundColor = NSColor.quaternaryLabelColor.withAlphaComponent(0.14).cgColor
        cardBox.layer?.borderWidth = 0.5
        cardBox.layer?.borderColor = NSColor.separatorColor.cgColor
        cardBox.translatesAutoresizingMaskIntoConstraints = false
        addSubview(cardBox)

        NSLayoutConstraint.activate([
            cardBox.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 12),
            cardBox.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -12),
            cardBox.topAnchor.constraint(equalTo: topAnchor, constant: 6),
            cardBox.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -6),
        ])

        dotView.wantsLayer = true
        dotView.layer?.cornerRadius = 4.5
        dotView.layer?.backgroundColor = NSColor.systemGray.cgColor
        dotView.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            dotView.widthAnchor.constraint(equalToConstant: 9),
            dotView.heightAnchor.constraint(equalToConstant: 9),
        ])

        titleLabel.font = NSFont.systemFont(ofSize: 13, weight: .bold)
        titleLabel.textColor = NSColor.labelColor

        modeBadge.font = NSFont.monospacedSystemFont(ofSize: 10.5, weight: .semibold)
        modeBadge.textColor = NSColor.secondaryLabelColor
        modeBadge.alignment = .right

        let headerRow = NSStackView(views: [dotView, titleLabel, NSView(), modeBadge])
        headerRow.orientation = .horizontal
        headerRow.alignment = .centerY
        headerRow.spacing = 6

        let divider = NSBox()
        divider.boxType = .separator

        exitVal.font = NSFont.monospacedSystemFont(ofSize: 11.5, weight: .semibold)
        let r1 = makeRow(key: "出口 IP", valField: exitVal)
        let r2 = makeRow(key: "主节点", valField: nodeVal)
        let r3 = makeRow(key: "24h 流量", valField: trafficVal)
        let r4 = makeRow(key: "系统代理", valField: proxyVal)

        let stack = NSStackView(views: [headerRow, divider, r1, r2, r3, r4])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 6
        stack.translatesAutoresizingMaskIntoConstraints = false
        cardBox.addSubview(stack)

        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: cardBox.leadingAnchor, constant: 11),
            stack.trailingAnchor.constraint(equalTo: cardBox.trailingAnchor, constant: -11),
            stack.topAnchor.constraint(equalTo: cardBox.topAnchor, constant: 9),
            stack.bottomAnchor.constraint(equalTo: cardBox.bottomAnchor, constant: -9),
            headerRow.widthAnchor.constraint(equalTo: stack.widthAnchor),
            divider.widthAnchor.constraint(equalTo: stack.widthAnchor),
            r1.widthAnchor.constraint(equalTo: stack.widthAnchor),
            r2.widthAnchor.constraint(equalTo: stack.widthAnchor),
            r3.widthAnchor.constraint(equalTo: stack.widthAnchor),
            r4.widthAnchor.constraint(equalTo: stack.widthAnchor),
        ])
    }

    private func makeRow(key: String, valField: NSTextField) -> NSStackView {
        let k = makeKeyLabel(key)
        k.setContentHuggingPriority(.required, for: .horizontal)
        valField.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let row = NSStackView(views: [k, valField])
        row.orientation = .horizontal
        row.distribution = .fill
        row.spacing = 8
        return row
    }

    func update(status: GateStatusPayload?, trafficText: String, issue:String? = nil) {
        guard let status = status else {
            dotView.layer?.backgroundColor = NSColor.systemRed.cgColor
            titleLabel.stringValue = issue.map { "引擎" + $0 } ?? "引擎正在连接..."
            titleLabel.textColor = NSColor.labelColor
            modeBadge.stringValue = "-"
            exitVal.stringValue = "-"
            nodeVal.stringValue = "-"
            trafficVal.stringValue = trafficText
            proxyVal.stringValue = "-"
            return
        }

        titleLabel.stringValue = status.shieldMessage
        switch status.shieldHealth {
        case "loading":
            dotView.layer?.backgroundColor = NSColor.secondaryLabelColor.cgColor
            titleLabel.textColor = NSColor.labelColor
        case "safe":
            dotView.layer?.backgroundColor = NSColor.systemGreen.cgColor
            titleLabel.textColor = NSColor.systemGreen
        case "warn":
            dotView.layer?.backgroundColor = NSColor.systemOrange.cgColor
            titleLabel.textColor = NSColor.systemOrange
        default:
            dotView.layer?.backgroundColor = NSColor.systemRed.cgColor
            titleLabel.textColor = NSColor.systemRed
        }

        if status.clash.connected {
            modeBadge.stringValue = "\(status.clash.mode.uppercased()) · TUN \(status.clash.tunEnabled ? "开" : "关")"
        } else {
            modeBadge.stringValue = "Clash 未连接"
        }

        if status.regionPolicy?.actual.isEmpty == true {
            exitVal.stringValue = "探测中"
        } else if let ip = status.exitIp?.current {
            exitVal.stringValue = "\(ip.countryCode) · \(ip.ip)"
        } else {
            exitVal.stringValue = status.exitIp?.lastError ?? "探测中..."
        }

        nodeVal.stringValue = status.clash.primaryLeafNode
        trafficVal.stringValue = trafficText

        if status.coverage?.systemRouted == true {
            proxyVal.stringValue = status.coverage?.observed == true ? "已接管并观察到请求" : "已接管，暂无放行记录"
            proxyVal.textColor = NSColor.systemGreen
        } else {
            proxyVal.stringValue = status.systemProxy?.pointingToUpstream == true ? "Clash · 门禁未接管" : "未完整接管"
            proxyVal.textColor = NSColor.secondaryLabelColor
        }
    }
}

// MARK: - Engine Process Manager

final class EngineManager {
    private var process: Process?
    private let lock = NSLock()
    private let dashboardBaseUrl = EngineLocation.base

    func dataDir() -> URL {
        let dir = EngineLocation.directory
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    func logFileUrl() -> URL {
        return dataDir().appendingPathComponent("engine.log")
    }

    private func resolveNodeExecutable() -> String? {
        let fm = FileManager.default
        if let resPath = Bundle.main.resourcePath {
            let bundledNode = URL(fileURLWithPath: resPath).appendingPathComponent("runtime/node").path
            if fm.isExecutableFile(atPath: bundledNode) {
                return bundledNode
            }
            let nodePathFile = URL(fileURLWithPath: resPath).appendingPathComponent("engine/node-path.txt")
            if let raw = try? String(contentsOf: nodePathFile, encoding: .utf8) {
                let candidate = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                if !candidate.isEmpty && fm.isExecutableFile(atPath: candidate) {
                    return candidate
                }
            }
        }
        let nvmBase = fm.homeDirectoryForCurrentUser.appendingPathComponent(".nvm/versions/node")
        if let versions = try? fm.contentsOfDirectory(atPath: nvmBase.path) {
            let sorted = versions.sorted { $0.compare($1, options: .numeric) == .orderedDescending }
            for ver in sorted {
                let bin = nvmBase.appendingPathComponent("\(ver)/bin/node").path
                if fm.isExecutableFile(atPath: bin) {
                    return bin
                }
            }
        }
        for candidate in ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"] {
            if fm.isExecutableFile(atPath: candidate) {
                return candidate
            }
        }
        return nil
    }

    private func resolveEngineEntrypoint() -> String? {
        guard let resPath = Bundle.main.resourcePath else { return nil }
        let entry = URL(fileURLWithPath: resPath).appendingPathComponent("engine/dist/src/index.js").path
        return FileManager.default.fileExists(atPath: entry) ? entry : nil
    }

    func startIfNeeded() async {
        var req = URLRequest(url: dashboardBaseUrl.appendingPathComponent("api/status"))
        req.timeoutInterval = 2
        do {
            _ = try await URLSession.shared.data(for: req)
        } catch let error as URLError where error.code == .cannotConnectToHost {
            launchEngine()
        } catch {
            // A timeout alone does not mean the listener has disappeared.
        }
    }

    private func launchEngine() {
        lock.lock()
        defer { lock.unlock() }
        if let p = process, p.isRunning { return }
        guard let nodeBin = resolveNodeExecutable(), let entry = resolveEngineEntrypoint() else {
            return
        }

        let logUrl = logFileUrl()
        if !FileManager.default.fileExists(atPath: logUrl.path) {
            FileManager.default.createFile(atPath: logUrl.path, contents: nil)
        }
        let logHandle = try? FileHandle(forWritingTo: logUrl)
        logHandle?.seekToEndOfFile()

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: nodeBin)
        proc.arguments = [entry, "start"]
        proc.currentDirectoryURL = URL(fileURLWithPath: entry)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()

        var env = ProcessInfo.processInfo.environment
        let nodeDir = URL(fileURLWithPath: nodeBin).deletingLastPathComponent().path
        env["PATH"] = "\(nodeDir):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
        env["CLAUDEGATE_APP_EXEC"] = Bundle.main.executablePath ?? (Bundle.main.bundlePath + "/Contents/MacOS/DevDock")
        // Reserve capacity for slow Darwin socket closes without starving file I/O.
        env["UV_THREADPOOL_SIZE"] = "32"
        proc.environment = env

        if let handle = logHandle {
            proc.standardOutput = handle
            proc.standardError = handle
        }
        // Foundation launches Process in its own process group. The proxy
        // must outlive this UI and must not depend on any pipe to the parent.
        proc.standardInput = FileHandle.nullDevice
        do {
            try proc.run()
            process = proc
        } catch {}
    }


}

// MARK: - AppDelegate

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandler, NSMenuDelegate {
    private let engine = EngineManager()
    private let apiBase = EngineLocation.base

    private var statusItem: NSStatusItem!
    private var pollTimer: Timer?

    private let pathMonitor = NWPathMonitor()
    private var routeFilter = NetworkChangeFilter<NetworkRoute>()
    private var processingClaude = false
    private let unlock = NSMenuItem(title: "解除 Claude 锁定并核验", action: #selector(unlockClaude), keyEquivalent: "")
    private let oneClick = NSMenuItem(title: "退出全部 Claude 时跳过确认", action: #selector(toggleOneClick), keyEquivalent: "")
    private let autoClean = NSMenuItem(title: "Claude 退出后自动清理残留", action: #selector(toggleCleanup), keyEquivalent: "")
    private let menu = NSMenu()
    private let statusCardView = StatusMenuCardView()
    private var prompting = false
    private let reviewNode = NSMenuItem(title: "重新检测节点出口", action: #selector(reviewPendingNode), keyEquivalent: "")
    private let itemStatusCard = NSMenuItem()
    private let networkMenu = NSMenuItem(title: "网络 · 检测中", action: nil, keyEquivalent: "")
    private let systemMenu = NSMenuItem(title: "系统优化 · 内存 --%", action: nil, keyEquivalent: "")
    private let itemMemSummary = NSMenuItem(title: "内存加载中…", action: nil, keyEquivalent: "")
    private let itemToggleAutoQuit = NSMenuItem(title: "关窗自动退出 (Swift Quit)", action: #selector(onToggleAutoQuit), keyEquivalent: "")
    private let itemGrantAccessibility = NSMenuItem(title: "授予辅助功能权限…", action: #selector(onGrantAccessibility), keyEquivalent: "")
    private let itemOpenSystemPanel = NSMenuItem(title: "打开内存与清理面板", action: #selector(onOpenSystemPanel), keyEquivalent: "m")
    private var systemPollCounter = 0

    private let itemAutoFix = NSMenuItem(title: "修复网络风险", action: #selector(onAutoFix), keyEquivalent: "f")
    private let itemOpenWindow = NSMenuItem(title: "打开控制台", action: #selector(onOpenWindow), keyEquivalent: "d")
    private let itemToggleProxy = NSMenuItem(title: "接管系统代理", action: #selector(onToggleSystemProxy), keyEquivalent: "")
    private let itemProbeIp = NSMenuItem(title: "重新检测出口 IP", action: #selector(onProbeIp), keyEquivalent: "r")
    private let itemQuit = NSMenuItem(title: "退出界面（保留代理）", action: #selector(onQuit), keyEquivalent: "q")

    private var pollState = EnginePollState()
    private var fetchingStats = false
    private var fetchingSystem = false
    private var lastStatus: GateStatusPayload?
    private var lastTrafficText = "Claude 0 B · 全网 0 B"
    private var dashboardWindow: NSWindow?
    private var libraryModel: LibraryModel?
    private var embeddedLibrary: NSView?
    @objc private func openLibrary() { showDashboard(tab: "library") }

    private func displayLibrary(top: CGFloat, dark: Bool) {
        guard let host = dashboardWindow?.contentView else { return }
        if embeddedLibrary == nil {
            let model = libraryModel ?? LibraryModel()
            libraryModel = model
            let view = NSHostingView(rootView: LibraryView(model: model))
            view.sizingOptions = []
            view.isHidden = true
            embeddedLibrary = view
            host.addSubview(view)
        }
        guard let view = embeddedLibrary, let model = libraryModel else { return }
        if view.isHidden && !model.editing && !model.busy && !model.dirty { model.refresh() }
        positionPanel(view, in: host, top: top, dark: dark)
    }

    private func positionPanel(_ view: NSView, in host: NSView, top: CGFloat, dark: Bool) {
        view.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        view.frame = NSRect(x: 0, y: 0, width: host.bounds.width, height: max(0, host.bounds.height - top))
        view.autoresizingMask = [.width, .height]
        view.isHidden = false
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard let model = libraryModel else { return .terminateNow }
        if model.busy || model.syncing {
            showSimpleAlert(title:"请稍后重试",message:"资源库操作尚未完成，代理仍在运行。")
            return .terminateCancel
        }
        if model.dirty { dashboardWindow?.makeKeyAndOrderFront(nil) }
        return model.canLeave() ? .terminateNow : .terminateCancel
    }
    private var webView: WKWebView?

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        setupMenuBar()
        let library = LibraryModel()
        libraryModel = library
        library.startSync()
        pathMonitor.pathUpdateHandler = { [weak self] path in
            guard let self else { return }
            guard self.routeFilter.changed(NetworkRoute(path),addresses:NetworkRoute.addresses()) else { return }
            self.networkChanged()
        }
        pathMonitor.start(queue: .main)
        let center = NSWorkspace.shared.notificationCenter
        center.addObserver(self, selector: #selector(networkChanged), name: NSWorkspace.didWakeNotification, object: nil)
        center.addObserver(self, selector: #selector(desktopExited(_:)), name: NSWorkspace.didTerminateApplicationNotification, object: nil)
        if UserDefaults.standard.bool(forKey: "codexPanelEnabled") { loadCodex() }


        Task { @MainActor [weak self] in
            await self?.engine.startIfNeeded()
            self?.refreshAll()
            if CommandLine.arguments.contains("--library") { self?.openLibrary() }
            if CommandLine.arguments.contains("--codex") { self?.openCodex() }
        }

        pollTimer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { [weak self] _ in
            self?.refreshAll()
        }
    }

    private var codexPanel: NSObject?
    private func loadCodex() {
        guard #available(macOS 14, *), codexPanel == nil,
              let path = Bundle.main.path(forResource: "GateCodex", ofType: "dylib"),
              dlopen(path, RTLD_NOW | RTLD_LOCAL) != nil,
              let type = NSClassFromString("GateCodexPanel") as? NSObject.Type else { return }
        let panel = type.init()
        codexPanel = panel
        NotificationCenter.default.addObserver(self, selector: #selector(codexTitleChanged(_:)),
                                               name: Notification.Name("GateCodexTitleChanged"), object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(openAccountSettings),
                                               name: Notification.Name("GateOpenAccountSettings"), object: nil)
        panel.perform(NSSelectorFromString("installMenu:"), with: codexMenuAnchor)
        accountFallback.isHidden = true
        updateCodexTitle()
    }

    private let accountFallback = NSMenuItem(title: "切换账号", action: #selector(openCodex), keyEquivalent: "")
    private let codexMenuAnchor = NSMenuItem.separator()
    private var networkTitle = ""
    private var networkDetail = ""
    private var menuOpen = false
    private var lastIconHealth = ""

    func menuWillOpen(_ menu:NSMenu) { menuOpen = true }
    func menuDidClose(_ menu:NSMenu) {
        menuOpen = false
        DispatchQueue.main.async { [weak self] in self?.renderPollState() }
    }

    // The status item grows left from its trailing edge. Leave space for
    // the camera housing, including on a display change or a quota refresh.
    private func fitsStatusTitle(_ title:String, button:NSStatusBarButton) -> Bool {
        guard let window = button.window, let screen = window.screen,
              let safe = screen.auxiliaryTopRightArea else { return true }
        let right = window.frame.maxX
        guard right > safe.minX else { return window.frame.maxX <= (screen.auxiliaryTopLeftArea?.maxX ?? 0) }
        let width = (title as NSString).size(withAttributes:[.font:button.font ?? NSFont.menuBarFont(ofSize:0)]).width
        return right - safe.minX >= width + 48
    }
    @objc private func codexTitleChanged(_ notification: Notification) { updateCodexTitle() }
    private var deferredTitle: DispatchWorkItem?
    private func updateCodexTitle(allowResize: Bool = false) {
        let quota = codexPanel?.perform(NSSelectorFromString("statusQuota"))?.takeUnretainedValue() as? String ?? ""
        let title = networkTitle + (quota.isEmpty ? "" : "  " + quota)
        guard !menuOpen, let button = statusItem.button else { return }
        let visible = fitsStatusTitle(title,button:button) ? title : ""
        statusItem.button?.toolTip = "DevDock ·" + networkTitle + networkDetail + (quota.isEmpty ? "" : " · " + (quota.hasPrefix("Codex") ? quota : "Codex " + quota))
        deferredTitle?.cancel()
        deferredTitle = nil
        guard button.title != visible else { return }
        // Keep the click target in place while the pointer enters. The
        // shield and tooltip still reflect the current policy immediately.
        if !allowResize, let window = button.window,
           window.frame.insetBy(dx:-10, dy:-8).contains(NSEvent.mouseLocation) {
            let work = DispatchWorkItem { [weak self] in self?.updateCodexTitle(allowResize:true) }
            deferredTitle = work
            DispatchQueue.main.asyncAfter(deadline:.now() + 1, execute:work)
            return
        }
        button.title = visible
    }

    private var embeddedCodex: NSView?
    @objc private func openCodex() { showDashboard(tab: "codex") }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        onOpenWindow()
        return true
    }

    @objc private func openAccountSettings(_ notification: Notification) {
        webView?.evaluateJavaScript("switchTab('settings', 'codex')")
    }

    private func displayCodex(top: CGFloat, dark: Bool, settings: Bool) {
        loadCodex()
        guard let panel = codexPanel else {
            let alert = NSAlert()
            alert.messageText = "无法加载 Codex 模块，请检查应用安装。"
            alert.runModal()
            return
        }
        UserDefaults.standard.set(true, forKey: "codexPanelEnabled")
        guard let host = dashboardWindow?.contentView else { return }
        let selector = NSSelectorFromString(settings ? "settingsView" : "embeddedView")
        guard let view = panel.perform(selector)?.takeUnretainedValue() as? NSView else { return }
        if embeddedCodex !== view {
            embeddedCodex?.removeFromSuperview()
            embeddedCodex = view
            host.addSubview(view)
        }
        positionPanel(view, in: host, top: top, dark: dark)
    }

    func applicationWillTerminate(_ notification: Notification) {
        pathMonitor.cancel()
        NSWorkspace.shared.notificationCenter.removeObserver(self)
        pollTimer?.invalidate()
        AutoQuitManager.shared.applyConfig(enabled: false, excludeApps: [])
        // Never stop the network service when quitting or updating the UI.
    }

    private func setupMenuBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        updateStatusButton(health: "loading", titleText: " 启动中")

        itemStatusCard.view = statusCardView

        itemAutoFix.target = self
        itemAutoFix.isHidden = true
        itemOpenWindow.target = self
        itemToggleProxy.target = self
        itemProbeIp.target = self
        itemQuit.target = self


        reviewNode.target = self
        reviewNode.isHidden = true
        if #available(macOS 14, *) {
            accountFallback.target = self
            menu.addItem(accountFallback)
            codexMenuAnchor.isHidden = true
            menu.addItem(codexMenuAnchor)
        }
        let network = NSMenu()
        networkMenu.submenu = network
        for item in [itemStatusCard, .separator(), itemProbeIp, itemToggleProxy, reviewNode, itemAutoFix] { network.addItem(item) }
        menu.addItem(networkMenu)
        autoClean.state = UserDefaults.standard.bool(forKey: "autoCleanClaude") ? .on : .off
        autoClean.target = self
        network.addItem(.separator())
        network.addItem(autoClean)
        oneClick.target = self
        oneClick.state = UserDefaults.standard.bool(forKey: "claudeOneClick") ? .on : .off
        network.addItem(oneClick)
        unlock.isHidden = true
        let cleanup = NSMenuItem(title: "清理残留…", action: #selector(quitClaude), keyEquivalent: "")
        cleanup.target = self
        cleanup.toolTip = "退出 Claude 并清理残留进程"
        menu.addItem(cleanup)
        for item in [
            NSMenuItem(title: "紧急停止并锁定 Claude…", action: #selector(stopClaude), keyEquivalent: ""), unlock
        ] {
            item.target = self
            network.addItem(item)
        }

        itemMemSummary.isEnabled = false
        itemToggleAutoQuit.target = self
        itemGrantAccessibility.target = self
        itemGrantAccessibility.isHidden = true
        itemOpenSystemPanel.target = self
        let sysSub = NSMenu()
        systemMenu.submenu = sysSub
        for item in [itemMemSummary, .separator(), itemToggleAutoQuit, itemGrantAccessibility, .separator(), itemOpenSystemPanel] {
            sysSub.addItem(item)
        }
        menu.addItem(systemMenu)

        menu.addItem(itemOpenWindow)
        menu.addItem(.separator())
        menu.addItem(itemQuit)
        for (item, symbol) in [(reviewNode, "exclamationmark.triangle.fill"), (itemAutoFix, "wrench.and.screwdriver"),
                               (systemMenu, "memorychip"), (itemToggleAutoQuit, "xmark.app"),
                               (itemGrantAccessibility, "hand.raised"), (itemOpenSystemPanel, "gauge.with.dots.needle.33percent"),
                               (itemProbeIp, "arrow.clockwise"), (itemToggleProxy, "network"),
                               (itemOpenWindow, "rectangle.grid.2x2"), (cleanup, "trash"), (itemQuit, "power")] {
            item.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
        }

        menu.delegate = self
        statusItem.menu = menu
    }

    private func updateStatusButton(health: String, titleText: String, detail: String = "") {
        guard !menuOpen, let button = statusItem.button else { return }
        let symbolName: String
        let color: NSColor

        switch health {
        case "safe":
            symbolName = "checkmark.shield.fill"
            color = NSColor.systemGreen
        case "warn":
            symbolName = "exclamationmark.shield.fill"
            color = NSColor.systemOrange
        case "danger":
            symbolName = "xmark.shield.fill"
            color = NSColor.systemRed
        default:
            symbolName = "shield.lefthalf.filled"
            color = NSColor.labelColor
        }

        if lastIconHealth != health, let baseImg = NSImage(systemSymbolName: symbolName, accessibilityDescription: "DevDock") {
            let config = NSImage.SymbolConfiguration(pointSize: 14, weight: .semibold)
                .applying(NSImage.SymbolConfiguration(paletteColors: [color]))
            let configured = baseImg.withSymbolConfiguration(config) ?? baseImg
            configured.isTemplate = false
            lastIconHealth = health
            button.image = configured
            networkMenu.image = configured
        }
        button.imagePosition = .imageLeading
        let region = titleText.trimmingCharacters(in: .whitespaces)
        let label = health == "safe" ? "路由正常 · " + region
            : health == "warn" ? "网络预警 · " + region : "网络 · " + region
        if networkMenu.title != label { networkMenu.title = label }
        networkDetail = detail.isEmpty ? "" : " · " + detail
        networkTitle = titleText
        updateCodexTitle()
    }

    // MARK: - Polling & Updates

    private func renderPollState() {
        guard !menuOpen else { return }
        if let issue = pollState.issue {
            let danger = pollState.failures > 0 || lastStatus?.health == "danger" || lastStatus?.regionPolicy?.blocked == true
            updateStatusButton(health:danger ? "danger" : "warn", titleText:" " + issue)
            statusCardView.update(status:nil,trafficText:lastTrafficText,issue:issue)
        } else if let status = lastStatus {
            applyStatusUI(status)
        }
    }

    private func refreshAll() {
        guard pollState.begin() else {
            renderPollState()
            return
        }
        fetchJSON(path: "/api/status", type: GateStatusPayload.self) { [weak self] payload in
            guard let self else { return }
            self.pollState.finish()
            self.lastStatus = payload
            self.renderPollState()
            self.refreshDetails()
        } onError: { [weak self] error in
            guard let self else { return }
            self.pollState.finish(error)
            self.lastStatus = nil
            self.renderPollState()
        }
    }

    private func refreshDetails() {
        guard !fetchingStats else { return }
        fetchingStats = true
        fetchJSON(path: "/api/stats?range=24h", type: StatsPayload.self) { [weak self] stats in
            guard let self = self else { return }
            self.fetchingStats = false
            let claudeTotal = stats.claudeUpBytes + stats.claudeDownBytes
            let allTotal = stats.totalUpBytes + stats.totalDownBytes
            self.lastTrafficText = "Claude \(self.formatBytes(claudeTotal)) · 全网 \(self.formatBytes(allTotal))"
            if !self.menuOpen && self.pollState.issue == nil { self.statusCardView.update(status:self.lastStatus,trafficText:self.lastTrafficText) }
        } onError: { [weak self] _ in self?.fetchingStats = false }

        if systemPollCounter % 3 == 0 && !fetchingSystem {
            fetchingSystem = true
            fetchJSON(path: "/api/system/overview", type: SystemOverviewLite.self) { [weak self] sys in
                guard let self = self else { return }
                self.fetchingSystem = false
                guard !self.menuOpen else { return }
                let pct = Int(sys.memory.usedPercent.rounded())
                let tag = sys.memory.pressureLevel == "critical" ? "紧张" : (sys.memory.pressureLevel == "warn" ? "偏高" : "正常")
                self.systemMenu.title = "系统优化 · 内存 \(pct)% (\(tag))"
                let load1 = sys.cpu.loadAvg.first.map { String(format: "%.2f", $0) } ?? "-"
                self.itemMemSummary.title = "已用 \(self.formatBytes(sys.memory.usedBytes)) / \(self.formatBytes(sys.memory.totalBytes)) · 负载 \(load1)"
            } onError: { [weak self] _ in self?.fetchingSystem = false }
        }
        systemPollCounter += 1
    }

    private func applyStatusUI(_ status: GateStatusPayload) {
        unlock.isHidden = status.coverage?.locked != true
        let policy = status.regionPolicy
        let code = policy?.actual ?? status.exitIp?.current?.countryCode ?? ""
        let country = code.isEmpty ? "探测中" : Locale(identifier: "zh_Hans").localizedString(forRegionCode: code) ?? code
        let pending = policy?.blocked == true || status.nodeChange != nil
        let coverageNote = status.coverage?.systemRouted == false ? " · 门禁未完整接管" :
            status.coverage?.observed == false ? " · 暂无放行记录" : ""
        updateStatusButton(health: status.shieldHealth, titleText: status.coverage?.locked == true ? " 已锁定" : " " + country,
                           detail: status.shieldMessage + coverageNote)
        reviewNode.isHidden = !pending
        reviewNode.title = policy?.blocked == true ? "查看地区详情…" : "重新检测节点出口"
        statusCardView.update(status: status, trafficText: lastTrafficText)
        itemAutoFix.isHidden = !(status.hasFixableIssues ?? false)
        itemToggleProxy.state = (status.systemProxy?.pointingToGate == true) ? .on : .off
        itemToggleProxy.title = (status.systemProxy?.pointingToGate == true)
            ? "恢复 Clash 代理"
            : "接管系统代理"
        if let aq = status.autoQuit {
            AutoQuitManager.shared.applyConfig(enabled: aq.enabled, excludeApps: aq.excludeApps)
            itemToggleAutoQuit.state = aq.enabled ? .on : .off
            itemGrantAccessibility.isHidden = !aq.enabled || AutoQuitManager.shared.isAccessibilityTrusted
        }
    }

    @objc private func reviewPendingNode() {
        guard !prompting else { return }
        if let policy = lastStatus?.regionPolicy, policy.blocked {
            prompting = true
            defer { prompting = false }
            let alert = NSAlert()
            alert.alertStyle = .warning
            let node = lastStatus?.nodeChange.map { "\($0.from) → \($0.to)\n" } ?? ""
            if policy.actual.isEmpty {
                if let err = lastStatus?.exitIp?.lastError, !err.isEmpty {
                    alert.messageText = "出口 IP 探测失败，Claude 访问已暂停"
                    alert.informativeText = node + "默认区域 " + policy.expected + " · 当前出口 待核验\n探测异常：" + err + "\n不影响 B 站等非 Claude 规则流量；可点击重新检测或稍后自动恢复。"
                } else {
                    alert.messageText = "正在核验新出口，Claude 访问已暂停"
                    alert.informativeText = node + "默认区域 " + policy.expected + " · 当前出口 待核验\n不影响 B 站等非 Claude 规则流量；请切回默认区域或在概览中调整。"
                }
            } else {
                alert.messageText = "默认区域不匹配，Claude 访问已暂停"
                alert.informativeText = node + "默认区域 " + policy.expected + " · 当前出口 " + policy.actual + "\n请切回默认区域或在概览中调整。"
            }
            alert.addButton(withTitle: "保持阻断")
            alert.addButton(withTitle: "重新检测")
            NSApp.activate(ignoringOtherApps: true)
            if alert.runModal() == .alertSecondButtonReturn { onProbeIp() }
            return
        }
        if lastStatus?.nodeChange != nil { onProbeIp() }
    }

    // MARK: - Actions

    @objc private func networkChanged() {
        postJSON(path: "/api/actions/network-changed", body: [:]) { [weak self] in self?.refreshAll() }
    }

    @objc private func toggleOneClick() {
        oneClick.state = oneClick.state == .on ? .off : .on
        UserDefaults.standard.set(oneClick.state == .on, forKey: "claudeOneClick")
    }

    @objc private func toggleCleanup() {
        autoClean.state = autoClean.state == .on ? .off : .on
        UserDefaults.standard.set(autoClean.state == .on, forKey: "autoCleanClaude")
    }

    @objc private func desktopExited(_ note: Notification) {
        guard autoClean.state == .on,
              let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
              app.executableURL?.path.hasSuffix("/Claude.app/Contents/MacOS/Claude") == true else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
            guard let self, self.autoClean.state == .on else { return }
            self.processClaude(all: false, quiet: true)
        }
    }

    @objc private func quitClaude() { processClaude(all: true) }
    @objc private func stopClaude() { processClaude(all: true, lock: true) }
    @objc private func unlockClaude() {
        guard !processingClaude else { return }
        Task { @MainActor in
            if !(await changeLock(false)) {
                showSimpleAlert(title: "解除锁定未确认", message: "请检查本地门禁服务。")
            }
            refreshAll()
        }
    }

    private func changeLock(_ value: Bool) async -> Bool {
        var request = URLRequest(url: apiBase.appendingPathComponent("api/actions/claude-lock"))
        request.timeoutInterval = 4
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONEncoder().encode(["locked": value])
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 200,
              let result = try? JSONDecoder().decode([String: Bool].self, from: data) else { return false }
        return result["locked"] == value
    }

    private func processClaude(all: Bool, lock: Bool = false, quiet: Bool = false) {
        guard !processingClaude else { return }
        if all && (lock || oneClick.state != .on) {
            let alert = NSAlert()
            alert.messageText = lock ? "锁定受管访问并退出 Claude？" : "退出 Claude 并清理残留？"
            alert.informativeText = "将中断已识别的 Claude Code 任务，请求桌面端退出并清理孤立辅助进程。不会关闭编辑器、浏览器或共享服务。" +
                (lock ? "锁定仅适用于经门禁的连接，无法保证阻止未接管流量。即使锁定失败仍会尝试退出。" : "")
            alert.addButton(withTitle: "取消")
            alert.addButton(withTitle: lock ? "锁定并退出" : "全部退出")
            guard alert.runModal() == .alertSecondButtonReturn else { return }
        }
        processingClaude = true
        Task { @MainActor in
            defer { processingClaude = false; refreshAll() }
            var prefix = ""
            if lock {
                prefix = await changeLock(true) ? "受管访问已锁定，需手动解除。\n" : "未确认锁定，请检查门禁服务。\n"
                refreshAll()
            }
            do {
                let summary = try await ClaudeProcess.run(all: all)
                if !quiet { showSimpleAlert(title: "Claude 进程复查", message: prefix + summary) }
            } catch {
                showSimpleAlert(title: "进程复查失败", message: prefix + "未能确认退出结果。")
            }
        }
    }

    @objc private func onOpenWindow() { showDashboard(tab: "overview") }
    @objc private func onOpenSystemPanel() { showDashboard(tab: "system") }

    @objc private func onToggleAutoQuit() {
        let nextEnabled = !(lastStatus?.autoQuit?.enabled ?? AutoQuitManager.shared.enabled)
        if nextEnabled && !AutoQuitManager.shared.isAccessibilityTrusted {
            AutoQuitManager.shared.promptAccessibilityPermission()
        }
        postJSON(path: "/api/system/auto-quit", body: ["enabled": nextEnabled], method: "PUT") { [weak self] in
            self?.refreshAll()
        }
    }

    @objc private func onGrantAccessibility() {
        AutoQuitManager.shared.promptAccessibilityPermission()
    }

    private func showDashboard(tab: String) {
        if dashboardWindow == nil {
            let config = WKWebViewConfiguration()
            config.userContentController.add(self, name: "copyText")
            config.userContentController.add(self, name: "systemAction")
            config.userContentController.add(self, name: "nativeTab")
            if #available(macOS 14, *) {
                config.userContentController.addUserScript(WKUserScript(source: "window.hasCodexPanel = true", injectionTime: .atDocumentStart, forMainFrameOnly: true))
            }

            let wv = WKWebView(frame: NSRect(x: 0, y: 0, width: 1240, height: 820), configuration: config)
            wv.autoresizingMask = [.width, .height]

            let win = NSWindow(
                contentRect: NSRect(x: 0, y: 0, width: 1240, height: 820),
                styleMask: [.titled, .closable, .miniaturizable, .resizable],
                backing: .buffered,
                defer: false
            )
            win.title = "DevDock · 开发者工作台"
            win.backgroundColor = NSColor.windowBackgroundColor
            win.center()
            win.delegate = self
            let host = NSView(frame: wv.frame)
            win.contentView = host
            win.contentMinSize = NSSize(width: 760, height: 500)
            host.addSubview(wv)

            self.webView = wv
            self.dashboardWindow = win
        }

        if webView?.url == nil {
            let targetUrl: URL
            if tab == "overview" {
                targetUrl = apiBase
            } else {
                targetUrl = URL(string: "/#\(tab)", relativeTo: apiBase) ?? apiBase
            }
            webView?.load(URLRequest(url: targetUrl))
        } else {
            webView?.evaluateJavaScript("switchTab('\(tab)')")
        }
        dashboardWindow?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        publishAccessibilityState()
    }

    private func publishAccessibilityState() {
        let manager = AutoQuitManager.shared
        let trusted = manager.isAccessibilityTrusted
        itemGrantAccessibility.isHidden = !manager.enabled || trusted
        webView?.callAsyncJavaScript(
            "window.onNativeAccessibilityState?.(trusted, appPath)",
            arguments: ["trusted": trusted, "appPath": Bundle.main.bundlePath],
            in: nil, in: .page, completionHandler: nil
        )
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        sender.orderOut(nil)
        return false
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame, origin.protocol == "http",
              origin.host == apiBase.host, origin.port == apiBase.port else { return }
        if message.name == "nativeTab",
           let body = message.body as? [String: Any], let top = body["top"] as? NSNumber {
            let offset = CGFloat(max(44, min(240, top.doubleValue)))
            let dark = body["dark"] as? Bool == true
            let tab = body["tab"] as? String
            if tab != "library" { embeddedLibrary?.isHidden = true }
            if tab != "codex" { embeddedCodex?.isHidden = true }
            if tab == "library" {
                displayLibrary(top: offset, dark: dark)
            } else if tab == "codex", #available(macOS 14, *) {
                displayCodex(top: offset, dark: dark, settings: body["settings"] as? Bool == true)
            }
        }
        if message.name == "copyText", let text = message.body as? String {
            copyToClipboard(text)
        }
        if message.name == "systemAction",
           let action = message.body as? String {
            if action == "restartInterface", dashboardWindow?.isKeyWindow == true {
                restartInterface()
            } else if action == "requestAccessibility" {
                AutoQuitManager.shared.promptAccessibilityPermission()
            } else if action == "checkAccessibility" {
                publishAccessibilityState()
            }
        }
    }

    @objc private func onAutoFix() {
        guard let url = URL(string: "/api/actions/auto-fix", relativeTo: apiBase) else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 15.0
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: [:])

        URLSession.shared.dataTask(with: req) { [weak self] data, _, err in
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.refreshAll()
                if let err = err {
                    self.showSimpleAlert(title: "一键修复失败", message: err.localizedDescription)
                    return
                }
                guard let data = data, let decoded = try? JSONDecoder().decode(AutoFixResponse.self, from: data) else {
                    self.showSimpleAlert(title: "一键修复完成", message: "请刷新控制台查看最新状态。")
                    return
                }
                let lines = decoded.report.steps.map { step -> String in
                    let icon = step.status == "fixed" ? "✅" : (step.status == "failed" ? "❌" : "⏭️")
                    return "\(icon) \(step.title)\n   \(step.detail)"
                }
                self.showSimpleAlert(
                    title: "一键修复完成 (修复 \(decoded.report.fixedCount) 项 · 失败 \(decoded.report.failedCount) 项)",
                    message: lines.joined(separator: "\n\n")
                )
            }
        }.resume()
    }

    @objc private func onProbeIp() {
        postJSON(path: "/api/actions/probe-ip", body: [:]) { [weak self] in
            self?.refreshAll()
        }
    }

    @objc private func onToggleSystemProxy() {
        let currentlyEnabled = lastStatus?.systemProxy?.pointingToGate ?? false
        postJSON(path: "/api/actions/proxy", body: ["enable": !currentlyEnabled]) { [weak self] in
            self?.refreshAll()
        }
    }

    @objc private func restartInterface() {
        guard applicationShouldTerminate(NSApp) == .terminateNow else { return }
        let helper = Process()
        helper.executableURL = URL(fileURLWithPath:"/bin/sh")
        helper.arguments = ["-c", """
        while /bin/kill -0 "$1" 2>/dev/null; do /bin/sleep 0.2; done
        exec /usr/bin/open -n "$2" --args --library
        ""","restart-ui",String(getpid()),Bundle.main.bundlePath]
        helper.standardInput = FileHandle.nullDevice
        do {
            try helper.run()
            libraryModel?.draft = libraryModel?.original ?? ""
            NSApp.terminate(nil)
        } catch { showSimpleAlert(title:"重启界面失败",message:"代理继续运行。") }
    }

    @objc private func onQuit() {
        NSApp.terminate(nil)
    }

    // MARK: - Helpers

    private func copyToClipboard(_ text: String) {
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(text, forType: .string)
    }

    private func showSimpleAlert(title: String, message: String) {
        DispatchQueue.main.async {
            let alert = NSAlert()
            alert.messageText = title
            alert.informativeText = message
            alert.alertStyle = .informational
            alert.addButton(withTitle: "好的")
            NSApp.activate(ignoringOtherApps: true)
            alert.runModal()
        }
    }

    private func formatBytes(_ bytes: Double) -> String {
        if bytes < 1024 { return "\(Int(bytes)) B" }
        if bytes < 1024 * 1024 { return String(format: "%.1f KB", bytes / 1024) }
        if bytes < 1024 * 1024 * 1024 { return String(format: "%.2f MB", bytes / 1024 / 1024) }
        return String(format: "%.2f GB", bytes / 1024 / 1024 / 1024)
    }

    private func fetchJSON<T: Decodable>(
        path: String,
        type: T.Type,
        onSuccess: @escaping (T) -> Void,
        onError: @escaping (Error) -> Void
    ) {
        guard let url = URL(string: path, relativeTo: apiBase) else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = path == "/api/status" ? 8.0 : 3.0
        URLSession.shared.dataTask(with: req) { data, resp, err in
            if let err = err {
                DispatchQueue.main.async { onError(err) }
                return
            }
            guard let data = data, let http = resp as? HTTPURLResponse, http.statusCode < 400 else {
                DispatchQueue.main.async {
                    onError(NSError(domain: "DevDock", code: -1, userInfo: [NSLocalizedDescriptionKey: "HTTP error"]))
                }
                return
            }
            do {
                let decoded = try JSONDecoder().decode(T.self, from: data)
                DispatchQueue.main.async { onSuccess(decoded) }
            } catch {
                DispatchQueue.main.async { onError(error) }
            }
        }.resume()
    }

    private func postJSON(path: String, body: [String: Any], method: String = "POST", completion: @escaping () -> Void) {
        guard let url = URL(string: path, relativeTo: apiBase) else { return }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.timeoutInterval = 5.0
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        URLSession.shared.dataTask(with: req) { _, _, _ in
            DispatchQueue.main.async { completion() }
        }.resume()
    }
}

// MARK: - Entry Point

@main enum GateMain {
    @MainActor static func main() {
        let app = NSApplication.shared
        let delegate = AppDelegate()
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }
}
