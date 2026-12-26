import Foundation

struct GitHubBackup {
    typealias Request = (String, Data?) throws -> Data
    let repo: String
    let request: Request

    init(_ input: String, request: @escaping Request = GitHubBackup.api) throws {
        var repo = input.trimmingCharacters(in:.whitespacesAndNewlines)
        let prefix = "https://github.com/"
        if repo.hasPrefix(prefix) {
            repo.removeFirst(prefix.count)
            if repo.hasSuffix("/") { repo.removeLast() }
            if repo.hasSuffix(".git") { repo.removeLast(4) }
        }
        guard repo.range(of: #"\A[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_.-]{1,100}\z"#, options:.regularExpression) != nil,
              ![".",".."].contains(String(repo.split(separator:"/").last!)) else {
            throw ResourceError("请填写 GitHub 的 所有者/仓库名。")
        }
        self.repo = repo
        self.request = request
    }

    static func privateRepositories(request:Request = GitHubBackup.api) throws -> [String] {
        let data = try request("user/repos?visibility=private&sort=pushed&per_page=100",nil)
        guard let rows = try JSONSerialization.jsonObject(with:data) as? [[String:Any]] else {
            throw ResourceError("无法读取仓库列表，请手动输入仓库地址。")
        }
        return rows.compactMap { row in
            guard row["visibility"] as? String == "private", row["private"] as? Bool == true,
                  row["archived"] as? Bool != true, (row["permissions"] as? [String:Any])?["push"] as? Bool == true,
                  let name = row["full_name"] as? String else { return nil }
            return try? GitHubBackup(name).repo
        }
    }

    func repository() throws -> (id:Int, branch:String) {
        let metadata = try request("repos/" + repo,nil)
        guard let info = try JSONSerialization.jsonObject(with:metadata) as? [String:Any],
              info["visibility"] as? String == "private", info["private"] as? Bool == true,
              (info["full_name"] as? String)?.lowercased() == repo.lowercased(),
              let id = info["id"] as? Int, id > 0, let branch = info["default_branch"] as? String,
              (info["permissions"] as? [String:Any])?["push"] as? Bool == true else {
            throw ResourceError("仅允许备份到名称匹配且有写权限的私有仓库。")
        }
        return (id,branch)
    }

    func upload(_ zip: Data) throws -> String {
        guard zip.count <= CloudRepository.maximum else { throw ResourceError("请使用分块备份。") }
        let (id, branch) = try repository()
        let path = "DevDock/" + String(Int(Date().timeIntervalSince1970)) + "-" + UUID().uuidString + ".zip"
        let payload = try JSONSerialization.data(withJSONObject:[
            "message":"Back up DevDock resources", "branch":branch, "content":zip.base64EncodedString()
        ])
        do {
            let response = try request("repositories/\(id)/contents/" + path,payload)
            guard let result = try JSONSerialization.jsonObject(with:response) as? [String:Any],
                  let content = result["content"] as? [String:Any], content["path"] as? String == path,
                  content["size"] as? Int == zip.count else { throw ResourceError("未确认") }
        } catch {
            throw ResourceError("上传未确认，请检查仓库默认分支的 " + path)
        }
        return path
    }

    static func api(_ endpoint: String, _ body: Data?) throws -> Data {
        // Only replay reads. A timeout after a write can already mean success.
        if body == nil {
            for delay in [1.0, 2.0] {
                if let data = try? invoke(endpoint,nil) { return data }
                Thread.sleep(forTimeInterval:delay)
            }
        }
        return try invoke(endpoint,body)
    }
    private static func invoke(_ endpoint: String, _ body: Data?) throws -> Data {
        let fm = FileManager.default
        let candidates = ["/opt/homebrew/bin/gh","/usr/local/bin/gh",fm.homeDirectoryForCurrentUser.path + "/.local/bin/gh"]
        guard let gh = candidates.first(where:fm.isExecutableFile(atPath:)) else { throw ResourceError("请先安装 GitHub CLI 并登录 github.com。") }
        let folder = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at:folder,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
        defer { try? fm.removeItem(at:folder) }
        let process = Process()
        process.executableURL = URL(fileURLWithPath:gh)
        var args = ["api","--hostname","github.com",endpoint]
        if let body {
            let file = folder.appendingPathComponent("input")
            try body.write(to:file)
            let method = endpoint.contains("/git/refs/heads/") ? "PATCH" : endpoint.contains("/git/") ? "POST" : "PUT"
            args += ["--method",method,"--input",file.path]
        }
        process.arguments = args
        process.currentDirectoryURL = folder
        process.environment = ["HOME":fm.homeDirectoryForCurrentUser.path,"GH_PROMPT_DISABLED":"1","GH_NO_UPDATE_NOTIFIER":"1","PATH":"/usr/bin:/bin"]
        process.standardInput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        let pipe = Pipe()
        process.standardOutput = pipe
        try process.run()
        let timeout = DispatchWorkItem { if process.isRunning { process.terminate() } }
        DispatchQueue.global().asyncAfter(deadline:.now()+480,execute:timeout)
        defer { timeout.cancel() }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else { throw ResourceError("无法访问仓库（" + (endpoint.contains("/git/blobs") ? "对象" : endpoint.contains("/git/trees") ? "目录" : endpoint.contains("/git/refs") ? "分支" : "版本") + "），请检查 gh 登录、网络和仓库权限。") }
        return data
    }
}

struct SyncBinding: Codable, Equatable {
    let repo: String
    let repositoryID: Int
    let channel: String
    var automatic: Bool
    var allowedRoots: Set<String>
    var linkedSources: [String:String]

