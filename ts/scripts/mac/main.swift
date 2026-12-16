import AppKit
import libghostty

private func quoted(_ s: String) -> String {
    "'" + s.replacingOccurrences(of: "'", with: "'\\''") + "'"
}

// Walk from the user's home by descriptor. Refuse aliases and shared roots.
private func managedHome(_ base:URL) throws -> URL {
    let root = base.resolvingSymlinksInPath()
    let fd = open(root.path,O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard fd >= 0 else { throw POSIXError(.EACCES) }
    defer { close(fd) }
    func directory(_ parent:Int32,_ name:String) throws -> Int32 {
        if mkdirat(parent,name,0o700) != 0 && errno != EEXIST { throw POSIXError(.EACCES) }
        let child = openat(parent,name,O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard child >= 0 else { throw POSIXError(.EACCES) }
        var info = stat()
        guard fstat(child,&info)==0,info.st_uid==geteuid(),info.st_mode & 0o077 == 0 else {
            close(child)
            throw POSIXError(.EACCES)
        }
        return child
    }
    let weave = try directory(fd,".weave")
    defer { close(weave) }
    let agent = try directory(weave,"agent")
    defer { close(agent) }
    for name in ["workspace","tmp",".config"] { close(try directory(agent,name)) }
    return root.appendingPathComponent(".weave/agent",isDirectory:true)
}

private let checking = CommandLine.arguments.dropFirst().first == "--check-terminal"
private var checkPassed = false
private var appHandle: ghostty_app_t?
private weak var activeView: TerminalView?

private func endSession() {
    DispatchQueue.main.async {
        activeView?.finished = true
        NSApp.terminate(nil)
    }
}

// Terminal output is untrusted. Only the standard ChatGPT PKCE flow may
// request a browser, and the person at the keyboard confirms each launch.
private func loginURL(_ title:String) -> URL? {
    let fields=title.components(separatedBy:":")
    guard fields.count==4,fields[0]=="weave-login",["1455","1457"].contains(fields[1]),
          fields.suffix(2).allSatisfy({$0.utf8.count==43 && $0.range(of:"^[a-zA-Z0-9_-]+$",options:.regularExpression) != nil}) else {return nil}
    var parts=URLComponents(string:"https://auth.openai.com/oauth/authorize")!
    let values=[("response_type","code"),("client_id","app_EMoamEEZ73f0CkXaXp7hrann"),
                ("redirect_uri","http://localhost:\(fields[1])/auth/callback"),
                ("scope","openid profile email offline_access"),("code_challenge",fields[3]),
                ("code_challenge_method","S256"),("id_token_add_organizations","true"),
                ("codex_cli_simplified_flow","true"),("state",fields[2]),("originator","pi")]
    parts.queryItems=values.map{URLQueryItem(name:$0.0,value:$0.1)}
    return parts.url
}

private var askingLogin=false
private func requestLogin(_ title:String) {
    guard !askingLogin,let url=loginURL(title) else {return}
    if checking {
        guard CommandLine.arguments.contains("--check-login"),
              url.host=="auth.openai.com",url.path=="/oauth/authorize",
              loginURL("weave-login:8080:"+title.dropFirst(17))==nil,
              loginURL(title+"&state=duplicate")==nil,
              NSWorkspace.shared.urlForApplication(toOpen:url) != nil else {exit(12)}
        fputs("Validated login and resolved browser\n",stderr)
        checkPassed=true
        NSApp.terminate(nil);return
    }
    askingLogin=true
    defer {askingLogin=false}
    let alert=NSAlert()
    alert.messageText="Sign in with ChatGPT?"
    alert.informativeText="Weave will open auth.openai.com in your default browser."
    alert.addButton(withTitle:"Open Browser")
    alert.addButton(withTitle:"Cancel")
    guard alert.runModal() == .alertFirstButtonReturn else {return}
    if !NSWorkspace.shared.open(url) {
        let warning=NSAlert()
        warning.messageText="Weave could not open your browser."
        warning.informativeText="Copy the sign-in link from the terminal into your browser."
        warning.runModal()
    }
}

private func startEngine(_ home:URL,_ palette:Palette) -> ghostty_app_t? {
    guard ghostty_init(1, CommandLine.unsafeArgv) == GHOSTTY_SUCCESS,
          let config = palette.config(in:home) else { return nil }
    defer { ghostty_config_free(config) }
    var runtime = ghostty_runtime_config_s(userdata:nil, supports_selection_clipboard:false,
    wakeup_cb: { _ in
        DispatchQueue.main.async { if let appHandle { ghostty_app_tick(appHandle) } }
    },
    action_cb: { _, _, action in
        switch action.tag {
        case GHOSTTY_ACTION_SET_TITLE:
            let title=String(cString:action.action.set_title.title)
            if checking {fputs("Title event received\n",stderr)}
            if title.hasPrefix("weave-login:") { DispatchQueue.main.async { requestLogin(title) } }
            return true
        case GHOSTTY_ACTION_RENDER:
            DispatchQueue.main.async { activeView?.redraw() }
            return true
        case GHOSTTY_ACTION_RING_BELL:
            DispatchQueue.main.async { NSSound.beep() }
            return true
        case GHOSTTY_ACTION_SHOW_CHILD_EXITED:
            endSession()
            return true
        default: return false
        }
    },
    // Clipboard access is limited to explicit native Copy and Paste commands.
    read_clipboard_cb: { _,_,_,_,_,_ in GHOSTTY_CLIPBOARD_READ_UNAVAILABLE },
    confirm_read_clipboard_cb: { _,_,_,_ in },
    write_clipboard_cb: { _,_,_,_,_ in },
    close_surface_cb: { _,_ in endSession() })
    return ghostty_app_new(&runtime, config)
}

private final class TerminalView: NSView {
    var surface: ghostty_surface_t?
    var finished = false
    override var acceptsFirstResponder: Bool { true }
    override var isFlipped: Bool { true }
    func start(_ engine: ghostty_app_t, folder: URL) -> Bool {
        let root = Bundle.main.resourceURL!
        let node = root.appendingPathComponent("runtime/node").path
        let cli = root.appendingPathComponent("Weave/ts/dist/index.js").path
        var cfg = ghostty_surface_config_new()
        cfg.platform_tag = GHOSTTY_PLATFORM_MACOS
        cfg.platform.macos.nsview = Unmanaged.passUnretained(self).toOpaque()
        cfg.scale_factor = Double(window?.backingScaleFactor ?? 1)
        cfg.wait_after_command = false
        let home = folder.deletingLastPathComponent().path
        var args = ["/usr/bin/sandbox-exec","-D","ROOT="+home,"-D","RES="+root.path,
                    "-f",root.appendingPathComponent("workspace.sb").path,
                    "/usr/bin/env","-i","HOME="+home,"TMPDIR="+home+"/tmp",
                    "WEAVE_MANAGED_HOME="+home,"SHELL=/bin/sh","TERM=xterm-256color",
                    "WEAVE_NATIVE_PALETTE=1","COLORTERM=truecolor","LANG=en_US.UTF-8",
                    "PATH="+root.path+"/runtime:"+root.path+"/runtime/python/bin:/usr/bin:/bin:/usr/sbin:/sbin",
                    node,cli]
        if checking && CommandLine.arguments.contains("--check-login") {
            args.removeLast()
            args += ["--input-type=module","-e","await (await import(process.argv[1])).startCodexOAuth()",root.appendingPathComponent("Weave/ts/dist/core/codex_oauth.js").absoluteString]
        }
        let command = args.map(quoted).joined(separator:" ")
        surface = folder.path.withCString { path in
            command.withCString { cmd in
                cfg.working_directory = path
                cfg.command = cmd
                return ghostty_surface_new(engine, &cfg)
            }
        }
        guard let surface else { return false }
        resizeGrid()
        ghostty_surface_set_focus(surface, true)
        ghostty_surface_refresh(surface)
        return true
    }
    func stop() {
        if let s = surface { surface = nil; ghostty_surface_free(s) }
    }
    func redraw() { if let surface { ghostty_surface_draw(surface) } }
    func resizeGrid() {
        guard let surface, let window, bounds.width > 0, bounds.height > 0 else { return }
        let pixels = convertToBacking(bounds)
        ghostty_surface_set_content_scale(surface,window.backingScaleFactor,window.backingScaleFactor)
        if let display = window.screen?.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber {
            ghostty_surface_set_display_id(surface,display.uint32Value)
        }
        ghostty_surface_set_size(surface,UInt32(pixels.width),UInt32(pixels.height))
    }
    override func layout() { super.layout(); resizeGrid() }
    override func viewDidChangeBackingProperties() { super.viewDidChangeBackingProperties(); resizeGrid() }
    func focus(_ value: Bool) { if let surface { ghostty_surface_set_focus(surface,value) } }
    private func mods(_ event: NSEvent) -> ghostty_input_mods_e {
        var flags: UInt32 = 0
        for (mask,bit) in [(NSEvent.ModifierFlags.shift,GHOSTTY_MODS_SHIFT),(.control,GHOSTTY_MODS_CTRL),
                           (.option,GHOSTTY_MODS_ALT),(.command,GHOSTTY_MODS_SUPER),(.capsLock,GHOSTTY_MODS_CAPS)] {
            if event.modifierFlags.contains(mask) { flags |= bit.rawValue }
        }
        return ghostty_input_mods_e(rawValue:flags)
    }
    private func key(_ event: NSEvent, _ action: ghostty_input_action_e) {
        guard let surface else { return }
        var k = ghostty_input_key_s()
        k.action = action
        k.keycode = UInt32(event.keyCode)
        k.mods = mods(event)
        k.unshifted_codepoint = event.characters(byApplyingModifiers: [])?.unicodeScalars.first?.value ?? 0
        let text = event.characters ?? ""
        if let ch = text.unicodeScalars.first, ch.value >= 32, ch.value != 127,
           !(0xF700...0xF8FF).contains(ch.value), !event.modifierFlags.contains(.control), action != GHOSTTY_ACTION_RELEASE {
            k.consumed_mods = ghostty_input_mods_e(rawValue:k.mods.rawValue & (GHOSTTY_MODS_SHIFT.rawValue | GHOSTTY_MODS_ALT.rawValue))
            text.withCString { k.text = $0; _ = ghostty_surface_key(surface,k) }
        } else { _ = ghostty_surface_key(surface,k) }
    }
    override func keyDown(with e:NSEvent) { key(e,e.isARepeat ? GHOSTTY_ACTION_REPEAT : GHOSTTY_ACTION_PRESS) }
    override func keyUp(with e:NSEvent) { key(e,GHOSTTY_ACTION_RELEASE) }
    override func mouseDown(with e:NSEvent) {
        window?.makeFirstResponder(self)
        mouseMoved(with:e)
        if let surface { _ = ghostty_surface_mouse_button(surface,GHOSTTY_MOUSE_PRESS,GHOSTTY_MOUSE_LEFT,mods(e)) }
    }
    override func mouseDragged(with e:NSEvent) { mouseMoved(with:e) }
    override func mouseUp(with e:NSEvent) {
        mouseMoved(with:e)
        if let surface { _ = ghostty_surface_mouse_button(surface,GHOSTTY_MOUSE_RELEASE,GHOSTTY_MOUSE_LEFT,mods(e)) }
    }
    override func mouseMoved(with e:NSEvent) {
        let p = convert(e.locationInWindow,from:nil)
        if let surface { ghostty_surface_mouse_pos(surface,p.x,p.y,mods(e)) }
    }
    override func scrollWheel(with e:NSEvent) {
        if let surface { ghostty_surface_mouse_scroll(surface,e.scrollingDeltaX,e.scrollingDeltaY,e.hasPreciseScrollingDeltas ? 1 : 0) }
    }
    @objc func copy(_ sender:Any?) {
        guard let surface else { return }
        var t = ghostty_text_s()
        guard ghostty_surface_read_selection(surface,&t) else { return }
        defer { ghostty_surface_free_text(surface,&t) }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(String(cString:t.text),forType:.string)
    }
    @objc func paste(_ sender:Any?) {
        guard let surface,let text = NSPasteboard.general.string(forType:.string) else { return }
        guard !text.unicodeScalars.contains(where: { $0.value == 0 || $0.value == 27 }) else { NSSound.beep();return }
        if text.contains(where: { $0.isNewline }) {
            let alert = NSAlert()
            alert.messageText = "Paste multiple lines into Weave?"
            alert.informativeText = "Line breaks can submit commands."
            alert.addButton(withTitle:"Cancel")
            alert.addButton(withTitle:"Paste")
            guard alert.runModal() == .alertSecondButtonReturn else { return }
        }
        text.withCString { ghostty_surface_paste_text(surface,$0,UInt(text.utf8.count)) }
    }
}

private final class Host:NSObject, NSApplicationDelegate, NSWindowDelegate {
    var themes:ThemeMenu!
    var window:NSWindow!
    let terminal = TerminalView()
    func applicationDidFinishLaunching(_ n:Notification) {
        NSApp.activate(ignoringOtherApps:true)
        var base = FileManager.default.homeDirectoryForCurrentUser
        if checking {
            base = URL(fileURLWithPath:FileManager.default.currentDirectoryPath)
            guard let temp = ProcessInfo.processInfo.environment["TMPDIR"],
                  base.deletingLastPathComponent().resolvingSymlinksInPath().path == URL(fileURLWithPath:temp).resolvingSymlinksInPath().path,
                  FileManager.default.fileExists(atPath:base.path+"/.weave-native-fixture") else { exit(3) }
        }
        let folder:URL
        do {
            folder = try managedHome(base).appendingPathComponent("workspace",isDirectory:true)
        } catch {
            if checking { exit(5) }
            let alert = NSAlert()
            alert.messageText = "Weave could not open its private folder."
            alert.informativeText = "Check ownership and permissions under ~/.weave. Weave requires private directories and cannot use symbolic links."
            alert.runModal()
            NSApp.terminate(nil);return
        }
        let home=folder.deletingLastPathComponent()
        themes=ThemeMenu(home:home)
        appHandle = startEngine(home,themes.current)
        window = NSWindow(contentRect:NSRect(x:0,y:0,width:940,height:620),styleMask:[.titled,.resizable,.closable,.miniaturizable],backing:.buffered,defer:false)
        window.title = "Weave"
        window.appearance = NSAppearance(named:themes.current.light ? .aqua : .darkAqua)
        window.backgroundColor=Palette.color(themes.current.background)
        window.minSize = NSSize(width:440,height:300)
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.acceptsMouseMovedEvents = true
        window.contentView = terminal
        window.center()
        window.makeKeyAndOrderFront(nil)
        activeView = terminal
        guard let engine = appHandle, terminal.start(engine,folder:folder) else {
            if checking { exit(4) }
            let alert=NSAlert(); alert.messageText="Weave could not start the terminal."; alert.runModal()
            NSApp.terminate(nil);return
        }
        themes.apply = { [weak self] config,palette in
            guard let self,let surface=self.terminal.surface,let engine=appHandle else {return}
            ghostty_app_update_config(engine,config)
            ghostty_surface_update_config(surface,config)
            self.window.appearance=NSAppearance(named:palette.light ? .aqua : .darkAqua)
            self.window.backgroundColor=Palette.color(palette.background)
            self.terminal.redraw()
        }
        window.makeFirstResponder(terminal)
        if checking { checkSurface(terminal,window) }
    }
    func windowDidResize(_ n:Notification) { terminal.resizeGrid() }
    func windowDidChangeScreen(_ n:Notification) { terminal.resizeGrid() }
    func windowDidBecomeKey(_ n:Notification) { terminal.focus(true) }
    func windowDidResignKey(_ n:Notification) { terminal.focus(false) }
    func applicationDidBecomeActive(_ n:Notification) { if let appHandle { ghostty_app_set_focus(appHandle,true) } }
    func applicationDidResignActive(_ n:Notification) { if let appHandle { ghostty_app_set_focus(appHandle,false) } }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender:NSApplication)->Bool { true }
    func applicationShouldTerminate(_ sender:NSApplication)->NSApplication.TerminateReply {
        if checking || terminal.finished || terminal.surface == nil { return .terminateNow }
        let alert = NSAlert()
        alert.messageText = "End this Weave session?"
        alert.informativeText = "Closing the terminal interrupts any work still running."
        alert.addButton(withTitle:"Keep working"); alert.addButton(withTitle:"End session")
        return alert.runModal() == .alertSecondButtonReturn ? .terminateNow : .terminateCancel
    }
    func windowShouldClose(_ sender:NSWindow)->Bool { NSApp.terminate(nil);return false }
    func applicationWillTerminate(_ n:Notification) {
        terminal.stop()
        if let engine = appHandle { appHandle = nil;ghostty_app_free(engine) }
        if checking { fputs(checkPassed ? "PASS: child exited\n" : "FAIL: early exit\n",stderr) }
    }
}

private func checkSurface(_ view:TerminalView,_ window:NSWindow) {
    var stage = 0
    var columns:UInt16 = 0
    let deadline = Date().addingTimeInterval(18)
    func enter(_ line:String, submit:Bool=true) {
        let codes:[Character:UInt16] = ["6":22,".":47,"3":20,"-":27,"m":46,"o":31,"d":2,"a":0,"s":1,"r":15,"\u{1b}":53,"/":44,"h":4,"e":14,"l":37,"p":35,"q":12,"u":32,"i":34,"t":17,"\r":36]
        for ch in line+(submit ? "\r" : "") {
            let e = NSEvent.keyEvent(with:.keyDown,location:.zero,modifierFlags:[],timestamp:0,windowNumber:window.windowNumber,context:nil,characters:String(ch),charactersIgnoringModifiers:String(ch),isARepeat:false,keyCode:codes[ch]!)!
            view.keyDown(with:e)
        }
    }
    Timer.scheduledTimer(withTimeInterval:0.15,repeats:true) { timer in
        guard let surface = view.surface else { return }
        var selection = ghostty_selection_s()
        selection.top_left.tag = GHOSTTY_POINT_VIEWPORT
        selection.top_left.coord = GHOSTTY_POINT_COORD_TOP_LEFT
        selection.bottom_right.tag = GHOSTTY_POINT_VIEWPORT
        selection.bottom_right.coord = GHOSTTY_POINT_COORD_BOTTOM_RIGHT
        var t = ghostty_text_s()
        guard ghostty_surface_read_text(surface,selection,&t) else { return }
        let text=String(cString:t.text)
        ghostty_surface_free_text(surface,&t)
        let size = ghostty_surface_size(surface)
        if Date() > deadline {
            fputs("FAIL: stage \(stage), grid \(size.columns)x\(size.rows), viewport length \(text.count)\n",stderr)
            timer.invalidate();NSApp.terminate(nil);return
        }
        if CommandLine.arguments.contains("--check-model") || CommandLine.arguments.contains("--check-model-restart") {
            let restarted=CommandLine.arguments.contains("--check-model-restart")
            let current=restarted ? "gpt-6.3-astra" : "gpt-6.1-terra"
            if stage==0 && text.contains("Ready") && text.contains(current) {
                stage=1;enter("/model")
            } else if stage==1 && text.contains("Search models") && text.contains("→ ✓ "+current) {
                if restarted {
                    stage=5;enter("\u{1b}",submit:false)
                } else {
                    stage=2;enter("6.3-astra",submit:false)
                }
            } else if stage==2 && text.contains("1/1") && text.contains("gpt-6.3-astra") {
                stage=3;enter("")
            } else if stage==3 && text.contains("Model: gpt-6.3-astra") && !text.contains("Search models") {
                stage=4;enter("")
            } else if stage==4 || (stage==5 && !text.contains("Search models")) {
                stage=6;enter("/help")
            } else if stage==6 && text.contains("/reload") && text.contains("gpt-6.3-astra") {
                fputs("Model prompt responsive\n",stderr)
                stage=7;checkPassed=true;enter("/quit")
            }
            return
        }
        if stage==0 && CommandLine.arguments.contains("--check-onboarding") && text.contains("do you have a name for me") {
            checkPassed=true
            fputs("First launch: onboarding visible\n",stderr)
            timer.invalidate();NSApp.terminate(nil);return
        }
        if stage==0 && text.lowercased().contains("weave") && text.contains("Ready") && text.contains("offline-native-test") {
            guard window.firstResponder === view, view.layer != nil else {
                fputs("FAIL: no focused rendering layer\n",stderr);NSApp.terminate(nil);return
            }
            if CommandLine.arguments.contains("--check-theme") {
                guard let menu=NSApp.mainMenu?.item(at:2)?.submenu, menu.title=="Theme",
                      delegate.themes.current == .carbon,
                      Palette.carbon.slots.count==256,
                      Palette.carbon.slots.allSatisfy({$0 % 0x010101 == 0}) else {exit(6)}
                menu.performActionForItem(at:2)
                guard delegate.themes.current.light else {exit(7)}
                menu.performActionForItem(at:5)
                guard delegate.themes.current == .carbon,
                      !delegate.themes.change(Palette(background:0,text:0,accent:0)),
                      delegate.themes.change(Palette(background:0x131313,text:0xfafafa,accent:0xeeeeee)) else {exit(8)}
                fputs("Theme controls passed\n",stderr)
            }
            if CommandLine.arguments.contains("--check-saved") {
                guard delegate.themes.current.accent==0xeeeeee else {exit(9)}
                fputs("Saved theme restored\n",stderr)
            }
            columns = size.columns
            fputs("CLI ready: \(columns)x\(size.rows)\n",stderr)
            stage=1;window.setContentSize(NSSize(width:740,height:520))
        } else if stage==1 && size.columns < columns {
            fputs("Resized: \(size.columns)x\(size.rows)\n",stderr)
            stage=2;enter("/help")
        } else if stage==2 && text.contains("/reload") && text.contains("/thinking") && !text.contains("/learn") {
            fputs("Help visible after key events\n",stderr)
            stage=3;enter("/reload")
        } else if stage==3 && text.contains("Permissions reset") {
            fputs("Reload preserved conversation controls\n",stderr)
            stage=4;checkPassed=true;enter("/quit")
        }
    }
}

private let app = NSApplication.shared
private let delegate = Host()
app.setActivationPolicy(.regular)
app.delegate = delegate
let menu = NSMenu()
let applicationMenu = NSMenu()
applicationMenu.addItem(withTitle:"Quit Weave",action:#selector(NSApplication.terminate(_:)),keyEquivalent:"q")
menu.addItem(withTitle:"",action:nil,keyEquivalent:"").submenu = applicationMenu
let edit = NSMenu(title:"Edit")
edit.addItem(withTitle:"Copy",action:#selector(TerminalView.copy(_:)),keyEquivalent:"c")
edit.addItem(withTitle:"Paste",action:#selector(TerminalView.paste(_:)),keyEquivalent:"v")
menu.addItem(withTitle:"",action:nil,keyEquivalent:"").submenu = edit
let windowMenu = NSMenu(title:"Window")
windowMenu.addItem(withTitle:"Minimize",action:#selector(NSWindow.performMiniaturize(_:)),keyEquivalent:"m")
windowMenu.addItem(withTitle:"Close",action:#selector(NSWindow.performClose(_:)),keyEquivalent:"w")
menu.addItem(withTitle:"",action:nil,keyEquivalent:"").submenu = windowMenu
app.windowsMenu = windowMenu
app.mainMenu = menu
app.run()
