import AVFoundation
import UIKit

/// One channel handed over by the page.
struct LiveChannel {
    let name: String
    let url: String
    let number: String
    let now: String
    let logo: String
    /// Backup addresses for this channel (another provider's copy of it), tried in order when the main one keeps failing.
    let alts: [String]
    /// Headers the stream wants with every request (the Aurora server asks who is watching when Live TV goes through it).
    let headers: [String: String]

    init(copy other: LiveChannel, url: String) {
        name = other.name; self.url = url; number = other.number; now = other.now; logo = other.logo; alts = other.alts; headers = other.headers
    }

    init(_ json: [String: Any]) {
        alts = ((json["alts"] as? [String]) ?? []).filter { !$0.isEmpty }.prefix(3).map { $0 }
        logo = (json["logo"] as? String) ?? ""
        url = (json["url"] as? String) ?? ""
        name = (json["name"] as? String) ?? "Channel"
        number = (json["num"] as? String) ?? ""
        now = (json["now"] as? String) ?? ""
        headers = (json["headers"] as? [String: String]) ?? [:]
    }
}

/// Full-screen live TV: Apple's player, with swipe up and down to change channel, a channel list, and a quiet retry when the provider
/// hiccups. The iPhone plays HLS streams: a provider's raw ".ts" stream address is asked for as ".m3u8" instead (the usual way a
/// provider offers both).
final class LivePlayerViewController: UIViewController, UITableViewDataSource, UITableViewDelegate {
    private let channels: [LiveChannel]
    private var index: Int
    private let groupName: String
    private let userAgent: String
    private let reporter: LiveReporter?
    private let onClose: (Int, [String: Any]) -> Void

    private let player = AVPlayer()
    private var playerLayer = AVPlayerLayer()
    private let spinner = UIActivityIndicatorView(style: .large)
    private let topBar = UIView()
    private let bottomBar = UIView()
    private let numberLabel = UILabel()
    private let titleLabel = UILabel()
    private let nowLabel = UILabel()
    private let statusLabel = UILabel()

    private var hideTimer: Timer?
    private var retryWork: DispatchWorkItem?
    private var retryPending = false          // a retry is already waiting: a second failure signal must not add another
    private var startWork: DispatchWorkItem?  // a channel change waiting out the swiping
    private var stableWork: DispatchWorkItem? // after 20 s of steady playing the retries start fresh
    private var reportWork: DispatchWorkItem?
    private var heartbeat: Timer?
    private var retries = 0
    private var itemObservation: NSKeyValueObservation?
    private var rateObservation: NSKeyValueObservation?
    private var endObserver: NSObjectProtocol?
    private var visited: [Int] = []
    private var lastIndex = -1                 // the channel watched before this one (the Last button goes back to it)
    private var multi: MultiScreenView?        // several channels at once, while it is up
    private var pickTarget: ((Int) -> Void)?   // set while the channel list is open to choose a channel for a screen
    private var failures = 0
    private var altUsed = 0          // backups used since this channel was tuned
    private var currentURL = ""      // the address being played (the main one, or a backup)
    private var startWatch: DispatchWorkItem? // switches to a backup when nothing plays soon after a start
    private var lastFailedName = ""
    // How the viewing went, reported to the guard when the player closes (stalls while watching, how fast channels started).
    private let openedAt = Date()
    private var tunedAt = Date()
    private var awaitingFirstPicture = false
    private var wasPlaying = false
    private var stallCount = 0
    private var startCount = 0, startSumMs = 0, startMaxMs = 0, slowStartCount = 0
    private var closed = false
    /// How many seconds of a channel to hold ahead of the picture: the Live TV buffer setting (Settings, or set for everyone in Admin).
    /// A tiny buffer stalls every few seconds whenever the provider's stream arrives in bursts.
    private let bufferSeconds: Double

