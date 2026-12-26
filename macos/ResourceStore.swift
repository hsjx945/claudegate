import Foundation
import CryptoKit

struct ResourceError: LocalizedError {
    let errorDescription: String?
    init(_ text: String) { errorDescription = text }
}

struct ResourceScope: Identifiable, Hashable {
    let title: String
    let root: URL
    let project: Bool
    var id: String { root.path }
    var skills: URL { root.appendingPathComponent(project ? ".agents/skills" : "skills") }
}

struct ResourceItem: Identifiable, Hashable {
    let scope: ResourceScope
    let name: String
    let skill: Bool
    let file: URL
    let source: URL?
    let linked: Bool
    var id: String { file.path }
    var archiveName: String { skill ? "skills/" + name : name }
    var label: String { source != nil ? "Tiny 托管" : linked ? "链接 · 只读" : scope.title }
}

struct ResourceStore {
    let home: URL
    private let fm = FileManager.default
    private let limit = 256 * 1024 * 1024
    private let maxFiles = 24000
    private let rules = ["AGENTS.md", "AGENTS.override.md"]
    private let excluded = Set([".git", ".svn", ".venv", "node_modules", "__pycache__", ".DS_Store", ".cache", "venv", "dist-cache", "projects"])
    struct Package {
        var files = [String:Data]()
        var executable = Set<String>()
        var bytes = 0
        var omitted = 0
        var roots: [String] {
            Set(files.keys.map { key in
                key.hasPrefix("skills/") ? key.split(separator:"/").prefix(2).joined(separator:"/") : key
            }).sorted()
        }
    }
    var global: [ResourceScope] {
        [("Codex", ".codex"), ("共享", ".agents"), ("Claude", ".claude")].map {
            ResourceScope(title: $0.0, root: home.appendingPathComponent($0.1), project: false)
        }
    }
    var backups: URL { home.appendingPathComponent(".claudeban/resource-history") }
    private var tiny: URL? {
        let state = home.appendingPathComponent(".codex/.tiny-install-state.json")
        guard let data = try? Data(contentsOf: state),
              let info = try? JSONSerialization.jsonObject(with: data) as? [String:Any],
              let path = info["repo_source"] as? String, path.hasPrefix("/") else { return nil }
        return URL(fileURLWithPath: path)
    }
    private func exists(_ url: URL) -> Bool {
        fm.fileExists(atPath: url.path) || (try? fm.destinationOfSymbolicLink(atPath: url.path)) != nil
    }
    func list(_ scope: ResourceScope) -> [ResourceItem] {
        var items = [ResourceItem]()
        let repo = tiny
        func add(_ file: URL, _ name: String, _ skill: Bool) {
            let actual = file.resolvingSymlinksInPath()
            let linked = actual.path != file.standardizedFileURL.path || (try? fm.destinationOfSymbolicLink(atPath: file.path)) != nil
            let owned = actual.path.hasPrefix(home.appendingPathComponent(".codex/.tiny-releases/").path + "/")
            let source = owned ? repo?.appendingPathComponent(skill ? "portable/skills/owned/" + name + "/SKILL.md" : name) : nil
            items.append(ResourceItem(scope:scope, name:name, skill:skill, file:file, source:source, linked:linked || owned))
        }
        for name in rules {
            let file = scope.root.appendingPathComponent(name)
            if exists(file) { add(file, name, false) }
        }
        for name in ((try? fm.contentsOfDirectory(atPath: scope.skills.path)) ?? []).sorted() where !name.hasPrefix(".") {
            let file = scope.skills.appendingPathComponent(name).appendingPathComponent("SKILL.md")
            if exists(file) || ((try? fm.destinationOfSymbolicLink(atPath: file.deletingLastPathComponent().path)) != nil && !fm.fileExists(atPath:file.deletingLastPathComponent().path)) {
                add(file, name, true)
            }
        }
        return items
    }

