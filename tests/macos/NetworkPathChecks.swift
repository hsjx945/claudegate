import Foundation
@main enum Checks {
    static func main() {
        precondition(EngineLocation.dashboard(nil).port == 17891)
        precondition(EngineLocation.dashboard(Data(#"{"dashboardPort":65001}"#.utf8)).port == 65001)
        precondition(EngineLocation.dashboard(Data(#"{"dashboardPort":65536}"#.utf8)).port == 17891)
        print("PASS: default, configured and invalid dashboard ports")
        var poll = EnginePollState()
        precondition(poll.begin() && !poll.begin() && poll.issue == "响应慢")
        poll.finish(URLError(.timedOut))
        precondition(poll.issue == "响应超时")
        for expected in ["重连中","离线"] {
            precondition(poll.begin())
            poll.finish(URLError(.cannotConnectToHost))
            precondition(poll.issue == expected)
        }
        precondition(poll.begin())
        poll.finish()
        precondition(!poll.pending && poll.failures == 0 && poll.issue == nil)
        print("PASS: single status poll, slow response, timeout, repeated refusal and recovery")
        var monitor = NetworkChangeFilter<String>()
        let first:Set<Data> = [Data([1])]
        let second:Set<Data> = [Data([2])]
        precondition(!monitor.changed("Wi-Fi",addresses:first))
        precondition(!monitor.changed("Wi-Fi",addresses:first))
        precondition(monitor.changed("Wi-Fi",addresses:second))
        precondition(monitor.changed("VPN",addresses:second))
        precondition(!monitor.changed("VPN",addresses:second))
        precondition(monitor.changed("Wi-Fi",addresses:second))
        precondition(monitor.changed("Wi-Fi",addresses:nil))
        precondition(monitor.changed("Wi-Fi",addresses:nil))
        precondition(NetworkRoute.addresses() != nil)
        print("PASS: ignore duplicate paths, recheck interface, address, VPN and unknown states")
    }
}
