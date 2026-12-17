// Agent Grid notifier: posts one macOS notification banner under our own app
// identity (so the banner shows the Agent Grid icon, not Script Editor's) and,
// when the banner is clicked, activates the editor app that asked for it.
//
//   agent-grid-notifier --title T --message M [--subtitle S]
//                       [--activate <bundleId>] [--group <id>]
//
// Exit codes: 0 posted, 2 bad usage, 3 notifications not authorized (denied or
// the user hasn't allowed them yet), 4 posting failed. The extension falls back
// to other banner methods on any nonzero exit.
//
// Lifetime: after posting, the process lingers (up to LINGER seconds) so a click
// lands in a live delegate and activates the editor immediately. A new
// invocation terminates older lingering instances, so at most one is ever
// alive. If the banner is clicked after we've exited, macOS relaunches this app
// with no arguments and delivers the click; the target bundle id travels in the
// notification's userInfo, so that path activates the editor too.
import AppKit
import UserNotifications

let LINGER: TimeInterval = 600
let RELAUNCH_WAIT: TimeInterval = 5

struct Options {
  var title = "Agent Grid"
  var message: String?
  var subtitle: String?
  var activate: String?
  var group: String?
}

func parse(_ argv: [String]) -> Options? {
  var o = Options()
  var i = 0
  while i < argv.count {
    let key = argv[i]
    guard i + 1 < argv.count else { return nil }
    let val = argv[i + 1]
    switch key {
    case "--title", "-title": o.title = val
    case "--message", "-message": o.message = val
    case "--subtitle", "-subtitle": o.subtitle = val
    case "--activate", "-activate": o.activate = val
    case "--group", "-group": o.group = val
    default:
      // Ignore unknown flags (e.g. -psn_ from LaunchServices) and their value.
      if key.hasPrefix("-psn_") { i += 1; continue }
    }
    i += 2
  }
  return o
}

func activateApp(_ bundleId: String?) {
  guard let id = bundleId, !id.isEmpty else { return }
  if let app = NSRunningApplication.runningApplications(withBundleIdentifier: id).first {
    app.activate(options: [.activateAllWindows])
  } else if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: id) {
    NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration())
  }
}

final class Delegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
  let center = UNUserNotificationCenter.current()
  let args = Array(CommandLine.arguments.dropFirst())

  func applicationWillFinishLaunching(_ note: Notification) {
    // Must be set before launch finishes to receive a click that relaunched us.
    center.delegate = self
  }

  func applicationDidFinishLaunching(_ note: Notification) {
    let realArgs = args.filter { !$0.hasPrefix("-psn_") }
    if realArgs.isEmpty {
      // Launched by macOS to deliver a click (or by hand): wait briefly for
      // didReceive, then go away.
      DispatchQueue.main.asyncAfter(deadline: .now() + RELAUNCH_WAIT) { exit(0) }
      return
    }
    guard let opts = parse(realArgs), let message = opts.message else {
      FileHandle.standardError.write("usage: agent-grid-notifier --title T --message M [--subtitle S] [--activate bundleId] [--group id]\n".data(using: .utf8)!)
      exit(2)
    }
    terminateOlderInstances()
    center.requestAuthorization(options: [.alert]) { granted, error in
      guard granted else {
        FileHandle.standardError.write("notifications not authorized\(error.map { ": \($0.localizedDescription)" } ?? "")\n".data(using: .utf8)!)
        exit(3)
      }
      self.post(opts, message)
    }
  }

  func post(_ o: Options, _ message: String) {
    let content = UNMutableNotificationContent()
    content.title = o.title
    content.body = message
    if let s = o.subtitle { content.subtitle = s }
    if let g = o.group { content.threadIdentifier = g }
    if let a = o.activate { content.userInfo = ["activate": a] }
    content.sound = nil // the extension plays its own sounds
    // Same group id replaces the previous banner, like terminal-notifier -group.
    let id = o.group ?? UUID().uuidString
    let req = UNNotificationRequest(identifier: id, content: content, trigger: nil)
    center.add(req) { error in
      if let error = error {
        FileHandle.standardError.write("post failed: \(error.localizedDescription)\n".data(using: .utf8)!)
        exit(4)
      }
      print("posted")
      DispatchQueue.main.asyncAfter(deadline: .now() + LINGER) { exit(0) }
    }
  }

  func terminateOlderInstances() {
    let me = NSRunningApplication.current
    guard let bid = Bundle.main.bundleIdentifier else { return }
    for app in NSRunningApplication.runningApplications(withBundleIdentifier: bid)
    where app.processIdentifier != me.processIdentifier {
      app.terminate()
    }
  }

  // Show the banner even if we're somehow frontmost.
  func userNotificationCenter(_ c: UNUserNotificationCenter, willPresent n: UNNotification,
                              withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
    done([.banner, .list])
  }

  func userNotificationCenter(_ c: UNUserNotificationCenter, didReceive r: UNNotificationResponse,
                              withCompletionHandler done: @escaping () -> Void) {
    if r.actionIdentifier == UNNotificationDefaultActionIdentifier {
      activateApp(r.notification.request.content.userInfo["activate"] as? String)
    }
    done()
    // Give the activation a moment to land before exiting.
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { exit(0) }
  }
}

setvbuf(stdout, nil, _IOLBF, 0) // the extension reads "posted" from a pipe
let app = NSApplication.shared
let delegate = Delegate()
app.delegate = delegate
app.setActivationPolicy(.prohibited)
app.run()