    private func data(_ url: URL, max: Int) throws -> Data {
        let attr = try fm.attributesOfItem(atPath: url.path)
        guard attr[.type] as? FileAttributeType == .typeRegular,
              let size = attr[.size] as? Int, size <= max else { throw ResourceError("仅支持大小在限制内的普通文件") }
        let value = try Data(contentsOf: url)
        guard value.count == size else { throw ResourceError("文件已变化，请刷新") }
        return value
    }
    func documents(_ root: ResourceItem) -> [ResourceItem] {
        guard root.skill else { return [root] }
        let base = root.file.deletingLastPathComponent()
        let resolved = base.resolvingSymlinksInPath()
        var result = [root]
        func visit(_ folder: URL, _ path: String) {
            guard result.count < maxFiles, folder.resolvingSymlinksInPath().path == (path.isEmpty ? resolved.path : resolved.path + "/" + path),
                  let entries = try? fm.contentsOfDirectory(at:folder, includingPropertiesForKeys:[.isSymbolicLinkKey,.isRegularFileKey,.isDirectoryKey]) else { return }
            for entry in entries where result.count < maxFiles {
                let part = entry.lastPathComponent
                let relative = path.isEmpty ? part : path + "/" + part
                guard relative != "SKILL.md", !excluded.contains(part),
                      (try? check(root.archiveName + "/" + relative)) != nil,
                      let info = try? entry.resourceValues(forKeys:[.isSymbolicLinkKey,.isRegularFileKey,.isDirectoryKey]),
                      info.isSymbolicLink != true else { continue }
                if info.isDirectory == true { visit(entry, relative) }
                else if info.isRegularFile == true {
                    result.append(ResourceItem(scope:root.scope, name:relative, skill:true, file:base.appendingPathComponent(relative),
                        source:root.source?.deletingLastPathComponent().appendingPathComponent(relative), linked:root.linked))
                }
            }
        }
        visit(resolved,"")
        return [root] + result.dropFirst().sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    func createDocument(_ root:ResourceItem, path:String) throws -> ResourceItem {
        try check(root.archiveName + "/" + path)
        let components = path.components(separatedBy:"/")
        guard root.skill, editable(root), !components.contains(where:excluded.contains),
              components.first != "SKILL.md" else { throw ResourceError("请检查技能路径或维护源。") }
        let base = root.file.deletingLastPathComponent()
        var dir = base
        for part in components.dropLast() {
            dir.appendPathComponent(part)
            if !exists(dir) { try fm.createDirectory(at:dir,withIntermediateDirectories:false) }
            guard dir.resolvingSymlinksInPath().path == dir.path,
                  try fm.attributesOfItem(atPath:dir.path)[.type] as? FileAttributeType == .typeDirectory else {
                throw ResourceError("不能写入链接目录。")
            }
        }
        let file = base.appendingPathComponent(path)
        guard !exists(file) else { throw ResourceError("文件已存在。") }
        try Data().write(to:file,options:.withoutOverwriting)
        return ResourceItem(scope:root.scope,name:path,skill:true,file:file,source:nil,linked:false)
    }
    private func editable(_ item: ResourceItem) -> Bool {
        guard !item.linked, item.file.resolvingSymlinksInPath().path == item.file.path else { return false }
        for root in list(item.scope) where !root.linked {
            if root == item { return true }
            if root.skill && item.file.path.hasPrefix(root.file.deletingLastPathComponent().path + "/") {
                return documents(root).contains(item)
            }
        }
        return false
    }

    func read(_ item: ResourceItem) throws -> String {
        let raw = try data(item.file.resolvingSymlinksInPath(), max: 2_097_152)
        guard !raw.contains(0), let text = String(data: raw, encoding: .utf8) else { throw ResourceError("文件不是 UTF-8 文本") }
        return text
    }
    private func history(_ item: ResourceItem) -> URL {
        backups.appendingPathComponent(SHA256.hash(data:Data(item.id.utf8)).map { String(format:"%02x",$0) }.joined())
    }
    func versions(_ item: ResourceItem) -> [URL] {
        ((try? fm.contentsOfDirectory(at: history(item), includingPropertiesForKeys:nil)) ?? [])
            .filter { $0.pathExtension == "md" }.sorted { $0.path > $1.path }
    }
    func save(_ item: ResourceItem, old: String, new: String) throws {
        guard editable(item), !new.utf8.contains(0), !new.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty,
              new.utf8.count <= 2_097_152, try read(item).utf8.elementsEqual(old.utf8) else {
            throw ResourceError("文件只读、已变化或内容无效。请刷新后检查。")
        }
        let dir = history(item)
        guard dir.resolvingSymlinksInPath().path == dir.path else { throw ResourceError("备份路径异常") }
        try fm.createDirectory(at:dir,withIntermediateDirectories:true,attributes:[.posixPermissions:0o700])
        let stamp = String(Int(Date().timeIntervalSince1970 * 1000))
        let backup = dir.appendingPathComponent(stamp + ".md")
        try Data(old.utf8).write(to:backup,options:.withoutOverwriting)
        try fm.setAttributes([.posixPermissions:0o600], ofItemAtPath:backup.path)
        let mode = (try fm.attributesOfItem(atPath:item.file.path)[.posixPermissions] as? NSNumber)?.intValue ?? 0o600
        let stage = item.file.deletingLastPathComponent().appendingPathComponent("." + UUID().uuidString)
        defer { try? fm.removeItem(at:stage) }
        guard fm.createFile(atPath:stage.path,contents:Data(new.utf8),attributes:[.posixPermissions:mode & 0o777]),
              editable(item), try read(item).utf8.elementsEqual(old.utf8),
              rename(stage.path,item.file.path) == 0 else { throw ResourceError("保存失败，请刷新后重试。") }
    }

    private func check(_ name: String) throws {
        let parts = name.components(separatedBy:"/")
        guard !name.contains("\\"), !name.contains(":"), name.utf8.count <= 1024, parts.count <= 24,
              parts.allSatisfy({ !$0.isEmpty && !$0.hasPrefix(".") && $0.utf8.count <= 240 &&
                !$0.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) }),
              rules.contains(name) || (parts.count >= 3 && parts[0] == "skills") else {
            throw ResourceError("压缩包包含不支持的路径，请使用 AGENTS.md 或 skills/名称/SKILL.md 结构。")
        }
        for part in parts {
            let lower = part.lowercased()
            if ["auth.json","credentials.json","cookies.json","id_rsa","id_ed25519","token.json","secrets.json","credentials","node_modules"].contains(lower) ||
                ["pem","p12","key","pfx","sqlite","db","log","pyc"].contains((lower as NSString).pathExtension) {
                throw ResourceError("文件含敏感或不支持的类型，已停止")
            }
        }
    }
    private func append(_ value: Data, name: String, package: inout Package) throws {
        try check(name)
        guard package.bytes + value.count <= limit, package.files.count < maxFiles,
              package.files[name] == nil else { throw ResourceError("包内有重复条目或超出 256 MiB / 24000 文件限制") }
        if !value.contains(0), Package.credentialRisk(data:value,path:name) == .block {
            throw ResourceError("检测到疑似凭据，已拦截 " + name + "。请清理后重试。")
        }
        package.bytes += value.count
        package.files[name] = value
    }