    init(repo:String, repositoryID:Int, channel:String, automatic:Bool, allowedRoots:Set<String> = [], linkedSources:[String:String] = [:]) {
        self.repo = repo
        self.repositoryID = repositoryID
        self.channel = channel
        self.allowedRoots = allowedRoots
        self.linkedSources = linkedSources
        self.automatic = automatic && !allowedRoots.isEmpty
    }

    init(from decoder:Decoder) throws {
        let c = try decoder.container(keyedBy:CodingKeys.self)
        // An old exclusion list cannot establish consent for any resource.
        try self.init(repo:c.decode(String.self,forKey:.repo), repositoryID:c.decode(Int.self,forKey:.repositoryID),
                      channel:c.decode(String.self,forKey:.channel), automatic:c.decode(Bool.self,forKey:.automatic),
                      allowedRoots:c.decodeIfPresent(Set<String>.self,forKey:.allowedRoots) ?? [],
                      linkedSources:c.decodeIfPresent([String:String].self,forKey:.linkedSources) ?? [:])
    }
    var file: String { "DevDock/sync/" + channel + ".zip" }
    static func valid(_ channel:String) -> Bool {
        channel.range(of:#"\A[a-z0-9][a-z0-9_-]{0,47}\z"#,options:.regularExpression) != nil
    }
}

struct CloudVersion: Identifiable {
    let id:String
    let date:String
    let restored:Bool
}

struct CloudRepository {
    let binding:SyncBinding
    let client:GitHubBackup
    let branch:String
    var prefix:String { "repositories/\(binding.repositoryID)" }
    var contents:String { prefix + "/contents/" + binding.file }
    typealias JSON = [String:Any]
    static let maximum = 16 * 1024 * 1024

    init(_ binding:SyncBinding, request:@escaping GitHubBackup.Request = GitHubBackup.api) throws {
        guard SyncBinding.valid(binding.channel) else { throw ResourceError("同步频道无效。") }
        let client = try GitHubBackup(binding.repo,request:request)
        let (id,branch) = try client.repository()
        guard id == binding.repositoryID else { throw ResourceError("仓库身份已更改，请重新连接。") }
        self.binding = binding
        self.client = client
        self.branch = branch
    }

