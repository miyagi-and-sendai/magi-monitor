import AppKit
import WebKit

final class Panel: NSWindow {
    static let defaultSize = NSSize(width: 400, height: 350)
    private var resizeAnchor: (rect: NSRect, mouse: NSPoint, dx: CGFloat, dy: CGFloat)?
    var scale: CGFloat { min(frame.width / Self.defaultSize.width, frame.height / Self.defaultSize.height) }
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }

    func resize(to size: NSSize, from rect: NSRect, left: Bool = false, bottom: Bool = true) {
        let available = screen?.visibleFrame ?? NSScreen.main?.visibleFrame ?? rect
        let w = min(max(minSize.width, size.width.rounded()), maxSize.width, available.width)
        let h = min(max(minSize.height, size.height.rounded()), maxSize.height, available.height)
        let x = left ? rect.maxX - w : rect.minX
        let y = bottom ? rect.maxY - h : rect.minY
        let target = NSRect(x: max(available.minX, min(x, available.maxX-w)),
                            y: max(available.minY, min(y, available.maxY-h)), width: w, height: h)
        guard target != frame else { return }
        setFrame(target, display: true)
    }

    func zoom(by step: CGFloat) {
        let size = frame.size
        let available = screen?.visibleFrame.size ?? maxSize
        let lower = max(minSize.width / size.width, minSize.height / size.height)
        let upper = min(min(maxSize.width, available.width) / size.width,
                        min(maxSize.height, available.height) / size.height)
        let factor = min(upper, max(lower, 1 + step / size.width))
        resize(to: NSSize(width: size.width * factor, height: size.height * factor), from: frame)
    }

    override func sendEvent(_ event: NSEvent) {
        if let anchor = resizeAnchor {
            if event.type == .leftMouseDragged {
                let mouse = convertPoint(toScreen: event.locationInWindow)
                let size = NSSize(width: anchor.rect.width + (mouse.x - anchor.mouse.x) * anchor.dx,
                                  height: anchor.rect.height + (mouse.y - anchor.mouse.y) * anchor.dy)
                resize(to: size, from: anchor.rect, left: anchor.dx < 0, bottom: anchor.dy < 0)
                return
            }
            if event.type == .leftMouseUp {
                resizeAnchor = nil
                return
            }
        }
        if event.type == .rightMouseDown {
            if let view = contentView, let menu = view.menu {
                NSMenu.popUpContextMenu(menu, with: event, for: view)
                return
            }
        }
        if event.type == .leftMouseDown {
            let width = frame.width / scale, height = frame.height / scale
            let point = NSPoint(x: event.locationInWindow.x / scale, y: height - event.locationInWindow.y / scale)
            let xMargin = min(point.x, width - point.x), yMargin = min(point.y, height - point.y)
            let corner = max(xMargin, yMargin) <= 12
            if corner || min(xMargin, yMargin) <= 5 {
                let dx: CGFloat = corner || xMargin <= 5 ? (point.x < width / 2 ? -1 : 1) : 0
                let dy: CGFloat = corner || yMargin <= 5 ? (point.y < height / 2 ? 1 : -1) : 0
                resizeAnchor = (frame, convertPoint(toScreen: event.locationInWindow), dx, dy)
                return
            }
            let mapHeight = height - 36
            let center = NSRect(x: width / 2 - 50, y: mapHeight * 162 / 314 - 20, width: 100, height: 40)
            let header = point.y < 66 && xMargin < width * 0.28
            if center.contains(point) || header {
                if let web = contentView as? WKWebView, web.title == "MAGI" {
                    performDrag(with: event)
                    return
                }
            }
        }
        super.sendEvent(event)
    }
}

@MainActor
final class Monitor: NSObject, NSApplicationDelegate, WKNavigationDelegate {
    private var panel: Panel!
    private let web = WKWebView()
    private var pin: NSMenuItem!
    private var helper: Process?
    private var timer: Timer?
    private var input: FileHandle?
    private var waitingSince: TimeInterval?
    private var retryDelay: TimeInterval = 1
    private var pending = Data()
    private let defaults = UserDefaults.standard

