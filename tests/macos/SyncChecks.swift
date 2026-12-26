import Foundation

// A real, local Git history with an in-process Contents API adapter. Never contacts a remote.
private final class LocalGit {
    let dir:URL
    var available = true
    let path = "DevDock/sync/team.zip"
    init(_ url:URL) throws {
        dir = url
        try FileManager.default.createDirectory(at:dir,withIntermediateDirectories:true)
        try git(["init","-q","-b","main"])
        try git(["commit","--allow-empty","-qm","Initial"])
    }
    @discardableResult func git(_ args:[String]) throws -> Data {
        let p = Process()
        p.currentDirectoryURL = dir
        p.executableURL = URL(fileURLWithPath:"/usr/bin/git")
        p.environment = ["PATH":"/usr/bin:/bin","HOME":dir.path,"GIT_CONFIG_NOSYSTEM":"1"]
        p.arguments = ["-c","user.name=Fixture","-c","user.email=fixture@example.invalid"] + args
        let output = Pipe()
        p.standardOutput = output
        try p.run()
        let result = output.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        guard p.terminationStatus == 0 else { throw ResourceError("git failed") }
        return result
    }
    func text(_ args:[String]) throws -> String {
        String(decoding:try git(args),as:UTF8.self).trimmingCharacters(in:.whitespacesAndNewlines)
    }
    func request(_ endpoint:String, _ body:Data?) throws -> Data {
        guard available else { throw ResourceError("offline") }
        func json(_ obj:Any) throws -> Data { try JSONSerialization.data(withJSONObject:obj) }
        if endpoint == "repos/test/resources" {
            return try json(["id":17,"full_name":"test/resources","visibility":"private","private":true,
                             "permissions":["push":true],"default_branch":"main"])
        }
        if endpoint.hasPrefix("repositories/17/commits?path=" + path + "&") {
            let ids = try text(["log","--format=%H","--",path]).split(separator:"\n")
            return try json(ids.map { ["sha":String($0),"commit":["message":"Sync","committer":["date":"2026-01-01T00:00:00Z"]]] })
        }
        let base = "repositories/17/contents/" + path
        if endpoint.hasPrefix(base + "?ref=") {
            let ref = String(endpoint.split(separator:"=").last!) + ":" + path
            let sha = try text(["rev-parse",ref])
            return try json(["sha":sha,"type":"file","size":try git(["show",ref]).count,"encoding":"none"])
        }
        if endpoint.hasPrefix("repositories/17/git/blobs/") {
            let sha = String(endpoint.split(separator:"/").last!)
            return try json(["sha":sha,"content":try git(["cat-file","blob",sha]).base64EncodedString()])
        }
        guard endpoint == base, let body, let input = try JSONSerialization.jsonObject(with:body) as? [String:String],
              let data = Data(base64Encoded:input["content"]!),input["branch"] == "main" else { fatalError("unexpected request") }
        let file = dir.appendingPathComponent(path)
        let old = FileManager.default.fileExists(atPath:file.path) ? try text(["rev-parse","HEAD:"+path]) : nil
        guard old == input["sha"] else { throw ResourceError("stale") }
        try FileManager.default.createDirectory(at:file.deletingLastPathComponent(),withIntermediateDirectories:true)
        try data.write(to:file)
        try git(["add","--",path])
        try git(["commit","-qm",input["message"]!])
        return try json(["commit":["sha":try text(["rev-parse","HEAD"])],"content":["size":data.count,"path":path]])
    }
}

