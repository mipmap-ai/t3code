import Accelerate
import AudioToolbox
import CoreAudio
import Foundation

// Real-time 32-band logarithmic FFT of macOS system audio using CoreAudio Process Tap (macOS 14.2+).
// Emits newline-delimited JSON frames at 30 Hz on stdout: {"bands":[...32 floats...],"rms":0.0}

final class AudioRingBuffer: @unchecked Sendable {
  private let capacity: Int
  private var buffer: [Float]
  private var writeIndex: Int = 0
  private var lock = os_unfair_lock()

  init(capacity: Int = 4096) {
    self.capacity = capacity
    self.buffer = [Float](repeating: 0, count: capacity)
  }

  func push(_ samples: UnsafePointer<Float>, count: Int, stride: Int) {
    os_unfair_lock_lock(&lock)
    var idx = writeIndex
    for i in 0..<count {
      buffer[idx] = samples[i * stride]
      idx = (idx + 1) % capacity
    }
    writeIndex = idx
    os_unfair_lock_unlock(&lock)
  }

  func copyLatest(into dest: inout [Float]) {
    let n = dest.count
    os_unfair_lock_lock(&lock)
    var start = writeIndex - n
    if start < 0 { start += capacity }
    for i in 0..<n {
      dest[i] = buffer[(start + i) % capacity]
    }
    os_unfair_lock_unlock(&lock)
  }
}

final class SpectrumAnalyzer {
  static let fftSize = 1024
  static let halfSize = fftSize / 2
  static let log2n = vDSP_Length(10)
  static let bandCount = 32

  private let fftSetup: FFTSetup
  private var window: [Float]
  private var windowed: [Float]
  private var real: [Float]
  private var imag: [Float]
  private var magnitudes: [Float]
  private let bandRanges: [(Int, Int)]
  private var smoothed: [Float]

  init(sampleRate: Double) {
    guard let setup = vDSP_create_fftsetup(Self.log2n, FFTRadix(kFFTRadix2)) else {
      fatalError("Failed to create vDSP FFT setup")
    }
    self.fftSetup = setup
    self.window = [Float](repeating: 0, count: Self.fftSize)
    vDSP_hann_window(&self.window, vDSP_Length(Self.fftSize), Int32(vDSP_HANN_NORM))
    self.windowed = [Float](repeating: 0, count: Self.fftSize)
    self.real = [Float](repeating: 0, count: Self.halfSize)
    self.imag = [Float](repeating: 0, count: Self.halfSize)
    self.magnitudes = [Float](repeating: 0, count: Self.halfSize)
    self.smoothed = [Float](repeating: 0, count: Self.bandCount)

    // Logarithmic band edges from 35 Hz (sub-bass) to 14 kHz (air/hi-hats).
    let minFreq = 35.0
    let maxFreq = min(14_000.0, sampleRate * 0.45)
    let binHz = sampleRate / Double(Self.fftSize)
    var ranges: [(Int, Int)] = []
    for i in 0..<Self.bandCount {
      let f0 = minFreq * pow(maxFreq / minFreq, Double(i) / Double(Self.bandCount))
      let f1 = minFreq * pow(maxFreq / minFreq, Double(i + 1) / Double(Self.bandCount))
      let b0 = max(1, min(Self.halfSize - 1, Int(floor(f0 / binHz))))
      let b1 = max(b0 + 1, min(Self.halfSize, Int(ceil(f1 / binHz))))
      ranges.append((b0, b1))
    }
    self.bandRanges = ranges
  }

  deinit {
    vDSP_destroy_fftsetup(fftSetup)
  }

