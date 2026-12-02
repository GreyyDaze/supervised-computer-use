import Darwin
import Dispatch
import Foundation

/// Stable permission holder. macOS ties Screen Recording and Accessibility grants to the
/// responsible process's code identity. The real helper changes on every build, so a grant to it
/// goes stale after each rebuild. This launcher is installed once, is never replaced, and stays
/// the responsible process for the current helper.
let environment = ProcessInfo.processInfo.environment
guard let helper = environment["SUPERVISED_COMPUTER_USE_HELPER"], !helper.isEmpty else {
    fputs("ComputerUseLauncher: SUPERVISED_COMPUTER_USE_HELPER is not set\n", stderr)
    exit(2)
}

var arguments = CommandLine.arguments
arguments[0] = helper
let argv = arguments.map { strdup($0) } + [nil]
defer { for pointer in argv { free(pointer) } }

var child: pid_t = 0
guard posix_spawn(&child, helper, nil, nil, argv, environ) == 0 else {
    fputs("ComputerUseLauncher: could not start the helper\n", stderr)
    exit(2)
}

var signalSources: [DispatchSourceSignal] = []
for sig in [SIGTERM, SIGINT, SIGHUP] {
    signal(sig, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: sig, queue: .global())
    source.setEventHandler { kill(child, sig) }
    source.resume()
    signalSources.append(source)
}

var status: Int32 = 0
while waitpid(child, &status, 0) == -1 && errno == EINTR {}
if (status & 0x7f) == 0 { exit((status >> 8) & 0xff) }
exit(1)
