import Foundation
import SwiftUI
import UIKit
import Libmpv

// A second player for Apple TV: mpv (through MPVKit). Apple's player can only open MP4-family files, so a movie in an MKV (or AVI, TS
// and so on) is normally converted by the server into HLS. mpv opens those files as they are, with almost any picture and sound
// format (DTS, TrueHD, VP9 and more), so the server only has to send the file.
//
// It is used only when the viewer switches on "Play MKV and other formats directly" in Settings, and only for a file Apple's player
// could not play as it is. If mpv cannot start the file, PlayerModel falls back to the old way (see PlayerScreen.swift).

/// CAMetalLayer that ignores the 1x1 drawable size MoltenVK sets while presenting (it makes the picture flicker).
final class MPVMetalLayer: CAMetalLayer {
    override var drawableSize: CGSize {
        get { return super.drawableSize }
        set {
            if Int(newValue.width) > 1 && Int(newValue.height) > 1 {
                super.drawableSize = newValue
            }
        }
    }
}

/// What the player tells the screen.
@MainActor
final class MPVController: ObservableObject {
    @Published var time: Double = 0
    @Published var duration: Double = 0
    @Published var paused = false
    @Published var buffering = true
    @Published var started = false          // the first picture has been drawn
    @Published var failure: String?         // mpv could not play the file

    fileprivate weak var engine: MPVViewController?

    func togglePause() { engine?.setPaused(!paused) }
    func seek(by seconds: Double) { engine?.seek(by: seconds) }
    func stop() { engine?.shutdown() }
}

/// The mpv engine in a view controller, drawing into a Metal layer.
final class MPVViewController: UIViewController {
    private let metalLayer = MPVMetalLayer()
    private var mpv: OpaquePointer?
    private let queue = DispatchQueue(label: "aurora.mpv", qos: .userInitiated)
    private var closed = false

    var url: URL?
    var startSeconds: Double = 0
    weak var controller: MPVController?

    override func viewDidLoad() {
        super.viewDidLoad()
        metalLayer.frame = view.bounds
        metalLayer.contentsScale = UIScreen.main.nativeScale
        metalLayer.framebufferOnly = true
        metalLayer.backgroundColor = UIColor.black.cgColor
        view.layer.addSublayer(metalLayer)
        view.backgroundColor = .black
        setup()
        if let url = url { load(url) }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        metalLayer.frame = view.bounds
    }

    private func setup() {
        guard let handle = mpv_create() else {
            report { $0.failure = "The video player could not start." }
            return
        }
        mpv = handle
        _ = mpv_request_log_messages(handle, "no")
        var layer = metalLayer
        _ = mpv_set_option(handle, "wid", MPV_FORMAT_INT64, &layer)
        _ = mpv_set_option_string(handle, "vo", "gpu-next")
        _ = mpv_set_option_string(handle, "gpu-api", "vulkan")
        _ = mpv_set_option_string(handle, "gpu-context", "moltenvk")
        _ = mpv_set_option_string(handle, "hwdec", "videotoolbox")
        _ = mpv_set_option_string(handle, "video-rotate", "no")
        _ = mpv_set_option_string(handle, "subs-match-os-language", "yes")
        _ = mpv_set_option_string(handle, "subs-fallback", "yes")
        _ = mpv_set_option_string(handle, "alang", "eng,en")
        _ = mpv_set_option_string(handle, "keep-open", "no")
        if mpv_initialize(handle) < 0 {
            report { $0.failure = "The video player could not start." }
            mpv_terminate_destroy(handle)
            mpv = nil
            return
        }
        _ = mpv_observe_property(handle, 0, "time-pos", MPV_FORMAT_DOUBLE)
        _ = mpv_observe_property(handle, 0, "duration", MPV_FORMAT_DOUBLE)
        _ = mpv_observe_property(handle, 0, "pause", MPV_FORMAT_FLAG)
        _ = mpv_observe_property(handle, 0, "paused-for-cache", MPV_FORMAT_FLAG)
        mpv_set_wakeup_callback(handle, { context in
            guard let context = context else { return }
            let me = Unmanaged<MPVViewController>.fromOpaque(context).takeUnretainedValue()
            me.readEvents()
        }, Unmanaged.passUnretained(self).toOpaque())
    }

