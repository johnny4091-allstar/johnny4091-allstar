import AVFoundation
import UIKit

/// Live TV, several channels at once (2 or 3 on an iPhone). The screen with the blue outline has the sound. Tap a screen to give it the
/// sound and tap it again to take it full screen; swipe up or down on it for the next or previous channel; "Channels" picks one from the
/// list. Every extra screen is another stream, so the screens ask for no more than standard definition, and a phone with little memory
/// is offered two.
final class MultiScreenView: UIView {
    private final class Cell {
        var index: Int
        let player = AVPlayer()
        let layer = AVPlayerLayer()
        let box = UIView()
        let label = UILabel()
        let sound = UILabel()
        let note = UILabel()
        var tries = 0
        var observation: NSKeyValueObservation?
        var work: DispatchWorkItem?
        init(index: Int) { self.index = index }
    }

    private let channels: [LiveChannel]
    private let userAgent: String
    private let onFull: (Int) -> Void
    private let onClose: () -> Void
    private let onPick: (@escaping (Int) -> Void) -> Void
    private var cells: [Cell] = []
    private var focus = 0
    private let bar = UIView()
    private let countButtons: [UIButton]
    private let hint = UILabel()
    private var released = false

    /// How many screens this phone can play smoothly.
    static var maxScreens: Int { ProcessInfo.processInfo.physicalMemory < 3_500_000_000 ? 2 : 3 }

