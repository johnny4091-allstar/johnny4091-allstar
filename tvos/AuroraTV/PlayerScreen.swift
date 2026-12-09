import AVFoundation
import AVKit
import SwiftUI

/// Runs one playback: asks the server how to play it, starts a player, and tells the server where the viewer is (so "Continue
/// Watching" is right, and Aurora Guard sees this device).
///
/// Apple's player plays a file the server can send as it is (MP4 family) and an HLS stream the server makes for anything else. With
/// "Play MKV and other formats directly" switched on in Settings, a file Apple's player can't open as it is (an MKV, say) is played by
/// mpv instead, as it is, so the server converts nothing. If mpv can't start the file, the converted stream is used after all.
@MainActor
final class PlayerModel: ObservableObject {
    @Published var player: AVPlayer?
    @Published var mpv: MPVController?
    @Published var mpvURL: URL?
    @Published var mpvStart: Double = 0
    @Published var error: String?

    private var client: EmbyClient?
    private var item: Item?
    private var source: PlaybackSource?
    private var startTicks: Int64 = 0
    private var observer: Any?
    private var stopped = false
    private var mpvTask: Task<Void, Never>?

    func start(item: Item, client: EmbyClient?) async {
        guard let client = client else { error = "You're not signed in."; return }
        self.client = client
        self.item = item
        startTicks = item.resumeTicks
        do {
            let source = try await client.playbackSource(for: item, startTicks: startTicks)
            if stopped { return }
            // Apple's player would need the server to convert this file. mpv can play it as it is (when the viewer has switched that on).
            if source.method != "DirectPlay", UserDefaults.standard.bool(forKey: "mpvDirect"),
               let direct = try? await client.directPlaySource(for: item, startTicks: startTicks), !stopped {
                startMPV(direct: direct, client: client, item: item)
                return
            }
            await playWithApplePlayer(source: source, client: client, item: item)
        } catch {
            self.error = (error as? EmbyError)?.errorDescription ?? "This video couldn't be started. Check your connection and try again."
        }
    }

    // MARK: Apple's player

    private func playWithApplePlayer(source: PlaybackSource, client: EmbyClient, item: Item) async {
        self.source = source
        let options: [String: Any] = ["AVURLAssetHTTPHeaderFieldsKey": ["X-Emby-Token": client.token]]
        let asset = AVURLAsset(url: source.url, options: options)
        let player = AVPlayer(playerItem: AVPlayerItem(asset: asset))
        // A converted (HLS) stream already starts at the resume point; a file played as it is needs a jump.
        if source.method == "DirectPlay", startTicks > 0 {
            _ = await player.seek(to: CMTime(seconds: Double(startTicks) / 10_000_000, preferredTimescale: 600))
        }
        if stopped { return }
        self.player = player
        player.play()
        await client.report("start", item: item, source: source, ticks: startTicks)
        observer = player.addPeriodicTimeObserver(forInterval: CMTime(seconds: 10, preferredTimescale: 1), queue: .main) { [weak self] _ in
            guard let self = self else { return }
            Task { @MainActor in await self.progress() }
        }
    }

    // MARK: mpv

