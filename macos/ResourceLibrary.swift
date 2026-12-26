import SwiftUI
import UniformTypeIdentifiers

@MainActor
final class LibraryModel: ObservableObject {
    let store:ResourceStore
    private let preferences:UserDefaults
    private let request:GitHubBackup.Request
    @Published var scope: ResourceScope
    @Published var projects = [ResourceScope]()
    @Published var items = [ResourceItem]()
    @Published var selected: ResourceItem?
    private var documentScan: Task<Void,Never>?
    @Published var documents = [ResourceItem]()
    @Published var document: ResourceItem?
    @Published var original = ""
    @Published var draft = ""
    @Published var query = ""
    @Published var filter = 0
    @Published var message = ""
    @Published var busy = false
    @Published var readable = false
    @Published var editing = false
    var dirty: Bool { original != draft }
    var visible: [ResourceItem] {
        items.filter { (filter == 0 || ($0.skill ? 1 : 2) == filter) &&
            (query.isEmpty || $0.name.localizedCaseInsensitiveContains(query)) }
    }
    init(store:ResourceStore = ResourceStore(home:FileManager.default.homeDirectoryForCurrentUser.resolvingSymlinksInPath()),
         preferences:UserDefaults = .standard, request:@escaping GitHubBackup.Request = GitHubBackup.api) {
        self.store = store
        self.preferences = preferences
        self.request = request
        scope = store.global[0]
        if let data = preferences.data(forKey:"resourceSyncBindings"),
           let saved = try? JSONDecoder().decode([String:SyncBinding].self,from:data) { bindings = saved }
        projects = (preferences.stringArray(forKey:"libraryProjects") ?? []).map {
            let url = URL(fileURLWithPath:$0)
            return ResourceScope(title:url.lastPathComponent,root:url,project:true)
        }
    }
    func confirm(_ title: String, _ info: String, _ button: String) -> Bool {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = info
        alert.addButton(withTitle:"取消")
        alert.addButton(withTitle:button)
        return alert.runModal() == .alertSecondButtonReturn
    }
    func canLeave() -> Bool {
        !dirty || confirm("放弃未保存的修改？","原文件尚未更改。","放弃修改")
    }
    func choose(_ item: ResourceItem?) {
        guard canLeave() else { return }
        selected = item
        documents = item.map { [$0] } ?? []
        openDocument(item)
        if let item, item.skill {
            let local = store
            documentScan?.cancel()
            documentScan = Task {
                let files = await Task.detached { local.documents(item) }.value
                guard !Task.isCancelled, selected == item else { return }
                documents = files
            }
        }
    }
    func reveal(_ url:URL) {
        let target = url.resolvingSymlinksInPath()
        guard FileManager.default.fileExists(atPath:target.path) else {
            message = "文件已移动或链接失效，请刷新后重试。"; return
        }
        NSWorkspace.shared.activateFileViewerSelecting([target])
    }

    func openDocument(_ item: ResourceItem?) {
        document = item
        editing = false
        readable = false
        original = ""; draft = ""; message = ""
        if let item {
            do { original = try store.read(item); draft = original; readable = true }
            catch { message = "无法读取，请检查链接、文件权限和大小。" }
        }
    }
    func refresh(_ target: ResourceScope? = nil) {
        guard canLeave() else { return }
        draft = original
        if let target { scope = target; query = ""; filter = 0 }
        items = store.list(scope)
        choose(visible.first { $0.id == selected?.id } ?? visible.first)
    }
    @Published var bindings = [String:SyncBinding]()
    @Published var cloudStatus = [String:String]()
    @Published var cloudVersions = [CloudVersion]()
    @Published var cloudOpen = false
    @Published var quickSettings = false
    @Published var availableRepos = [String]()
    func openCloud(settings:Bool) {
        quickSettings = settings
        cloudVersions = []
        cloudRootNames = []
        availableRepos = Array(Set(bindings.values.map(\.repo))).sorted()
        cloudOpen = true
    }
    func listPrivateRepositories() async {
        guard !syncing else { return }
        syncing = true
        defer { syncing = false }
        do {
            availableRepos = try await Task.detached { [request] in
                try GitHubBackup.privateRepositories(request:request)
            }.value
            cloudStatus[scope.id] = "可选私有仓库 " + String(availableRepos.count) + " 个，列表最多显示最近的 100 个。"
        } catch { cloudStatus[scope.id] = error.localizedDescription }
    }
    func checkConnection(_ input:String) async {
        guard !syncing else { return }
        syncing = true
        defer { syncing = false }
        do {
            let client = try GitHubBackup(input,request:request)
            let result = try await Task.detached { try client.repository() }.value
            cloudStatus[scope.id] = client.repo + " · 私有 · 可写 · " + result.branch + " · 未上传"
        } catch { cloudStatus[scope.id] = error.localizedDescription }
    }
    @Published var syncing = false
    private var poll: Task<Void,Never>?