    init(channels: [LiveChannel], index: Int, group: String, userAgent: String, report: String, onClose: @escaping (Int, [String: Any]) -> Void) {
        self.channels = channels
        self.index = max(0, min(index, channels.count - 1))
        self.groupName = group
        self.userAgent = userAgent
        self.reporter = LiveReporter(json: report)
        var level = "medium"
        if let data = report.data(using: .utf8), let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let b = obj["buffer"] as? String { level = b }
        switch level {
        case "small": self.bufferSeconds = 12
        case "large": self.bufferSeconds = 45
        default: self.bufferSeconds = 25
        }
        self.onClose = onClose
        super.init(nibName: nil, bundle: nil)
        modalPresentationStyle = .fullScreen
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override var supportedInterfaceOrientations: UIInterfaceOrientationMask { .allButUpsideDown }
    override var prefersStatusBarHidden: Bool { true }
    override var prefersHomeIndicatorAutoHidden: Bool { true }

    // MARK: Setup

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black

        playerLayer = AVPlayerLayer(player: player)
        playerLayer.videoGravity = .resizeAspect
        view.layer.addSublayer(playerLayer)

        spinner.color = .white
        spinner.hidesWhenStopped = true
        spinner.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(spinner)

        statusLabel.textColor = .white
        statusLabel.font = .systemFont(ofSize: 17, weight: .semibold)
        statusLabel.numberOfLines = 0
        statusLabel.textAlignment = .center
        statusLabel.isHidden = true
        statusLabel.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(statusLabel)

        // Top: close button and the channel.
        topBar.backgroundColor = UIColor.black.withAlphaComponent(0.55)
        topBar.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(topBar)
        let close = button(title: "\u{2715}", action: #selector(closeTapped))
        numberLabel.textColor = UIColor(red: 0.16, green: 0.83, blue: 0.82, alpha: 1)
        numberLabel.font = .monospacedDigitSystemFont(ofSize: 15, weight: .bold)
        titleLabel.textColor = .white
        titleLabel.font = .systemFont(ofSize: 18, weight: .bold)
        nowLabel.textColor = UIColor(white: 0.85, alpha: 1)
        nowLabel.font = .systemFont(ofSize: 14)
        let text = UIStackView(arrangedSubviews: [numberLabel, titleLabel, nowLabel])
        text.axis = .vertical
        text.spacing = 1
        let topRow = UIStackView(arrangedSubviews: [close, text])
        topRow.spacing = 12
        topRow.alignment = .center
        topRow.translatesAutoresizingMaskIntoConstraints = false
        topBar.addSubview(topRow)

        // Bottom: previous, list, next.
        bottomBar.backgroundColor = UIColor.black.withAlphaComponent(0.55)
        bottomBar.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(bottomBar)
        let prev = button(title: "\u{25C0}\u{FE0E}", action: #selector(previousTapped))
        let list = button(title: "Channels", action: #selector(listTapped))
        let next = button(title: "\u{25B6}\u{FE0E}", action: #selector(nextTapped))
        let last = button(title: "\u{21BA} Last", action: #selector(lastTapped))
        let screens = button(title: "\u{25A6} Screens", action: #selector(screensTapped))
        let bottomRow = UIStackView(arrangedSubviews: [prev, last, list, screens, next])
        bottomRow.distribution = .equalSpacing
        bottomRow.translatesAutoresizingMaskIntoConstraints = false
        bottomBar.addSubview(bottomRow)

        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            spinner.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            spinner.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            statusLabel.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            statusLabel.centerYAnchor.constraint(equalTo: view.centerYAnchor, constant: 56),
            statusLabel.leadingAnchor.constraint(greaterThanOrEqualTo: safe.leadingAnchor, constant: 24),
            statusLabel.trailingAnchor.constraint(lessThanOrEqualTo: safe.trailingAnchor, constant: -24),
            topBar.topAnchor.constraint(equalTo: view.topAnchor),
            topBar.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            topBar.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            topRow.topAnchor.constraint(equalTo: safe.topAnchor, constant: 8),
            topRow.bottomAnchor.constraint(equalTo: topBar.bottomAnchor, constant: -10),
            topRow.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 12),
            topRow.trailingAnchor.constraint(lessThanOrEqualTo: safe.trailingAnchor, constant: -12),
            bottomBar.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            bottomBar.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            bottomBar.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            bottomRow.topAnchor.constraint(equalTo: bottomBar.topAnchor, constant: 10),
            bottomRow.bottomAnchor.constraint(equalTo: safe.bottomAnchor, constant: -8),
            bottomRow.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 16),
            bottomRow.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -16),
        ])

        // Tap shows or hides the controls; swipe up goes to the next channel, down to the previous.
        let tap = UITapGestureRecognizer(target: self, action: #selector(toggleBars))
        view.addGestureRecognizer(tap)
        for direction in [UISwipeGestureRecognizer.Direction.up, .down] {
            let swipe = UISwipeGestureRecognizer(target: self, action: #selector(swiped(_:)))
            swipe.direction = direction
            view.addGestureRecognizer(swipe)
        }

        // Sound plays even with the silent switch on, and the screen stays awake.
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
        try? AVAudioSession.sharedInstance().setActive(true)
        UIApplication.shared.isIdleTimerDisabled = true

        rateObservation = player.observe(\.timeControlStatus, options: [.new]) { [weak self] player, _ in
            DispatchQueue.main.async { self?.playbackStateChanged(player.timeControlStatus) }
        }
        play(index: index, immediate: true)
        showBars(autoHide: true)
        if reporter != nil {
            heartbeat = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in self?.reporter?.heartbeat() }
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        playerLayer.frame = view.bounds
    }

    private func button(title: String, action: Selector) -> UIButton {
        let b = UIButton(type: .system)
        b.setTitle(title, for: .normal)
        b.setTitleColor(.white, for: .normal)
        b.titleLabel?.font = .systemFont(ofSize: 16, weight: .semibold)
        b.contentEdgeInsets = UIEdgeInsets(top: 8, left: 14, bottom: 8, right: 14)
        b.backgroundColor = UIColor(white: 1, alpha: 0.16)
        b.layer.cornerRadius = 10
        b.addTarget(self, action: action, for: .touchUpInside)
        return b
    }

    // MARK: Channels

    /// The address to play: an Xtream provider's /live/.../123.ts is asked for as .m3u8 (HLS), which the iPhone plays.
    static func playableURL(_ text: String) -> URL? {
        var address = text
        if let regex = try? NSRegularExpression(pattern: "^(.*/live/.+)\\.ts((?:\\?.*)?)$", options: [.caseInsensitive]) {
            let range = NSRange(address.startIndex..., in: address)
            address = regex.stringByReplacingMatches(in: address, options: [], range: range, withTemplate: "$1.m3u8$2")
        }
        return URL(string: address)
    }

    private func play(index newIndex: Int, immediate: Bool = false) {
        guard channels.indices.contains(newIndex) else { return }
        retryWork?.cancel()
        retryPending = false
        startWork?.cancel()
        stableWork?.cancel()
        reportWork?.cancel()
        retries = 0
        altUsed = 0 // the main address is always tried first
        tunedAt = Date(); awaitingFirstPicture = true; wasPlaying = false // timing a fresh channel (not a retry)
        if newIndex != index { lastIndex = index }
        index = newIndex
        if visited.last != newIndex { visited.append(newIndex) }
        let channel = channels[newIndex]
        numberLabel.text = channel.number.isEmpty ? (groupName.isEmpty ? "" : groupName.uppercased()) : channel.number
        titleLabel.text = channel.name
        nowLabel.text = channel.now
        statusLabel.isHidden = true
        // Swiping quickly through channels must not open a stream for every one of them (a provider only allows a few at once):
        // the picture changes once the swiping stops.
        if immediate { start(channel); } else {
            spinner.startAnimating()
            let work = DispatchWorkItem { [weak self] in self?.start(channel) }
            startWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35, execute: work)
        }
        // Tell Admin what is playing once the viewer has stayed on a channel for a few seconds (not while surfing).
        if let reporter = reporter {
            let group = groupName
            let work = DispatchWorkItem { reporter.playing(name: channel.name, num: channel.number, logo: channel.logo, group: group, now: channel.now) }
            reportWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + 4, execute: work)
        }
    }

    private func start(_ channel: LiveChannel) {
        currentURL = channel.url
        guard let url = LivePlayerViewController.playableURL(channel.url) else { return fail(channel, "This channel's address isn't valid.") }
        spinner.startAnimating()
        var options: [String: Any] = [:]
        // The provider's special user agent is for the provider only: a backup (another service) is asked for like an ordinary player.
        let onMain = url.host == URL(string: channels[index].url)?.host
        var fields: [String: String] = [:]
        if !userAgent.isEmpty && onMain { fields["User-Agent"] = userAgent }
        for (k, v) in channels[index].headers { fields[k] = v }
        if !fields.isEmpty { options["AVURLAssetHTTPHeaderFieldsKey"] = fields }
        let asset = AVURLAsset(url: url, options: options.isEmpty ? nil : options)
        let item = AVPlayerItem(asset: asset)
        item.preferredForwardBufferDuration = bufferSeconds
        // A live HLS channel only has a few seconds of picture ahead of "now", so a bigger buffer alone cannot fill: the player has to
        // sit further behind the live edge. Without this it plays right at the edge and stalls each time a piece arrives late.
        item.automaticallyPreservesTimeOffsetFromLive = true
        item.configuredTimeOffsetFromLive = CMTime(seconds: bufferSeconds, preferredTimescale: 1)
        itemObservation = item.observe(\.status, options: [.new]) { [weak self] item, _ in
            DispatchQueue.main.async {
                guard let self = self, item === self.player.currentItem else { return }
                if item.status == .failed { self.itemFailed(channel, item.error) }
            }
        }
        if let old = endObserver { NotificationCenter.default.removeObserver(old) }
        endObserver = NotificationCenter.default.addObserver(forName: .AVPlayerItemFailedToPlayToEndTime, object: item, queue: .main) { [weak self] note in
            self?.itemFailed(channel, note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error)
        }
        player.replaceCurrentItem(with: item)
        player.play()
        // A channel with a backup left does not wait long: no picture after 8 seconds counts as a failure.
        startWatch?.cancel()
        if altUsed < channels[index].alts.count {
            let watch = DispatchWorkItem { [weak self] in
                guard let self = self, !self.closed, self.currentURL == channel.url, self.player.timeControlStatus != .playing else { return }
                self.itemFailed(channel, nil)
            }
            startWatch = watch
            DispatchQueue.main.asyncAfter(deadline: .now() + 8, execute: watch)
        }
    }

    private var lastErrorWasNetwork = false
    private func itemFailed(_ channel: LiveChannel, _ error: Error?) {
        guard !closed, channels.indices.contains(index), currentURL == channel.url else { return }
        if let e = error as NSError?, e.domain == NSURLErrorDomain || (e.userInfo[NSUnderlyingErrorKey] as? NSError)?.domain == NSURLErrorDomain { lastErrorWasNetwork = true }
        // The player reports one failure in two ways: only the first one counts.
        if retryPending { return }
        stableWork?.cancel()
        // A provider often fails once and works a moment later: try again a few times before saying so. With a backup left, one quick retry only.
        let hasBackup = altUsed < channels[index].alts.count
        if retries < (hasBackup ? 1 : 3) {
            retries += 1
            retryPending = true
            let work = DispatchWorkItem { [weak self] in
                guard let self = self else { return }
                self.retryPending = false
                guard !self.closed, self.channels.indices.contains(self.index), self.currentURL == channel.url else { return }
                self.start(channel)
            }
            retryWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + (hasBackup ? 1.0 : 2.0), execute: work)
            return
        }
        // Still failing: try the next backup, if the channel has one, with a fresh set of retries.
        let alts = channels[index].alts
        if altUsed < alts.count {
            let next = LiveChannel(copy: channels[index], url: alts[altUsed])
            altUsed += 1
            retries = 0
            statusLabel.text = "Switching to a backup…"
            statusLabel.isHidden = false
            start(next)
            return
        }
        let isTS = channel.url.lowercased().contains(".ts") && LivePlayerViewController.playableURL(channel.url)?.absoluteString == channel.url
        // The provider never answered this phone (a network that blocks it): say so, rather than blaming the stream's format.
        let unreachable = [NSURLErrorTimedOut, NSURLErrorCannotConnectToHost, NSURLErrorCannotFindHost, NSURLErrorNetworkConnectionLost, NSURLErrorSecureConnectionFailed]
            .contains((error as NSError?)?.code ?? 0) || lastErrorWasNetwork
        fail(channel, unreachable
            ? "This phone can't reach the TV provider on this network. In Settings, set Live TV connection to \"Through the Aurora server\"."
            : isTS
            ? "This channel is sent in a format the iPhone can't play. Ask the person who runs your service to turn on the HLS (m3u8) format."
            : "This channel isn't working right now. It may be busy, or your account may be in use on another device.")
    }

