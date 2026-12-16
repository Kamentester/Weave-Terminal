import AppKit
import libghostty

struct Palette: Codable, Equatable {
    var background, text, accent: UInt32
    static let carbon = Palette(background:0x101010,text:0xd9d9d9,accent:0xf2f2f2)
    static let presets = [
        ("Carbon",carbon),
        ("Graphite",Palette(background:0x242424,text:0xe5e5e5,accent:0xffffff)),
        ("Paper",Palette(background:0xf3f3f3,text:0x242424,accent:0x080808))
    ]
    static func color(_ rgb:UInt32) -> NSColor {
        NSColor(srgbRed:CGFloat(rgb >> 16)/255,green:CGFloat(rgb >> 8 & 255)/255,
                blue:CGFloat(rgb & 255)/255,alpha:1)
    }
    static func rgb(_ color:NSColor) -> UInt32 {
        let c = color.usingColorSpace(.sRGB) ?? .black
        return [c.redComponent,c.greenComponent,c.blueComponent].reduce(UInt32(0)) {
            ($0 << 8) | UInt32((min(1,max(0,$1))*255).rounded())
        }
    }
    private func luminance(_ color:UInt32) -> Double {
        func component(_ shift:Int) -> Double {
            let x = Double((color >> shift) & 255) / 255
            return x <= 0.04045 ? x/12.92 : pow((x+0.055)/1.055,2.4)
        }
        return 0.2126*component(16)+0.7152*component(8)+0.0722*component(0)
    }
    var light:Bool { luminance(background) > luminance(text) }
    var readable:Bool {
        let bg = luminance(background)+0.05
        return [background,text,accent].allSatisfy { $0 <= 0xffffff } &&
            [text,accent].allSatisfy {
                let fg = luminance($0)+0.05
                return max(bg,fg)/min(bg,fg) >= 4.5
            }
    }
    private func shade(_ fraction:Double) -> UInt32 {
        var value:UInt32 = 0
        for shift in [16,8,0] {
            let a=Double((background >> shift) & 255), b=Double((text >> shift) & 255)
            value = (value << 8) | UInt32((a+(b-a)*fraction).rounded())
        }
        return value
    }
    // Slots 0–15 are shared with the CLI's semantic styles.
    var slots:[UInt32] {
        var result = [background,accent,shade(0.95),shade(0.06),shade(0.16),shade(0.78),
                      shade(0.90),text,shade(0.66),accent,text,accent,text,text,accent,accent]
        for i in 0..<216 {
            let level = (0.2126*Double(i/36)+0.7152*Double(i/6%6)+0.0722*Double(i%6))/5
            result.append(shade(level))
        }
        for i in 0..<24 { result.append(shade(Double(i+1)/25)) }
        return result
    }
    func config(in home:URL) -> ghostty_config_t? {
        guard readable, let config=ghostty_config_new() else { return nil }
        func hex(_ n:UInt32) -> String {String(format:"#%06X",n)}
        var lines = ["background = "+hex(background),"foreground = "+hex(text),
                     "cursor-color = "+hex(accent),"cursor-text = "+hex(background),
                     "selection-background = "+hex(text),"selection-foreground = "+hex(background)]
        lines += slots.enumerated().map { "palette = \($0.offset)=\(hex($0.element))" }
        guard let dir = privateDirectory(home,"tmp") else { ghostty_config_free(config);return nil }
        defer {close(dir)}
        let name = UUID().uuidString
        let fd=openat(dir,name,O_RDWR|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0o600)
        guard fd >= 0 else {ghostty_config_free(config);return nil}
        defer {close(fd)}
        unlinkat(dir,name,0)
        let bytes=Array((lines.joined(separator:"\n")+"\n").utf8)
        guard bytes.withUnsafeBytes({write(fd,$0.baseAddress,bytes.count)}) == bytes.count,
              lseek(fd,0,SEEK_SET)==0 else {ghostty_config_free(config);return nil}
        ghostty_config_load_file(config,Bundle.main.resourceURL!.appendingPathComponent("terminal.conf").path)
        ghostty_config_load_file(config,"/dev/fd/\(fd)")
        ghostty_config_finalize(config)
        var bg=ghostty_config_color_s()
        guard ghostty_config_get(config,&bg,"background",10),
              UInt32(bg.r)<<16 | UInt32(bg.g)<<8 | UInt32(bg.b) == background,
              ghostty_config_diagnostics_count(config)==0 else {
            ghostty_config_free(config);return nil
        }
        if self == .carbon {
            var palette=ghostty_config_palette_s()
            guard ghostty_config_get(config,&palette,"palette",7) else {ghostty_config_free(config);return nil}
            let neutral=withUnsafeBytes(of:palette.colors) { bytes in
                bytes.bindMemory(to:ghostty_config_color_s.self).allSatisfy { $0.r==$0.g && $0.g==$0.b }
            }
            guard neutral else {ghostty_config_free(config);return nil}
            if CommandLine.arguments.contains("--check-terminal") {
                fputs("Loaded 256 neutral colours\n",stderr)
            }
        }
        return config
    }
}