    func stopSync() {
        poll?.cancel()
        poll = nil
    }
    func startSync(initial:Duration = .seconds(15), interval:Duration = .seconds(300)) {
        guard poll == nil else { return }
        poll = Task { [weak self] in
            try? await Task.sleep(for:initial)
            while !Task.isCancelled {
                guard let self else { return }
                for target in self.store.global + self.projects {
                    guard !Task.isCancelled, !self.cloudOpen, !self.dirty, !self.editing, !self.busy, !self.syncing,
                          self.bindings[target.id]?.automatic == true else { continue }
                    await self.synchronize(target,background:true)
                }
                try? await Task.sleep(for:interval)
            }
        }
    }
    func bind(_ target:ResourceScope,_ new:SyncBinding?) {
        bindings[target.id] = new
        if let data = try? JSONEncoder().encode(bindings) { preferences.set(data,forKey:"resourceSyncBindings") }
        if new == nil { cloudStatus[target.id] = nil; cloudVersions = [] }
    }
    func connect(_ input:String, channel:String, allowing:Set<String>) async {
        guard !syncing, !dirty, SyncBinding.valid(channel) else { return }
        let target = scope
        let local = store
        syncing = true
        defer { syncing = false }
        do {
            let client = try GitHubBackup(input,request:request)
            let repo = client.repo
            let (id,package,sources) = try await Task.detached {
                let sources = local.linkSources(target,allowing:allowing)
                return (try client.repository().id,try local.syncLocal(target,allowing:allowing,linkedSources:sources),sources)
            }.value
            guard !bindings.contains(where:{ $0.key != target.id && $0.value.repositoryID == id && $0.value.channel == channel }) else {
                throw ResourceError("这台电脑已有范围使用此频道，请选独立频道。")
            }
            let alert = NSAlert()
            alert.messageText = (bindings[target.id] == nil ? "连接 " : "更新绑定并暂停自动同步 · ") + target.title + " 到 " + repo + " / " + channel + "？"
            alert.informativeText = "首次连接只读取版本。仅同步白名单内的资源及其子文件。新增 Skill 和规则默认不勾选。云端规则与脚本可能影响其他工具，请只连接可信仓库。\n本机可同步 \(package.files.count) 个文件，以下为文件清单。"
            let list = NSTextView.scrollableTextView()
            list.frame = NSRect(x:0,y:0,width:420,height:160)
            if let text = list.documentView as? NSTextView {
                text.isEditable = false
                text.string = (sources.keys.sorted().map { $0 + " → " + sources[$0]! } + package.files.keys.sorted()).joined(separator:"\n")
            }
            alert.accessoryView = list
            alert.addButton(withTitle:"取消")
            alert.addButton(withTitle:bindings[target.id] == nil ? "连接私有仓库" : "保存设置")
            guard alert.runModal() == .alertSecondButtonReturn else { return }
            bind(target,SyncBinding(repo:repo,repositoryID:id,channel:channel,automatic:false,allowedRoots:allowing,linkedSources:sources))
            quickSettings = false
            cloudStatus[target.id] = "已保存设置，自动同步关闭"
            cloudVersions = []
            try await fetchVersions()
        } catch { cloudStatus[target.id] = error.localizedDescription }
    }
    func fetchVersions(more:Bool = false) async throws {
        guard let binding = bindings[scope.id] else { return }
        let page = more ? cloudVersions.count/30 + 1 : 1
        let list = try await Task.detached { [request] in try CloudRepository(binding,request:request).history(page:page) }.value
        if !more { cloudVersions = [] }
        let seen = Set(cloudVersions.map(\.id))
        cloudVersions += list.filter { !seen.contains($0.id) }
        moreVersions = list.count == 30
    }
    @Published var cloudRootNames = [String]()
    func loadCloudRoots() async {
        guard !syncing, let binding = bindings[scope.id] else { return }
        syncing = true
        defer { syncing = false }
        cloudRootNames = []
        let local = store
        do {
            cloudRootNames = try await Task.detached { [request] in
                try local.cloudRoots(CloudRepository(binding,request:request))
            }.value
        } catch { cloudStatus[scope.id] = error.localizedDescription }
    }
    @Published var moreVersions = false
    func versions(more:Bool = false) async {
        guard !syncing else { return }
        syncing = true
        defer { syncing = false }
        do { try await fetchVersions(more:more) }
        catch { cloudStatus[scope.id] = error.localizedDescription }
    }

    func restoreCopy(_ version:CloudVersion) async {
        let target = scope
        guard !syncing, let binding = bindings[target.id], !binding.allowedRoots.isEmpty else { return }
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.prompt = "在此新建恢复目录"
        guard panel.runModal() == .OK, let parent = panel.url else { return }
        let destination = parent.resolvingSymlinksInPath().appendingPathComponent("DevDock-" + String(version.id.prefix(9)) + "-" + UUID().uuidString.prefix(6))
        let local = store
        syncing = true
        defer { syncing = false }
        cloudStatus[target.id] = "正在下载并校验历史版本…"
        do {
            let count = try await Task.detached { [request] in
                let cloud = try CloudRepository(binding,request:request)
                return try local.restoreCopy(cloud,version:version,to:destination,project:target.project)
            }.value
            cloudStatus[target.id] = "已恢复 \(count) 项到新目录，原文件未改动"
            reveal(destination)
        } catch { cloudStatus[target.id] = error.localizedDescription }
    }