    func prepareExport(_ items: [ResourceItem]) throws -> (Package, [String]) {
        if items.count < 2 { return (try pack(items), []) }
        var output = Package()
        var skipped = [String]()
        for item in items {
            do {
                let part = try pack([item])
                guard output.bytes + part.bytes <= limit, output.files.count + part.files.count <= maxFiles else {
                    throw ResourceError("超出单包限制，请单独导出")
                }
                output.files.merge(part.files) { first, _ in first }
                output.executable.formUnion(part.executable)
                output.bytes += part.bytes
                output.omitted += part.omitted
            } catch { skipped.append(item.name + " · " + error.localizedDescription) }
        }
        guard !output.files.isEmpty else { throw ResourceError("无可安全导出的资源，请检查链接和内容。") }
        try validate(output)
        return (output, skipped)
    }

    func pack(_ items: [ResourceItem]) throws -> Package {
        var package = Package()
        for item in items {
            if !item.skill {
                try append(data(item.file.resolvingSymlinksInPath(),max:2_097_152),name:item.name,package:&package)
                continue
            }
            let base = item.file.deletingLastPathComponent().resolvingSymlinksInPath()
            guard fm.fileExists(atPath:item.file.path) else { throw ResourceError("请选择包含 SKILL.md 的技能目录") }
            func visit(_ folder: URL, _ prefix: String) throws {
                for entry in try fm.contentsOfDirectory(at:folder,includingPropertiesForKeys:nil) {
                    let part = entry.lastPathComponent
                    let name = prefix + "/" + part
                    if excluded.contains(part) || part.hasPrefix(".") { package.omitted += 1; continue }
                    let info = try entry.resourceValues(forKeys:[.isDirectoryKey,.isSymbolicLinkKey,.isExecutableKey])
                    guard info.isSymbolicLink != true else { throw ResourceError("Skill 内有链接，已停止导出以防带出外部文件。") }
                    try check(name)
                    if info.isDirectory == true { try visit(entry,name) }
                    else {
                        try append(data(entry,max:limit-package.bytes),name:name,package:&package)
                        if info.isExecutable == true { package.executable.insert(name) }
                    }
                }
            }
            try visit(base,item.archiveName)
        }
        try validate(package)
        return package
    }

    private func validate(_ package: Package) throws {
        guard !package.files.isEmpty else { throw ResourceError("没有可导入的文件") }
        var seen = Set<String>()
        for key in package.files.keys {
            guard seen.insert(key.lowercased()).inserted else { throw ResourceError("文件名大小写冲突") }
        }
        for root in package.roots {
            let key = root.hasPrefix("skills/") ? root + "/SKILL.md" : root
            guard let file = package.files[key], file.count <= 2_097_152,
                  let text = String(data:file,encoding:.utf8), !text.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty
            else { throw ResourceError("缺少有效的 SKILL.md 或 AGENTS.md") }
        }
    }

    func load(_ url: URL) throws -> Package {
        var result = Package()
        if url.hasDirectoryPath {
            let folder = url.resolvingSymlinksInPath()
            let item = ResourceItem(scope:global[0],name:folder.lastPathComponent,skill:true,
                                    file:folder.appendingPathComponent("SKILL.md"),source:nil,linked:false)
            return try pack([item])
        }
        if url.pathExtension.lowercased() == "md" {
            let name = url.lastPathComponent == "SKILL.md" ? "skills/" + url.deletingLastPathComponent().lastPathComponent + "/SKILL.md" : url.lastPathComponent
            try append(data(url,max:2_097_152),name:name,package:&result)
        } else {
            guard let archive = archive_read_new() else { throw ResourceError("无法打开压缩包") }
            defer { archive_read_free(archive) }
            guard archive_read_support_format_zip(archive) == 0, archive_read_open_filename(archive,url.path,16384) == 0 else {
                throw ResourceError("无法读取 ZIP")
            }
            var entry: OpaquePointer?
            var count = 0
            while true {
                let status = archive_read_next_header(archive,&entry)
                if status == 1 { break }
                count += 1
                guard status == 0, count <= maxFiles * 2, let e = entry,
                      let ptr = archive_entry_pathname_utf8(e), let name = String(validatingUTF8:ptr) else {
                    throw ResourceError("压缩包损坏或名称编码无效")
                }
                if archive_entry_filetype(e) == 0o040000 { continue }
                guard archive_entry_filetype(e) == 0o100000, archive_entry_hardlink(e) == nil else { throw ResourceError("不允许压缩包内的链接或设备文件") }
                try check(name)
                let size = archive_entry_size(e)
                guard size >= 0 && size <= limit - result.bytes else { throw ResourceError("解压后超过 256 MiB") }
                var value = Data()
                var buffer = [UInt8](repeating:0,count:32768)
                while true {
                    let len = archive_read_data(archive,&buffer,32768)
                    if len == 0 { break }
                    guard len > 0, value.count + len <= size else { throw ResourceError("ZIP 数据损坏") }
                    value.append(contentsOf:buffer.prefix(len))
                }
                guard value.count == size else { throw ResourceError("ZIP 文件长度不匹配") }
                try append(value,name:name,package:&result)
                if archive_entry_perm(e) & 0o111 != 0 { result.executable.insert(name) }
            }
        }
        try validate(result)
        return result
    }

