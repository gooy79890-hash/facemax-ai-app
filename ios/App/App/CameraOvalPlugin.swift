import UIKit
import AVFoundation
import Capacitor

// MARK: - Oval overlay view

private final class OvalOverlayView: UIView {

    private let ovalLayer   = CAShapeLayer()
    private let dimLayer    = CAShapeLayer()
    private let markerLayer = CAShapeLayer()

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        layer.addSublayer(dimLayer)
        layer.addSublayer(ovalLayer)
        layer.addSublayer(markerLayer)
    }
    required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        redraw()
    }

    private func ovalRect() -> CGRect {
        let w = bounds.width
        let h = bounds.height
        let ow = w * 0.76          // 76% ширины экрана
        let oh = ow * (4.0 / 3.0) // пропорция 3:4
        let ox = (w - ow) / 2
        let oy = (h - oh) / 2 - h * 0.03  // чуть выше центра
        return CGRect(x: ox, y: oy, width: ow, height: oh)
    }

    private func redraw() {
        let b = bounds
        let oval = ovalRect()
        let cx = oval.midX
        let cy = oval.midY
        let rx = oval.width  / 2
        let ry = oval.height / 2

        // --- затемнение вокруг овала ---
        let fullPath = UIBezierPath(rect: b)
        let cutout   = UIBezierPath(ovalIn: oval)
        fullPath.append(cutout)
        fullPath.usesEvenOddFillRule = true

        dimLayer.frame       = b
        dimLayer.path        = fullPath.cgPath
        dimLayer.fillRule    = .evenOdd
        dimLayer.fillColor   = UIColor.black.withAlphaComponent(0.52).cgColor

        // --- тонкий контур овала ---
        ovalLayer.frame       = b
        ovalLayer.path        = UIBezierPath(ovalIn: oval).cgPath
        ovalLayer.fillColor   = UIColor.clear.cgColor
        ovalLayer.strokeColor = UIColor.white.withAlphaComponent(0.25).cgColor
        ovalLayer.lineWidth   = 1.0

        // --- маркеры по 4 краям (дуги ±13° от полюса) ---
        // Параметрическое уравнение: x = cx + rx*cos(t), y = cy + ry*sin(t)
        // top:    t = -90° ± 13°  → от -103° до -77°
        // bottom: t =  90° ± 13°  → от  77° до 103°
        // left:   t = 180° ± 13°  → от 167° до 193°
        // right:  t =   0° ± 13°  → от -13° до  13°

        func pt(_ deg: Double) -> CGPoint {
            let r = deg * .pi / 180
            return CGPoint(x: cx + rx * CGFloat(cos(r)),
                           y: cy + ry * CGFloat(sin(r)))
        }

        func arc(from startDeg: Double, to endDeg: Double, clockwise: Bool) -> UIBezierPath {
            let path = UIBezierPath()
            let steps = 20
            let step  = (endDeg - startDeg) / Double(steps)
            path.move(to: pt(startDeg))
            for i in 1...steps {
                path.addLine(to: pt(startDeg + Double(i) * step))
            }
            return path
        }

        let markers = UIBezierPath()
        markers.append(arc(from: -103, to:  -77, clockwise: true))  // top
        markers.append(arc(from:   77, to:  103, clockwise: true))  // bottom
        markers.append(arc(from:  167, to:  193, clockwise: true))  // left
        markers.append(arc(from:  -13, to:   13, clockwise: true))  // right

        markerLayer.frame       = b
        markerLayer.path        = markers.cgPath
        markerLayer.fillColor   = UIColor.clear.cgColor
        markerLayer.strokeColor = UIColor.white.cgColor
        markerLayer.lineWidth   = 3.0
        markerLayer.lineCap     = .round
    }
}

// MARK: - Camera view controller

final class CameraOvalViewController: UIViewController {

    var onCapture: ((String?) -> Void)?

    // "front" or "back" — set by the plugin before presenting.
    var cameraPosition: AVCaptureDevice.Position = .front

    private var session     = AVCaptureSession()
    private var photoOutput = AVCapturePhotoOutput()
    // FIX #2: Optional instead of implicitly-unwrapped (!) to prevent
    // EXC_BAD_ACCESS crash if setupCamera() exits early (e.g. device/permission
    // failure) and previewLayer is never assigned.
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private let overlayView = OvalOverlayView()

    // Tracks whether the camera session has been configured. Prevents
    // setupCamera() from running twice if viewWillAppear fires more than once.
    private var cameraConfigured = false