    func synchronize(_ target:ResourceScope, background:Bool = false, restore:CloudVersion? = nil) async {
        guard !syncing, !busy, !dirty, !editing, let binding = bindings[target.id] else { return }
        guard !binding.allowedRoots.isEmpty else { cloudStatus[target.id] = "请先设置白名单"; return }
        syncing = true
        defer { syncing = false }
        cloudStatus[target.id] = "正在比对本机与云端…"
        let local = store
        do {
            let plan = try await Task.detached { [request] in
                try local.planSync(target,cloud:CloudRepository(binding,request:request),restore:restore)
            }.value
            guard bindings[target.id] == binding, !busy, !editing, !dirty else {
                cloudStatus[target.id] = "编辑期间暂停同步"; return
            }
            var choice:Bool?
            if !plan.conflicts.isEmpty {
                guard !background else {
                    cloudStatus[target.id] = "有 \(plan.conflicts.count) 个冲突，点「预览并同步」处理"; return
                }
                let alert = NSAlert()
                alert.messageText = "两端同时修改了 \(plan.conflicts.count) 个文件"
                alert.informativeText = "选择将应用于所有冲突文件。可取消后先手动整理。\n" + plan.conflicts.prefix(12).joined(separator:"\n")
                for title in ["取消","采用本机","采用云端"] { alert.addButton(withTitle:title) }
                let response = alert.runModal()
                guard response == .alertSecondButtonReturn || response == .alertThirdButtonReturn else {
                    cloudStatus[target.id] = "已暂停，冲突尚未解决"; return
                }
                choice = response == .alertThirdButtonReturn
            }
            let preference = choice
            let preview = try await Task.detached { try plan.preview(preferCloud:preference) }.value
            if background && preview.warnings > 0 {
                cloudStatus[target.id] = "有 \(preview.warnings) 个文件需复核，请手动预览"
                return
            }
            if !background && (preview.incoming + preview.outgoing > 0 || restore != nil) {
                let title = restore.map { "恢复版本 " + String($0.id.prefix(8)) + "？" } ?? "同步选定范围？"
                let alert = NSAlert()
                alert.messageText = title
                alert.informativeText = "\(binding.repo) / \(binding.channel)\n下载 \(preview.incoming) · 上传 \(preview.outgoing) · 需人工复核 \(preview.warnings)。点击文件查看变动区间。检测可能遗漏隐私信息，确认后才写入。"
                let list = NSHostingView(rootView:SyncChangeList(preview:preview,plan:plan,result:try plan.resolved(preference)))
                list.frame = NSRect(x:0,y:0,width:490,height:225)
                alert.accessoryView = list
                alert.addButton(withTitle:"取消")
                alert.addButton(withTitle:restore == nil ? (preview.warnings > 0 ? "已复核，确认同步" : "确认同步") : "恢复并同步")
                guard alert.runModal() == .alertSecondButtonReturn else { cloudStatus[target.id] = "已取消"; return }
            }
            guard bindings[target.id] == binding, !Task.isCancelled else { return }
            let result = try await Task.detached { try local.applySync(plan,preferCloud:preference) }.value
            let time = Date().formatted(date:.omitted,time:.shortened)
            cloudStatus[target.id] = time + " · " + result
            if target == scope && !dirty && !editing {
                if plan.incoming > 0 || preference == true { refresh() }
                if cloudOpen { try await fetchVersions() }
            }
        } catch { cloudStatus[target.id] = error.localizedDescription }
    }
    func remember() {
        preferences.set(projects.map { $0.root.path },forKey:"libraryProjects")
    }
    func addProject() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false; panel.canChooseDirectories = true; panel.prompt = "选择项目目录"
        guard panel.runModal() == .OK, let folder = panel.url?.resolvingSymlinksInPath(),
              !store.global.contains(where: { $0.root.path == folder.path }) else { return }
        let project = ResourceScope(title:folder.lastPathComponent,root:folder,project:true)
        if !projects.contains(project) { projects.append(project); remember() }
        refresh(project)
    }
    func createDocument(_ root:ResourceItem) {
        let alert = NSAlert()
        alert.messageText = "新建技能文件"
        alert.informativeText = "填写相对路径，如 references/guide.md 或 scripts/check.py。自动创建目录，不执行脚本。"
        let input = NSTextField(frame:NSRect(x:0,y:0,width:340,height:26))
        input.placeholderString = "references/guide.md"
        alert.accessoryView = input
        alert.window.initialFirstResponder = input
        alert.addButton(withTitle:"新建")
        alert.addButton(withTitle:"取消")
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        do {
            let file = try store.createDocument(root,path:input.stringValue.trimmingCharacters(in:.whitespacesAndNewlines))
            documentScan?.cancel()
            documents = store.documents(root)
            openDocument(file)
            editing = true
        } catch { message = error.localizedDescription }
    }
    func save() {
        guard let item = document else { return }
        do {
            try store.save(item,old:original,new:draft)
            original = draft; editing = false; message = "已保存，原版本已备份。"
        } catch { message = error.localizedDescription }
    }
    func restore(_ file: URL) {
        guard canLeave() else { return }
        do {
            draft = try String(contentsOf:file,encoding:.utf8)
            editing = true; message = "已载入历史内容，保存后写入。"
        } catch { message = "无法载入历史版本。" }
    }

    func backup(_ selection: [ResourceItem]) {
        guard !selection.isEmpty, !dirty, !busy else { return }
        let alert = NSAlert()
        alert.messageText = "备份到 GitHub 私有仓库"
        alert.informativeText = "使用已登录的 GitHub CLI。填写已有仓库，下一步可核对文件。"
        let field = NSTextField(frame:NSRect(x:0,y:0,width:350,height:26))
        field.placeholderString = "owner/repository"
        field.stringValue = UserDefaults.standard.string(forKey:"resourceBackupRepo") ?? ""
        alert.accessoryView = field
        alert.window.initialFirstResponder = field
        alert.addButton(withTitle:"下一步")
        alert.addButton(withTitle:"取消")
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        let repo = field.stringValue.trimmingCharacters(in:.whitespacesAndNewlines)
        let local = store
        busy = true
        Task {
            defer { busy = false }
            do {
                let client = try GitHubBackup(repo)
                message = "正在检查并打包…"
                let (package, warnings) = try await Task.detached {
                    let package = try local.pack(selection)
                    let warnings = try package.scanUpload()
                    return (package,warnings)
                }.value
                let format = package.bytes > CloudRepository.maximum ? "独立备份频道" : "ZIP 或独立备份频道"
                let preview = NSAlert()
                preview.messageText = "上传到 github.com/" + repo + "？"
                preview.informativeText = "本次手动备份独立于同步白名单。需人工复核 \(warnings.count) 项。在默认分支 DevDock/ 新增\(format)。共 \(package.files.count) 个文件，忽略 \(package.omitted) 个隐藏项或排除项。检查可能遗漏敏感内容，请确认文件可以分享给仓库成员。"
                let list = NSTextView.scrollableTextView()
                list.frame = NSRect(x:0,y:0,width:410,height:200)
                if let text = list.documentView as? NSTextView {
                    text.isEditable = false
                    text.string = package.preview(package.files.keys.sorted(),from:.init(),direction:"↑ 备份",warnings:warnings).joined(separator:"\n")
                }
                preview.accessoryView = list
                preview.addButton(withTitle:"取消")
                preview.addButton(withTitle:"确认上传")
                guard preview.runModal() == .alertSecondButtonReturn else { message = "已取消备份"; return }
                message = "正在核对私有仓库并上传…"
                let path = try await Task.detached {
                    if package.bytes <= CloudRepository.maximum {
                        let zip = try local.withArchive { url in
                            try local.export(package,to:url)
                            return try Data(contentsOf:url)
                        }
                        if zip.count <= CloudRepository.maximum { return try client.upload(zip) }
                    }
                    let id = try client.repository().id
                    let channel = "backup-" + UUID().uuidString.lowercased()
                    let binding = SyncBinding(repo:client.repo,repositoryID:id,channel:channel,automatic:false,
                                              allowedRoots:Set(package.roots))
                    let cloud = try CloudRepository(binding,request:client.request)
                    _ = try cloud.publish(package,previous:nil,restoring:nil)
                    return "频道 " + channel + "（在 GitHub 设置中连接此频道恢复）"
                }.value
                UserDefaults.standard.set(repo,forKey:"resourceBackupRepo")
                message = "已备份至 " + repo + "/" + path
            } catch { message = error.localizedDescription }
        }
    }

    func export(_ selection: [ResourceItem]) {
        guard !selection.isEmpty && !dirty else { return }
        busy = true
        Task {
            defer { busy = false }
            let local = store
            do {
                let (package, skipped) = try await Task.detached { try local.prepareExport(selection) }.value
                let note = skipped.isEmpty ? "" : "\n以下资源整项跳过（" + String(skipped.count) + "）\n" + skipped.prefix(8).joined(separator:"\n")
                guard confirm("导出 \(package.roots.count) 项资源？","合计 \(package.files.count) 个文件，跳过 \(package.omitted) 个隐藏项、projects 或缓存目录。可能包含私人内容，请在分享前检查。" + note,"选择保存位置") else { return }
                let panel = NSSavePanel()
                panel.allowedContentTypes = [.zip]
                panel.nameFieldStringValue = selection.count == 1 ? selection[0].name + ".zip" : "DevDock-Resources.zip"
                guard panel.runModal() == .OK, let url = panel.url else { return }
                try await Task.detached { try local.export(package,to:url) }.value
                message = "已核验 \(package.files.count) 个文件，跳过 \(skipped.count) 项资源。"
            } catch { message = error.localizedDescription }
        }
    }
    func create(skill: Bool) {
        let alert = NSAlert()
        alert.messageText = skill ? "新建 Skill" : "新建 AGENTS.md"
        alert.informativeText = scope.root.path
        let name = NSTextField(frame:NSRect(x:0,y:0,width:320,height:24))
        if skill {
            name.placeholderString = "小写字母、数字和连字符"
            alert.accessoryView = name
            alert.window.initialFirstResponder = name
        }
        alert.addButton(withTitle:"取消")
        alert.addButton(withTitle:"新建")
        guard alert.runModal() == .alertSecondButtonReturn else { return }
        let title = skill ? name.stringValue : "AGENTS.md"
        if skill && title.range(of:"^[a-z0-9]+(-[a-z0-9]+)*$", options:.regularExpression) == nil {
            message = "请使用小写字母、数字和连字符。"; return
        }
        let body = skill ? "---\nname: " + title + "\ndescription: 请填写适用场景\n---\n\n# " + title + "\n" : "# 项目工作约定\n"
        var package = ResourceStore.Package()
        package.files[skill ? "skills/" + title + "/SKILL.md" : title] = Data(body.utf8)
        do {
            guard store.conflicts(package,scope).isEmpty else { message = "同名资源已存在，未覆盖。"; return }
            _ = try store.install(package,into:scope,skipping:[])
            refresh(scope)
            choose(items.first { $0.name == title && $0.skill == skill })
            editing = true
        } catch { message = error.localizedDescription }
    }

    func load() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.zip, UTType(filenameExtension:"md") ?? .plainText]
        panel.canChooseDirectories = true
        panel.message = "选择资源库 ZIP、规则文件或完整 Skill 文件夹。单选 SKILL.md 仅导入该文件。"
        panel.prompt = "预览导入"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        busy = true
        Task {
            defer { busy = false }
            let local = store
            do {
                let package = try await Task.detached { try local.load(url) }.value
                let conflicts = Set(store.conflicts(package,scope))
                let count = package.roots.count - conflicts.count
                let lines = package.roots.map { (conflicts.contains($0) ? "跳过同名  " : "新增  ") + $0 }
                let alert = NSAlert()
                alert.messageText = "导入至 " + scope.title
                alert.informativeText = scope.root.path + "\n新增 \(count) 项，跳过 \(conflicts.count) 项。不会执行脚本。请仅导入可信资源。"
                let view = NSTextView.scrollableTextView()
                view.frame = NSRect(x:0,y:0,width:420,height:200)
                let text = view.documentView as? NSTextView
                text?.isEditable = false
                text?.string = (lines + ["","包内文件"] + package.files.keys.sorted()).joined(separator:"\n")
                alert.accessoryView = view
                alert.addButton(withTitle:"取消")
                if count > 0 { alert.addButton(withTitle:"确认导入") }
                guard alert.runModal() == .alertSecondButtonReturn, count > 0 else { return }
                let target = scope
                let added = try await Task.detached { try local.install(package,into:target,skipping:conflicts) }.value
                refresh(target)
                message = "已导入 \(added) 项，跳过 \(conflicts.count) 项。"
            } catch { message = error.localizedDescription }
        }
    }
}

