import AppKit
import Darwin

struct ClaudeProcess: Hashable {
    enum Kind { case desktop, helper, cli }
    let pid: pid_t
    let parent: pid_t
    let started: UInt64
    let executable: String
    let kind: Kind

    static func classify(_ path: String, script: String? = nil,
                         home: String = NSHomeDirectory()) -> Kind? {
        let name = (path as NSString).lastPathComponent
        let bundle = "/Claude.app/Contents/"
        if path.contains(bundle) {
            if path.hasSuffix(bundle + "MacOS/Claude") { return .desktop }
            if path.contains(bundle + "Frameworks/"), name == "Claude Helper" || name.hasPrefix("Claude Helper ("),
               path.hasSuffix("/\(name).app/Contents/MacOS/\(name)") { return .helper }
        }
        if name == "node", let script, script.hasPrefix("/"),
           script.hasSuffix("/node_modules/@anthropic-ai/claude-code/cli.js") { return .cli }
        let versions = home + "/.local/share/claude/versions/"
        if path == versions + name, name.first?.isNumber == true { return .cli }
        if name == "claude" && (path == home + "/.local/bin/claude" ||
            path == "/opt/homebrew/bin/claude" || path == "/usr/local/bin/claude" ||
            path.contains("/node_modules/@anthropic-ai/claude-code/") ||
            path.contains("/Caskroom/claude-code/") ||
            (path.contains("/extensions/anthropic.claude-code-") && path.hasSuffix("/resources/native-binary/claude"))) {
            return .cli
        }
        return nil
    }

    // Read only argv[1] for node. Never match arbitrary command text or retain the environment.
    private static func nodeScript(_ pid: pid_t) -> String? {
        var mib = [CTL_KERN, KERN_PROCARGS2, pid]
        var size = Int(ARG_MAX)
        var bytes = [UInt8](repeating: 0, count: size)
        guard sysctl(&mib, 3, &bytes, &size, nil, 0) == 0, size > 4,
              bytes.withUnsafeBytes({ $0.loadUnaligned(as: Int32.self) }) >= 2 else { return nil }
        guard let end = bytes[4..<size].firstIndex(of: 0),
              let arg0 = bytes[end..<size].firstIndex(where: { $0 != 0 }),
              let firstEnd = bytes[arg0..<size].firstIndex(of: 0),
              let secondEnd = bytes[(firstEnd + 1)..<size].firstIndex(of: 0) else { return nil }
        return String(bytes: bytes[(firstEnd + 1)..<secondEnd], encoding: .utf8)
    }

    static func read(_ pid: pid_t) -> Self? {
        guard pid > 1, pid != getpid(), pid != getppid() else { return nil }
        var info = proc_bsdinfo()
        let length = Int32(MemoryLayout<proc_bsdinfo>.size)
        guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, length) == length,
              info.pbi_uid == getuid(), info.pbi_ruid == getuid() else { return nil }
        var buffer = [CChar](repeating: 0, count: 4096)
        guard proc_pidpath(pid, &buffer, 4096) > 0 else { return nil }
        let path = String(cString: buffer)
        guard let kind = classify(path, script: path.hasSuffix("/node") ? nodeScript(pid) : nil) else { return nil }
        return Self(pid: pid, parent: pid_t(info.pbi_ppid),
                    started: info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec,
                    executable: path, kind: kind)
    }

    static func scan() throws -> [Self] {
        for _ in 0..<3 {
            let capacity = Int(proc_listallpids(nil, 0)) + 256
            var pids = [pid_t](repeating: 0, count: capacity)
            let count = Int(proc_listallpids(&pids, Int32(capacity * MemoryLayout<pid_t>.stride)))
            if count > 0 && count < capacity { return pids.prefix(count).compactMap(read) }
        }
        throw CocoaError(.fileReadUnknown)
    }

    static func targets(_ list: [Self], all: Bool) -> [Self] {
        let hasDesktop = list.contains { $0.kind == .desktop }
        return list.filter {
            if $0.kind == .helper { return !hasDesktop && $0.parent == 1 }
            return all
        }
    }

    // Check ownership, parent and microsecond launch identity again immediately before signaling.
    func requestExit() -> Bool {
        guard Self.read(pid) == self else { return false }
        if kind == .desktop {
            guard let app = NSRunningApplication(processIdentifier: pid),
                  app.executableURL?.path == executable else { return false }
            return app.terminate()
        }
        return Darwin.kill(pid, SIGTERM) == 0
    }

    static func run(all: Bool) async throws -> String {
        let initial = try scan()
        let roots = targets(initial, all: all).filter { $0.kind != .helper }
        for item in roots { _ = item.requestExit() }
        if !roots.isEmpty { try await Task.sleep(nanoseconds: 2_500_000_000) }
        let candidates = targets(try scan(), all: false)
        if !candidates.isEmpty {
            try await Task.sleep(nanoseconds: 1_000_000_000)
            let confirmed = Set(targets(try scan(), all: false))
            for item in candidates where confirmed.contains(item) &&
                initial.contains(where: { $0.pid == item.pid && $0.started == item.started }) {
                _ = item.requestExit()
            }
            try await Task.sleep(nanoseconds: 1_000_000_000)
        }
        let final = try scan()
        let closed = initial.filter { old in !final.contains { $0.pid == old.pid && $0.started == old.started } }
        let remaining = targets(final, all: all).count
        return "初始识别 \(initial.count) 个，复查已退出 \(closed.count) 个。\n当前识别 \(final.count) 个，其中仍符合退出条件 \(remaining) 个。\n仅处理已识别的桌面端、专属辅助进程和 Claude Code。保留共享服务与身份不明的进程。"
    }
}