  func analyze(_ samples: [Float]) -> (bands: [Float], rms: Float) {
    // RMS energy
    var rms: Float = 0
    vDSP_rmsqv(samples, 1, &rms, vDSP_Length(Self.fftSize))

    // Apply Hann window
    vDSP_vmul(samples, 1, window, 1, &windowed, 1, vDSP_Length(Self.fftSize))

    // Pack real signal into split complex and run forward real FFT
    real.withUnsafeMutableBufferPointer { rBuf in
      imag.withUnsafeMutableBufferPointer { iBuf in
        var split = DSPSplitComplex(realp: rBuf.baseAddress!, imagp: iBuf.baseAddress!)
        windowed.withUnsafeBytes { raw in
          let complexPtr = raw.bindMemory(to: DSPComplex.self).baseAddress!
          vDSP_ctoz(complexPtr, 2, &split, 1, vDSP_Length(Self.halfSize))
        }
        vDSP_fft_zrip(fftSetup, &split, 1, Self.log2n, FFTDirection(FFT_FORWARD))
        vDSP_zvabs(&split, 1, &magnitudes, 1, vDSP_Length(Self.halfSize))
      }
    }

    let scale = 1.0 / Float(Self.fftSize)
    var out = [Float](repeating: 0, count: Self.bandCount)
    for (i, (b0, b1)) in bandRanges.enumerated() {
      var peak: Float = 0
      var sum: Float = 0
      let count = max(1, b1 - b0)
      for b in b0..<b1 {
        let m = magnitudes[b] * scale
        sum += m
        if m > peak { peak = m }
      }
      // Blend RMS and peak per band for punchy transients + smooth body.
      let energy = (sum / Float(count)) * 0.45 + peak * 0.55
      // Perceptual pink-noise tilt (+10 dB from sub-bass to treble so vocals & hi-hats pop).
      let tiltDb = (Float(i) / Float(Self.bandCount - 1)) * 10.0
      let db = 20.0 * log10(max(energy, 1e-7)) + tiltDb
      // Map [-60 dB .. -12 dB] -> [0 .. 1]
      let normalized = max(0, min(1, (db + 60.0) / 48.0))
      let shaped = pow(normalized, 1.15)
      // Fast attack, smooth release
      let prev = smoothed[i]
      let next = shaped > prev ? prev + (shaped - prev) * 0.65 : prev * 0.72 + shaped * 0.28
      smoothed[i] = next < 0.002 ? 0 : next
      out[i] = smoothed[i]
    }
    return (out, min(1, rms * 3.5))
  }
}

