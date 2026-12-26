import SwiftUI

struct SettingsView: View {
    @ObservedObject var model: AppModel
    @AppStorage("GateMuteReminders") private var muted = false
    @State private var resumeChatInput = ""

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                if let error = model.visibleError {
                    InlineErrorBanner(title: model.text(error.titleKey),
                                      message: error.messageKey.map(model.text) ?? error.message,
                                      dismissTitle: model.text("ok"), onDismiss: model.dismissError)
                }
                generalSection
                usageSection
                WarmupScheduleView(model: model)
                automationSection
            }
            .disabled(model.isSavingSettings)
            .padding(.horizontal, 24).padding(.vertical, 28)
            .frame(maxWidth: 960).frame(maxWidth: .infinity)
        }
        .background(GateColors.canvas)
        .tint(GateColors.blue)
        .font(.system(size: 14))
        .task {
            await model.start()
            model.refreshLaunchAtLoginStatus()
        }
    }

    private var generalSection: some View {
        SettingsSection(title: model.text("general")) {
            VStack(spacing: 0) {
                // New login items are managed in General. Keep existing SMAppService registrations removable.
                if model.launchesAtLogin || model.launchAtLoginRequiresApproval {
                    SettingToggleRow(
                        title: model.text("launch_at_login"),
                        detail: launchAtLoginDetail,
                        detailColor: launchAtLoginDetail == nil ? .secondary : .orange,
                        isOn: Binding(
                            get: { model.launchesAtLogin },
                            set: { model.setLaunchAtLogin($0) }
                        )
                    )

                    if model.launchAtLoginRequiresApproval {
                        Button(model.text("open_system_settings")) {
                            model.openLoginItemsSettings()
                        }
                        .buttonStyle(.link)
                        .font(.system(size: 13))
                        .padding(.horizontal, 12)
                        .padding(.bottom, 9)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }

                    SettingDivider()
                }

                SettingToggleRow(
                    title: model.text("show_menu_bar_percentage"),
                    isOn: Binding(
                        get: { model.settings.showsMenuBarPercentage },
                        set: { enabled in Task { await model.setShowsMenuBarPercentage(enabled) } }
                    )
                )

                SettingDivider()

                SettingToggleRow(
                    title: model.text("show_supported_five_hour_usage"),
                    isOn: Binding(
                        get: { model.settings.showsFiveHourUsage },
                        set: { enabled in Task { await model.setShowsFiveHourUsage(enabled) } }
                    )
                )

                SettingDivider()

                HStack {
                    Text(model.text("language"))
                        .font(.system(size: 15, weight: .medium))
                    Spacer()
                    Picker(model.text("language"), selection: Binding(
                        get: { model.settings.language },
                        set: { language in Task { await model.setLanguage(language) } }
                    )) {
                        Text(model.text("system_default")).tag(AppLanguage.system)
                        Text(model.text("english")).tag(AppLanguage.english)
                        Text(model.text("simplified_chinese")).tag(AppLanguage.simplifiedChinese)
                    }
                    .labelsHidden()
                    .pickerStyle(.menu)
                    .fixedSize()
                }
                .padding(.horizontal, 12)
                .frame(minHeight: 56)
            }
        }
    }

    private var usageSection: some View {
        SettingsSection(title: model.text("usage_and_alerts")) {
            VStack(spacing: 0) {
                SettingToggleRow(
                    title: model.text("show_token_activity"),
                    isOn: Binding(
                        get: { model.settings.showsTokenActivity },
                        set: { enabled in Task { await model.setShowsTokenActivity(enabled) } }
                    )
                )

                SettingDivider()

                SettingToggleRow(
                    title: "账号恢复通知",
                    detail: "全部额度恢复时弹窗并播放提示音。",
                    isOn: Binding(get: { model.settings.recoveryAlerts },
                                  set: { value in Task { await model.setRecoveryAlerts(value) } })
                )
                SettingDivider()
                HStack {
                    Picker("低额度提醒", selection: Binding(get: { model.settings.lowQuotaThreshold },
                        set: { value in Task { await model.setThreshold(value) } })) {
                        Text("关闭").tag(0)
                        ForEach([5, 10, 15, 20, 25, 30], id: \.self) { Text("剩余 \($0)%").tag($0) }
                    }.fixedSize()
                    Spacer()
                    Button("测试提醒") { model.previewAlert() }.buttonStyle(GateButtonStyle())
                }.padding(12).disabled(model.isSavingSettings)
                SettingDivider()
                SettingToggleRow(
                    title: "5 小时额度用完时提示切换",
                    detail: "任务运行中或状态未知时需确认。",
                    isOn: $model.limitAlerts
                )
                HStack {
                    Toggle("静音（额度与节点提醒）", isOn: $muted).toggleStyle(.switch)
                    Spacer()
                    Button("测试限额提示") { model.previewLimit() }.buttonStyle(GateButtonStyle())
                }.padding(12)
                SettingDivider()
                SettingToggleRow(
                    title: model.text("five_hour_reset_notifications"),
                    detail: model.text("five_hour_reset_notifications_hint"),
                    isOn: Binding(
                        get: { model.settings.fiveHourResetNotificationsEnabled },
                        set: { enabled in
                            Task { await model.setFiveHourResetNotificationsEnabled(enabled) }
                        }
                    )
                )
            }
        }
    }

    var automationSection: some View {
        SettingsSection(title: model.text("quota_automation")) {
            VStack(alignment: .leading, spacing: 0) {
                SettingToggleRow(
                    title: model.text("reset_warmup"), detail: model.text("reset_warmup_hint"),
                    isOn: Binding(get: { model.settings.warmupAfterResetEnabled },
                                  set: { enabled in Task { await model.setWarmupAfterResetEnabled(enabled) } })
                )
                ForEach(model.accounts.filter { model.eligibleForReset($0) }) { account in
                    SettingDivider()
                    SettingToggleRow(
                        title: account.preferredLabel,
                        detail: model.settings.warmupAfterResetEnabled && model.selectedForReset(account.id)
                            ? (model.settings.schedules(account.id, at: Date()) ? model.text("schedule_priority") : model.resetSummary(account.id)) : nil,
                        isOn: Binding(get: { model.settings.warmupAfterResetEnabled && model.selectedForReset(account.id) },
                                      set: { value in Task { await model.selectForReset(account.id, enabled: value) } })
                    ).padding(.leading, 16)
                }
                SettingDivider()
                SettingToggleRow(
                    title: model.text("auto_resume"), detail: model.text("auto_resume_hint"),
                    isOn: Binding(get: { model.settings.automaticResumeEnabled },
                                  set: { enabled in Task { await model.setAutomaticResumeEnabled(enabled) } })
                )
                VStack(alignment: .leading, spacing: 8) {
                    TextField(model.text("resume_chat_placeholder"), text: $resumeChatInput)
                        .textFieldStyle(.roundedBorder)
                        .accessibilityLabel(model.text("resume_chat_placeholder"))
                    HStack {
                        Button(model.settings.language == .english ? "Save and enable resume" : "绑定并开启原账号续跑") {
                            let input = resumeChatInput
                            Task {
                                if await model.selectResumeThread(input, enable:true), resumeChatInput == input { resumeChatInput = "" }
                            }
                        }
                        .buttonStyle(GateButtonStyle(primary: true))
                        .disabled(resumeChatInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        if model.settings.resumeThreadID != nil {
                            Button(model.text("stop_monitoring")) { Task { await model.clearResumeThread() } }.buttonStyle(GateButtonStyle())
                        }
                    }
                    if model.settings.resumeThreadID != nil {
                        Text(model.text("selected_chat_saved"))
                            .font(.system(size: 12)).foregroundStyle(.secondary)
                    }
                    ForEach(model.settings.resumeThreads, id: \.self) { id in
                        HStack {
                            Text(String(id.prefix(8)) + "…" + String(id.suffix(6))).font(.caption.monospaced())
                            Spacer()
                            Button(model.settings.language == .english ? "Remove" : "移除") {
                                Task { await model.clearResumeThread(id) }
                            }
                        }
                    }
                    Text(model.text(model.automationStatusKey))
                        .font(.system(size: 12)).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(12)
            }
        }
    }

    private var launchAtLoginDetail: String? {
        if model.launchAtLoginRequiresApproval {
            return model.text("launch_at_login_requires_approval")
        }
        if model.launchAtLoginUnavailable {
            return model.text("launch_at_login_unavailable")
        }
        return nil
    }
}

private struct SettingsSection<Content: View>: View {
    let title: String
    let content: Content

    init(title: String, @ViewBuilder content: () -> Content) {
        self.title = title
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(title)
                .font(.system(size: 16, weight: .semibold))
                .padding(.leading, 4)

            content.padding(.horizontal, 8).gateCard()
        }
    }
}

