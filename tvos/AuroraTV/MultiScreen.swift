import AVFoundation
import SwiftUI
import UIKit

// MARK: - A picture without Apple's controls

/// A bare video picture (Apple's VideoPlayer adds its own controls, which several screens at once do not want).
final class PlayerLayerUIView: UIView {
    override class var layerClass: AnyClass { AVPlayerLayer.self }
    var playerLayer: AVPlayerLayer { layer as! AVPlayerLayer }
}

struct PlayerLayerView: UIViewRepresentable {
    let player: AVPlayer

    func makeUIView(context: Context) -> PlayerLayerUIView {
        let view = PlayerLayerUIView()
        view.backgroundColor = .black
        view.playerLayer.videoGravity = .resizeAspect
        view.playerLayer.player = player
        return view
    }

    func updateUIView(_ view: PlayerLayerUIView, context: Context) {
        if view.playerLayer.player !== player { view.playerLayer.player = player }
    }
}

// MARK: - One screen

/// One of the screens: its own player, and the channel on it.
final class ScreenSlot: ObservableObject, Identifiable {
    let id = UUID()
    let player = AVPlayer()
    @Published var channelIndex: Int
    @Published var failed = false
    private var tries = 0
    private var observation: NSKeyValueObservation?
    private var work: DispatchWorkItem?

    init(channelIndex: Int) { self.channelIndex = channelIndex }

    func play(_ channel: LiveChannelItem, userAgent: String) {
        work?.cancel()
        failed = false
        var options: [String: Any] = [:]
        if !userAgent.isEmpty { options["AVURLAssetHTTPHeaderFieldsKey"] = ["User-Agent": userAgent] }
        let item = AVPlayerItem(asset: AVURLAsset(url: channel.url, options: options.isEmpty ? nil : options))
        item.preferredForwardBufferDuration = 4
        item.preferredMaximumResolution = CGSize(width: 1280, height: 720) // a screen among several: 720p is plenty
        observation = item.observe(\.status, options: [.new]) { [weak self] item, _ in
            DispatchQueue.main.async {
                guard let self = self, item === self.player.currentItem else { return }
                if item.status == .failed {
                    self.failed = true
                    // A provider often refuses a second connection for a moment: try again a few times.
                    if self.tries < 3 {
                        self.tries += 1
                        let retry = DispatchWorkItem { [weak self] in self?.play(channel, userAgent: userAgent) }
                        self.work = retry
                        DispatchQueue.main.asyncAfter(deadline: .now() + 4, execute: retry)
                    }
                } else if item.status == .readyToPlay {
                    self.tries = 0
                    self.failed = false
                }
            }
        }
        player.replaceCurrentItem(with: item)
        player.play()
    }

    func stop() {
        work?.cancel()
        observation = nil
        player.pause()
        player.replaceCurrentItem(with: nil)
    }
}

// MARK: - Several channels at once

/// Live TV, 2 or 4 channels at once. The screen with the blue outline has the sound: move the focus to another screen with the remote's
/// arrows and the sound follows. Click a screen to take it full screen. "Change channel" picks a channel for the screen that has the sound.
struct MultiScreenView: View {
    let channels: [LiveChannelItem]
    let userAgent: String
    let startIndex: Int
    let onFull: (Int) -> Void
    let onClose: () -> Void

    @State private var slots: [ScreenSlot] = []
    @State private var count = 2
    @State private var sound = 0
    @State private var picking = false
    @FocusState private var focus: Int?