    override var prefersStatusBarHidden: Bool { true }
    override var supportedInterfaceOrientations: UIInterfaceOrientationMask { .portrait }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        // FIX #1: UI can be built eagerly — it doesn't depend on cameraPosition.
        // Camera setup is deferred to viewWillAppear so that cameraPosition is
        // guaranteed to be set by the plugin before AVCaptureSession is configured.
        setupUI()
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        // FIX #1: setupCamera() runs here, after the plugin has set cameraPosition
        // on the VC instance. On viewDidLoad the property assignment from the plugin
        // may not have happened yet (race with UIKit lifecycle on iOS 16+).
        if !cameraConfigured {
            cameraConfigured = true
            setupCamera()
        }
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.session.startRunning()
        }
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        session.stopRunning()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        // FIX #2: Optional chaining — safe even if setupCamera() returned early.
        previewLayer?.frame = view.bounds
        overlayView.frame   = view.bounds
    }

    // MARK: - Setup

    private func setupCamera() {
        session.beginConfiguration()
        session.sessionPreset = .photo

        // Выбранная камера (front/back), задаётся снаружи перед present()
        guard let device = AVCaptureDevice.default(.builtInWideAngleCamera,
                                                    for: .video,
                                                    position: cameraPosition),
              let input = try? AVCaptureDeviceInput(device: device),
              session.canAddInput(input)
        else { session.commitConfiguration(); return }

        session.addInput(input)

        if session.canAddOutput(photoOutput) {
            session.addOutput(photoOutput)
        }

        // FIX #3: Apply FPS boost inside its own beginConfiguration/commitConfiguration
        // pair so AVCaptureSession can atomically validate the format change.
        // Calling lockForConfiguration after commitConfiguration (as before) can
        // silently fail or throw on certain devices/iOS versions.
        if let range = device.activeFormat.videoSupportedFrameRateRanges
                             .max(by: { $0.maxFrameRate < $1.maxFrameRate }) {
            let maxFPS  = range.maxFrameRate
            let duration = CMTimeMake(value: 1, timescale: Int32(maxFPS))
            session.beginConfiguration()
            do {
                try device.lockForConfiguration()
                device.activeVideoMinFrameDuration = duration
                device.activeVideoMaxFrameDuration = duration
                device.unlockForConfiguration()
            } catch {
                // Ignore — fall back to device default frame rate.
            }
            session.commitConfiguration()
        }

        session.commitConfiguration()

        let layer = AVCaptureVideoPreviewLayer(session: session)
        layer.videoGravity = .resizeAspectFill
        layer.frame = view.bounds
        // Mirror the preview horizontally only for the front camera so the user
        // sees a natural "mirror" view. Back camera preview is not mirrored.
        layer.connection?.automaticallyAdjustsVideoMirroring = false
        layer.connection?.isVideoMirrored = (cameraPosition == .front)
        view.layer.addSublayer(layer)
        // FIX #2: Assign to optional property after the layer is fully configured.
        previewLayer = layer
    }

    private func setupUI() {
        // Кнопка закрыть
        let closeBtn = UIButton(type: .system)
        closeBtn.setImage(UIImage(systemName: "xmark"), for: .normal)
        closeBtn.tintColor = .white
        closeBtn.backgroundColor = UIColor.white.withAlphaComponent(0.18)
        closeBtn.layer.cornerRadius = 24
        closeBtn.translatesAutoresizingMaskIntoConstraints = false
        closeBtn.addTarget(self, action: #selector(closeTapped), for: .touchUpInside)
        view.addSubview(closeBtn)

        // Кнопка затвора
        let shutterBtn = UIButton(type: .custom)
        shutterBtn.layer.cornerRadius  = 37
        shutterBtn.layer.borderWidth   = 4
        shutterBtn.layer.borderColor   = UIColor.white.cgColor
        shutterBtn.backgroundColor     = .clear
        shutterBtn.translatesAutoresizingMaskIntoConstraints = false
        shutterBtn.addTarget(self, action: #selector(shutterTapped), for: .touchUpInside)

        let innerCircle = UIView()
        innerCircle.backgroundColor      = .white
        innerCircle.layer.cornerRadius   = 29
        innerCircle.isUserInteractionEnabled = false
        innerCircle.translatesAutoresizingMaskIntoConstraints = false
        shutterBtn.addSubview(innerCircle)

        view.addSubview(shutterBtn)

        NSLayoutConstraint.activate([
            // close — левый нижний угол
            closeBtn.widthAnchor.constraint(equalToConstant: 48),
            closeBtn.heightAnchor.constraint(equalToConstant: 48),
            closeBtn.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 24),
            closeBtn.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -28),

            // shutter — по центру
            shutterBtn.widthAnchor.constraint(equalToConstant: 74),
            shutterBtn.heightAnchor.constraint(equalToConstant: 74),
            shutterBtn.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            shutterBtn.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -20),

            // inner circle внутри кнопки
            innerCircle.widthAnchor.constraint(equalToConstant: 58),
            innerCircle.heightAnchor.constraint(equalToConstant: 58),
            innerCircle.centerXAnchor.constraint(equalTo: shutterBtn.centerXAnchor),
            innerCircle.centerYAnchor.constraint(equalTo: shutterBtn.centerYAnchor),
        ])
    }

    // MARK: - Actions

    @objc private func closeTapped() {
        dismiss(animated: true) { [weak self] in
            self?.onCapture?(nil)
        }
    }

    @objc private func shutterTapped() {
        let settings = AVCapturePhotoSettings()
        if photoOutput.availablePhotoCodecTypes.contains(.jpeg) {
            let s = AVCapturePhotoSettings(format: [AVVideoCodecKey: AVVideoCodecType.jpeg])
            photoOutput.capturePhoto(with: s, delegate: self)
        } else {
            photoOutput.capturePhoto(with: settings, delegate: self)
        }
    }
}