struct LibraryView: View {
    @ObservedObject var model: LibraryModel
    @Environment(\.colorScheme) private var scheme
    private var accent: Color {
        scheme == .dark ? Color(red:0.39,green:0.84,blue:0.78) : Color(red:0.09,green:0.42,blue:0.39)
    }
    private var canvas: Color {
        scheme == .dark ? Color(red:0.06,green:0.08,blue:0.1) : Color(red:0.96,green:0.97,blue:0.98)
    }
    private var surface: Color {
        scheme == .dark ? Color(red:0.1,green:0.12,blue:0.15) : .white
    }
    var body: some View {
        VStack(spacing:0) {
            HStack(spacing:9) {
                ViewThatFits(in: .horizontal) {
                    Text("资源库").font(.system(size:22,weight:.bold)).fixedSize()
                    Image(systemName:"books.vertical.fill")
                }
                Picker("范围",selection:Binding(get:{ model.scope },set:{ model.refresh($0) })) {
                    ForEach(model.store.global + model.projects) { scope in Text(scope.title).tag(scope) }
                }.labelsHidden().frame(minWidth:90, idealWidth:150, maxWidth:160)
                Button("添加项目…") { model.addProject() }
                if model.scope.project {
                    Button("移除") {
                        let old = model.scope
                        model.refresh(model.store.global[0])
                        model.bind(old,nil)
                        model.projects.removeAll { $0 == old }; model.remember()
                    }.disabled(model.dirty).help("仅移除列表记录，保留文件")
                }
                Spacer()
                Button { model.refresh() } label: { Image(systemName:"arrow.clockwise") }
                Menu("新建") {
                    Button("Skill…") { model.create(skill:true) }
                    Button("AGENTS.md…") { model.create(skill:false) }
                }.fixedSize().disabled(model.dirty)
                Button("导入…") { model.load() }.disabled(model.dirty)
                Menu("导出与备份") {
                    Button("导出当前列表…") { model.export(model.visible) }
                    Button("GitHub 备份所选资源…") { if let item = model.selected { model.backup([item]) } }.disabled(model.selected == nil)
                    Button("GitHub 备份当前列表…") { model.backup(model.visible) }
                }.fixedSize().disabled(model.visible.isEmpty || model.dirty)
            }.padding(.vertical,12)
            HStack(spacing:10) {
                Image(systemName:"icloud").foregroundStyle(accent)
                Text(model.bindings[model.scope.id]?.automatic == true ? "自动同步 · 每 5 分钟" : "GitHub 同步").fontWeight(.medium)
                Text(model.cloudStatus[model.scope.id] ?? (model.bindings[model.scope.id] == nil ? "未连接" : "已连接")).foregroundStyle(.secondary).lineLimit(1)
                Spacer()
                if model.syncing { ProgressView().controlSize(.small) }
                Button { model.openCloud(settings:true) } label: {
                    Label("GitHub 设置",systemImage:"gearshape")
                }.disabled(model.dirty || model.editing).accessibilityLabel("GitHub 设置")
                Button("云端版本与恢复") { model.openCloud(settings:false) }.disabled(model.dirty || model.editing)
            }.font(.system(size:14)).padding(.horizontal,14).padding(.vertical,10)
                .background(surface,in:RoundedRectangle(cornerRadius:14))
                .overlay(RoundedRectangle(cornerRadius:14).stroke(Color.secondary.opacity(0.2)))
                .padding(.bottom,12)
            GeometryReader { proxy in
                let compact = proxy.size.width < 940
                HStack(spacing:0) {
                    if !compact || model.selected?.skill != true {
                        resources.frame(width:min(260,max(212,proxy.size.width * 0.21)))
                        Divider()
                    }
                    if let root = model.selected, root.skill {
                        VStack(spacing:0) {
                            if compact {
                                Button { showResources.toggle() } label: {
                                    Label("切换资源",systemImage:"sidebar.left").frame(maxWidth:.infinity)
                                }.padding([.horizontal,.top],12)
                                .popover(isPresented:$showResources,arrowEdge:.bottom) {
                                    resources.frame(width:285,height:360)
                                }
                            }
                            SkillFilesView(model:model,root:root).id(root.id)
                        }
                        .frame(width:min(285,max(200,proxy.size.width * 0.215)))
                        .background(Color.secondary.opacity(0.035))
                        Divider()
                    }
                    detail.frame(maxWidth:.infinity,maxHeight:.infinity,alignment:.topLeading)
                }
            }
            .background(surface)
            .clipShape(RoundedRectangle(cornerRadius:14))
            .overlay(RoundedRectangle(cornerRadius:14).stroke(Color.secondary.opacity(0.2)))
            HStack {
                if model.busy { ProgressView().controlSize(.small) }
                Text(model.message.isEmpty ? model.scope.root.path : model.message).lineLimit(2).textSelection(.enabled)
                Spacer()
                Text(model.dirty ? "未保存" : "本地编辑").foregroundStyle(.secondary)
            }.font(.callout).padding(12)
        }
        .font(.system(size:14))
        .frame(maxWidth:1172).padding(.horizontal,16)
        .frame(maxWidth:.infinity).background(canvas)
        .disabled(model.busy || model.syncing).tint(accent)
        .sheet(isPresented:$model.cloudOpen) { CloudLibraryView(model:model) }
    }
    @State private var showResources = false