    private func load(_ url: URL) {
        var args = [url.absoluteString, "replace", "-1"]
        if startSeconds > 1 { args.append("start=\(Int(startSeconds))") }
        command("loadfile", args)
    }

    // MARK: Controls (called on the main thread)

    func setPaused(_ paused: Bool) {
        guard let handle = mpv, !closed else { return }
        var flag: Int32 = paused ? 1 : 0
        _ = mpv_set_property(handle, "pause", MPV_FORMAT_FLAG, &flag)
    }

    func seek(by seconds: Double) {
        guard !closed else { return }
        command("seek", [String(seconds), "relative"])
    }

    /// Stops playback and frees mpv. Safe to call more than once.
    func shutdown() {
        guard !closed else { return }
        closed = true
        guard let handle = mpv else { return }
        mpv_set_wakeup_callback(handle, nil, nil)
        mpv = nil
        queue.async { mpv_terminate_destroy(handle) }
    }

    deinit { shutdown() }

    private func command(_ name: String, _ args: [String]) {
        guard let handle = mpv, !closed else { return }
        var pointers: [UnsafePointer<CChar>?] = ([name] + args).map { UnsafePointer<CChar>(strdup($0)) }
        pointers.append(nil)
        defer { for pointer in pointers { if let pointer = pointer { free(UnsafeMutablePointer(mutating: pointer)) } } }
        _ = mpv_command(handle, &pointers)
    }

    // MARK: Events (from mpv's own thread)

    private func report(_ change: @escaping @MainActor (MPVController) -> Void) {
        DispatchQueue.main.async { [weak self] in
            guard let controller = self?.controller else { return }
            MainActor.assumeIsolated { change(controller) }
        }
    }

    fileprivate func readEvents() {
        queue.async { [weak self] in
            guard let self = self else { return }
            while let handle = self.mpv, !self.closed {
                guard let event = mpv_wait_event(handle, 0) else { break }
                let id = event.pointee.event_id
                if id == MPV_EVENT_NONE { break }
                switch id {
                case MPV_EVENT_PROPERTY_CHANGE:
                    guard let raw = event.pointee.data else { break }
                    let property = raw.assumingMemoryBound(to: mpv_event_property.self).pointee
                    let name = String(cString: property.name)
                    guard let data = property.data else { break }
                    if property.format == MPV_FORMAT_DOUBLE {
                        let value = data.assumingMemoryBound(to: Double.self).pointee
                        if name == "time-pos" { self.report { $0.time = value } }
                        if name == "duration" { self.report { $0.duration = value } }
                    } else if property.format == MPV_FORMAT_FLAG {
                        let on = data.assumingMemoryBound(to: Int32.self).pointee != 0
                        if name == "pause" { self.report { $0.paused = on } }
                        if name == "paused-for-cache" { self.report { $0.buffering = on } }
                    }
                case MPV_EVENT_PLAYBACK_RESTART:
                    self.report { $0.started = true; $0.buffering = false }
                case MPV_EVENT_END_FILE:
                    if let raw = event.pointee.data {
                        let end = raw.assumingMemoryBound(to: mpv_event_end_file.self).pointee
                        if end.reason == MPV_END_FILE_REASON_ERROR {
                            self.report { $0.failure = "This file could not be played." }
                        }
                    }
                case MPV_EVENT_SHUTDOWN:
                    return
                default:
                    break
                }
            }
        }
    }
}

/// The player as a SwiftUI view.
struct MPVPlayerView: UIViewControllerRepresentable {
    let url: URL
    let startSeconds: Double
    let controller: MPVController

    func makeUIViewController(context: Context) -> MPVViewController {
        let viewController = MPVViewController()
        viewController.url = url
        viewController.startSeconds = startSeconds
        viewController.controller = controller
        controller.engine = viewController
        return viewController
    }

    func updateUIViewController(_ uiViewController: MPVViewController, context: Context) {}

    static func dismantleUIViewController(_ uiViewController: MPVViewController, coordinator: ()) {
        uiViewController.shutdown()
    }
}