@available(macOS 14.2, *)
func runTap() -> Int32 {
  // Capture stereo global system output (includes Spotify, Apple Music, browser audio, etc.).
  let tapDesc = CATapDescription(stereoGlobalTapButExcludeProcesses: [])
  tapDesc.name = "T3 Code Music Visualizer Tap"
  tapDesc.isPrivate = true
  tapDesc.muteBehavior = .unmuted

  var tapID: AudioObjectID = kAudioObjectUnknown
  var status = AudioHardwareCreateProcessTap(tapDesc, &tapID)
  guard status == noErr else {
    fputs("{\"error\":\"AudioHardwareCreateProcessTap failed: \(status)\"}\n", stderr)
    return 1
  }

  var tapUIDRef: Unmanaged<CFString>?
  var uidSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
  var uidAddr = AudioObjectPropertyAddress(
    mSelector: kAudioTapPropertyUID,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain
  )
  status = AudioObjectGetPropertyData(tapID, &uidAddr, 0, nil, &uidSize, &tapUIDRef)
  guard status == noErr, let tapUID = tapUIDRef?.takeRetainedValue() as String? else {
    AudioHardwareDestroyProcessTap(tapID)
    fputs("{\"error\":\"Failed to read tap UID: \(status)\"}\n", stderr)
    return 1
  }

  let aggUID = "com.t3code.music-visualizer.agg.\(ProcessInfo.processInfo.processIdentifier)"
  let aggDesc: [String: Any] = [
    kAudioAggregateDeviceNameKey as String: "T3 Code Music Visualizer Aggregate",
    kAudioAggregateDeviceUIDKey as String: aggUID,
    kAudioAggregateDeviceIsPrivateKey as String: true,
    kAudioAggregateDeviceIsStackedKey as String: false,
    kAudioAggregateDeviceTapAutoStartKey as String: true,
    kAudioAggregateDeviceTapListKey as String: [
      [
        kAudioSubTapUIDKey as String: tapUID,
        kAudioSubTapDriftCompensationKey as String: true,
      ]
    ],
  ]

  var aggDeviceID: AudioObjectID = kAudioObjectUnknown
  status = AudioHardwareCreateAggregateDevice(aggDesc as CFDictionary, &aggDeviceID)
  guard status == noErr else {
    AudioHardwareDestroyProcessTap(tapID)
    fputs("{\"error\":\"AudioHardwareCreateAggregateDevice failed: \(status)\"}\n", stderr)
    return 1
  }

  // Read sample rate from aggregate device (fallback 48 kHz).
  var sampleRate: Double = 48_000
  var srSize = UInt32(MemoryLayout<Double>.size)
  var srAddr = AudioObjectPropertyAddress(
    mSelector: kAudioDevicePropertyNominalSampleRate,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain
  )
  _ = AudioObjectGetPropertyData(aggDeviceID, &srAddr, 0, nil, &srSize, &sampleRate)
  if sampleRate < 8_000 || sampleRate > 384_000 { sampleRate = 48_000 }

  let ring = AudioRingBuffer(capacity: 4096)
  let analyzer = SpectrumAnalyzer(sampleRate: sampleRate)

  var ioProcID: AudioDeviceIOProcID?
  status = AudioDeviceCreateIOProcIDWithBlock(&ioProcID, aggDeviceID, nil) {
    _, inInputData, _, _, _ in
    let abl = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInputData))
    guard let first = abl.first, let mData = first.mData, first.mDataByteSize > 0 else { return }
    let channels = max(1, Int(first.mNumberChannels))
    let totalFloats = Int(first.mDataByteSize) / MemoryLayout<Float>.size
    let frameCount = totalFloats / channels
    if frameCount > 0 {
      let ptr = mData.assumingMemoryBound(to: Float.self)
      ring.push(ptr, count: frameCount, stride: channels)
    }
  }
  guard status == noErr, let procID = ioProcID else {
    AudioHardwareDestroyAggregateDevice(aggDeviceID)
    AudioHardwareDestroyProcessTap(tapID)
    fputs("{\"error\":\"AudioDeviceCreateIOProcIDWithBlock failed: \(status)\"}\n", stderr)
    return 1
  }

  status = AudioDeviceStart(aggDeviceID, procID)
  guard status == noErr else {
    AudioDeviceDestroyIOProcID(aggDeviceID, procID)
    AudioHardwareDestroyAggregateDevice(aggDeviceID)
    AudioHardwareDestroyProcessTap(tapID)
    fputs("{\"error\":\"AudioDeviceStart failed: \(status)\"}\n", stderr)
    return 1
  }

  let cleanup = {
    AudioDeviceStop(aggDeviceID, procID)
    AudioDeviceDestroyIOProcID(aggDeviceID, procID)
    AudioHardwareDestroyAggregateDevice(aggDeviceID)
    AudioHardwareDestroyProcessTap(tapID)
  }

  signal(SIGINT, SIG_IGN)
  signal(SIGTERM, SIG_IGN)
  signal(SIGPIPE, SIG_IGN)

  let sigInt = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
  let sigTerm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
  let shutdown = {
    cleanup()
    exit(0)
  }
  sigInt.setEventHandler(handler: shutdown)
  sigTerm.setEventHandler(handler: shutdown)
  sigInt.resume()
  sigTerm.resume()

  var samples = [Float](repeating: 0, count: SpectrumAnalyzer.fftSize)
  let timer = DispatchSource.makeTimerSource(queue: .main)
  timer.schedule(deadline: .now(), repeating: .milliseconds(33))
  timer.setEventHandler {
    ring.copyLatest(into: &samples)
    let (bands, rms) = analyzer.analyze(samples)
    let bandStr = bands.map { String(format: "%.3f", $0) }.joined(separator: ",")
    let line = "{\"bands\":[\(bandStr)],\"rms\":\(String(format: "%.3f", rms))}\n"
    if fputs(line, stdout) == EOF || fflush(stdout) != 0 {
      shutdown()
    }
  }
  timer.resume()

  dispatchMain()
}

@main
struct AudioTapFftMain {
  static func main() {
    if #available(macOS 14.2, *) {
      exit(runTap())
    } else {
      fputs("{\"error\":\"CoreAudio Process Tap requires macOS 14.2+\"}\n", stderr)
      exit(1)
    }
  }
}
