// Read-only smoke test. Use URLSession's normal OS settings; do not override its proxy.
import Foundation
let config = URLSessionConfiguration.ephemeral
config.timeoutIntervalForRequest = 12
let queue = OperationQueue()
let group = DispatchSemaphore(value: 0)
final class Metrics: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    var proxied = false
    func urlSession(_ session: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics) {
        proxied = metrics.transactionMetrics.contains { $0.isProxyConnection }
    }
}
let delegate = Metrics()
let session = URLSession(configuration:config,delegate:delegate,delegateQueue:queue)
session.dataTask(with:URL(string:"https://www.cloudflare.com/cdn-cgi/trace")!) { data,response,error in
    guard let status = (response as? HTTPURLResponse)?.statusCode, status == 200,
          error == nil, delegate.proxied,
          String(data:data ?? Data(),encoding:.utf8)?.contains("loc=") == true else {
        print("Failed OS proxy check"); exit(1)
    }
    print("PASS: native URLSession HTTPS, proxy in use, 200 with valid trace")
    group.signal()
}.resume()
if group.wait(timeout:.now()+15) == .timedOut { exit(1) }
