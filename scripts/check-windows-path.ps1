# Called by test-windows.ps1 after WinINet takeover on the disposable test VM.
$ErrorActionPreference = 'Stop'
$proxy = [Net.WebRequest]::GetSystemWebProxy()
$target = [Uri]'http://devdock-check.invalid/probe'
foreach ($url in @($target, [Uri]'https://devdock-check.invalid/probe')) {
    $selected = $proxy.GetProxy($url)
    if ($selected.Host -ne '127.0.0.1' -or $selected.Port -ne 37890) {
        throw "Unexpected Windows proxy selection for $($url.Scheme)"
    }
}

# Terminate the synthetic request locally at the test upstream.
$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 37897)
$listener.Start()
try {
    $request = [Net.WebRequest]::Create($target)
    $request.Proxy = $proxy
    $request.AllowAutoRedirect = $false
    $pending = $request.GetResponseAsync()
    $accept = $listener.AcceptTcpClientAsync()
    if (!$accept.Wait(10000)) { throw 'Gate did not forward the system request' }
    $client = $accept.Result
    $stream = $client.GetStream()
    $stream.ReadTimeout = 5000
    $reader = [IO.StreamReader]::new($stream)
    if ($reader.ReadLine() -ne "GET $target HTTP/1.1") { throw 'Unexpected forwarded request' }
    while ($reader.ReadLine()) {}
    $body = [Text.Encoding]::ASCII.GetBytes("HTTP/1.1 200 OK`r`nConnection: close`r`nContent-Length: 4`r`n`r`nPASS")
    $stream.Write($body, 0, $body.Length)
    $client.Close()
    if (!$pending.Wait(5000)) { throw 'Gate did not relay the response' }
    $response = $pending.Result
    if ([IO.StreamReader]::new($response.GetResponseStream()).ReadToEnd() -ne 'PASS') {
        throw 'Unexpected response from gate'
    }
} finally {
    if ($response) { $response.Close() }
    if ($client) { $client.Close() }
    $listener.Stop()
}