    private var resources: some View {
        VStack(spacing:10) {
            Text("资源列表").font(.system(size:16,weight:.semibold)).frame(maxWidth:.infinity,alignment:.leading)
            TextField("搜索名称",text:$model.query).textFieldStyle(.roundedBorder)
            Picker("",selection:$model.filter) {
                Text("全部").tag(0)
                Text("Skills").tag(1)
                Text("规则").tag(2)
            }.labelsHidden().pickerStyle(.segmented).help("规则包括 AGENTS.md 和 AGENTS.override.md")
            ScrollView {
                LazyVStack(alignment:.leading,spacing:3) {
                    ForEach(model.visible) { item in
                        Button { model.choose(item); if model.selected == item { showResources = false } } label: {
                            HStack {
                                Image(systemName:item.skill ? "shippingbox" : "doc.text").foregroundColor(accent)
                                VStack(alignment:.leading,spacing:4) {
                                    Text(item.name).fontWeight(.medium).lineLimit(1)
                                    Text(item.label).font(.system(size:12)).foregroundStyle(.secondary)
                                }
                                Spacer()
                                if item.linked { Image(systemName:"link").foregroundStyle(.secondary) }
                            }.padding(9).background(item.id == model.selected?.id ? accent.opacity(0.12) : .clear,in:RoundedRectangle(cornerRadius:8)).contentShape(Rectangle())
                        }.buttonStyle(.plain)
                    }
                }
            }
            Text("显示 \(model.visible.count) / \(model.items.count) 项").font(.system(size:12)).foregroundStyle(.secondary)
        }.padding(12)
    }