    func applicationDidFinishLaunching(_ note: Notification) {
        let menu = NSMenu()
        pin = menu.addItem(withTitle: "항상 위", action: #selector(togglePin), keyEquivalent: "t")
        pin.target = self
        menu.addItem(withTitle: "설정…", action: #selector(openSettings), keyEquivalent: ",").target = self
        menu.addItem(.separator())
        menu.addItem(withTitle: "확대", action: #selector(enlarge), keyEquivalent: "=").target = self
        menu.addItem(withTitle: "축소", action: #selector(shrink), keyEquivalent: "-").target = self
        menu.addItem(withTitle: "기본 크기", action: #selector(resetSize), keyEquivalent: "0").target = self
        menu.addItem(withTitle: "가운데로 이동", action: #selector(recenter), keyEquivalent: "").target = self
        menu.addItem(withTitle: "최소화", action: #selector(minimize), keyEquivalent: "m").target = self
        menu.addItem(.separator())
        menu.addItem(withTitle: "MAGI 종료", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let bar = NSMenu()
        bar.addItem(withTitle: "", action: nil, keyEquivalent: "").submenu = menu
        NSApp.mainMenu = bar
        let edit = NSMenu(title: "편집")
        edit.addItem(withTitle: "복사", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "전체 선택", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        bar.addItem(withTitle: "", action: nil, keyEquivalent: "").submenu = edit

        panel = Panel(contentRect: NSRect(origin: .zero, size: Panel.defaultSize),
                      styleMask: [.borderless, .miniaturizable, .resizable], backing: .buffered, defer: false)
        panel.title = "MAGI"
        panel.backgroundColor = .black
        panel.hasShadow = true
        panel.isReleasedWhenClosed = false
        panel.minSize = NSSize(width: 320, height: 280)
        panel.maxSize = NSSize(width: 1000, height: 875)
        panel.center()
        panel.setFrameAutosaveName("MAGIPanel")
        if !NSScreen.screens.contains(where: { $0.visibleFrame.intersects(panel.frame) }) { panel.center() }
        applyPin()
        web.menu = menu.copy() as? NSMenu
        web.navigationDelegate = self
        let controller = web.configuration.userContentController
        controller.add(self, name: "blink")
        controller.add(self, name: "openRequest")
        controller.addUserScript(WKUserScript(
            source: "window.magiDesktop=true;", injectionTime: .atDocumentStart, forMainFrameOnly: true))
        if let prefs = defaults.dictionary(forKey: "BlinkSettings"),
           let data = try? JSONSerialization.data(withJSONObject: prefs) {
            controller.addUserScript(WKUserScript(
                source: "window.magiPrefs=" + String(decoding: data, as: UTF8.self),
                injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        panel.contentView = web
        panel.delegate = self
        web.pageZoom = panel.scale
        panel.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        guard let url = Bundle.main.url(forResource: "index", withExtension: "html") else { return }
        web.loadFileURL(url, allowingReadAccessTo: url)
    }

    func applyPin() {
        let enabled = defaults.bool(forKey: "AlwaysOnTop")
        panel.level = enabled ? .floating : .normal
        pin.state = enabled ? .on : .off
        web.menu?.items.first?.state = pin.state
    }
    @objc func togglePin() {
        defaults.set(panel.level != .floating, forKey: "AlwaysOnTop")
        applyPin()
    }
    @objc func recenter() { panel.center() }
    @objc func openSettings() { web.evaluateJavaScript("window.magiSettings()") }
    @objc func enlarge() { panel.zoom(by: 80) }
    @objc func shrink() { panel.zoom(by: -80) }
    @objc func resetSize() { panel.resize(to: Panel.defaultSize, from: panel.frame) }
    @objc func minimize() { panel.miniaturize(nil) }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        panel.deminiaturize(nil)
        panel.makeKeyAndOrderFront(nil)
        return true
    }
    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
        if timer == nil { startReader() }
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }

    private func startReader() {
        let worker = Process()
        let source = Pipe(), output = Pipe()
        worker.executableURL = URL(fileURLWithPath: "/opt/homebrew/bin/node")
        worker.arguments = [Bundle.main.resourceURL!.appendingPathComponent("server.mjs").path, "--desktop"]
        worker.standardInput = source
        worker.standardOutput = output
        worker.standardError = FileHandle.nullDevice
        helper = worker
        input = source.fileHandleForWriting
        _ = fcntl(source.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
        worker.terminationHandler = { [weak self] process in
            DispatchQueue.main.async { self?.disconnected(process) }
        }
        output.fileHandleForReading.readabilityHandler = { [weak self, weak worker] handle in
            let bytes = handle.availableData
            if bytes.isEmpty { handle.readabilityHandler = nil }
            DispatchQueue.main.async {
                guard let self, let worker, self.helper === worker else { return }
                if bytes.isEmpty { self.disconnected(worker) }
                else { self.accept(bytes) }
            }
        }
        do { try worker.run() } catch {
            if retryDelay > 1 { disconnected(worker); return }
            stopReader()
            let alert = NSAlert(error: error)
            alert.informativeText = "/opt/homebrew/bin/node 실행을 확인해 주세요."
            alert.runModal()
            NSApp.terminate(nil)
            return
        }
        timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.requestUpdate() }
        }
        requestUpdate()
    }
    private func requestUpdate() {
        guard let worker = helper, let input else { return }
        guard worker.isRunning else { disconnected(worker); return }
        let now = ProcessInfo.processInfo.systemUptime
        if let waitingSince {
            if now - waitingSince >= 10 { disconnected(worker) }
            return
        }
        guard !panel.isMiniaturized else { return }
        do {
            try input.write(contentsOf: Data([10]))
            waitingSince = now
        } catch { disconnected(worker) }
    }
    private func accept(_ bytes: Data) {
        pending.append(bytes)
        while let end = pending.firstIndex(of: 10) {
            let packet = pending[..<end]
            if retryDelay > 1, (try? JSONSerialization.jsonObject(with: packet)) is [Any] {
                retryDelay = 1
            }
            let line = String(decoding: packet, as: UTF8.self)
            pending.removeSubrange(...end)
            waitingSince = nil
            web.callAsyncJavaScript("window.magiUpdate(line)", arguments: ["line":line],
                                    in: nil, in: .page, completionHandler: nil)
        }
    }
    private func stopReader() {
        timer?.invalidate()
        timer = nil
        let worker = helper
        helper = nil
        waitingSince = nil
        pending.removeAll()
        (worker?.standardOutput as? Pipe)?.fileHandleForReading.readabilityHandler = nil
        try? input?.close()
        input = nil
        if worker?.isRunning == true { worker?.terminate() }
    }
    private func disconnected(_ worker: Process) {
        guard helper === worker else { return }
        stopReader()
        web.evaluateJavaScript("window.magiUpdate(null)")
        timer = Timer.scheduledTimer(withTimeInterval: retryDelay, repeats: false) { [weak self] _ in
            Task { @MainActor in self?.startReader() }
        }
        retryDelay = min(30, retryDelay * 2)
    }
    func applicationWillTerminate(_ notification: Notification) { stopReader() }
}

extension Monitor: NSWindowDelegate, WKScriptMessageHandler {
    private func openRequest(_ value: [String: Any]) {
        let bundle: String
        switch value["agent"] as? String {
        case "c": bundle = "com.anthropic.claudefordesktop"
        case "g": bundle = "com.google.antigravity"
        case "x": bundle = "com.openai.codex"
        default: return
        }
        let workspace = NSWorkspace.shared
        guard let app = workspace.urlForApplication(withBundleIdentifier: bundle) else {
            NSSound.beep()
            return
        }
        let config = NSWorkspace.OpenConfiguration()
        config.activates = true
        let raw = value["thread"] as? String
        var link: URL?
        if bundle == "com.openai.codex", let raw, let id = UUID(uuidString: raw) {
            link = URL(string: "codex://threads/\(id.uuidString.lowercased())")
        } else if bundle == "com.anthropic.claudefordesktop", let raw,
                  raw.range(of: "^local_[A-Za-z0-9-]{1,64}$", options: .regularExpression) != nil {
            link = URL(string: "claude://code/continue?session=\(raw)")
        }
        if let url = link {
            workspace.open([url], withApplicationAt: app, configuration: config) { _, error in
                if error != nil {
                    Task { @MainActor in
                        NSWorkspace.shared.openApplication(at: app, configuration: NSWorkspace.OpenConfiguration())
                    }
                }
            }
        } else {
            workspace.openApplication(at: app, configuration: config)
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let value = message.body as? [String: Any] else { return }
        if message.name == "openRequest" {
            openRequest(value)
            return
        }
        guard message.name == "blink",
              let enabled = value["enabled"] as? Bool, let hz = value["hz"] as? Double,
              let strength = value["strength"] as? Double, let stampHz = value["stampHz"] as? Double,
              (0...4).contains(hz), (0...4).contains(stampHz), (0...100).contains(strength) else { return }
        let meterContrast = value["meterContrast"] as? Double ?? 52
        guard (10...100).contains(meterContrast) else { return }
        defaults.set(["enabled": enabled, "hz": hz, "stampHz": stampHz, "strength": strength,
                      "meterContrast": meterContrast,
                      "details": value["details"] as? Bool ?? true,
                      "quotaBars": value["quotaBars"] as? Bool ?? true,
                      "footerFX": value["footerFX"] as? Bool ?? true], forKey: "BlinkSettings")
    }
    func windowDidResize(_ notification: Notification) {
        web.pageZoom = panel.scale
    }
}

@main
struct Launcher {
    @MainActor static func main() {
        let app = NSApplication.shared
        let monitor = Monitor()
        app.setActivationPolicy(.regular)
        app.delegate = monitor
        withExtendedLifetime(monitor) { app.run() }
    }
}