// MARK: - AVCapturePhotoCaptureDelegate

extension CameraOvalViewController: AVCapturePhotoCaptureDelegate {

    func photoOutput(_ output: AVCapturePhotoOutput,
                     didFinishProcessingPhoto photo: AVCapturePhoto,
                     error: Error?) {

        guard error == nil,
              let data = photo.fileDataRepresentation()
        else {
            dismiss(animated: true) { [weak self] in self?.onCapture?(nil) }
            return
        }

        // Front camera: normalize orientation and remove mirror.
        // Back camera: no mirror to remove, just normalize orientation.
        // UIImage(data:) preserves the EXIF orientation tag but does not apply it visually,
        // so we re-draw through UIGraphicsImageRenderer which applies the transform,
        // giving a correctly-oriented, (front: non-mirrored) JPEG.
        var image = UIImage(data: data) ?? UIImage()
        let renderer = UIGraphicsImageRenderer(size: image.size)
        image = renderer.image { _ in
            image.draw(in: CGRect(origin: .zero, size: image.size))
        }

        let base64 = image.jpegData(compressionQuality: 0.92)?
            .base64EncodedString() ?? ""

        dismiss(animated: true) { [weak self] in
            self?.onCapture?("data:image/jpeg;base64,\(base64)")
        }
    }
}

// MARK: - Capacitor Plugin

@objc(CameraOvalPlugin)
public class CameraOvalPlugin: CAPPlugin {

    @objc func open(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self,
                  let _ = self.bridge
            else {
                call.reject("Bridge unavailable")
                return
            }

            // Проверяем разрешение на камеру
            switch AVCaptureDevice.authorizationStatus(for: .video) {
            case .authorized:
                self.presentCamera(call: call)

            case .notDetermined:
                AVCaptureDevice.requestAccess(for: .video) { granted in
                    DispatchQueue.main.async {
                        if granted {
                            self.presentCamera(call: call)
                        } else {
                            call.reject("Camera permission denied")
                        }
                    }
                }

            default:
                call.reject("Camera permission denied")
            }
        }
    }

    private func presentCamera(call: CAPPluginCall) {
        let vc = CameraOvalViewController()
        // JS sends "FRONT" or "BACK" (matches Capacitor Camera direction enum
        // so existing call sites in native-bridge.js work unchanged).
        // FIX #1: cameraPosition is set here, before present() is called.
        // setupCamera() now runs in viewWillAppear (not viewDidLoad), so by
        // the time AVCaptureSession is configured the correct position is set.
        let direction = call.getString("direction", "FRONT").uppercased()
        vc.cameraPosition = (direction == "BACK") ? .back : .front
        vc.modalPresentationStyle = .fullScreen
        vc.onCapture = { dataUrl in
            if let url = dataUrl {
                call.resolve(["dataUrl": url])
            } else {
                call.reject("Cancelled")
            }
        }
        self.bridge?.viewController?.present(vc, animated: true)
    }
}