    private func startMPV(direct: PlaybackSource, client: EmbyClient, item: Item) {
        source = direct
        let controller = MPVController()
        mpvStart = Double(startTicks) / 10_000_000
        mpvURL = direct.url
        mpv = controller
        mpvTask = Task { [weak self] in
            await client.report("start", item: item, source: direct, ticks: self?.startTicks ?? 0)
            var waited = 0.0, sinceReport = 0.0
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 500_000_000)
                guard let self = self, !self.stopped, self.mpv != nil else { return }
                waited += 0.5; sinceReport += 0.5
                // mpv could not open the file, or never drew a picture: use the converted stream after all.
                if controller.failure != nil || (!controller.started && waited >= 25) {
                    await self.fallBackToConverted(client: client, item: item, direct: direct, controller: controller)
                    return
                }
                if sinceReport >= 10 {
                    sinceReport = 0
                    await client.report("progress", item: item, source: direct, ticks: self.position(), paused: controller.paused)
                }
            }
        }
    }

    private func fallBackToConverted(client: EmbyClient, item: Item, direct: PlaybackSource, controller: MPVController) async {
        let resume = position()
        controller.stop()
        mpv = nil
        mpvURL = nil
        await client.report("stop", item: item, source: direct, ticks: resume)
        startTicks = resume
        do {
            let converted = try await client.playbackSource(for: item, startTicks: resume)
            if stopped { return }
            await playWithApplePlayer(source: converted, client: client, item: item)
        } catch {
            self.error = (error as? EmbyError)?.errorDescription ?? "This video couldn't be started. Check your connection and try again."
        }
    }

    // MARK: Where the viewer is

    private func position() -> Int64 {
        if let controller = mpv {
            guard controller.started else { return startTicks }
            return Int64(max(controller.time, 0) * 10_000_000)
        }
        guard let player = player else { return startTicks }
        let seconds = player.currentTime().seconds
        guard seconds.isFinite else { return startTicks }
        let offset: Int64 = source?.method == "Transcode" ? startTicks : 0
        return offset + Int64(seconds * 10_000_000)
    }

    private func progress() async {
        guard let client = client, let item = item, let source = source, !stopped else { return }
        await client.report("progress", item: item, source: source, ticks: position(), paused: (player?.rate ?? 0) == 0)
    }

    func stop() {
        guard !stopped else { return }
        stopped = true
        let ticks = position()
        mpvTask?.cancel()
        mpvTask = nil
        mpv?.stop()
        if let observer = observer { player?.removeTimeObserver(observer) }
        observer = nil
        player?.pause()
        let client = self.client, item = self.item, source = self.source
        player = nil
        mpv = nil
        if let client = client, let item = item, let source = source {
            Task { await client.report("stop", item: item, source: source, ticks: ticks) }
        }
    }
}

/// mpv's picture with a small remote-control layer: Play/Pause, left and right to skip, and a progress bar.
struct MPVScreen: View {
    let url: URL
    let start: Double
    @ObservedObject var controller: MPVController
    @State private var showBar = false
    @State private var hideTask: Task<Void, Never>?

    var body: some View {
        ZStack {
            MPVPlayerView(url: url, startSeconds: start, controller: controller).ignoresSafeArea()
            if controller.buffering || !controller.started {
                ProgressView()
            }
            if showBar || controller.paused {
                VStack(spacing: 12) {
                    Spacer()
                    ProgressView(value: min(max(controller.time, 0), max(controller.duration, 1)), total: max(controller.duration, 1))
                    HStack {
                        Text(clockText(controller.time))
                        Spacer()
                        Text(controller.paused ? "Paused" : "")
                        Spacer()
                        Text(clockText(controller.duration))
                    }
                    .font(.footnote)
                }
                .padding(.horizontal, 90)
                .padding(.bottom, 60)
            }
        }
        .focusable()
        .onPlayPauseCommand { controller.togglePause(); flash() }
        .onMoveCommand { direction in
            switch direction {
            case .left: controller.seek(by: -10)
            case .right: controller.seek(by: 30)
            default: break
            }
            flash()
        }
    }

    private func flash() {
        showBar = true
        hideTask?.cancel()
        hideTask = Task {
            try? await Task.sleep(nanoseconds: 4_000_000_000)
            if !Task.isCancelled { showBar = false }
        }
    }

    private func clockText(_ seconds: Double) -> String {
        guard seconds.isFinite, seconds > 0 else { return "0:00" }
        let total = Int(seconds)
        let h = total / 3600, m = (total % 3600) / 60, s = total % 60
        return h > 0 ? String(format: "%d:%02d:%02d", h, m, s) : String(format: "%d:%02d", m, s)
    }
}

struct PlayerScreen: View {
    @EnvironmentObject var session: Session
    let item: Item
    @StateObject private var model = PlayerModel()

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            if let controller = model.mpv, let url = model.mpvURL {
                MPVScreen(url: url, start: model.mpvStart, controller: controller)
            } else if let player = model.player {
                VideoPlayer(player: player).ignoresSafeArea()
            } else if let error = model.error {
                VStack(spacing: 30) {
                    Text(error).multilineTextAlignment(.center).padding(.horizontal, 80)
                    Button("Close") { session.playing = nil }
                }
            } else {
                VStack(spacing: 20) {
                    ProgressView()
                    Text(item.isEpisode ? (item.seriesName ?? item.name) : item.name).foregroundColor(.secondary)
                }
            }
        }
        .task { await model.start(item: item, client: session.client) }
        .onDisappear { model.stop() }
    }
}
