import Foundation

@main
struct ClaudeProcessChecks {
    static func main() throws {
        if CommandLine.arguments.contains("--fixture") {
            print("ready")
            fflush(stdout)
            sleep(10)
            return
        }
        let desktop = "/Applications/Claude.app/Contents/MacOS/Claude"
        let helper = "/Applications/Claude.app/Contents/Frameworks/Claude Helper (GPU).app/Contents/MacOS/Claude Helper (GPU)"
        let cli = "/Users/example/.local/share/claude/versions/2.0.12"
        precondition(ClaudeProcess.classify(desktop) == .desktop)
        precondition(ClaudeProcess.classify(helper) == .helper)
        precondition(ClaudeProcess.classify(cli, home: "/Users/example") == .cli)
        precondition(ClaudeProcess.classify("/bin/node", script: "/tmp/node_modules/@anthropic-ai/claude-code/cli.js") == .cli)
        for path in ["/Applications/ClaudeGate.app/Contents/MacOS/ClaudeGate", "/bin/node", "/tmp/claude", "/usr/bin/python", "/usr/local/bin/codex", "/tmp/mihomo"] {
            precondition(ClaudeProcess.classify(path) == nil)
        }
        let gui = ClaudeProcess(pid: 50, parent: 1, started: 1, executable: desktop, kind: .desktop)
        let orphan = ClaudeProcess(pid: 51, parent: 1, started: 2, executable: helper, kind: .helper)
        let owned = ClaudeProcess(pid: 52, parent: 50, started: 3, executable: helper, kind: .helper)
        let task = ClaudeProcess(pid: 53, parent: 1, started: 4, executable: cli, kind: .cli)
        precondition(ClaudeProcess.targets([gui, orphan, owned, task], all: false).isEmpty)
        precondition(ClaudeProcess.targets([orphan, owned, task], all: false) == [orphan])
        precondition(ClaudeProcess.targets([gui, owned, task], all: true) == [gui, task])

        // Exercise libproc and SIGTERM only against our own short-lived fixture.
        let fm = FileManager.default
        let temp = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? fm.removeItem(at: temp) }
        let executable = temp.appendingPathComponent("node_modules/@anthropic-ai/claude-code/claude")
        try fm.createDirectory(at: executable.deletingLastPathComponent(), withIntermediateDirectories: true)
        try fm.copyItem(at: URL(fileURLWithPath: CommandLine.arguments[0]), to: executable)
        let child = Process()
        child.executableURL = executable
        child.arguments = ["--fixture"]
        let output = Pipe()
        child.standardOutput = output
        try child.run()
        defer { if child.isRunning { child.terminate() } }
        precondition(output.fileHandleForReading.availableData == Data("ready\n".utf8))
        let pid = child.processIdentifier
        guard let item = ClaudeProcess.read(pid) else { fatalError("fixture missing") }
        let scan = try ClaudeProcess.scan()
        precondition(scan.contains(item))
        let stale = ClaudeProcess(pid: pid, parent: item.parent, started: item.started - 1, executable: item.executable, kind: item.kind)
        precondition(!stale.requestExit() && child.isRunning)
        precondition(item.requestExit())
        child.waitUntilExit()
        precondition(child.terminationReason == .uncaughtSignal && child.terminationStatus == SIGTERM)
        precondition(ClaudeProcess.read(pid) == nil)
        print("Claude process identity, cleanup scope and isolated exit passed")
    }
}
