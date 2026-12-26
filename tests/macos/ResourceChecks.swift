import Foundation

@main
struct ResourceChecks {
    static func reject(_ op: () throws -> Void) {
        do { try op(); fatalError("expected rejection") } catch {}
    }
    static func indexedSnapshot(_ temp:URL) throws {
        let store = ResourceStore(home:temp)
        let binding = SyncBinding(repo:"owner/test",repositoryID:7,channel:"large",automatic:false,allowedRoots:["skills/tool"])
        let text = Data("fixture".utf8)
        let bytes = Data(repeating:0,count:17*1024*1024)
        let block = CloudIndex.blob(bytes)
        var index = CloudIndex(format:"DevDock/2",entries:[
            "skills/tool/SKILL.md":.init(size:text.count,digest:CloudIndex.digest(text),executable:false,inline:text,blobs:[]),
            "skills/tool/bin":.init(size:bytes.count,digest:CloudIndex.digest(bytes),executable:true,inline:nil,blobs:[block])
        ])
        let version = CloudVersion(id:String(repeating:"a",count:40),date:"",restored:false)
        var wrongHash = false
        let cloud = try CloudRepository(binding) { endpoint,body in
            precondition(body == nil)
            let result:[String:Any]
            if endpoint == "repos/owner/test" {
                result = ["id":7,"full_name":"owner/test","visibility":"private","private":true,
                          "permissions":["push":true],"default_branch":"main"]
            } else if endpoint.hasSuffix("/git/blobs/"+block) {
                result = ["sha":block,"size":bytes.count,"content":bytes.base64EncodedString()]
            } else {
                precondition(endpoint.contains("/contents/"))
                let payload = try index.encoded()
                result = ["sha":wrongHash ? block : CloudIndex.blob(payload),"size":payload.count,"content":payload.base64EncodedString(),
                          "encoding":"base64","type":"file"]
            }
            return try JSONSerialization.data(withJSONObject:result)
        }
        wrongHash = true
        reject { _ = try cloud.download(version) }
        wrongHash = false
        let dir = temp.appendingPathComponent("copy")
        let count = try store.restoreCopy(cloud,version:version,to:dir,project:true)
        let file = dir.appendingPathComponent(".agents/skills/tool/bin")
        let recovered = try Data(contentsOf:file)
        precondition(count == 1 && recovered == bytes && FileManager.default.isExecutableFile(atPath:file.path))
        reject { _ = try store.restoreCopy(cloud,version:version,to:dir,project:true) }
        index.entries["skills/tool/bin"] = .init(size:bytes.count,digest:String(repeating:"0",count:64),executable:true,inline:nil,blobs:[block])
        reject { _ = try store.cloudSnapshot(cloud,version) }
        index.entries["skills/tool/bin"] = .init(size:257*1024*1024,digest:CloudIndex.digest(bytes),executable:false,inline:nil,blobs:[])
        reject { _ = try store.cloudSnapshot(cloud,version) }
        reject { _ = try CloudIndex.decode(Data("DevDock-Z2bad".utf8)) }
        // Simulate a new large resource followed by an exact restore. Only
        // publish the branch after every referenced object has been accepted.
        typealias JSON = [String:Any]
        var created = Set<String>()
        var updates = 0
        var manifest = ""
        let remote = try CloudRepository(binding) { endpoint,body in
            let request = try body.map { try JSONSerialization.jsonObject(with:$0) as! JSON } ?? [:]
            let fixed = String(repeating:"a",count:40)
            let result:Any
            if endpoint == "repos/owner/test" {
                result = ["id":7,"full_name":"owner/test","visibility":"private","private":true,
                          "permissions":["push":true],"default_branch":"main"] as JSON
            } else if endpoint.hasSuffix("/git/blobs") {
                let data = Data(base64Encoded:request["content"] as! String)!
                let id = CloudIndex.blob(data)
                if id != block { manifest = id }
                precondition(created.insert(id).inserted)
                result = ["sha":id]
            } else if endpoint.hasSuffix("/git/trees") {
                if !created.contains(block) { throw ResourceError("missing object") }
                result = ["sha":fixed]
            } else if endpoint.contains("?recursive=") {
                result = ["tree":[]]
            } else if endpoint.contains("/contents/") {
                result = ["sha":manifest]
            } else if endpoint.hasSuffix("/git/ref/heads/main") {
                result = ["object":["sha":fixed]]
            } else if endpoint.contains("/git/commits/") {
                result = ["tree":["sha":fixed]]
            } else if endpoint.contains("/commits?") {
                let row:JSON = ["sha":fixed,"commit":["committer":["date":"2026-01-01T00:00:00Z"]]]
                result = updates == 0 ? [] : [row]
            } else if endpoint.hasSuffix("/git/commits") {
                precondition(request["parents"] as? [String] == [fixed])
                result = ["sha":fixed]
            } else {
                precondition(endpoint.hasSuffix("/git/refs/heads/main") && request["force"] as? Bool == false)
                updates += 1
                result = ["object":["sha":fixed]]
            }
            return try JSONSerialization.data(withJSONObject:result)
        }
        let package = try store.syncLocal(ResourceScope(title:"copy",root:dir,project:true),allowing:binding.allowedRoots)
        _ = try remote.publish(package,previous:nil,restoring:nil)
        _ = try remote.publish(package,previous:manifest,restoring:version.id)
        precondition(created.count == 2 && updates == 2)
        print("PASS: new object publication, non-force ref update and restore reusing exact index")
        print("PASS: large snapshot, copy restore, corrupt block, size bounds and no overwrite")
    }
    static func main() throws {
        let fm = FileManager.default
        let temp = fm.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at:temp,withIntermediateDirectories:false)
        defer { try? fm.removeItem(at:temp) }
        try indexedSnapshot(temp)
        let pasted = try GitHubBackup(" https://github.com/owner/test.git/ ")
        precondition(pasted.repo == "owner/test")
        for url in ["https://other.invalid/owner/test","https://github.com/owner/test?query","https://github.com/owner/test/tree/main"] {
            reject { _ = try GitHubBackup(url) }
        }
        let repos = try GitHubBackup.privateRepositories { path,body in
            precondition(path.hasPrefix("user/repos?") && body == nil)
            return try JSONSerialization.data(withJSONObject:["private","public","read","archive"].map { kind -> [String:Any] in
                ["full_name":"owner/" + kind, "private":kind != "public","visibility":kind == "public" ? "public" : "private",
                 "permissions":["push":kind != "read"], "archived":kind == "archive"]
            })
        }
        precondition(repos == ["owner/private"])
        for empty in [false,true] {
            let binding = SyncBinding(repo:"owner/test",repositoryID:7,channel:"demo",automatic:false)
            let cloud = try CloudRepository(binding) { path,body in
                precondition(body == nil)
                if path == "repos/owner/test" {
                    return try JSONSerialization.data(withJSONObject:["id":7,"full_name":"owner/test","visibility":"private",
                        "private":true,"permissions":["push":true],"default_branch":"main"])
                }
                if path.hasSuffix("/branches?per_page=1") {
                    return Data((empty ? "[]" : "[{}]").utf8)
                }
                throw ResourceError("History unavailable")
            }
            if empty {
                let versions = try cloud.history()
                precondition(versions.isEmpty)
            } else { reject { _ = try cloud.history() } }
        }
        print("PASS: GitHub URL paste, private writable repository filter and empty branch detection")
        let store = ResourceStore(home:temp)
        let source = store.global[0]
        let target = ResourceScope(title:"目标",root:temp.appendingPathComponent("项目"),project:true)
        let skill = source.skills.appendingPathComponent("测试-skill")
        let script = skill.appendingPathComponent("scripts/test.sh")
        try fm.createDirectory(at:script.deletingLastPathComponent(),withIntermediateDirectories:true)
        try Data("#!/bin/sh\nexit 1".utf8).write(to:script)
        try fm.setAttributes([.posixPermissions:0o700],ofItemAtPath:script.path)
        let primary = skill.appendingPathComponent("SKILL.md")
        try Data("技能".utf8).write(to:primary)
        try Data("excluded".utf8).write(to:skill.appendingPathComponent(".env"))
        try Data("旧规则".utf8).write(to:source.root.appendingPathComponent("AGENTS.md"))
        let entries = store.list(source)
        precondition(entries.count == 2)
        let root = entries.first { $0.skill }!
        let ref = skill.appendingPathComponent("references/nested/example.md")
        try fm.createDirectory(at:ref.deletingLastPathComponent(),withIntermediateDirectories:true)
        try Data("example".utf8).write(to:ref)
        let docs = store.documents(root)
        precondition(docs.map(\.name) == [root.name,"references/nested/example.md","scripts/test.sh"])
        try store.save(docs[1],old:"example",new:"updated")
        try store.save(docs[2],old:"#!/bin/sh\nexit 1",new:"#!/bin/sh\nexit 0")
        precondition(fm.isExecutableFile(atPath:script.path))
        let previous = try String(contentsOf:store.versions(docs[1])[0],encoding:.utf8)
        precondition(previous == "example" && store.versions(root).isEmpty)
        try store.save(docs[1],old:"updated",new:previous)
        let skillArchive = try store.pack([root])
        let snapshot = temp.appendingPathComponent("snapshot.zip")
        try store.export(skillArchive,to:snapshot)
        let bytes = try Data(contentsOf:snapshot)
        let recovered = try store.load(snapshot)
        precondition(recovered.files == skillArchive.files && recovered.executable == skillArchive.executable)
        reject { _ = try GitHubBackup("foo/../bar") }
        for visibility in ["public","private"] {
            var writes = 0
            let client = try GitHubBackup("owner/test") { endpoint,body in
                guard let body else {
                    precondition(endpoint == "repos/owner/test")
                    return try JSONSerialization.data(withJSONObject:["id":7,"full_name":"owner/test","visibility":visibility,
                        "private":visibility == "private","permissions":["push":true],"default_branch":"main"])
                }
                writes += 1
                let json = try JSONSerialization.jsonObject(with:body) as! [String:String]
                precondition(json["content"] == bytes.base64EncodedString() && json["sha"] == nil)
                let path = "DevDock/" + String(endpoint.split(separator:"/").last!)
                return try JSONSerialization.data(withJSONObject:["content":["path":path,"size":bytes.count]])
            }
            if visibility == "private" { _ = try client.upload(bytes); precondition(writes == 1) }
            else { reject { _ = try client.upload(bytes) }; precondition(writes == 0) }
        }
        try fm.removeItem(at:ref)
        try fm.createSymbolicLink(at:ref,withDestinationURL:primary)
        reject { try store.save(docs[1],old:"技能",new:"覆盖") }
        precondition(store.documents(root).count == 2)
        try fm.removeItem(at:ref)
        let pack = try store.pack(entries)
        precondition(pack.files.count == 3 && pack.omitted == 1)
        let archive = temp.appendingPathComponent("export.zip")
        try store.export(pack,to:archive)
        let imported = try store.load(archive)
        precondition(imported.files == pack.files && imported.executable == pack.executable)
        let installed = try store.install(imported,into:target,skipping:[])
        precondition(installed == 2)
        let conflict = Set(store.conflicts(imported,target))
        let skipped = try store.install(imported,into:target,skipping:conflict)
        precondition(skipped == 0 && conflict.count == 2)
        let rule = store.list(target).first!
        try store.save(rule,old:"旧规则",new:"新规则")
        reject { try store.save(rule,old:"旧规则",new:"覆盖") }
        let backup = try String(contentsOf:store.versions(rule)[0],encoding:.utf8)
        precondition(backup == "旧规则")
        let alias = target.root.appendingPathComponent("AGENTS.override.md")
        try fm.createSymbolicLink(at:alias,withDestinationURL:rule.file)
        let linked = store.list(target).first { $0.linked }!
        reject { try store.save(linked,old:"新规则",new:"改动") }
        let escape = skill.appendingPathComponent("outside")
        try fm.createSymbolicLink(at:escape,withDestinationURL:rule.file)
        reject { _ = try store.pack(entries) }
        let (filtered, omitted) = try store.prepareExport(entries)
        precondition(filtered.roots == ["AGENTS.md"] && omitted.count == 1)
        var invalid = ResourceStore.Package()
        invalid.files["skills/../../SKILL.md"] = Data("unsafe".utf8)
        reject { _ = try store.install(invalid,into:target,skipping:[]) }
        let late = ResourceScope(title:"冲突",root:temp.appendingPathComponent("late"),project:true)
        try fm.createDirectory(at:late.skills.appendingPathComponent("测试-skill"),withIntermediateDirectories:true)
        reject { _ = try store.install(imported,into:late,skipping:[]) }
        precondition(!fm.fileExists(atPath:late.root.appendingPathComponent("AGENTS.md").path))
        let broken = temp.appendingPathComponent("bad.zip")
        try Data("bad".utf8).write(to:broken)
        reject { _ = try store.load(broken) }
        print("PASS: ZIP roundtrip, Chinese filenames, executable permissions, exclusions, conflicts, backup, link protection and rollback")
    }
}