    private func fail(_ channel: LiveChannel, _ message: String) {
        spinner.stopAnimating()
        failures += 1
        lastFailedName = channel.name
        statusLabel.text = message
        statusLabel.isHidden = false
        showBars(autoHide: false)
    }

    private func playbackStateChanged(_ status: AVPlayer.TimeControlStatus) {
        switch status {
        case .playing:
            if awaitingFirstPicture {
                awaitingFirstPicture = false
                let ms = Int(Date().timeIntervalSince(tunedAt) * 1000)
                startCount += 1; startSumMs += ms; startMaxMs = max(startMaxMs, ms)
                if ms > 8000 { slowStartCount += 1 }
            }
            wasPlaying = true
            spinner.stopAnimating()
            statusLabel.isHidden = true
            startWatch?.cancel()
            // Playing from a backup: say so where the channel number or group is shown.
            if altUsed > 0 { numberLabel.text = "BACKUP STREAM" }
            // The retries start fresh only once a channel has played steadily: one that keeps dropping must still give up.
            stableWork?.cancel()
            let work = DispatchWorkItem { [weak self] in self?.retries = 0 }
            stableWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + 20, execute: work)
            showBars(autoHide: true)
        case .waitingToPlayAtSpecifiedRate:
            if wasPlaying { stallCount += 1; wasPlaying = false } // it was playing and stopped to buffer
            if statusLabel.isHidden { spinner.startAnimating() }
        default:
            break
        }
    }

    // MARK: Controls

    @objc private func toggleBars() {
        if multi != nil { return }
        if topBar.alpha < 0.5 { showBars(autoHide: true) } else { hideBars() }
    }

    private func showBars(autoHide: Bool) {
        UIView.animate(withDuration: 0.2) { self.topBar.alpha = 1; self.bottomBar.alpha = 1 }
        hideTimer?.invalidate()
        if autoHide {
            hideTimer = Timer.scheduledTimer(withTimeInterval: 4, repeats: true) { [weak self] _ in self?.hideBars() }
        }
    }

    private func hideBars() {
        hideTimer?.invalidate()
        if !statusLabel.isHidden { return } // a message stays up with its controls
        UIView.animate(withDuration: 0.3) { self.topBar.alpha = 0; self.bottomBar.alpha = 0 }
    }

    @objc private func swiped(_ gesture: UISwipeGestureRecognizer) {
        if multi != nil { return }
        gesture.direction == .up ? nextTapped() : previousTapped()
    }

    @objc private func nextTapped() { play(index: (index + 1) % channels.count); showBars(autoHide: true) }
    @objc private func previousTapped() { play(index: (index - 1 + channels.count) % channels.count); showBars(autoHide: true) }

    /// Back to the channel watched before this one; pressed again it goes forward again.
    @objc private func lastTapped() {
        guard channels.indices.contains(lastIndex), lastIndex != index else {
            statusLabel.text = "No earlier channel yet"
            statusLabel.isHidden = false
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.6) { [weak self] in
                guard let self = self, self.statusLabel.text == "No earlier channel yet" else { return }
                self.statusLabel.isHidden = true
            }
            return
        }
        play(index: lastIndex)
        showBars(autoHide: true)
    }

    // MARK: Several channels at once

    @objc private func screensTapped() {
        guard multi == nil, channels.count > 1 else { return }
        hideTimer?.invalidate()
        retryWork?.cancel(); startWork?.cancel(); startWatch?.cancel(); stableWork?.cancel(); reportWork?.cancel()
        retryPending = false
        spinner.stopAnimating()
        statusLabel.isHidden = true
        // The single picture lets go of its stream while the screens are up.
        player.pause()
        player.replaceCurrentItem(with: nil)
        topBar.isHidden = true
        bottomBar.isHidden = true
        let view = MultiScreenView(channels: channels, start: index, userAgent: userAgent,
                                   onFull: { [weak self] channel in self?.leaveScreens(to: channel) },
                                   onClose: { [weak self] in self?.leaveScreens(to: nil) },
                                   onPick: { [weak self] choose in self?.pickForScreens(choose) })
        view.frame = self.view.bounds
        view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        self.view.addSubview(view)
        multi = view
    }

    private func leaveScreens(to channel: Int?) {
        guard let view = multi else { return }
        view.release()
        view.removeFromSuperview()
        multi = nil
        topBar.isHidden = false
        bottomBar.isHidden = false
        play(index: channel ?? index, immediate: true)
        showBars(autoHide: true)
    }

    private func pickForScreens(_ choose: @escaping (Int) -> Void) {
        pickTarget = choose
        listTapped()
    }

    @objc private func listTapped() {
        hideTimer?.invalidate()
        let table = UITableViewController(style: .plain)
        table.title = groupName.isEmpty ? "Channels" : groupName
        table.tableView.dataSource = self
        table.tableView.delegate = self
        table.tableView.register(UITableViewCell.self, forCellReuseIdentifier: "channel")
        table.navigationItem.rightBarButtonItem = UIBarButtonItem(barButtonSystemItem: .done, target: self, action: #selector(listDone))
        let navigation = UINavigationController(rootViewController: table)
        if let sheet = navigation.sheetPresentationController {
            sheet.detents = [.medium(), .large()]
        }
        present(navigation, animated: true) {
            table.tableView.scrollToRow(at: IndexPath(row: self.index, section: 0), at: .middle, animated: false)
        }
    }

    @objc private func listDone() { pickTarget = nil; dismiss(animated: true) { if self.multi == nil { self.showBars(autoHide: true) } } }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { channels.count }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "channel", for: indexPath)
        let channel = channels[indexPath.row]
        var content = cell.defaultContentConfiguration()
        content.text = [channel.number, channel.name].filter { !$0.isEmpty }.joined(separator: "  ")
        content.secondaryText = channel.now.isEmpty ? nil : channel.now
        cell.contentConfiguration = content
        cell.accessoryType = indexPath.row == index ? .checkmark : .none
        return cell
    }

    func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        if let choose = pickTarget {
            pickTarget = nil
            dismiss(animated: true) { choose(indexPath.row) }
            return
        }
        dismiss(animated: true) {
            self.play(index: indexPath.row)
            self.showBars(autoHide: true)
        }
    }

    // MARK: Closing

    @objc private func closeTapped() { finish() }

    private func finish() {
        guard !closed else { return }
        closed = true
        multi?.release()
        multi?.removeFromSuperview()
        multi = nil
        hideTimer?.invalidate()
        heartbeat?.invalidate()
        retryWork?.cancel()
        startWork?.cancel()
        stableWork?.cancel()
        reportWork?.cancel()
        reporter?.stopped()
        itemObservation = nil
        rateObservation = nil
        if let old = endObserver { NotificationCenter.default.removeObserver(old) }
        player.pause()
        player.replaceCurrentItem(with: nil)
        UIApplication.shared.isIdleTimerDisabled = false
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        let stats: [String: Any] = ["visited": Array(visited.dropLast()), "failed": failures, "failedName": lastFailedName,
                                    "stalls": stallCount, "minutes": Int(Date().timeIntervalSince(openedAt) / 60), "starts": startCount,
                                    "startAvg": startCount == 0 ? 0 : startSumMs / startCount, "startMax": startMaxMs, "startSlow": slowStartCount, "buffer": "medium"]
        let ended = index
        dismiss(animated: true) { self.onClose(ended, stats) }
    }
}
