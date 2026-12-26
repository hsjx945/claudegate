import SwiftUI
import AppKit
import Combine

@objc(GateCodexPanel)
@MainActor final class GateCodexPanel: NSObject {
    let model = AppModel.live()
    private var titleUpdates: AnyCancellable?
    private let notifications = SwitcherAppDelegate()
    private lazy var content = NSHostingView(rootView: GateAccounts(model: model))

    private lazy var preferences = NSHostingView(rootView: SettingsView(model: model))

    @objc func settingsView() -> NSView {
        preferences.sizingOptions = []
        return preferences
    }

    override init() {
        super.init()
        notifications.applicationWillFinishLaunching(Notification(name: NSApplication.willFinishLaunchingNotification))
        notifications.bindSwitchHandler { [weak self] id in
            await self?.model.handleNotificationSwitchRequest(profileID: id)
        }
        // Read after @Published commits. Network polling can pause during menu tracking.
        titleUpdates = model.objectWillChange
            .receive(on: DispatchQueue.main)
            .compactMap { [weak self] _ in self?.model.menuQuotaTitle }
            .removeDuplicates()
            .sink { _ in
                NotificationCenter.default.post(name: Notification.Name("GateCodexTitleChanged"), object: nil)
            }
        Task { await model.startBackgroundUsageRefresh() }
    }

    @objc func embeddedView() -> NSView {
        content.sizingOptions = []
        return content
    }
}

private struct GateAccounts: View {
    @ObservedObject var model: AppModel

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                MenuBarPopover(model: model)
            }.padding(.horizontal, 24).padding(.top, 30).padding(.bottom, 32)
             .frame(maxWidth: 1220).frame(maxWidth: .infinity)
        }.frame(minWidth: 464, minHeight: 360).background(GateColors.canvas).tint(GateColors.blue)
    }
}

// Same palette as public/styles.css, resolved for the current macOS appearance.
enum GateColors {
    static func adaptive(_ light: Int, _ dark: Int? = nil) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            let n = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? (dark ?? light) : light
            return NSColor(srgbRed: CGFloat(n >> 16)/255, green: CGFloat(n >> 8 & 255)/255,
                           blue: CGFloat(n & 255)/255, alpha: 1)
        })
    }
    static let text = adaptive(0x18262e, 0xe6edf3)
    static let muted = adaptive(0x64748b, 0x8b9bb4)
    static let border = adaptive(0xe1e6eb, 0x2b3540)
    static let surfaceAlt = adaptive(0xf2f5f7, 0x212a34)
    static let canvas = adaptive(0xf5f7f9, 0x101419)
    static let surface = adaptive(0xffffff, 0x191f27)
    static let blue = adaptive(0x176b64, 0x64d6c6)
    static let green = adaptive(0x047857, 0x34d399)
    static let amber = adaptive(0xb45309, 0xfbbf24)
    static let red = adaptive(0xdc2626, 0xf87171)
    static func quota(_ n: Int) -> Color { n <= 10 ? red : n <= 25 ? amber : green }
}

extension View {
    func gateCard() -> some View {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        return background(GateColors.surface).clipShape(shape)
            .overlay(shape.stroke(GateColors.border, lineWidth: 1))
            .shadow(color: Color.black.opacity(0.05), radius: 2, y: 1)
    }
}

// Mirrors .btn, .btn-outline, .btn-primary and .btn-sm in public/styles.css.
struct GateButtonStyle: ButtonStyle {
    var primary = false
    var small = false
    @Environment(\.isEnabled) private var enabled
    @State private var hovering = false

    func makeBody(configuration: Configuration) -> some View {
        let highlighted = enabled && (hovering || configuration.isPressed)
        let shape = RoundedRectangle(cornerRadius: small ? 8 : 10)
        let fill = configuration.role == .destructive ? GateColors.red :
            highlighted ? GateColors.adaptive(0x10574f, 0x88e2d4) : GateColors.blue
        let ink = highlighted ? GateColors.blue : GateColors.text
        let border = highlighted ? GateColors.blue : GateColors.adaptive(0xd1d5db, 0x334155)
        return configuration.label
            .font(.system(size: small ? 12 : 13, weight: .semibold))
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
            .padding(.horizontal, small ? 11 : 16)
            .frame(height: small ? 27 : 34)
            .foregroundStyle(primary ? GateColors.adaptive(0xffffff, 0x102523) : ink)
            .background(primary ? fill : GateColors.surface, in: shape)
            .overlay(shape.strokeBorder(primary ? .clear : border))
            .contentShape(shape)
            .opacity(enabled ? (configuration.isPressed ? 0.8 : 1) : 0.55)
            .onHover { hovering = $0 }
    }
}