    @ViewBuilder var detail: some View {
        if let root = model.selected, let item = model.document {
            VStack(alignment:.leading,spacing:12) {
                HStack {
                    Text(root.name).font(.system(size:19,weight:.bold)).lineLimit(1).truncationMode(.middle)
                    Spacer()
                    Button("导出…") { model.export([root]) }.disabled(model.dirty)
                    if !item.linked && model.readable {
                        Menu("历史") {
                            let versions = model.store.versions(item)
                            if versions.isEmpty { Text("暂无备份") }
                            ForEach(versions,id:\.path) { url in
                                let stamp = Double(url.deletingPathExtension().lastPathComponent) ?? 0
                                Button(Date(timeIntervalSince1970:stamp/1000).formatted(date:.numeric,time:.standard)) { model.restore(url) }
                            }
                        }.fixedSize()
                        if model.editing {
                            Button("取消") { model.draft = model.original; model.editing = false }
                            Button("保存") { model.save() }.buttonStyle(.borderedProminent).disabled(!model.dirty)
                        } else { Button("编辑") { model.editing = true } }
                    }
                }
                if root.skill {
                    Label(item == root ? "SKILL.md" : item.name, systemImage:"doc.text")
                        .font(.body.monospaced()).lineLimit(2).textSelection(.enabled)
                }
                HStack {
                    Text(item.file.path).font(.system(size:12,design:.monospaced)).foregroundStyle(.secondary)
                        .lineLimit(1).truncationMode(.middle).help(item.file.path).textSelection(.enabled)
                    Spacer(minLength:0)
                    Button { model.reveal(item.file) } label: {
                        Label("在访达中显示",systemImage:"folder")
                    }.accessibilityLabel("在访达中显示").fixedSize()
                    if let source = item.source {
                        Button("维护源") { model.reveal(source) }.help(source.path).fixedSize()
                    }
                }
                if item.linked {
                    Text((item.source != nil ? "Tiny 托管，请在配置工程维护并通过安装器更新。\n" : "链接只读，实际位置\n") + (item.source ?? item.file.resolvingSymlinksInPath()).path)
                        .font(.system(size:12)).lineLimit(2).truncationMode(.middle).textSelection(.enabled).padding(8).background(accent.opacity(0.09),in:RoundedRectangle(cornerRadius:8))
                }
                if !item.skill && item.name == "AGENTS.md" && model.items.contains(where:{$0.name == "AGENTS.override.md"}) {
                    Text("同目录存在 AGENTS.override.md，Codex 优先读取覆盖文件。").foregroundColor(.orange)
                }
                Divider()
                if model.editing {
                    TextEditor(text:$model.draft).font(.system(size:15,design:.monospaced)).disableAutocorrection(true)
                } else {
                    ScrollView {
                        Text(verbatim:model.original).font(.system(size:15,design:.monospaced)).lineSpacing(6)
                            .textSelection(.enabled).frame(maxWidth:.infinity,alignment:.leading)
                    }.id(item.id)
                }
            }.padding(16)
        } else {
            VStack(spacing:14) {
                Image(systemName:"tray").font(.largeTitle).foregroundStyle(.secondary)
                Text("此范围没有可显示的资源").font(.headline)
                Text("可导入 AGENTS.md、SKILL.md 或资源库 ZIP。").foregroundStyle(.secondary)
            }
        }
    }
}

private struct SkillFilesView: View {
    @ObservedObject var model: LibraryModel
    let root: ResourceItem
    @State private var collapsed = Set<String>()
    @State private var search = ""

    struct Row: Identifiable {
        let id: String
        let depth: Int
        let item: ResourceItem?
        var title: String { String(id.split(separator:"/").last ?? "") }
    }