    private func write(_ package: Package, to stage: URL) throws {
        for (name,value) in package.files {
            try check(name)
            let file = stage.appendingPathComponent(name)
            try fm.createDirectory(at:file.deletingLastPathComponent(),withIntermediateDirectories:true)
            try value.write(to:file,options:.withoutOverwriting)
            try fm.setAttributes([.posixPermissions:package.executable.contains(name) ? 0o700 : 0o600],ofItemAtPath:file.path)
        }
    }
    func export(_ package: Package, to url: URL) throws {
        guard url.pathExtension.lowercased() == "zip" else { throw ResourceError("请使用 ZIP 扩展名") }
        let stage = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at:stage,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
        defer { try? fm.removeItem(at:stage) }
        try write(package,to:stage)
        let zip = Process()
        zip.currentDirectoryURL = stage
        zip.executableURL = URL(fileURLWithPath:"/usr/bin/zip")
        zip.arguments = ["-q","-X","-r","resource.zip"] + Array(Set(package.roots.map { String($0.split(separator:"/")[0]) })).sorted()
        zip.environment = ["LANG":"en_US.UTF-8"]
        try zip.run()
        zip.waitUntilExit()
        guard zip.terminationStatus == 0 else { throw ResourceError("压缩失败") }
        let output = stage.appendingPathComponent("resource.zip")
        let verified = try load(output)
        guard verified.files == package.files, verified.executable == package.executable else { throw ResourceError("导出内容复核失败") }
        try Data(contentsOf:output).write(to:url,options:.atomic)
    }

    func destination(_ root: String, _ scope: ResourceScope) -> URL {
        root.hasPrefix("skills/") ? scope.skills.appendingPathComponent(String(root.dropFirst(7))) : scope.root.appendingPathComponent(root)
    }
    func conflicts(_ package: Package, _ scope: ResourceScope) -> [String] {
        package.roots.filter { exists(destination($0,scope)) }
    }
    func install(_ package: Package, into scope: ResourceScope, skipping: Set<String>) throws -> Int {
        try validate(package)
        let selected = package.roots.filter { !skipping.contains($0) }
        guard !selected.isEmpty else { return 0 }
        guard !scope.root.path.contains("/.tiny-releases/"),
              scope.root.resolvingSymlinksInPath().path == scope.root.path else { throw ResourceError("目标目录为链接，请选择真实目录") }
        if selected.contains(where: { $0.hasPrefix("skills/") }) {
            for folder in [scope.skills.deletingLastPathComponent(),scope.skills] {
                guard !exists(folder) || folder.resolvingSymlinksInPath().path == folder.path &&
                    (try? fm.destinationOfSymbolicLink(atPath:folder.path)) == nil else { throw ResourceError("目标技能目录包含链接") }
            }
        }
        try fm.createDirectory(at:scope.root,withIntermediateDirectories:true)
        let stage = scope.root.appendingPathComponent(".claudegate-" + UUID().uuidString)
        try fm.createDirectory(at:stage,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
        defer { try? fm.removeItem(at:stage) }
        try write(package,to:stage)
        var moved = [(URL,URL)]()
        do {
            for name in selected {
                let target = destination(name,scope)
                guard !exists(target) else { throw ResourceError("目标在预览后发生变化，请重新导入") }
                try fm.createDirectory(at:target.deletingLastPathComponent(),withIntermediateDirectories:true)
                let from = stage.appendingPathComponent(name)
                try fm.moveItem(at:from,to:target)
                moved.append((target,from))
            }
            return moved.count
        } catch {
            for (target,from) in moved.reversed() { try? fm.moveItem(at:target,to:from) }
            throw error
        }
    }
}

struct ResourceSyncPlan {
    let scope: ResourceScope
    let cloud: CloudRepository
    let local: ResourceStore.Package
    let remote: ResourceStore.Package
    let untouched: ResourceStore.Package
    let previous: String?
    let latest: String?
    let restore: String?
    let conflicts: [String]
    let merged: ResourceStore.Package
    func resolved(_ preferCloud:Bool?) throws -> ResourceStore.Package {
        guard conflicts.isEmpty || preferCloud != nil else { throw ResourceError("两端都已修改，请处理冲突。") }
        var result = merged
        if preferCloud == true { for path in conflicts { result.take(path,from:remote) } }
        guard Set(result.roots).isSubset(of:cloud.binding.allowedRoots) else { throw ResourceError("存在白名单外资源，已停止。") }
        return result
    }
    var incoming: Int { merged.changed(from:local).count }
    var outgoing: Int { merged.changed(from:remote).count }
}

extension ResourceStore.Package {
    func selecting(_ roots:Set<String>, inverted:Bool = false) -> Self {
        var result = Self()
        for path in files.keys {
            let root = path.hasPrefix("skills/") ? path.split(separator:"/").prefix(2).joined(separator:"/") : path
            if roots.contains(root) != inverted { result.take(path,from:self) }
        }
        return result
    }
    var fingerprints: [String:String] {
        files.mapValues { SHA256.hash(data:$0).map { String(format:"%02x",$0) }.joined() }
            .merging(Dictionary(uniqueKeysWithValues:executable.map { ($0,"+x") }),uniquingKeysWith:+)
    }
    func changed(from other:Self) -> [String] {
        files.keys.filter { files[$0] != other.files[$0] || executable.contains($0) != other.executable.contains($0) }.sorted()
    }
    mutating func take(_ path:String, from package:Self) {
        bytes -= files[path]?.count ?? 0
        files[path] = package.files[path]
        bytes += files[path]?.count ?? 0
        if package.executable.contains(path) { executable.insert(path) } else { executable.remove(path) }
    }
}

extension ResourceStore {
    private struct Baseline: Codable {
        let commit:String
        let hashes:[String:String]
        let allowed:Set<String>?
    }
    private func stateFile(_ scope:ResourceScope, _ binding:SyncBinding) -> URL {
        let key = "\(binding.repositoryID)/\(binding.channel)/" + scope.id
        let digest = SHA256.hash(data:Data(key.utf8)).map { String(format:"%02x",$0) }.joined()
        return backups.appendingPathComponent("sync/" + digest + "/base.json")
    }
    func linkSources(_ scope:ResourceScope, allowing:Set<String>) -> [String:String] {
        var sources = [String:String]()
        for item in list(scope) where item.linked && allowing.contains(item.archiveName) {
            sources[item.archiveName] = item.file.resolvingSymlinksInPath().path
        }
        return sources
    }
    func syncLocal(_ scope:ResourceScope, allowing:Set<String>, linkedSources:[String:String] = [:]) throws -> Package {
        guard scope.root.resolvingSymlinksInPath().path == scope.root.path,
              !scope.root.path.contains("/.tiny-releases/"),
              scope.skills.resolvingSymlinksInPath().path == scope.skills.path else {
            throw ResourceError("请选择非链接、非托管的同步范围。")
        }
        if exists(scope.skills) { _ = try fm.contentsOfDirectory(atPath:scope.skills.path) }
        guard linkSources(scope,allowing:allowing) == linkedSources else {
            throw ResourceError("链接目标已改变。请在 GitHub 设置中核对资源并重新保存。")
        }
        let resources = list(scope).filter { allowing.contains($0.archiveName) }
        var package = Package()
        for root in resources {
            do {
                let part = try pack([root])
                guard package.bytes + part.bytes <= limit, package.files.count + part.files.count <= maxFiles else {
                    throw ResourceError("合计超过大小或数量限制。")
                }
                package.files.merge(part.files) { a,_ in a }
                package.bytes += part.bytes
                package.executable.formUnion(part.executable)
            } catch { throw ResourceError(root.name + " · " + error.localizedDescription + " 请检查或排除该项。") }
        }
        if !package.files.isEmpty { try validate(package) }
        return package
    }
    func withArchive<T>(_ action:(URL)throws->T) throws -> T {
        let folder = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at:folder,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
        defer { try? fm.removeItem(at:folder) }
        return try action(folder.appendingPathComponent("snapshot.zip"))
    }
    private func unpackCloud(_ data:Data) throws -> Package {
        try withArchive { file in
            try data.write(to:file)
            let package = try load(file)
            guard !package.files.keys.contains(where:{ $0.components(separatedBy:"/").dropFirst(2).contains(where:excluded.contains) })
                else { throw ResourceError("云端包含排除目录，已暂停。") }
            return package
        }
    }
    private final class EntryDownload: Operation, @unchecked Sendable {
        let cloud:CloudRepository
        let path:String
        let item:CloudIndex.Entry
        private(set) var response:Result<Data,Error>?
        init(cloud:CloudRepository,path:String,item:CloudIndex.Entry) {
            self.cloud = cloud
            self.path = path
            self.item = item
        }
        override func main() {
            response = Result { try cloud.readEntry(item) }
        }
    }
    func cloudSnapshot(_ cloud:CloudRepository, _ version:CloudVersion, reusing local:Package = Package()) throws -> (Package,String) {
        let (data,sha) = try cloud.download(version)
        if data.starts(with:[0x50,0x4b]) { return (try unpackCloud(data),sha) }
        let index = try CloudIndex.decode(data)
        guard index.format == "DevDock/2", index.entries.count <= maxFiles else { throw ResourceError("云端索引格式异常") }
        var package = Package()
        var total = 0
        for (path,item) in index.entries {
            try check(path)
            guard !path.components(separatedBy:"/").dropFirst(2).contains(where:excluded.contains),
                  item.size >= 0, item.size <= limit-total,
                  item.digest.count == 64, item.inline == nil || item.blobs.isEmpty else { throw ResourceError("云端文件超限或包含排除目录") }
            total += item.size
        }
        let fingerprints = local.fingerprints
        let pending = index.entries.filter { $0.value.inline == nil && fingerprints[$0.key]?.hasPrefix($0.value.digest) != true }
        let jobs = pending.map { EntryDownload(cloud:cloud,path:$0.key,item:$0.value) }
        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = 3
        queue.addOperations(jobs,waitUntilFinished:true)
        for job in jobs {
            guard let response = job.response else { throw ResourceError("云端下载中止") }
            try append(try response.get(),name:job.path,package:&package)
        }
        for (path,item) in index.entries {
            if package.files[path] == nil {
                guard let value = item.inline ?? local.files[path] else { throw ResourceError("缺少云端文件") }
                try append(value,name:path,package:&package)
            }
            guard let value = package.files[path], value.count == item.size, CloudIndex.digest(value) == item.digest else {
                throw ResourceError("云端文件完整性验证失败")
            }
            if item.executable { package.executable.insert(path) }
        }
        try validate(package)
        return (package,sha)
    }