private struct SettingToggleRow: View {
    let title: String
    var detail: String? = nil
    var detailColor: Color = .secondary
    @Binding var isOn: Bool

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                    .font(.system(size: 15, weight: .medium))
                if let detail {
                    Text(detail)
                        .font(.system(size: 13))
                        .foregroundStyle(detailColor)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            Spacer(minLength: 10)

            Toggle("", isOn: $isOn)
                .labelsHidden()
                .toggleStyle(.switch)
                .controlSize(.regular)
                .fixedSize()
                .accessibilityLabel(title)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 12)
        .frame(minHeight: 56)
    }
}

private struct SettingDivider: View {
    var body: some View {
        Divider().padding(.leading, 12)
    }
}

struct WarmupScheduleView: View {
    @ObservedObject var model: AppModel
    @State private var once = false
    @State private var time = Date()
    @State private var profiles = Set<UUID>()
    @State private var saved = false

    private var eligible: [AccountProfile] { model.accounts.filter { model.eligibleForReset($0) } }
    private var targets: Set<UUID> { profiles.intersection(eligible.map(\.id)) }

    var body: some View {
        SettingsSection(title: model.text("schedule_title")) {
            VStack(alignment: .leading, spacing: 12) {
                Text(model.text("schedule_hint")).font(.callout).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                TimelineView(.periodic(from: .now, by: 15)) { context in
                    if model.settings.automaticWarmupEnabled {
                        summary(context.date)
                    }
                }
                Divider()
                Picker(model.text("schedule_frequency"), selection: $once) {
                    Text(model.text("schedule_daily")).tag(false)
                    Text(model.text("schedule_once")).tag(true)
                }.pickerStyle(.segmented).frame(maxWidth: 320)
                DatePicker(model.text("schedule_time"), selection: $time,
                    displayedComponents: once ? [.date, .hourAndMinute] : [.hourAndMinute])
                    .datePickerStyle(.field)
                ForEach(eligible) { account in
                    Toggle(account.preferredLabel, isOn: Binding(
                        get: { profiles.contains(account.id) },
                        set: { if $0 { profiles.insert(account.id) } else { profiles.remove(account.id) } }
                    )).toggleStyle(.checkbox)
                }
                TimelineView(.periodic(from: .now, by: 5)) { context in
                    let invalid = targets.isEmpty || (once && Calendar.current.compare(time, to: context.date, toGranularity: .minute) != .orderedDescending)
                    HStack {
                        Button(model.text("schedule_save")) {
                            Task { saved = await model.saveSchedule(time: time, once: once, profiles: targets) }
                        }.disabled(invalid).buttonStyle(GateButtonStyle(primary: true))
                        if model.settings.automaticWarmupEnabled {
                            Button(model.text("schedule_cancel")) {
                                Task { await model.cancelSchedule(); saved = false }
                            }.buttonStyle(GateButtonStyle())
                        }
                    }
                    if invalid { Text(model.text("schedule_invalid")).font(.caption).foregroundStyle(.secondary) }
                    else if saved { Text(model.text("schedule_saved")).foregroundStyle(GateColors.green) }
                }
            }.padding(12)
        }
        .onChange(of: once) { saved = false }
        .onChange(of: time) { saved = false }
        .onChange(of: profiles) { saved = false }
        .task {
            await model.start()
            let settings = model.settings
            once = settings.warmupOnceAt != nil
            time = settings.scheduledTime(at: Date()) ?? Date().addingTimeInterval(3600)
            profiles = settings.scheduledProfiles ?? Set(eligible.filter {
                settings.automaticWarmupEnabled || $0.id == model.activeAccountID
            }.map(\.id))
        }
    }

    @ViewBuilder private func summary(_ now: Date) -> some View {
        let selected = eligible.filter { model.settings.schedules($0.id, at: now) }
        if let next = model.settings.scheduledTime(at: now, calendar: .autoupdatingCurrent) {
            if selected.isEmpty { Text(model.text("schedule_inactive")) }
            else {
                let mode = model.text(model.settings.warmupOnceAt == nil ? "schedule_daily" : "schedule_once")
                let start = next.formatted(date: .abbreviated, time: .shortened)
                let end = next.addingTimeInterval(18000).formatted(date: .abbreviated, time: .shortened)
                Text("\(mode) · \(model.text("schedule_next")) \(start) · \(model.text("schedule_end")) \(end)")
                    .fontWeight(.medium).foregroundStyle(GateColors.blue)
                ForEach(selected) { account in
                    Text(account.preferredLabel + " · " + model.resetSummary(account.id)).font(.callout)
                }
            }
        } else { Text(model.text("schedule_ended")) }
    }
}
