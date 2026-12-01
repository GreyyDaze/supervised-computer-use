import Foundation

/// Frame-based recording. Screenshots are captured through the same path as
/// computer_screenshot (which already has Screen Recording permission), so
/// ffmpeg is only used at render time on a PNG sequence — no avfoundation
/// device access and no hung screen input.
final class Recorder {
    private var timer: DispatchSourceTimer?
    private let queue = DispatchQueue(label: "computer-use.recorder")
    private var directory: String?
    private var fps: Int = 5
    private var count = 0
    private var startedAt: Date?

    private var frameCount: Int {
        queue.sync { count }
    }

    private func ffmpegPath() -> String? {
        if let configured = ProcessInfo.processInfo.environment["COMPUTER_USE_FFMPEG"],
           FileManager.default.fileExists(atPath: configured) {
            return configured
        }
        return ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"]
            .first { FileManager.default.fileExists(atPath: $0) }
    }

    func start(directory: String, fps: Int) throws -> [String: Any] {
        if timer != nil { throw CUError.failed("A recording is already running.") }
        try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true)
        self.directory = directory
        self.fps = max(1, min(fps, 60))
        self.count = 0
        self.startedAt = Date()

        let source = DispatchSource.makeTimerSource(queue: queue)
        source.schedule(
            deadline: .now(),
            repeating: .milliseconds(Int(1000 / UInt64(self.fps)))
        )
        source.setEventHandler { [weak self] in
            guard let self, let directory = self.directory else { return }
            do {
                let png = try captureRawPNG()
                let frame = self.count
                let path = URL(fileURLWithPath: directory)
                    .appendingPathComponent(String(format: "%06d.png", frame))
                try png.write(to: path)
                self.count += 1
                let event = "{\"frame\":\(frame),\"ts\":\"\(ISO8601DateFormatter().string(from: Date()))\"}\n"
                let log = URL(fileURLWithPath: directory).appendingPathComponent("frames.jsonl")
                if FileManager.default.fileExists(atPath: log.path) {
                    let handle = try FileHandle(forWritingTo: log)
                    handle.seekToEndOfFile()
                    handle.write(Data(event.utf8))
                    try handle.close()
                } else {
                    try Data(event.utf8).write(to: log)
                }
            } catch {
                // A missed frame is not fatal; keep recording.
            }
        }
        source.resume()
        timer = source
        return ["recording": true, "directory": directory, "fps": self.fps]
    }

    func stop() -> [String: Any] {
        timer?.cancel()
        timer = nil
        // Keep directory and frame count so record_render can use them.
        // A later record_start resets both.
        return [
            "recording": false,
            "directory": directory ?? "",
            "frames": frameCount,
            "stoppedAt": ISO8601DateFormatter().string(from: Date()),
        ]
    }

    func status() -> [String: Any] {
        [
            "recording": timer != nil,
            "directory": directory ?? "",
            "frames": frameCount,
            "elapsedSeconds": timer == nil ? 0 : (startedAt.map { Date().timeIntervalSince($0) } ?? 0),
        ]
    }

    func render(output: String) throws -> [String: Any] {
        let frames = frameCount
        guard let directory, frames > 0 else {
            throw CUError.badRequest("No recording frames. Call record_start and record_stop first.")
        }
        guard let ffmpeg = ffmpegPath() else {
            throw CUError.notFound("ffmpeg not found. Install it or set COMPUTER_USE_FFMPEG.")
        }
        let task = Process()
        task.executableURL = URL(fileURLWithPath: ffmpeg)
        task.arguments = [
            "-y", "-framerate", String(fps),
            "-i", URL(fileURLWithPath: directory).appendingPathComponent("%06d.png").path,
            "-c:v", "libx264", "-pix_fmt", "yuv420p",
            output,
        ]
        do {
            try task.run()
            task.waitUntilExit()
        } catch {
            throw CUError.failed("ffmpeg render failed: \(error.localizedDescription)")
        }
        guard task.terminationStatus == 0 else {
            throw CUError.failed("ffmpeg exited with status \(task.terminationStatus).")
        }
        return ["rendered": true, "output": output, "frames": frames, "fps": fps]
    }
}

let recorder = Recorder()