private func privateDirectory(_ home:URL,_ child:String) -> Int32? {
    let dir=open(home.appendingPathComponent(child).path,O_DIRECTORY|O_RDONLY|O_NOFOLLOW|O_CLOEXEC)
    return dir >= 0 ? dir : nil
}

final class ThemeMenu:NSObject {
    private let home:URL
    private let menu=NSMenu(title:"Theme")
    private let file="terminal-theme.json"
    private(set) var current=Palette.carbon
    var apply:((ghostty_config_t,Palette)->Void)?
    init(home:URL) {
        self.home=home
        super.init()
        if let dir=privateDirectory(home,".config") {
            defer {close(dir)}
            let fd=openat(dir,file,O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK)
            if fd >= 0 {
                defer {close(fd)}
                var info=stat()
                if fstat(fd,&info)==0,info.st_mode & S_IFMT == S_IFREG,info.st_size<=512 {
                    let data=FileHandle(fileDescriptor:fd,closeOnDealloc:false).readData(ofLength:513)
                    if let saved=try? JSONDecoder().decode(Palette.self,from:data),saved.readable {current=saved}
                }
            }
        }
        for (i,item) in Palette.presets.enumerated() {
            let action=menu.addItem(withTitle:item.0,action:#selector(selectPreset(_:)),keyEquivalent:"")
            action.tag=i;action.target=self
        }
        menu.addItem(.separator())
        menu.addItem(withTitle:"Custom Colours…",action:#selector(customize),keyEquivalent:",").target=self
        menu.addItem(withTitle:"Reset to Carbon",action:#selector(reset),keyEquivalent:"").target=self
        let parent=NSMenuItem()
        NSApp.mainMenu?.insertItem(parent,at:2)
        parent.submenu=menu
        updateChecks()
    }
    private func updateChecks() {
        for (i,item) in Palette.presets.enumerated() { menu.items[i].state=current==item.1 ? .on : .off }
        menu.items[4].state=Palette.presets.contains(where:{$0.1==current}) ? .off : .on
    }
    @discardableResult func change(_ next:Palette) -> Bool {
        guard let apply,let config=next.config(in:home) else {return false}
        defer {ghostty_config_free(config)}
        guard let dir=privateDirectory(home,".config"),let data=try? JSONEncoder().encode(next) else {return false}
        defer {close(dir)}
        let name=UUID().uuidString
        let fd=openat(dir,name,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0o600)
        guard fd>=0 else {return false}
        defer {close(fd);unlinkat(dir,name,0)}
        guard data.withUnsafeBytes({write(fd,$0.baseAddress,data.count)})==data.count,
              renameat(dir,name,dir,file)==0 else {return false}
        current=next
        apply(config,next)
        updateChecks()
        return true
    }
    private func save(_ colors:Palette) {
        if change(colors) {return}
        let alert=NSAlert()
        alert.messageText="Could not apply this theme."
        alert.informativeText="Check that Weave can write to its configuration folder."
        alert.runModal()
    }
    @objc private func selectPreset(_ sender:NSMenuItem) {save(Palette.presets[sender.tag].1)}
    @objc private func reset() {save(.carbon)}
    @objc private func customize() {
        let alert=NSAlert()
        alert.messageText="Custom Colours"
        alert.informativeText="Choose a background, text colour, and accent."
        let wells=[current.background,current.text,current.accent].map { value -> NSColorWell in
            let well=NSColorWell(frame:NSRect(x:0,y:0,width:70,height:28))
            well.color=Palette.color(value)
            return well
        }
        let rows=zip(["Background","Text","Accent"],wells).map { [NSTextField(labelWithString:$0.0) as NSView,$0.1 as NSView] }
        let grid=NSGridView(views:rows)
        grid.columnSpacing=34;grid.rowSpacing=10;grid.frame.size=grid.fittingSize
        alert.accessoryView=grid
        alert.addButton(withTitle:"Apply");alert.addButton(withTitle:"Cancel")
        defer {wells.forEach{$0.deactivate()};NSColorPanel.shared.orderOut(nil)}
        while alert.runModal() == .alertFirstButtonReturn {
            let values=wells.map{Palette.rgb($0.color)}
            let next=Palette(background:values[0],text:values[1],accent:values[2])
            if next.readable {save(next);return}
            alert.informativeText="Choose text and accent colours with more contrast against the background."
        }
    }
}