    init(channels: [LiveChannel], start: Int, userAgent: String, onFull: @escaping (Int) -> Void, onClose: @escaping () -> Void,
         onPick: @escaping (@escaping (Int) -> Void) -> Void) {
        self.channels = channels
        self.userAgent = userAgent
        self.onFull = onFull
        self.onClose = onClose
        self.onPick = onPick
        self.countButtons = (2...MultiScreenView.maxScreens).map { n in
            let b = UIButton(type: .system)
            b.setTitle("\(n)", for: .normal)
            b.tag = n
            return b
        }
        super.init(frame: .zero)
        backgroundColor = .black

        bar.backgroundColor = UIColor(red: 0.02, green: 0.04, blue: 0.09, alpha: 0.92)
        addSubview(bar)
        let close = barButton("\u{2715}  Close")
        close.addTarget(self, action: #selector(closeTapped), for: .touchUpInside)
        let pick = barButton("Channels")
        pick.addTarget(self, action: #selector(pickTapped), for: .touchUpInside)
        let counts = countButtons.map { b -> UIButton in
            style(b)
            b.addTarget(self, action: #selector(countTapped(_:)), for: .touchUpInside)
            return b
        }
        let row = UIStackView(arrangedSubviews: [close] + counts + [pick])
        row.spacing = 8
        row.distribution = .equalSpacing
        row.translatesAutoresizingMaskIntoConstraints = false
        bar.addSubview(row)
        NSLayoutConstraint.activate([
            row.topAnchor.constraint(equalTo: bar.topAnchor, constant: 6),
            row.bottomAnchor.constraint(equalTo: bar.bottomAnchor, constant: -6),
            row.leadingAnchor.constraint(equalTo: bar.safeAreaLayoutGuide.leadingAnchor, constant: 10),
            row.trailingAnchor.constraint(equalTo: bar.safeAreaLayoutGuide.trailingAnchor, constant: -10),
        ])

        hint.text = "Tap for sound \u{00B7} tap again for full screen \u{00B7} swipe up or down to change channel"
        hint.textColor = UIColor(white: 1, alpha: 0.8)
        hint.font = .systemFont(ofSize: 11)
        hint.textAlignment = .center
        hint.backgroundColor = UIColor(white: 0, alpha: 0.55)
        addSubview(hint)

        let n = min(2, MultiScreenView.maxScreens)
        for i in 0..<n { addCell(index: (start + i) % channels.count) }
        updateButtons()
        applyFocus()
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    // MARK: Look

    private func style(_ b: UIButton) {
        b.setTitleColor(.white, for: .normal)
        b.titleLabel?.font = .systemFont(ofSize: 15, weight: .semibold)
        b.contentEdgeInsets = UIEdgeInsets(top: 7, left: 14, bottom: 7, right: 14)
        b.backgroundColor = UIColor(white: 1, alpha: 0.16)
        b.layer.cornerRadius = 10
    }

    private func barButton(_ title: String) -> UIButton {
        let b = UIButton(type: .system)
        b.setTitle(title, for: .normal)
        style(b)
        return b
    }

    private func badge(_ l: UILabel, background: UIColor, color: UIColor) {
        l.textColor = color
        l.backgroundColor = background
        l.font = .systemFont(ofSize: 12, weight: .bold)
        l.layer.cornerRadius = 8
        l.clipsToBounds = true
        l.textAlignment = .center
    }

    private func updateButtons() {
        for b in countButtons {
            let on = b.tag == cells.count
            b.backgroundColor = on ? UIColor(red: 0.24, green: 0.65, blue: 1, alpha: 1) : UIColor(white: 1, alpha: 0.16)
            b.setTitleColor(on ? UIColor(red: 0.02, green: 0.06, blue: 0.12, alpha: 1) : .white, for: .normal)
        }
    }

    // MARK: Screens

    private func addCell(index: Int) {
        let cell = Cell(index: index)
        cell.box.backgroundColor = UIColor(red: 0.02, green: 0.03, blue: 0.06, alpha: 1)
        cell.box.clipsToBounds = true
        cell.layer.player = cell.player
        cell.layer.videoGravity = .resizeAspect
        cell.box.layer.addSublayer(cell.layer)
        badge(cell.label, background: UIColor(white: 0, alpha: 0.6), color: .white)
        badge(cell.sound, background: UIColor(red: 0.24, green: 0.65, blue: 1, alpha: 1), color: UIColor(red: 0.02, green: 0.06, blue: 0.12, alpha: 1))
        cell.sound.text = " \u{1F50A} Sound "
        badge(cell.note, background: UIColor(white: 0, alpha: 0.6), color: UIColor(red: 1, green: 0.6, blue: 0.6, alpha: 1))
        cell.note.isHidden = true
        cell.box.addSubview(cell.label)
        cell.box.addSubview(cell.sound)
        cell.box.addSubview(cell.note)
        let tap = UITapGestureRecognizer(target: self, action: #selector(cellTapped(_:)))
        cell.box.addGestureRecognizer(tap)
        for direction in [UISwipeGestureRecognizer.Direction.up, .down] {
            let swipe = UISwipeGestureRecognizer(target: self, action: #selector(cellSwiped(_:)))
            swipe.direction = direction
            cell.box.addGestureRecognizer(swipe)
        }
        addSubview(cell.box)
        cells.append(cell)
        play(cell)
        setNeedsLayout()
    }

    private func indexOfCell(_ view: UIView?) -> Int? { cells.firstIndex { $0.box === view } }

    private func play(_ cell: Cell) {
        cell.work?.cancel()
        let channel = channels[cell.index]
        cell.label.text = " " + [channel.number, channel.name].filter { !$0.isEmpty }.joined(separator: "  ") + " "
        cell.note.isHidden = true
        guard let url = LivePlayerViewController.playableURL(channel.url) else { return }
        var options: [String: Any] = [:]
        var fields: [String: String] = [:]
        if !userAgent.isEmpty { fields["User-Agent"] = userAgent }
        for (k, v) in channel.headers { fields[k] = v }
        if !fields.isEmpty { options["AVURLAssetHTTPHeaderFieldsKey"] = fields }
        let item = AVPlayerItem(asset: AVURLAsset(url: url, options: options.isEmpty ? nil : options))
        item.preferredForwardBufferDuration = 4
        item.preferredMaximumResolution = CGSize(width: 960, height: 540) // small screens: standard definition is plenty
        cell.observation = item.observe(\.status, options: [.new]) { [weak self, weak cell] item, _ in
            DispatchQueue.main.async {
                guard let self = self, let cell = cell, !self.released, item === cell.player.currentItem else { return }
                if item.status == .failed {
                    cell.note.text = " Would not play "
                    cell.note.isHidden = false
                    // A provider often refuses a second connection for a moment: try again a few times.
                    if cell.tries < 3 {
                        cell.tries += 1
                        let work = DispatchWorkItem { [weak self, weak cell] in
                            guard let self = self, let cell = cell, !self.released, self.cells.contains(where: { $0 === cell }) else { return }
                            self.play(cell)
                        }
                        cell.work = work
                        DispatchQueue.main.asyncAfter(deadline: .now() + 4, execute: work)
                    }
                } else if item.status == .readyToPlay {
                    cell.tries = 0
                    cell.note.isHidden = true
                }
            }
        }
        cell.player.replaceCurrentItem(with: item)
        cell.player.play()
        applyFocus()
    }

    private func applyFocus() {
        for (i, cell) in cells.enumerated() {
            let on = i == focus
            cell.player.isMuted = !on
            cell.sound.isHidden = !on
            cell.box.layer.borderWidth = on ? 3 : 0
            cell.box.layer.borderColor = UIColor(red: 0.24, green: 0.65, blue: 1, alpha: 1).cgColor
        }
    }

    // MARK: Actions

    @objc private func cellTapped(_ g: UITapGestureRecognizer) {
        guard let i = indexOfCell(g.view) else { return }
        if i == focus { onFull(cells[i].index) } else { focus = i; applyFocus() }
    }

    @objc private func cellSwiped(_ g: UISwipeGestureRecognizer) {
        guard let i = indexOfCell(g.view) else { return }
        focus = i
        let cell = cells[i]
        let step = g.direction == .up ? 1 : -1
        cell.index = (cell.index + step + channels.count) % channels.count
        cell.tries = 0
        play(cell)
    }

    @objc private func closeTapped() { onClose() }

    @objc private func pickTapped() {
        onPick { [weak self] index in
            guard let self = self, !self.released, self.focus < self.cells.count else { return }
            let cell = self.cells[self.focus]
            cell.index = index
            cell.tries = 0
            self.play(cell)
        }
    }

    @objc private func countTapped(_ b: UIButton) {
        let target = b.tag
        guard target != cells.count else { return }
        while cells.count > target { remove(cells.removeLast()) }
        while cells.count < target { addCell(index: ((cells.last?.index ?? 0) + 1) % channels.count) }
        if focus >= cells.count { focus = 0 }
        updateButtons()
        applyFocus()
        setNeedsLayout()
    }

    private func remove(_ cell: Cell) {
        cell.work?.cancel()
        cell.observation = nil
        cell.player.pause()
        cell.player.replaceCurrentItem(with: nil)
        cell.box.removeFromSuperview()
    }

    /// Stops every stream.
    func release() {
        released = true
        for cell in cells { remove(cell) }
        cells.removeAll()
    }

    // MARK: Layout

    override func layoutSubviews() {
        super.layoutSubviews()
        let top = safeAreaInsets.top
        let barHeight = top + 50
        bar.frame = CGRect(x: 0, y: 0, width: bounds.width, height: barHeight)
        let hintHeight: CGFloat = 20
        hint.frame = CGRect(x: 0, y: bounds.height - safeAreaInsets.bottom - hintHeight, width: bounds.width, height: hintHeight)
        let area = CGRect(x: safeAreaInsets.left, y: barHeight + 2, width: bounds.width - safeAreaInsets.left - safeAreaInsets.right,
                          height: bounds.height - barHeight - 2 - safeAreaInsets.bottom - hintHeight)
        let gap: CGFloat = 3
        var frames: [CGRect] = []
        let landscape = area.width > area.height
        switch cells.count {
        case 2:
            if landscape {
                let w = (area.width - gap) / 2
                frames = [CGRect(x: area.minX, y: area.minY, width: w, height: area.height), CGRect(x: area.minX + w + gap, y: area.minY, width: w, height: area.height)]
            } else {
                let h = (area.height - gap) / 2
                frames = [CGRect(x: area.minX, y: area.minY, width: area.width, height: h), CGRect(x: area.minX, y: area.minY + h + gap, width: area.width, height: h)]
            }
        default:
            if landscape {
                let big = (area.width - gap) * 2 / 3, small = area.width - gap - big, h = (area.height - gap) / 2
                frames = [CGRect(x: area.minX, y: area.minY, width: big, height: area.height),
                          CGRect(x: area.minX + big + gap, y: area.minY, width: small, height: h),
                          CGRect(x: area.minX + big + gap, y: area.minY + h + gap, width: small, height: h)]
            } else {
                let big = (area.height - gap) / 2, small = (area.height - gap) / 4, w = area.width
                frames = [CGRect(x: area.minX, y: area.minY, width: w, height: big),
                          CGRect(x: area.minX, y: area.minY + big + gap, width: w, height: small - gap / 2),
                          CGRect(x: area.minX, y: area.minY + big + small + gap * 1.5, width: w, height: small - gap / 2)]
            }
        }
        for (i, cell) in cells.enumerated() where i < frames.count {
            cell.box.frame = frames[i]
            cell.layer.frame = cell.box.bounds
            let size = cell.box.bounds.size
            cell.label.sizeToFit()
            cell.label.frame = CGRect(x: 6, y: size.height - 26, width: min(cell.label.bounds.width + 4, size.width - 12), height: 20)
            cell.sound.sizeToFit()
            cell.sound.frame = CGRect(x: size.width - cell.sound.bounds.width - 10, y: 6, width: cell.sound.bounds.width + 4, height: 20)
            cell.note.sizeToFit()
            cell.note.frame = CGRect(x: (size.width - cell.note.bounds.width - 8) / 2, y: (size.height - 22) / 2, width: cell.note.bounds.width + 8, height: 22)
        }
        bringSubviewToFront(bar)
        bringSubviewToFront(hint)
    }
}