    func restoreCopy(_ cloud:CloudRepository,version:CloudVersion,to destination:URL,project:Bool) throws -> Int {
        let package = try cloudSnapshot(cloud,version).0.selecting(cloud.binding.allowedRoots)
        guard !package.files.isEmpty else { throw ResourceError("此版本中没有选定的资源。") }
        guard destination.resolvingSymlinksInPath().path == destination.path else { throw ResourceError("目标不能为链接。") }
        try fm.createDirectory(at:destination,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
        return try install(package,into:ResourceScope(title:"恢复副本",root:destination,project:project),skipping:[])
    }
    func cloudRoots(_ cloud:CloudRepository) throws -> [String] {
        guard let head = try cloud.history(count:1).first else { return [] }
        let (data,_) = try cloud.download(head)
        if data.starts(with:[0x50,0x4b]) { return try unpackCloud(data).roots }
        let index = try CloudIndex.decode(data)
        guard index.format == "DevDock/2", index.entries.count <= maxFiles else { throw ResourceError("云端索引格式异常") }
        return try Set(index.entries.keys.map { path in
            try check(path)
            return path.hasPrefix("skills/") ? path.split(separator:"/").prefix(2).joined(separator:"/") : path
        }).sorted()
    }
    func planSync(_ scope:ResourceScope, cloud:CloudRepository, restore:CloudVersion? = nil) throws -> ResourceSyncPlan {
        let allowed = cloud.binding.allowedRoots
        guard !allowed.isEmpty else { throw ResourceError("请先勾选同步白名单。") }
        let local = try syncLocal(scope,allowing:allowed,linkedSources:cloud.binding.linkedSources)
        let baseURL = stateFile(scope,cloud.binding)
        let base = exists(baseURL) ? try JSONDecoder().decode(Baseline.self,from:Data(contentsOf:baseURL)) : nil
        let latest = try cloud.history(count:1).first
        let here = local.fingerprints
        var remote = Package()
        var untouched = Package()
        var previous:String?
        if let latest {
            if restore == nil, base?.allowed == allowed, base?.commit == latest.id, base?.hashes == here {
                remote = local
            } else {
                let (snapshot,sha) = try cloudSnapshot(cloud,latest,reusing:local)
                remote = snapshot.selecting(allowed)
                untouched = snapshot.selecting(allowed,inverted:true)
                previous = sha
            }
        } else if base != nil { throw ResourceError("云端历史已消失，请检查默认分支。") }
        let source:Package
        if let restore { source = try cloudSnapshot(cloud,restore,reusing:remote).0.selecting(allowed) }
        else { source = remote }
        var merged = local
        var conflicts = [String]()
        let there = remote.fingerprints
        // Missing files are recovered, never interpreted as a request to delete.
        for path in remote.files.keys {
            if here[path] == nil || here[path] == base?.hashes[path] {
                merged.take(path,from:remote)
            } else if here[path] != there[path], there[path] != base?.hashes[path], restore == nil {
                conflicts.append(path)
            }
        }
        if restore != nil {
            for path in source.files.keys { merged.take(path,from:source) }
        }
        // Links can supply a snapshot, but incoming files must never follow them.
        let protected = Set(list(scope).filter(\.linked).map { $0.archiveName.lowercased() })
        for path in merged.changed(from:local) + conflicts {
            let root = path.hasPrefix("skills/") ? path.split(separator:"/").prefix(2).joined(separator:"/") : path
            if protected.contains(root.lowercased()) {
                throw ResourceError("链接或托管项不能原地覆盖。请选择「恢复到新目录」后在维护源核对：" + root)
            }
        }
        if !merged.files.isEmpty { try validate(merged) }
        return ResourceSyncPlan(scope:scope,cloud:cloud,local:local,remote:remote,untouched:untouched,previous:previous,
            latest:latest?.id,restore:restore?.id,conflicts:conflicts.sorted(),merged:merged)
    }

    private func syncDestination(_ path:String, scope:ResourceScope) throws -> URL {
        try check(path)
        let url = path.hasPrefix("skills/") ? scope.skills.appendingPathComponent(String(path.dropFirst(7))) : scope.root.appendingPathComponent(path)
        var parent = url
        while parent.path != scope.root.path {
            guard parent.path.hasPrefix(scope.root.path + "/"), (try? fm.destinationOfSymbolicLink(atPath:parent.path)) == nil else {
                throw ResourceError("同步目标包含链接。")
            }
            parent.deleteLastPathComponent()
        }
        guard url.resolvingSymlinksInPath().path == url.path else { throw ResourceError("目标路径已改变。") }
        return url
    }

    func applySync(_ plan:ResourceSyncPlan, preferCloud:Bool? = nil) throws -> String {
        let result = try plan.resolved(preferCloud)
        guard !result.files.isEmpty else { return "两端暂无资源" }
        guard result.bytes <= limit, result.files.count <= maxFiles else { throw ResourceError("合并后超出资源包限制。") }
        try validate(result)
        let scope = plan.scope
        let incoming = result.changed(from:plan.local)
        let outgoing = result.changed(from:plan.remote)
        let base = stateFile(scope,plan.cloud.binding)
        let dir = base.deletingLastPathComponent()
        guard dir.resolvingSymlinksInPath().path == dir.path else { throw ResourceError("同步记录路径异常。") }
        if incoming.isEmpty && outgoing.isEmpty && plan.restore == nil && exists(base),
           let saved = try? JSONDecoder().decode(Baseline.self,from:Data(contentsOf:base)),
           saved.allowed == plan.cloud.binding.allowedRoots, saved.commit == plan.latest, saved.hashes == result.fingerprints { return "已是最新版本" }
        try fm.createDirectory(at:dir,withIntermediateDirectories:true,attributes:[.posixPermissions:0o700])
        let changed = ResourceError("本机文件在同步期间变化，请重试。")
        func verifyLocal() throws {
            guard try syncLocal(scope,allowing:plan.cloud.binding.allowedRoots,linkedSources:plan.cloud.binding.linkedSources).fingerprints == plan.local.fingerprints else { throw changed }
        }
        try verifyLocal()
        for path in incoming {
            let url = try syncDestination(path,scope:scope)
            guard exists(url) == (plan.local.files[path] != nil) else { throw changed }
        }
        if !incoming.isEmpty && !plan.local.files.isEmpty {
            try export(plan.local,to:dir.appendingPathComponent(UUID().uuidString + ".zip"))
        }
        var commit = plan.latest
        if !outgoing.isEmpty {
            // Retain unrelated cloud entries byte-for-byte
            // without ever taking their contents from the local filesystem.
            var snapshot = result
            for path in plan.untouched.files.keys { snapshot.take(path,from:plan.untouched) }
            guard snapshot.bytes <= limit, snapshot.files.count <= maxFiles else { throw ResourceError("合并后超出资源包限制。") }
            try validate(snapshot)
            try snapshot.scanUpload()
            if snapshot.bytes > CloudRepository.maximum {
                try verifyLocal()
                commit = try plan.cloud.publish(snapshot, previous:plan.previous, restoring:plan.restore)
            } else {
                let archive = try withArchive { url -> Data in
                    try export(snapshot,to:url)
                    return try Data(contentsOf:url)
                }
                try verifyLocal()
                if archive.count > CloudRepository.maximum {
                    commit = try plan.cloud.publish(snapshot,previous:plan.previous,restoring:plan.restore)
                } else {
                    commit = try plan.cloud.put(archive,previous:plan.previous,restoring:plan.restore)
                }
            }
        } else if !incoming.isEmpty {
            guard try plan.cloud.history(count:1).first?.id == commit else { throw ResourceError("云端已有变化，请重试。") }
        }
        guard let commit else { throw ResourceError("无法确认云端版本。") }
        try verifyLocal()
        try applyIncoming(incoming, result:result, plan:plan)
        let saved = Baseline(commit:commit,hashes:result.fingerprints,allowed:plan.cloud.binding.allowedRoots)
        try JSONEncoder().encode(saved).write(to:base,options:.atomic)
        return (plan.restore == nil ? "同步完成" : "恢复完成") + " · 下载 \(incoming.count) · 上传 \(outgoing.count) · " + String(commit.prefix(8))
    }

    private func applyIncoming(_ paths:[String], result:Package, plan:ResourceSyncPlan) throws {
        guard !paths.isEmpty else { return }
        let scope = plan.scope
        try fm.createDirectory(at:scope.root,withIntermediateDirectories:true)
        let stage = scope.root.appendingPathComponent(".devdock-" + UUID().uuidString)
        try fm.createDirectory(at:stage,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
        var moves = [(URL,URL,Bool)]()
        var keep = false
        defer { if !keep { try? fm.removeItem(at:stage) } }
        do {
            try write(result,to:stage)
            for path in paths {
                let dest = try syncDestination(path,scope:scope)
                let file = stage.appendingPathComponent(path)
                try fm.createDirectory(at:dest.deletingLastPathComponent(),withIntermediateDirectories:true)
                let replace = plan.local.files[path] != nil
                guard renamex_np(file.path,dest.path,UInt32(replace ? RENAME_SWAP : RENAME_EXCL)) == 0 else {
                    throw ResourceError("本地写入冲突，已停止同步。")
                }
                moves.append((file,dest,replace))
                if replace {
                    guard try data(file,max:limit) == plan.local.files[path],
                          fm.isExecutableFile(atPath:file.path) == plan.local.executable.contains(path) else {
                        throw ResourceError("文件在写入期间发生变化。")
                    }
                }
            }
        } catch {
            for (file,dest,replace) in moves.reversed() {
                if renamex_np(dest.path,file.path,UInt32(replace ? RENAME_SWAP : RENAME_EXCL)) != 0 { keep = true }
            }
            if keep { throw ResourceError("回滚不完整，请检查 " + stage.path) }
            throw error
        }
    }
}

// Findings contain only a relative path and a category. Never print a matched value.
extension ResourceStore.Package {
    private static let credential = try! NSRegularExpression(pattern:
        #"(?i)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\b(?:sk-|gh[opusr]_|github_pat_|xox[baprs]-)[a-z0-9_-]{20,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\beyJ[\w-]{12,}\.eyJ[\w-]{12,}\.[\w-]+|https?://[^\s/:@]{1,128}:[^\s/@]{3,}@|\bbearer\s+[a-z0-9_.+/=-]{12,}|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret[_-]?key|private[_-]?key|auth[_-]?token|secret|token)["']?\s*[:=]\s*["']?[a-z0-9_./+=-]{12,}|\b(?:cookie|set-cookie)\s*:\s*[^\s=;]+=[^\s;]{8,}"#)
    private static let privateInfo = try! NSRegularExpression(pattern:
        #"(?i)/Users/[^/\s]+/|/Volumes/|/home/[^/\s]+/|[a-z]:\\Users\\|https?://[\w.-]+\.(?:feishu\.cn|larksuite\.com)/(?:docx|wiki|base|sheets)/[a-z0-9]{12,}|\b192\.168\.\d+\.\d+\b|\b[\w.+-]{1,64}@(?!example\.)[\w.-]+\.[a-z]{2,}\b|(?<!\d)1[3-9]\d{9}(?!\d)"#)
    private static func matches(_ expression:NSRegularExpression,_ text:String) -> Bool {
        expression.firstMatch(in:text,range:NSRange(text.startIndex...,in:text)) != nil
    }
    enum Risk: Int { case clean, review, block }
    private static let scans:NSCache<NSString,NSNumber> = {
        let cache = NSCache<NSString,NSNumber>()
        cache.countLimit = 24000
        return cache
    }()
    static func credentialRisk(data:Data,path:String) -> Risk {
        let key = (CloudIndex.digest(data) + ":" + (path as NSString).pathExtension) as NSString
        if let code = scans.object(forKey:key), let risk = Risk(rawValue:code.intValue) { return risk }
        let result = credentialRisk(String(decoding:data,as:UTF8.self),path:path)
        scans.setObject(NSNumber(value:result.rawValue),forKey:key)
        return result
    }
    // Source expressions and documentation examples still require manual review.
    // Provider keys, private keys and literal credentials remain hard failures.
    static func credentialRisk(_ text:String,path:String) -> Risk {
        let ext = (path as NSString).pathExtension.lowercased()
        let source = ["py","js","mjs","ts","wasm",""].contains(ext)
        var result = Risk.clean
        credential.enumerateMatches(in:text,range:NSRange(text.startIndex...,in:text)) { match,_,stop in
            guard let match, let range = Range(match.range,in:text) else { return }
            let value = String(text[range])
            let expression = (source || ext == "md") && value.range(of:#"(?i)^[a-z_]+["']?\s*[:=]\s*[a-z_$][\w$]*(?:\.[\w$]+)*$"#,options:.regularExpression) != nil &&
                (text[range.upperBound...].first == "(" || value.contains(".") ||
                 (source && value.hasPrefix("Token: ") && text[..<range.lowerBound].last?.isLetter == true) ||
                 value.range(of:#"(?i)(token|password|secret|key)$"#,options:.regularExpression) != nil)
            let example = (ext == "md" || ext == "py") && (
                value.range(of:#"(?i)^token["']?\s*[:=]\s*["']?(?:[a-z_]+|[a-z0-9_.-]*(?:example|attachment|xxx)[a-z0-9_.-]*|[a-z0-9]+-[a-z]+x{4,})$"#,options:.regularExpression) != nil ||
                ["bearer authentication","bearer set-your-secret"].contains(value.lowercased()))
            if expression || example || (source && value.hasSuffix("://user:password@")) {
                result = .review
            } else { result = .block; stop.pointee = true }
        }
        return result
    }
    @discardableResult func scanUpload(paths:[String]? = nil) throws -> [String:String] {
        var notices = [String:String]()
        for path in paths ?? files.keys.sorted() {
            guard let data = files[path] else { continue }
            let name = (path as NSString).lastPathComponent.lowercased()
            if Self.matches(Self.credential,path) { throw ResourceError("文件名含疑似凭据，已停止上传。") }
            if name.range(of:#"^(?:cookies?|sessions?|auth|secrets?|credentials?|tokens?|storage[-_.]?state|login[-_.]?state|service[-_]?account)(?:[-_.].*)?\.(?:json|txt|yaml|yml|toml|ini|bin|dat|pkl|csv)$|^id_(?:rsa|ed25519|ecdsa|dsa)$|\.(?:env|keychain|keystore|jks|kdbx|p8|sqlite3|har)$"#,options:.regularExpression) != nil {
                throw ResourceError("已拦截敏感文件 " + path)
            }
            let binary = data.contains(0) || String(data:data,encoding:.utf8) == nil
            let risk = Self.credentialRisk(data:data,path:path)
            if risk == .block {
                throw ResourceError("已拦截疑似凭据 · " + path + "。请移除敏感内容后重试。")
            }
            if risk == .review { notices[path] = "代码或示例含敏感字段，请核对" }
            else if binary { notices[path] = "二进制内容需人工检查" }
            else if Self.matches(Self.privateInfo,String(decoding:data,as:UTF8.self)) { notices[path] = "可能包含本机路径、联系方式或内部链接" }
        }
        return notices
    }

    // Only render text on demand. The summary and diagnostics never include bodies.
    func textChanges(_ path:String, from old:Self) -> String {
        let before = old.files[path] ?? Data()
        let after = files[path] ?? Data()
        guard before != after else { return "内容相同，仅文件权限发生变化。" }
        guard before.count + after.count <= 128 * 1024, !before.contains(0), !after.contains(0),
              let a = String(data:before,encoding:.utf8), let b = String(data:after,encoding:.utf8) else {
            return "二进制文件或大文件，请在本机检查原文件。"
        }
        guard !Self.matches(Self.credential,a), !Self.matches(Self.credential,b) else { return "疑似敏感内容，已隐藏。" }
        let left = a.isEmpty ? [] : a.components(separatedBy:"\n")
        let right = b.isEmpty ? [] : b.components(separatedBy:"\n")
        var start = 0, end = 0
        while start < min(left.count,right.count), left[start] == right[start] { start += 1 }
        while end < min(left.count,right.count) - start,
              left[left.count-end-1] == right[right.count-end-1] { end += 1 }
        func block(_ lines:[String], _ marker:String) -> String {
            let changed = lines.dropFirst(start).dropLast(end)
            return changed.prefix(60).map { marker + String($0.prefix(400)) }.joined(separator:"\n") +
                (changed.count > 60 ? "\n… 其余行已折叠" : "")
        }
        return ["从第 \(start+1) 行起的变动区间 · 每侧最多 60 行，每行最多 400 字符",
                block(left,"− "),block(right,"+ ")].filter { !$0.isEmpty }.joined(separator:"\n")
    }

    func preview(_ paths:[String], from previous:Self, direction:String, warnings:[String:String]) -> [String] {
        paths.map { path in
            let old = previous.files[path]
            let data = files[path]!
            let permission = executable.contains(path) != previous.executable.contains(path)
            let kind = old == nil ? "新增" : old == data ? "权限变更" : "修改"
            let mode = permission ? (executable.contains(path) ? " · 添加执行权限" : " · 移除执行权限") : ""
            let sizes = old.map { String($0.count) + " → " } ?? ""
            let risk = warnings[path].map { "\n    ⚠ " + $0 } ?? ""
            return "\(direction)  \(kind)  \(path)\n    \(sizes)\(data.count) 字节" + mode + risk
        }
    }
}

struct SyncPreview {
    let incoming:Int
    let outgoing:Int
    let warnings:Int
    let lines:[String]
    let paths:[String]
}

extension ResourceSyncPlan {
    func preview(preferCloud:Bool? = nil) throws -> SyncPreview {
        let result = try resolved(preferCloud)
        let up = result.changed(from:remote)
        let down = result.changed(from:local)
        let warnings = try result.scanUpload(paths:up)
        let lines = result.preview(up,from:remote,direction:"↑ 上传",warnings:warnings)
                  + result.preview(down,from:local,direction:"↓ 下载",warnings:[:])
        return SyncPreview(incoming:down.count,outgoing:up.count,warnings:warnings.count,lines:lines,paths:up+down)
    }
}
