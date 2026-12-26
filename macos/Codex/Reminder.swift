import AppKit
import SwiftUI

private final class ReminderHost<Content: View>: NSHostingView<Content> {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

@MainActor final class GateReminder {
    private var panel: NSPanel?
    private var timer: Task<Void, Never>?
    private var sound: NSSound?
    private var priority = false
    private var messages = [String]()

    func close() {
        timer?.cancel()
        timer = nil
        panel?.orderOut(nil)
        panel?.contentView = nil
        sound?.stop()
        messages.removeAll()
        priority = false
    }

    func show(_ message: String, limit: Bool = false, network: Bool = false,
              button: String? = nil, action: (() -> Void)? = nil) {
        guard let screen = NSScreen.main?.visibleFrame, !priority || limit else { return }
        timer?.cancel()
        priority = limit
        let play = messages.isEmpty || limit
        messages = limit || network ? [message] : Array((messages + [message]).suffix(3))
        let window = panel ?? NSPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
                                      backing: .buffered, defer: false)
        window.isOpaque = false
        window.backgroundColor = .clear
        window.hidesOnDeactivate = false
        window.level = .floating
        window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        let view = ReminderHost(rootView: VStack(alignment: .leading, spacing: 8) {
            HStack {
                Label(network ? "Claude · 访问已暂停" : limit ? "Codex · 5 小时额度已用完" : "DevDock · Codex",
                      systemImage: network ? "shield.fill" : limit ? "hourglass" : "bell.fill")
                    .font(.headline).foregroundStyle(network || limit ? Color.orange : Color.accentColor)
                Spacer()
                Button { [weak self] in self?.close() } label: {
                    Image(systemName: "xmark.circle.fill").font(.system(size: 16))
                        .foregroundStyle(.secondary).frame(width: 26, height: 26).contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityLabel("关闭提醒")
            }
            Text(messages.joined(separator: "\n")).font(.body).lineLimit(4).fixedSize(horizontal: false, vertical: true)
            if let button, let action {
                Button(button) { [weak self] in self?.close(); action() }
                    .buttonStyle(.borderedProminent)
            }
        }.padding(.horizontal, 16).padding(.vertical, 12).frame(width: 352, alignment: .leading)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16))
            .overlay(RoundedRectangle(cornerRadius: 16).stroke(.secondary.opacity(0.2))).padding(2))
        window.contentView = view
        let size = view.fittingSize
        // Keep simultaneous network and quota alerts independently clickable.
        let top = screen.maxY - (network ? 218 : 12)
        window.setFrame(NSRect(x: screen.maxX - size.width - 14, y: top - size.height,
                               width: size.width, height: size.height), display: true)
        panel = window
        window.orderFrontRegardless()
        if play && !UserDefaults.standard.bool(forKey: "GateMuteReminders") {
            sound = NSSound(named: "Glass")
            sound?.volume = 0.18
            sound?.play()
        }
        timer = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(limit ? 8 : 5)) } catch { return }
            self?.close()
        }
    }
}