@main enum SyncChecks {
    static func reject(_ operation:() throws -> Void) {
        do { try operation(); fatalError("Expected rejection") } catch {}
    }
    @MainActor static func main() async throws {
        let fm = FileManager.default
        let temp = fm.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent(UUID().uuidString)
        defer { try? fm.removeItem(at:temp) }
        let repo = try LocalGit(temp.appendingPathComponent("remote"))
        let binding = SyncBinding(repo:"test/resources",repositoryID:17,channel:"team",automatic:true,allowedRoots:["AGENTS.md","skills/demo"])
        let cloud = try CloudRepository(binding,request:repo.request)
        let a = ResourceStore(home:temp.appendingPathComponent("one"))
        let b = ResourceStore(home:temp.appendingPathComponent("two"))
        let sa = a.global[0], sb = ResourceScope(title:"project",root:b.home.appendingPathComponent("different"),project:true)
        func put(_ url:URL,_ value:String) throws {
            try fm.createDirectory(at:url.deletingLastPathComponent(),withIntermediateDirectories:true)
            try Data(value.utf8).write(to:url)
        }
        func check(_ url:URL,_ value:String) throws {
            let contents = try String(contentsOf:url,encoding:.utf8)
            precondition(contents == value)
        }
        let rule = sa.root.appendingPathComponent("AGENTS.md")
        let ruleB = sb.root.appendingPathComponent("AGENTS.md")
        let skill = sa.skills.appendingPathComponent("demo")
        try put(rule,"v1")
        try put(skill.appendingPathComponent("SKILL.md"),"demo")
        let root = a.list(sa).first { $0.skill }!
        let script = try a.createDocument(root,path:"scripts/hello.sh")
        try a.save(script,old:"",new:"echo ok")
        try fm.setAttributes([.posixPermissions:0o700],ofItemAtPath:script.file.path)
        let ref = try a.createDocument(root,path:"references/docs/intro.md")
        try a.save(ref,old:"",new:"original")
        let alias = sa.skills.appendingPathComponent("alias")
        try fm.createSymbolicLink(at:alias,withDestinationURL:skill)
        let linked = a.list(sa).first { $0.name == "alias" }!
        let docs = a.documents(linked)
        precondition(docs.count == 3 && docs.allSatisfy(\.linked))
        let linkedRef = docs.first { $0.name == "references/docs/intro.md" }!
        let readBack = try a.read(linkedRef)
        precondition(readBack == "original")
        reject { try a.save(linkedRef,old:"original",new:"changed") }
        reject { _ = try a.createDocument(linked,path:"scripts/no.sh") }
        let names:Set<String> = ["skills/alias"]
        let sources = a.linkSources(sa,allowing:names)
        reject { _ = try a.syncLocal(sa,allowing:names) }
        let copy = try a.syncLocal(sa,allowing:names,linkedSources:sources)
        precondition(copy.roots == ["skills/alias"] && copy.files.count == 3)
        reject { _ = try a.syncLocal(sa,allowing:names,linkedSources:["skills/alias":"other"]) }
        let limited = try a.syncLocal(sa,allowing:["AGENTS.md"])
        precondition(limited.roots == ["AGENTS.md"])
        print("PASS: linked Skill exposes nested scripts and references read-only, exclusions respected")
        reject { _ = try a.createDocument(root,path:"../escape.md") }
        reject { _ = try a.createDocument(root,path:"scripts/hello.sh") }
        let legacy = try JSONDecoder().decode(SyncBinding.self,from:Data(#"{"repo":"test/resources","channel":"team","repositoryID":17,"automatic":true,"excludedRoots":[]}"#.utf8))
        precondition(legacy.allowedRoots.isEmpty && !legacy.automatic)
        let paused = try CloudRepository(legacy,request:repo.request)
        reject { _ = try a.planSync(sa,cloud:paused) }
        try put(sa.skills.appendingPathComponent("demo-extra/SKILL.md"),"not allowed")
        try put(sa.root.appendingPathComponent("AGENTS.override.md"),"not allowed")
        let selected = try a.syncLocal(sa,allowing:binding.allowedRoots)
        precondition(selected.roots == ["AGENTS.md","skills/demo"])
        var sensitive = ResourceStore.Package()
        sensitive.files["skills/demo/credentials.yaml"] = Data("fixture".utf8)
        reject { _ = try sensitive.scanUpload() }
        sensitive.files = ["AGENTS.md":Data(("Bearer " + String(repeating:"Z",count:20)).utf8)]
        reject { _ = try sensitive.scanUpload() }
        sensitive.files = ["AGENTS.md":Data("/Users/fixture/path".utf8)]
        let flags = try sensitive.scanUpload()
        precondition(flags.count == 1)
        var prior = ResourceStore.Package()
        prior.files["AGENTS.md"] = Data("before".utf8)
        let flagged = sensitive.preview(["AGENTS.md"],from:prior,direction:"↑",warnings:flags)
        precondition(flagged[0].contains("修改") && flagged[0].contains("⚠") && !flagged[0].contains("/Users/fixture"))
        let diff = sensitive.textChanges("AGENTS.md",from:prior)
        precondition(diff.contains("− before") && diff.contains("+ /Users/fixture/path"))
        print("PASS: legacy paused, exact allowlist, secret block, redacted review warning")
        func sync(_ store:ResourceStore,_ scope:ResourceScope) throws {
            _ = try store.applySync(store.planSync(scope,cloud:cloud))
        }
        try sync(a,sa)
        let first = try cloud.history()[0]
        try sync(b,sb)
        try check(ruleB,"v1")
        let refB = sb.skills.appendingPathComponent("demo/references/docs/intro.md")
        try check(refB,"original")
        precondition(fm.isExecutableFile(atPath:sb.skills.appendingPathComponent("demo/scripts/hello.sh").path))
        try sync(b,sb)
        let versions = try cloud.history()
        precondition(versions.count == 1)
        print("PASS: local Git bootstrap, two roots, nested files, executable bit, no duplicate version")
        try put(rule,"v2")
        try put(refB,"changed on B")
        try sync(a,sa)
        try sync(b,sb)
        try sync(a,sa)
        try check(ruleB,"v2")
        try check(ref.file,"changed on B")
        try put(rule,"local")
        try put(ruleB,"conflict")
        try sync(a,sa)
        let conflict = try b.planSync(sb,cloud:cloud)
        precondition(conflict.conflicts == ["AGENTS.md"])
        reject { _ = try b.applySync(conflict) }
        try check(ruleB,"conflict")
        _ = try b.applySync(conflict,preferCloud:true)
        try check(ruleB,"local")
        print("PASS: disjoint edits merge, same-file edits pause, explicit resolution")
        repo.available = false
        try put(rule,"offline")
        reject { try sync(a,sa) }
        try check(rule,"offline")
        repo.available = true
        let stale = try a.planSync(sa,cloud:cloud)
        try put(refB,"racing edit")
        try sync(b,sb)
        reject { _ = try a.applySync(stale) }
        try sync(a,sa)
        try check(ref.file,"racing edit")
        try sync(b,sb)
        try check(ruleB,"offline")
        print("PASS: offline recovery and stale cloud write rejected")
        try put(skill.appendingPathComponent(".env"),"excluded")
        let restore = try a.planSync(sa,cloud:cloud,restore:first)
        _ = try a.applySync(restore)
        try sync(b,sb)
        try check(ruleB,"v1")
        try check(refB,"original")
        try check(skill.appendingPathComponent(".env"),"excluded")
        let history = try cloud.history()
        precondition(history.count > 4 && history.last?.id == first.id)
        let changed = try b.planSync(sb,cloud:cloud,restore:history[1])
        try put(ruleB,"new edit")
        reject { _ = try b.applySync(changed) }
        try check(ruleB,"new edit")
        print("PASS: restore as new commit, history retained, local race and excluded files protected")
        let suite = "devdock-test-" + UUID().uuidString
        let prefs = UserDefaults(suiteName:suite)!
        defer { prefs.removePersistentDomain(forName:suite) }
        var automatic = binding
        automatic.automatic = true
        let model = LibraryModel(store:a,preferences:prefs,request:repo.request)
        model.bind(sa,automatic)
        let restarted = LibraryModel(store:a,preferences:prefs,request:repo.request)
        precondition(restarted.bindings[sa.id] == automatic)
        let before = try cloud.history().count
        restarted.editing = true
        try put(rule,"scheduled")
        restarted.startSync(initial:.milliseconds(20),interval:.milliseconds(100))
        try await Task.sleep(for:.milliseconds(320))
        let whileEditing = try cloud.history().count
        precondition(before == whileEditing)
        restarted.editing = false
        for _ in 0..<120 {
            try await Task.sleep(for:.milliseconds(100))
            if !restarted.syncing && restarted.cloudStatus[sa.id]?.contains("同步完成") == true { break }
        }
        restarted.stopSync()
        let after = try cloud.history().count
        precondition(after == before+1 && !restarted.syncing)
        try put(ruleB,"v1")
        try sync(b,sb)
        try check(ruleB,"scheduled")
        try put(refB,"auto download")
        try sync(b,sb)
        restarted.cloudStatus = [:]
        restarted.startSync(initial:.milliseconds(20),interval:.milliseconds(100))
        for _ in 0..<120 {
            try await Task.sleep(for:.milliseconds(100))
            if !restarted.syncing && restarted.cloudStatus[sa.id]?.contains("同步完成") == true { break }
        }
        restarted.stopSync()
        try check(ref.file,"auto download")
        print("PASS: persisted timer, edit deferral, automatic upload and automatic download")
        var subset = binding
        subset.allowedRoots = ["skills/demo"]
        let skillOnly = try CloudRepository(subset,request:repo.request)
        try put(rule,"not shared")
        try put(ref.file,"only selected")
        let filtered = try a.planSync(sa,cloud:skillOnly)
        let preview = try filtered.preview()
        precondition(preview.outgoing == 1 && preview.incoming == 0 && !preview.lines.joined().contains("AGENTS.md"))
        _ = try a.applySync(filtered)
        try sync(b,sb)
        try check(ruleB,"scheduled")
        try check(refB,"only selected")
        let filteredRestore = try a.planSync(sa,cloud:skillOnly,restore:first)
        _ = try a.applySync(filteredRestore)
        try check(rule,"not shared")
        try check(ref.file,"original")
        try sync(b,sb)
        try check(ruleB,"scheduled")
        try check(refB,"original")
        precondition(!fm.fileExists(atPath:sb.root.appendingPathComponent("AGENTS.override.md").path))
        precondition(!fm.fileExists(atPath:sb.skills.appendingPathComponent("demo-extra").path))
        print("PASS: partial allowlist upload and restore preserve unrelated cloud and local files")
    }
}