    private var rows: [Row] {
        var folders = Set<String>()
        var result = [Row]()
        for file in model.documents {
            let path = file == root ? "SKILL.md" : file.name
            if !search.isEmpty && !path.localizedCaseInsensitiveContains(search) { continue }
            let parts = path.components(separatedBy:"/")
            var hidden = false
            for index in 0..<(parts.count-1) {
                let folder = parts.prefix(index+1).joined(separator:"/")
                if folders.insert(folder).inserted { result.append(Row(id:folder, depth:index, item:nil)) }
                if search.isEmpty && collapsed.contains(folder) { hidden = true; break }
            }
            if !hidden { result.append(Row(id:path,depth:parts.count-1,item:file)) }
        }
        return result
    }
    var body: some View {
        VStack(alignment:.leading,spacing:10) {
            HStack {
                Text("技能文件").font(.headline)
                Text(String(model.documents.count)).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                Spacer()
                if !root.linked {
                    Button { model.createDocument(root) } label: { Image(systemName:"doc.badge.plus") }
                        .buttonStyle(.plain).help("新建参考文件或脚本").disabled(model.dirty)
                }
            }
            TextField("搜索技能文件",text:$search).textFieldStyle(.roundedBorder)
            ScrollView {
                LazyVStack(alignment:.leading,spacing:2) {
                    let matches = rows
                    if matches.isEmpty { Text("没有匹配的文件").foregroundStyle(.secondary).padding(.top,12) }
                    ForEach(matches) { row in
                        let active = row.item?.id == model.document?.id
                        Button {
                            if let item = row.item {
                                if item != model.document && model.canLeave() { model.openDocument(item) }
                            } else if !collapsed.insert(row.id).inserted { collapsed.remove(row.id) }
                        } label: {
                            HStack(spacing:5) {
                                if row.item == nil {
                                    Image(systemName:collapsed.contains(row.id) && search.isEmpty ? "chevron.right" : "chevron.down").font(.caption2)
                                    Image(systemName:"folder.fill").foregroundStyle(.teal)
                                } else {
                                    Image(systemName:row.id.hasPrefix("scripts/") ? "terminal" : "doc.text").foregroundStyle(.secondary)
                                }
                                Text(verbatim:row.title).lineLimit(1).truncationMode(.middle)
                                Spacer(minLength:0)
                            }
                            .padding(.leading,CGFloat(min(5,row.depth)*12+5)).padding(.vertical,5)
                            .background(active ? Color.teal.opacity(0.18) : .clear,in:RoundedRectangle(cornerRadius:5))
                            .contentShape(Rectangle())
                        }.buttonStyle(.plain).accessibilityLabel(row.title).help(row.id)
                        .contextMenu {
                            if let file = row.item {
                                Button("在访达中显示") { model.reveal(file.file) }
                                if let source = file.source { Button("显示维护源") { model.reveal(source) } }
                            }
                        }
                    }
                }
            }
        }.padding(12)
    }
}

private struct SyncChangeList:View {
    let preview:SyncPreview
    let plan:ResourceSyncPlan
    let result:ResourceStore.Package
    @State private var expanded:Int?
    var body:some View {
        ScrollView {
            LazyVStack(alignment:.leading,spacing:8) {
                ForEach(preview.lines.indices,id:\.self) { i in
                    Button { expanded = expanded == i ? nil : i } label: {
                        HStack(alignment:.top) {
                            Image(systemName:expanded == i ? "chevron.down" : "chevron.right").foregroundStyle(.secondary)
                            Text(verbatim:preview.lines[i]).multilineTextAlignment(.leading).frame(maxWidth:.infinity,alignment:.leading)
                        }.contentShape(Rectangle())
                    }.buttonStyle(.plain)
                    if expanded == i {
                        Text(verbatim:result.textChanges(preview.paths[i],from:i < preview.outgoing ? plan.remote : plan.local))
                            .font(.system(size:11,design:.monospaced)).textSelection(.enabled)
                            .padding(8).frame(maxWidth:.infinity,alignment:.leading)
                            .background(Color.secondary.opacity(0.08),in:RoundedRectangle(cornerRadius:6))
                    }
                    Divider()
                }
            }.padding(8)
        }.frame(width:490,height:225)
    }
}