    func get(_ path:String) throws -> Any {
        try JSONSerialization.jsonObject(with:client.request(path,nil))
    }
    private func valid(_ hash:String) -> Bool {
        hash.range(of:#"\A[0-9a-f]{40}\z"#, options:.regularExpression) != nil
    }
    func history(page:Int = 1, count:Int = 30) throws -> [CloudVersion] {
        let response:Any
        do {
            response = try get(prefix + "/commits?path=" + binding.file + "&per_page=\(count)&page=\(page)")
        } catch {
            // An uninitialized private repository returns 409 for commits.
            guard let branches = try? get(prefix + "/branches?per_page=1") as? [JSON], branches.isEmpty else { throw error }
            return []
        }
        guard let rows = response as? [JSON] else {
            throw ResourceError("无法读取版本列表。")
        }
        return try rows.map { row in
            guard let id = row["sha"] as? String, valid(id), let commit = row["commit"] as? JSON,
                  let author = commit["committer"] as? JSON, let date = author["date"] as? String else {
                throw ResourceError("云端版本格式异常。")
            }
            return CloudVersion(id:id,date:date,restored:(commit["message"] as? String)?.hasPrefix("Restore DevDock") == true)
        }
    }
    func download(_ version:CloudVersion) throws -> (Data,String) {
        guard valid(version.id), let info = try get(contents + "?ref=" + version.id) as? JSON,
              info["type"] as? String == "file", let hash = info["sha"] as? String, valid(hash),
              let size = info["size"] as? Int, size > 0, size <= Self.maximum else { throw ResourceError("云端文件缺失或超过 16 MiB。") }
        var object = info
        if info["encoding"] as? String != "base64" {
            guard let blob = try get(prefix + "/git/blobs/" + hash) as? JSON, blob["sha"] as? String == hash else {
                throw ResourceError("下载内容与版本不符。")
            }
            object = blob
        }
        guard let text = object["content"] as? String, let data = Data(base64Encoded:text,options:.ignoreUnknownCharacters),
              data.count == size, CloudIndex.blob(data) == hash else { throw ResourceError("云端文件与版本校验值不符。") }
        return (data,hash)
    }

    func put(_ data:Data, previous:String?, restoring:String?) throws -> String {
        guard data.count <= Self.maximum else { throw ResourceError("压缩包超过 16 MiB，请缩小范围。") }
        let (id,current) = try client.repository()
        guard id == binding.repositoryID, current == branch else { throw ResourceError("仓库或默认分支已变化。") }
        var body = ["message":restoring.map { "Restore DevDock " + String($0.prefix(10)) } ?? "Sync DevDock resources",
                    "branch":branch,"content":data.base64EncodedString()]
        body["sha"] = previous
        do {
            let result = try client.request(contents,JSONSerialization.data(withJSONObject:body))
            guard let json = try JSONSerialization.jsonObject(with:result) as? JSON, let file = json["content"] as? JSON,
                  file["path"] as? String == binding.file, file["size"] as? Int == data.count,
                  let commit = json["commit"] as? JSON, let hash = commit["sha"] as? String, valid(hash) else {
                throw ResourceError("未确认提交。")
            }
            return hash
        } catch { throw ResourceError("云端可能已有新版本或提交未确认，未覆盖本机。请重新同步。") }
    }
}

import CryptoKit
import Compression

// A channel keeps its existing history path. Large snapshots reference immutable
// Git blobs, so a one-line edit never needs to re-upload a toolchain or images.
struct CloudIndex: Codable {
    struct Entry: Codable {
        let size: Int
        let digest: String
        let executable: Bool
        let inline: Data?
        let blobs: [String]
    }
    let format: String
    var entries: [String:Entry]
    private static let magic = Data("DevDock-Z2".utf8)
    func encoded() throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys,.withoutEscapingSlashes]
        let raw = try encoder.encode(self)
        guard raw.count <= CloudRepository.maximum else { throw ResourceError("云端索引过大，请分频道。") }
        return Self.magic + (try (raw as NSData).compressed(using:.zlib) as Data)
    }
    static func decode(_ payload:Data) throws -> Self {
        guard payload.starts(with:magic) else { throw ResourceError("云端索引格式异常") }
        let bytes = payload.dropFirst(magic.count)
        var buffer = [UInt8](repeating:0,count:CloudRepository.maximum+1)
        let capacity = buffer.count
        let count = bytes.withUnsafeBytes { input -> Int in
            guard let ptr = input.bindMemory(to:UInt8.self).baseAddress else { return 0 }
            return compression_decode_buffer(&buffer,capacity,ptr,bytes.count,nil,COMPRESSION_ZLIB)
        }
        guard count > 0, count < capacity else { throw ResourceError("云端索引损坏或超限") }
        return try JSONDecoder().decode(Self.self,from:Data(buffer.prefix(count)))
    }
    static func digest(_ data:Data) -> String {
        SHA256.hash(data:data).map { String(format:"%02x",$0) }.joined()
    }
    static func blob(_ data:Data) -> String {
        var hash = Insecure.SHA1()
        hash.update(data:Data("blob \(data.count)\0".utf8))
        hash.update(data:data)
        return hash.finalize().map { String(format:"%02x",$0) }.joined()
    }
}

extension CloudRepository {
    // Only verified, immutable Git objects are reused. Scope the cache by repository.
    private static let verifiedBlocks:NSCache<NSString,NSData> = {
        let cache = NSCache<NSString,NSData>()
        cache.totalCostLimit = 256 * 1024 * 1024
        return cache
    }()
    private static let blockSize = 32 * 1024 * 1024
    func readEntry(_ entry:CloudIndex.Entry) throws -> Data {
        let invalid = ResourceError("云端分块不完整，未写入本机。")
        if let data = entry.inline {
            guard entry.blobs.isEmpty else { throw invalid }
            return data
        }
        guard entry.blobs.count == (entry.size + Self.blockSize - 1) / Self.blockSize else { throw invalid }
        var data = Data()
        for sha in entry.blobs {
            let size = min(Self.blockSize,entry.size-data.count)
            let cacheKey = (prefix + "/" + sha) as NSString
            if let part = Self.verifiedBlocks.object(forKey:cacheKey), part.length == size {
                data.append(part as Data)
                continue
            }
            guard valid(sha), let blob = try get(prefix+"/git/blobs/"+sha) as? JSON,
                  blob["sha"] as? String == sha, blob["size"] as? Int == size,
                  let text = blob["content"] as? String,
                  let part = Data(base64Encoded:text,options:.ignoreUnknownCharacters),
                  part.count == size, CloudIndex.blob(part) == sha else { throw invalid }
            Self.verifiedBlocks.setObject(part as NSData,forKey:cacheKey,cost:size)
            data.append(part)
        }
        return data
    }

