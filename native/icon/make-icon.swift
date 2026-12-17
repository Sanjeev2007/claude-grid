// Draws the Agent Grid app icon and writes an .iconset directory of PNGs.
//   swift make-icon.swift <out.iconset>
// Geometry mirrors AppIcon.svg (1024px canvas). No dependencies beyond AppKit.
import AppKit

let out = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "AppIcon.iconset"
try? FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)

func rgb(_ hex: UInt32, _ a: CGFloat = 1) -> NSColor {
  NSColor(srgbRed: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255,
          blue: CGFloat(hex & 0xFF) / 255, alpha: a)
}

let markSVG = """
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none">
  <path d="M8.5 2.75 H19.25 A2 2 0 0 1 21.25 4.75 V14.5" stroke="#ECEFF4" stroke-width="1.5" stroke-linecap="round"/>
  <path d="M5.5 5.75 H16.25 A2 2 0 0 1 18.25 7.75 V17.5" stroke="#ECEFF4" stroke-width="1.5" stroke-linecap="round"/>
  <rect x="2.75" y="8.75" width="12.5" height="12.5" rx="2" stroke="#ECEFF4" stroke-width="1.5"/>
  <path d="M5.75 12.75 L8 15 L5.75 17.25" stroke="#8FA8FF" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M9.5 17.5 H12" stroke="#8FA8FF" stroke-width="1.5" stroke-linecap="round"/>
</svg>
"""
let markImage = NSImage(data: markSVG.data(using: .utf8)!)!

func render(_ px: Int) -> Data {
  let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px,
                             bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                             colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
  rep.size = NSSize(width: px, height: px)
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
  let ctx = NSGraphicsContext.current!.cgContext
  ctx.setShouldAntialias(true)
  ctx.interpolationQuality = .high
  let s = CGFloat(px) / 1024
  ctx.scaleBy(x: s, y: s)
  // Flip so coordinates match the SVG (origin top-left).
  ctx.translateBy(x: 0, y: 1024); ctx.scaleBy(x: 1, y: -1)

  // Body: dark rounded square with a soft drop shadow.
  let body = NSBezierPath(roundedRect: NSRect(x: 100, y: 100, width: 824, height: 824), xRadius: 185, yRadius: 185)
  ctx.saveGState()
  // Shadow offsets/blur are in device space (unaffected by the CTM), so scale by hand.
  ctx.setShadow(offset: CGSize(width: 0, height: -10 * s), blur: 24 * s, color: rgb(0x000000, 0.35).cgColor)
  rgb(0x111318).setFill(); body.fill()
  ctx.restoreGState()
  NSGradient(starting: rgb(0x2B2F3A), ending: rgb(0x111318))!.draw(in: body, angle: 90) // flipped CTM: start color lands at the top
  let rim = NSBezierPath(roundedRect: NSRect(x: 100.5, y: 100.5, width: 823, height: 823), xRadius: 184.5, yRadius: 184.5)
  rim.lineWidth = max(1, 1 / s); rgb(0xFFFFFF, 0.10).setStroke(); rim.stroke()

  // Mark: the 24-unit activity-bar mark (option B, a stack of terminal
  // windows with a >_ prompt) scaled to 520px, white with a soft-blue prompt.
  // AppKit renders SVG natively. Undo our y-flip around it (the context itself
  // isn't flipped, so respectFlipped wouldn't help); the rect is centred.
  let m: CGFloat = 520
  ctx.saveGState()
  ctx.translateBy(x: 0, y: 1024); ctx.scaleBy(x: 1, y: -1)
  markImage.draw(in: NSRect(x: 512 - m / 2, y: 512 - m / 2, width: m, height: m))
  ctx.restoreGState()

  NSGraphicsContext.restoreGraphicsState()
  return rep.representation(using: .png, properties: [:])!
}

for base in [16, 32, 128, 256, 512] {
  for scale in [1, 2] {
    let name = scale == 1 ? "icon_\(base)x\(base).png" : "icon_\(base)x\(base)@2x.png"
    try! render(base * scale).write(to: URL(fileURLWithPath: "\(out)/\(name)"))
  }
}
// Extra loose sizes (64, 1024) for previews; iconutil ignores unknown names, so
// they live next to the iconset rather than inside it.
let previews = (out as NSString).deletingLastPathComponent
for px in [64, 1024] {
  try! render(px).write(to: URL(fileURLWithPath: "\(previews)/AppIcon-\(px).png"))
}