    private let accent = Color(red: 0.24, green: 0.65, blue: 1)

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            VStack(spacing: 16) {
                HStack(spacing: 24) {
                    Button("Close") { onClose() }
                    Button("2 screens") { setCount(2) }
                    Button("4 screens") { setCount(4) }
                    Button("Change channel") { picking = true }
                    Spacer()
                    Text("Click a screen for full screen").font(.callout).foregroundColor(.secondary)
                }
                .padding(.horizontal, 60)
                .padding(.top, 30)
                grid
                    .padding(.horizontal, 40)
                    .padding(.bottom, 30)
            }
        }
        .onAppear {
            guard slots.isEmpty else { return }
            for i in 0..<2 { slots.append(ScreenSlot(channelIndex: (startIndex + i) % max(channels.count, 1))) }
            slots.forEach(start)
            focus = 0
            applyAudio()
        }
        .onDisappear { slots.forEach { $0.stop() } }
        .onChange(of: focus) { value in
            if let value = value, value < slots.count { sound = value; applyAudio() }
        }
        .sheet(isPresented: $picking) { picker }
    }

    @ViewBuilder private var grid: some View {
        if count == 2 {
            HStack(spacing: 20) { ForEach(slots.indices, id: \.self) { cell($0) } }
        } else {
            VStack(spacing: 20) {
                HStack(spacing: 20) { ForEach(0..<min(2, slots.count), id: \.self) { cell($0) } }
                HStack(spacing: 20) { ForEach(2..<max(2, slots.count), id: \.self) { cell($0) } }
            }
        }
    }

    private func cell(_ i: Int) -> some View {
        let slot = slots[i]
        return Button { onFull(slot.channelIndex) } label: { ScreenCell(slot: slot, channels: channels, hasSound: sound == i, accent: accent) }
            .buttonStyle(.plain)
            .focused($focus, equals: i)
    }

    private var picker: some View {
        NavigationStack {
            List(channels.indices, id: \.self) { i in
                Button {
                    picking = false
                    if sound < slots.count {
                        slots[sound].channelIndex = i
                        start(slots[sound])
                    }
                } label: {
                    Text([channels[i].number, channels[i].name].filter { !$0.isEmpty }.joined(separator: "  "))
                }
            }
            .navigationTitle("Channel for the screen with sound")
        }
    }

    private func start(_ slot: ScreenSlot) {
        guard channels.indices.contains(slot.channelIndex) else { return }
        slot.play(channels[slot.channelIndex], userAgent: userAgent)
        applyAudio()
    }

    private func applyAudio() {
        for (i, slot) in slots.enumerated() { slot.player.isMuted = i != sound }
    }

    private func setCount(_ n: Int) {
        guard n != slots.count else { return }
        while slots.count > n { slots.removeLast().stop() }
        while slots.count < n {
            let next = ((slots.last?.channelIndex ?? 0) + 1) % max(channels.count, 1)
            let slot = ScreenSlot(channelIndex: next)
            slots.append(slot)
            start(slot)
        }
        count = n
        if sound >= n { sound = 0 }
        applyAudio()
    }
}

/// The picture of one screen with its channel name and, for the one with the sound, a blue outline.
private struct ScreenCell: View {
    @ObservedObject var slot: ScreenSlot
    let channels: [LiveChannelItem]
    let hasSound: Bool
    let accent: Color

    var body: some View {
        ZStack(alignment: .bottomLeading) {
            PlayerLayerView(player: slot.player)
            if channels.indices.contains(slot.channelIndex) {
                let channel = channels[slot.channelIndex]
                Text([channel.number, channel.name].filter { !$0.isEmpty }.joined(separator: "  "))
                    .font(.callout).bold()
                    .padding(.horizontal, 14).padding(.vertical, 6)
                    .background(Color.black.opacity(0.6)).cornerRadius(10)
                    .padding(14)
            }
            if slot.failed {
                Text("Would not play").font(.callout).foregroundColor(Color(red: 1, green: 0.6, blue: 0.6))
                    .padding(10).background(Color.black.opacity(0.6)).cornerRadius(10)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            if hasSound {
                VStack { HStack { Spacer(); Text("\u{1F50A} Sound").font(.callout).bold().foregroundColor(.black)
                    .padding(.horizontal, 12).padding(.vertical, 4).background(accent).cornerRadius(10).padding(14) }; Spacer() }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .clipShape(RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(accent, lineWidth: hasSound ? 6 : 0))
    }
}