private struct CloudLibraryView:View {
    @ObservedObject var model:LibraryModel
    @State private var repo = UserDefaults.standard.string(forKey:"resourceBackupRepo") ?? ""
    @State private var channel = ""
    @State private var allowed = Set<String>()
    @State private var editingList = false
    private var configuring:Bool { model.quickSettings || model.bindings[model.scope.id] == nil }
    private var checklist:some View {
        let local = Set(model.items.map(\.archiveName))
        let linked = Set(model.items.filter(\.linked).map(\.archiveName))
        let options = local.union(model.cloudRootNames).union(allowed).sorted()
        return VStack(alignment:.leading,spacing:8) {
            HStack {
                Text("同步白名单 · 已选 " + String(allowed.count)).font(.headline)
                Spacer()
                Button("全选本机现有项") { allowed.formUnion(local) }
                Button("清空") { allowed = [] }
            }
            ScrollView {
                LazyVStack(alignment:.leading,spacing:6) {
                    ForEach(options,id:\.self) { path in
                        Toggle(path + (linked.contains(path) ? "  ·  链接只读，可恢复副本" : local.contains(path) ? "" : "  ·  本机未安装"),isOn:Binding(get:{ allowed.contains(path) },set:{ on in
                            if on { allowed.insert(path) } else { allowed.remove(path) }
                        })).toggleStyle(.checkbox)
                    }
                    if options.isEmpty { Text("本机暂无可选资源，连接后可从云端选择。").foregroundStyle(.secondary) }
                }.frame(maxWidth:.infinity,alignment:.leading)
            }.frame(minHeight:65)
        }
    }
    var body:some View {
        let scope = model.scope
        VStack(alignment:.leading,spacing:14) {
            HStack {
                Label((configuring ? "GitHub 设置 · " : "GitHub 同步 · ") + scope.title,systemImage:"icloud").font(.title2.bold())
                Spacer()
                if model.syncing { ProgressView().controlSize(.small) }
                Button("完成") { model.cloudOpen = false }.keyboardShortcut(.cancelAction)
            }
            Text(scope.root.path).font(.caption.monospaced()).textSelection(.enabled)
            Divider()
            if !configuring, var binding = model.bindings[scope.id] {
                HStack {
                    VStack(alignment:.leading) {
                        Text(binding.repo).bold()
                        Text("频道 · " + binding.channel).font(.caption.monospaced()).foregroundStyle(.secondary)
                    }
                    Spacer()
                    if !editingList {
                        Button("白名单 · " + String(binding.allowedRoots.count)) {
                            allowed = binding.allowedRoots
                            editingList = true
                            Task { await model.loadCloudRoots() }
                        }
                        Button("预览并同步") { Task { await model.synchronize(scope) } }.buttonStyle(.borderedProminent).disabled(binding.allowedRoots.isEmpty)
                    }
                    Button("断开") { editingList = false; allowed = []; model.cloudRootNames = []; model.bind(scope,nil) }.help("仅停止本机同步，保留两端文件")
                }
                if editingList {
                    Text("链接和托管项可上传副本，不会被云端覆盖。保存后自动同步暂停，请先预览。").font(.callout)
                    checklist
                    HStack {
                        Button("取消") { editingList = false }
                        Button("保存白名单") {
                            let sources = model.store.linkSources(scope,allowing:allowed)
                            if !sources.isEmpty && !model.confirm("同步链接资源的只读副本？",sources.values.sorted().joined(separator:"\n"),"保存") { return }
                            binding.linkedSources = sources
                            binding.allowedRoots = allowed
                            binding.automatic = false
                            model.bind(scope,binding)
                            model.cloudStatus[scope.id] = "白名单已保存，自动同步已暂停"
                            editingList = false
                        }.buttonStyle(.borderedProminent)
                    }
                } else {
                    Toggle("启动后自动双向同步，每 5 分钟检查一次",isOn:Binding(get:{ binding.automatic },set:{ value in
                        if value && !model.confirm("启用选定范围的自动同步？","仅勾选的资源会自动同步，包括其新增子文件。需复核的上传会暂停，其他变更无需逐次确认。云端更新会覆盖本地未修改的文件。请确认仓库成员可信，并检查脚本和敏感内容。","启用") { return }
                        binding.automatic = value
                        model.bind(scope,binding)
                    })).toggleStyle(.switch).disabled(binding.allowedRoots.isEmpty)
                    if binding.allowedRoots.isEmpty { Text("同步已暂停。点「白名单」选择本机或云端资源。").foregroundStyle(.orange) }
                    Text("同一文件两端都改动时暂停。删除不会传播，缺失文件会补回。恢复会保留额外文件并同步到其他设备。").foregroundStyle(.secondary).font(.callout)
                    Divider()
                    HStack {
                        Text("云端版本").font(.headline)
                        Spacer()
                        Button("刷新") { Task { await model.versions() } }
                    }
                    ScrollView {
                        LazyVStack {
                            if model.cloudVersions.isEmpty && !model.syncing { Text("暂无同步版本，首次同步后在这里查看。").foregroundStyle(.secondary) }
                            ForEach(model.cloudVersions) { version in
                                HStack {
                                    Text(String(version.id.prefix(9))).font(.body.monospaced())
                                    Text(ISO8601DateFormatter().date(from:version.date)?.formatted() ?? version.date)
                                    if version.id == model.cloudVersions.first?.id { Text("最新").foregroundStyle(.teal) }
                                    if version.restored { Text("恢复").foregroundStyle(.secondary) }
                                    Spacer()
                                    Button("恢复到新目录") { Task { await model.restoreCopy(version) } }.disabled(binding.allowedRoots.isEmpty)
                                    Button("恢复此版") { Task { await model.synchronize(scope,restore:version) } }.disabled(binding.allowedRoots.isEmpty)
                                }.padding(.vertical,5)
                                Divider()
                            }
                            if model.moreVersions { Button("更早版本") { Task { await model.versions(more:true) } } }
                        }
                    }.frame(minHeight:90)
                }
            } else {
                HStack {
                    TextField("所有者/仓库名 或 https://github.com/…",text:$repo)
                        .accessibilityLabel("GitHub 私有仓库")
                    if model.availableRepos.isEmpty {
                        Button("读取私有仓库") { Task { await model.listPrivateRepositories() } }
                    } else {
                        Menu("选择仓库") {
                            Button("刷新可写私有仓库") { Task { await model.listPrivateRepositories() } }
                            ForEach(model.availableRepos,id:\.self) { name in
                                Button(name) { repo = name }
                            }
                        }.fixedSize()
                    }
                    Button("测试连接") { Task { await model.checkConnection(repo) } }.disabled(repo.isEmpty)
                }
                HStack {
                    TextField("同步频道，例如 project-one",text:$channel).accessibilityLabel("同步频道")
                    Menu("常用频道") {
                        ForEach(["codex","shared","claude"],id:\.self) { name in Button(name) { channel = name } }
                    }.fixedSize()
                }
                Text("使用本机 GitHub CLI 登录。多台电脑填写相同仓库和频道。仅同步勾选的资源及其子文件。保存时不上传，自动同步默认关闭。")
                    .font(.callout).foregroundStyle(.secondary)
                checklist
                HStack {
                    if let selected = model.selected {
                        Button("仅选当前资源") { allowed = [selected.archiveName] }
                    }
                    Spacer()
                    Button("保存同步设置") {
                        Task { await model.connect(repo,channel:channel,allowing:allowed) }
                    }.buttonStyle(.borderedProminent).disabled(!SyncBinding.valid(channel) || repo.isEmpty)
                }
            }
            Text(model.cloudStatus[scope.id] ?? "未上传任何内容").font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
        }.padding(22).frame(width:590,height:485).disabled(model.syncing).interactiveDismissDisabled(model.syncing)
        .task {
            model.cloudRootNames = []
            if let current = model.bindings[scope.id] {
                repo = current.repo
                channel = current.channel
                allowed = current.allowedRoots
            } else {
                channel = scope.project ? "" : scope.title == "共享" ? "shared" : scope.title.lowercased()
            }
            if !configuring { await model.versions() }
        }
    }
}
