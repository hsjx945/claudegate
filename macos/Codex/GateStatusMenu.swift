import AppKit
import SwiftUI

struct GateQuotaSummary {
    struct Window {
        let label: String
        let percent: Int
        let deadline: Date?
        var pendingReset = false
    }
    let windows: [Window]
    let notice: String?

    init(_ state: UsageViewState?, cached: Bool = false, fetchedAt: Date? = nil) {
        guard let usage = state?.displayedUsage else {
            windows = []
            switch state {
            case .unavailable("401"): notice = "需要重新登录"
            case .unavailable: notice = "额度暂不可用"
            default: notice = "正在读取额度…"
            }
            return
        }
        var rows = [Window]()
        if usage.monthlyOnly != true, let five = usage.fiveHourRemainingPercent {
            rows.append(Window(label: "5h", percent: five, deadline: usage.fiveHourResetsAt,
                               pendingReset: usage.pendingFiveHourReset(at: fetchedAt)))
        }
        rows.append(Window(label: usage.monthlyOnly == true ? "30天" : "周",
                           percent: usage.remainingPercent, deadline: usage.resetsAt,
                           pendingReset: usage.pendingWeeklyReset(at: fetchedAt)))
        windows = rows
        notice = cached || state?.refreshError != nil ? "缓存" : usage.workspaceDepleted == true ? "工作区额度已用完" : nil
    }

    var hasLimit: Bool { notice != nil || windows.contains { $0.percent <= 0 } }

    // When two windows are exhausted, both must reset before the account can be used.
    func recoveryDate(at now: Date) -> Date? {
        let exhausted = windows.filter { $0.percent <= 0 }
        guard !exhausted.isEmpty, notice != "缓存" else { return nil }
        let dates = exhausted.compactMap(\.deadline)
        guard dates.count == exhausted.count, let reset = dates.max(), reset > now else { return nil }
        return reset
    }

    func recovery(at now: Date) -> String? {
        guard windows.contains(where: { $0.percent <= 0 }), notice != "缓存" else { return nil }
        guard let reset = recoveryDate(at: now) else { return "额度用完 · 待刷新" }
        let time = reset.formatted(date: .omitted, time: .shortened)
        let day = Calendar.current.isDate(reset, inSameDayAs: now) ? "" : reset.formatted(.dateTime.month().day()) + " "
        return "预计 " + day + time + " 恢复"
    }

    var switchDetail: String {
        [detail, recovery(at: Date())].compactMap { $0 }.joined(separator: " · ")
    }

    var primary: String {
        windows.isEmpty ? "—" : compact + (notice == nil ? "" : " !")
    }