    func publish(_ snapshot:ResourceStore.Package, previous:String?, restoring:String?) throws -> String {
        let invalid = ResourceError("云端提交未确认，请重新同步。")
        func verifyRepo() throws {
            let (id,name) = try client.repository()
            guard id == binding.repositoryID, name == branch,
                  branch.range(of:#"\A[A-Za-z0-9_./-]+\z"#,options:.regularExpression) != nil,
                  !branch.contains("..") else { throw invalid }
        }
        try verifyRepo()
        let git = prefix + "/git/"
        func send(_ endpoint:String, _ object:JSON) throws -> JSON {
            let result = try client.request(git+endpoint,JSONSerialization.data(withJSONObject:object))
            guard let response = try JSONSerialization.jsonObject(with:result) as? JSON else { throw invalid }
            return response
        }
        func create(_ endpoint:String, _ object:JSON) throws -> String {
            guard let id = try send(endpoint,object)["sha"] as? String, valid(id) else { throw invalid }
            return id
        }
        var index = CloudIndex(format:"DevDock/2",entries:[:])
        var budget = 4 * 1024 * 1024
        var blocks = [String:Data]()
        for path in snapshot.files.keys.sorted() {
            let bytes = snapshot.files[path]!
            let embed = bytes.count <= min(24*1024,budget)
            var ids = [String]()
            if embed { budget -= bytes.count }
            else {
                for start in stride(from:0,to:bytes.count,by:Self.blockSize) {
                    let part = bytes.subdata(in:start..<min(start+Self.blockSize,bytes.count))
                    let id = CloudIndex.blob(part)
                    blocks[id] = part
                    ids.append(id)
                }
            }
            index.entries[path] = .init(size:bytes.count,digest:CloudIndex.digest(bytes),
                executable:snapshot.executable.contains(path),inline:embed ? bytes : nil,blobs:ids)
        }
        let data = try index.encoded()
        guard data.count <= Self.maximum else { throw ResourceError("云端索引过大，请分频道。") }
        let manifest = CloudIndex.blob(data)
        // An exact restore can reuse the old index as well as the large files.
        var reuse = false
        if let restoring, valid(restoring),
           let file = try get(contents + "?ref=" + restoring) as? JSON {
            reuse = file["sha"] as? String == manifest
        }
        if !reuse {
            let uploaded = try create("blobs",["encoding":"base64","content":data.base64EncodedString()])
            guard uploaded == manifest else { throw invalid }
        }
        let keys = blocks.keys.sorted()
        func objectTree() throws -> String {
            try create("trees",["tree":keys.map { ["path":$0,"mode":"100644","type":"blob","sha":$0] }])
        }
        let objects:String
        do {
            // The repository may already contain every object, including prior channels.
            objects = try objectTree()
        } catch {
            // List the prior object names once, without fetching every binary again.
            var known = Set<String>()
            if let tree = try? get(git+"trees/"+branch+"?recursive=1") as? JSON,
               let rows = tree["tree"] as? [JSON] {
                for row in rows where row["type"] as? String == "blob" {
                    if let hash = row["sha"] as? String { known.insert(hash) }
                }
            }
            for id in keys where !known.contains(id) {
                let blob = try create("blobs",["encoding":"base64","content":blocks[id]!.base64EncodedString()])
                guard blob == id else { throw invalid }
            }
            objects = try objectTree()
        }
        try verifyRepo()
        let refs = "refs/heads/" + branch
        let parents:[String]
        var body:JSON = ["tree":[
            ["path":binding.file,"mode":"100644","type":"blob","sha":manifest],
            ["path":"DevDock/objects/"+binding.channel,"mode":"040000","type":"tree","sha":objects]
        ]]
        if let head = try? get(git+"ref/heads/"+branch) as? JSON,
           let ref = head["object"] as? JSON, let parent = ref["sha"] as? String, valid(parent),
           let commit = try get(git+"commits/"+parent) as? JSON,
           let tree = commit["tree"] as? JSON, let base = tree["sha"] as? String, valid(base) {
            parents = [parent]
            body["base_tree"] = base
        } else {
            guard let branches = try get(prefix+"/branches?per_page=1") as? [JSON], branches.isEmpty else { throw invalid }
            parents = []
        }
        let latest = try history(count:1).first
        if let latest {
            guard let previous, let metadata = try get(contents+"?ref="+latest.id) as? JSON,
                  metadata["sha"] as? String == previous else { throw invalid }
        } else if previous != nil { throw invalid }
        let tree = try create("trees",body)
        let message = restoring.map { "Restore DevDock "+String($0.prefix(10)) } ?? "Sync DevDock resources"
        let commit = try create("commits",["tree":tree,"parents":parents,"message":message])
        // A concurrent update creates a sibling commit. Never force the reference.
        let response = try parents.isEmpty ? send("refs",["ref":refs,"sha":commit]) : send(refs,["sha":commit,"force":false])
        guard (response["object"] as? JSON)?["sha"] as? String == commit else { throw invalid }
        return commit
    }
}