    var compact: String {
        windows.map { "\($0.label) \($0.percent)%" }.joined(separator: " · ")
    }
    var detail: String {
        [compact, notice].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

@MainActor
struct GateMenuRow {
    let plan: String
    let name: String
    let quota: GateQuotaSummary
    let now: Date

    func title(selected: Bool, heading: Bool = false) -> NSAttributedString {
        let row = NSMutableAttributedString(string: "")
        func cell(_ value: String, at x: CGFloat, width: CGFloat, color: NSColor,
                  weight: NSFont.Weight = .medium) {
            let font = heading ? NSFont.systemFont(ofSize:12,weight:.medium) :
                value.hasSuffix("%") ? NSFont.monospacedDigitSystemFont(ofSize:14,weight:.bold) :
                NSFont.systemFont(ofSize: x == 0 ? 13 : 14, weight:weight)
            let attributes: [NSAttributedString.Key: Any] = [
                .font: font, .foregroundColor: selected ? NSColor.selectedMenuItemTextColor : color
            ]
            var text = value
            if text.size(withAttributes: attributes).width > width {
                var prefix = ""
                for character in value {
                    let next = prefix + String(character)
                    if (next + "…").size(withAttributes: attributes).width > width { break }
                    prefix = next
                }
                text = prefix + "…"
            }
            if x > 0 {
                // Pin each column to an absolute offset even with proportional fonts.
                let gap = x - row.size().width - " ".size(withAttributes: [.font: font]).width
                row.append(NSAttributedString(string: " ", attributes: [.font: font, .kern: gap]))
            }
            row.append(NSAttributedString(string: text, attributes: attributes))
        }
        if heading {
            for (label,x) in [("套餐",0),("账号",64),("短期余额",226),("周期余额",308),("状态",396)] {
                cell(label,at:CGFloat(x),width:70,color:.secondaryLabelColor)
            }
            return row
        }
        cell(plan, at: 0, width: 58, color: .systemTeal, weight: .bold)
        let account = name.components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ")
        cell(account, at:64, width:150, color:.labelColor, weight:.semibold)
        for (index,short) in [true,false].enumerated() {
            let x: CGFloat = index == 0 ? 226 : 308
            guard let window = quota.windows.first(where:{ ($0.label == "5h") == short }) else {
                cell("—",at:x,width:30,color:.tertiaryLabelColor)
                continue
            }
            let color: NSColor = window.percent <= 0 ? .systemRed :
                window.percent <= 25 ? .systemOrange : .systemTeal
            cell(window.label, at:x, width:37, color:.secondaryLabelColor)
            cell("\(window.percent)%", at:x + (short ? 23 : window.label == "周" ? 19 : 37),
                 width:45, color:color, weight:.bold)
        }
        var status = quota.notice ?? ""
        if let date = quota.recoveryDate(at: now) {
            let formatter = DateFormatter()
            formatter.locale = Locale(identifier: "en_US_POSIX")
            let today = Calendar.current.isDate(date, inSameDayAs: now)
            formatter.dateFormat = today ? "HH:mm" : "M/d HH:mm"
            status = formatter.string(from: date)
            if today { status += quota.notice == nil ? " 恢复" : " 受限" }
        } else if quota.recovery(at: now) != nil {
            status = quota.notice == nil ? "待刷新" : "工作区受限"
        } else if status == "工作区额度已用完" { status = "工作区受限" }
        if !status.isEmpty {
            cell(status, at: 396, width: 106, color: quota.notice == nil ? .secondaryLabelColor : .systemOrange)
        } else {
            cell("可用",at:396,width:44,color:.secondaryLabelColor)
        }
        return row
    }
}

extension AppModel {
    var menuIdentityNotice: String? {
        if switchingAccount != nil { return "正在切换账号…" }
        if accounts.isEmpty { return "在「Codex 账号」添加账号" }
        switch activeIdentityState {
        case .checking: return "正在核对 Codex 登录…"
        case .unavailable: return "暂时无法读取 Codex 登录，正在自动重试"
        case .mismatch: return "当前登录未关联，前往「Codex 账号」核对"
        case .confirmed: return activeAccountID == nil ? "未找到当前账号" : nil
        }
    }

    var menuQuotaTitle: String {
        guard !accounts.isEmpty else { return "" }
        if switchingAccount != nil { return "切换中" }
        if checkingTasks { return "检查任务" }
        switch activeIdentityState {
        case .checking: return "Codex 核对中"
        case .unavailable: return "Codex 重试中"
        case .mismatch: return "Codex 未关联"
        case .confirmed: break
        }
        guard let id = activeAccountID else { return "Codex 未关联" }
        let quota = GateQuotaSummary(usageStates[id], cached: cachedQuotaIDs.contains(id))
        return quota.windows.isEmpty ? "Codex " + (quota.notice ?? "读取中") : quota.primary
    }
}

extension GateCodexPanel: NSMenuDelegate {
    @objc func statusQuota() -> NSString { model.menuQuotaTitle as NSString }

    private func summary(_ id: UUID) -> GateQuotaSummary {
        GateQuotaSummary(model.usageStates[id], cached: model.cachedQuotaIDs.contains(id))
    }

    @objc func installMenu(_ anchor: NSMenuItem) {
        guard let parent = anchor.menu else { return }
        let card = NSMenuItem()
        let view = NSHostingView(rootView: GateQuotaCard(model: model))
        view.sizingOptions = []
        view.frame = NSRect(x: 0, y: 0, width: 292, height: 114)
        card.view = view
        let picker = NSMenuItem(title: "切换账号", action: nil, keyEquivalent: "")
        picker.image = NSImage(systemSymbolName: "arrow.left.arrow.right", accessibilityDescription: nil)
        let submenu = NSMenu()
        submenu.autoenablesItems = false
        submenu.delegate = self
        picker.submenu = submenu
        for item in [card, picker] { parent.insertItem(item, at: parent.index(of: anchor)) }
        anchor.isHidden = false
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let available = !model.isAddingAccount && !model.isMutating && !model.checkingTasks
        for account in model.displayedAccounts {
            let current = account.id == model.activeAccountID
            let expired = model.usageStates[account.id] == .unavailable("401")
            if current && model.activeIdentityConfirmed && !expired { continue }
            let label = [account.subscriptionBadge, account.preferredLabel].compactMap { $0 }.joined(separator: " · ")
            let item = menu.addItem(withTitle: label, action: #selector(selectAccount(_:)), keyEquivalent: "")
            let quota = summary(account.id)
            let row = GateMenuRow(plan: account.subscriptionBadge ?? "—", name: account.preferredLabel,
                                  quota: quota, now: Date())
            item.toolTip = label + "\n" + quota.switchDetail
            item.attributedTitle = row.title(selected: false)
            item.state = current && model.activeIdentityConfirmed ? .on : .off
            item.isEnabled = available && (!current || expired)
            item.representedObject = (account.id, row)
            item.target = self
        }
        if let first = menu.items.first?.representedObject as? (UUID, GateMenuRow) {
            let heading = menu.insertItem(withTitle:"账号与剩余额度",action:nil,keyEquivalent:"",at:0)
            heading.attributedTitle = first.1.title(selected:false,heading:true)
            heading.isEnabled = false
            menu.insertItem(.separator(),at:1)
        } else {
            let empty = menu.addItem(withTitle:"暂无其他可切换账号",action:nil,keyEquivalent:"")
            empty.isEnabled = false
        }
        menu.addItem(.separator())
        let refresh = menu.addItem(withTitle: "刷新全部额度", action: #selector(refreshQuota), keyEquivalent: "")
        refresh.target = self
        refresh.isEnabled = available && !model.accounts.isEmpty
        refresh.image = NSImage(systemSymbolName: "arrow.clockwise", accessibilityDescription: nil)
    }

    func menu(_ menu: NSMenu, willHighlight item: NSMenuItem?) {
        for entry in menu.items {
            guard let (_, row) = entry.representedObject as? (UUID, GateMenuRow) else { continue }
            entry.attributedTitle = row.title(selected: entry === item)
        }
    }

    @objc private func refreshQuota() { model.refreshWeeklyUsage() }

    @objc private func selectAccount(_ item: NSMenuItem) {
        guard let (id, _) = item.representedObject as? (UUID, GateMenuRow),
              let account = model.accounts.first(where: { $0.id == id }) else { return }
        if model.usageStates[id] == .unavailable("401") {
            model.addAccount(replacing: account)
            return
        }
        guard id != model.activeAccountID else { return }
        Task {
            await model.handleNotificationSwitchRequest(profileID: id)
            if let error = model.visibleError {
                let failure = NSAlert()
                failure.messageText = model.text(error.titleKey)
                failure.informativeText = error.message
                _ = failure.runSwitchModal()
            }
        }
    }
}

private struct GateQuotaCard: View {
    @ObservedObject var model: AppModel
    var body: some View {
        Group {
            if let account = model.accounts.first(where: { $0.id == model.activeAccountID }),
               model.activeIdentityConfirmed, model.switchingAccount == nil {
                let quota = GateQuotaSummary(model.usageStates[account.id], cached: model.cachedQuotaIDs.contains(account.id),
                                             fetchedAt: model.quotaFetchedAt[account.id])
                VStack(alignment: .leading, spacing: 12) {
                    HStack(spacing: 7) {
                        Text(account.subscriptionBadge ?? "Codex")
                            .font(.system(size: 12, weight: .bold))
                            .foregroundStyle(Color.accentColor)
                            .padding(.horizontal, 8).padding(.vertical, 3)
                            .background(Color.accentColor.opacity(0.12), in: Capsule())
                        Text(account.preferredLabel).font(.system(size: 12, weight: .medium))
                            .lineLimit(1).truncationMode(.middle).frame(maxWidth: .infinity, alignment: .leading)
                        if let notice = quota.notice {
                            Text(notice).font(.system(size: 11, weight: .medium)).foregroundStyle(GateColors.amber).fixedSize()
                        }
                    }
                    if !quota.windows.isEmpty {
                        TimelineView(.periodic(from: .now, by: 30)) { context in
                            HStack(spacing: 18) {
                                ForEach(quota.windows, id: \.label) { row in
                                    meter(row, context.date)
                                }
                            }
                        }
                    }
                }
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    Text(model.menuIdentityNotice ?? "未找到当前账号").font(.callout)
                    if model.activeIdentityState == .unavailable && model.switchingAccount == nil {
                        Button("立即重试", action: model.retryActiveIdentityConfirmation)
                            .disabled(model.isAddingAccount || model.isMutating)
                    }
                }
            }
        }.padding(.horizontal, 16).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }

    private func meter(_ row: GateQuotaSummary.Window, _ now: Date) -> some View {
        let color = row.percent <= 20 ? GateColors.quota(row.percent) :
            (row.label == "周" ? Color.indigo : Color.teal)
        return VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline, spacing: 3) {
                Text(row.label == "5h" ? "5 小时" : row.label == "周" ? "周额度" : "30 天")
                    .font(.system(size: 11, weight: .medium)).foregroundStyle(.secondary)
                Spacer(minLength: 0)
                Text("\(row.percent)%").font(.system(size: 19, weight: .semibold, design: .rounded))
                    .monospacedDigit().foregroundStyle(row.percent <= 20 ? color : Color.primary)
            }
            GeometryReader { geo in
                Capsule().fill(.primary.opacity(0.08)).overlay(alignment: .leading) {
                    Capsule().fill(color).frame(width: geo.size.width * CGFloat(max(0, min(row.percent, 100))) / 100)
                }
            }.frame(height: 5)
            Text(row.pendingReset ? "重置时间待确认" : countdown(row.deadline, now)).font(.system(size: 10.5)).monospacedDigit().foregroundStyle(.secondary)
        }.frame(maxWidth: .infinity)
    }

    private func countdown(_ deadline: Date?, _ now: Date) -> String {
        guard let deadline else { return "重置时间未知" }
        let minutes = Int(ceil(deadline.timeIntervalSince(now) / 60))
        if minutes <= 0 { return "等待刷新" }
        let time = deadline.formatted(date: .omitted, time: .shortened)
        if Calendar.current.isDate(deadline, inSameDayAs: now) { return time + " 重置" }
        if minutes < 1440 { return "明天 " + time + " 重置" }
        return "\(minutes / 1440)天\(minutes % 1440 / 60)小时后重置"
    }
}
