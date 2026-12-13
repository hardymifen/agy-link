import AVFoundation
import SwiftUI
import UIKit

struct QRScannerSheet: View {
    let onDetected: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var cameraError: String?

    var body: some View {
        NavigationStack {
            ZStack {
                Color.black.ignoresSafeArea()

                if let cameraError {
                    VStack(spacing: 16) {
                        Image(systemName: "qrcode.viewfinder")
                            .font(.system(size: 44, weight: .regular))
                            .foregroundStyle(.white.opacity(0.8))
                        Text(cameraError)
                            .font(.system(size: 15))
                            .foregroundStyle(.white.opacity(0.85))
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 32)
                        Button {
                            if let clip = UIPasteboard.general.string,
                               !clip.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                onDetected(clip)
                                dismiss()
                            }
                        } label: {
                            Text("改从剪贴板粘贴地址")
                                .font(.system(size: 15, weight: .semibold))
                                .padding(.horizontal, 20)
                                .padding(.vertical, 11)
                                .background(Color(red: 0.145, green: 0.388, blue: 0.922))
                                .foregroundStyle(.white)
                                .clipShape(Capsule())
                        }
                    }
                } else {
                    QRCameraPreviewRepresentable(
                        onCode: { code in
                            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                            onDetected(code)
                            dismiss()
                        },
                        onError: { msg in
                            cameraError = msg
                        }
                    )
                    .ignoresSafeArea()

                    VStack {
                        Spacer()
                        RoundedRectangle(cornerRadius: 22, style: .continuous)
                            .strokeBorder(.white.opacity(0.85), lineWidth: 2)
                            .frame(width: 236, height: 236)
                            .background(Color.white.opacity(0.03))
                        Spacer()
                        Text("对准电脑端配对二维码或连接地址二维码")
                            .font(.system(size: 14, weight: .medium))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 16)
                            .padding(.vertical, 9)
                            .background(.ultraThinMaterial)
                            .clipShape(Capsule())
                            .padding(.bottom, 36)
                    }
                }
            }
            .navigationTitle("扫码直连")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                        .foregroundStyle(.white)
                }
            }
        }
    }
}

private final class SerialCameraWorker: NSObject, AVCaptureMetadataOutputObjectsDelegate, @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.agylink.ios.qr-camera")
    private let session = AVCaptureSession()
    private var didEmit = false
    var onCode: (@Sendable (String) -> Void)?

    func configureAndStart(
        attachLayer: @escaping @MainActor (AVCaptureVideoPreviewLayer) -> Void,
        onFailure: @escaping @MainActor (String) -> Void
    ) {
        queue.async { [weak self] in
            guard let self else { return }
            guard let device = AVCaptureDevice.default(for: .video),
                  let input = try? AVCaptureDeviceInput(device: device),
                  self.session.canAddInput(input) else {
                DispatchQueue.main.async {
                    onFailure("当前设备无可用摄像头，请使用剪贴板粘贴地址")
                }
                return
            }
            self.session.beginConfiguration()
            self.session.addInput(input)

            let output = AVCaptureMetadataOutput()
            guard self.session.canAddOutput(output) else {
                self.session.commitConfiguration()
                DispatchQueue.main.async {
                    onFailure("无法初始化二维码扫描器")
                }
                return
            }
            self.session.addOutput(output)
            output.setMetadataObjectsDelegate(self, queue: self.queue)
            if output.availableMetadataObjectTypes.contains(.qr) {
                output.metadataObjectTypes = [.qr]
            }
            self.session.commitConfiguration()

            let sessionRef = self.session
            DispatchQueue.main.async {
                let preview = AVCaptureVideoPreviewLayer(session: sessionRef)
                preview.videoGravity = .resizeAspectFill
                attachLayer(preview)
            }
            self.session.startRunning()
        }
    }

    func stop() {
        queue.async { [weak self] in
            guard let self, self.session.isRunning else { return }
            self.session.stopRunning()
        }
    }

    func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        guard !didEmit else { return }
        for obj in metadataObjects {
            if let readable = obj as? AVMetadataMachineReadableCodeObject,
               let val = readable.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
               !val.isEmpty {
                didEmit = true
                if session.isRunning {
                    session.stopRunning()
                }
                let callback = onCode
                DispatchQueue.main.async {
                    callback?(val)
                }
                return
            }
        }
    }
}

private struct QRCameraPreviewRepresentable: UIViewControllerRepresentable {
    let onCode: (String) -> Void
    let onError: (String) -> Void

    func makeUIViewController(context: Context) -> ScannerVC {
        let vc = ScannerVC()
        vc.onCode = onCode
        vc.onError = onError
        return vc
    }

    func updateUIViewController(_ uiViewController: ScannerVC, context: Context) {}

    final class ScannerVC: UIViewController {
        var onCode: ((String) -> Void)?
        var onError: ((String) -> Void)?

        private let worker = SerialCameraWorker()
        private var previewLayer: AVCaptureVideoPreviewLayer?

        override func viewDidLoad() {
            super.viewDidLoad()
            view.backgroundColor = .black
            worker.onCode = { [weak self] code in
                self?.onCode?(code)
            }
            checkPermissionAndSetup()
        }

        override func viewDidLayoutSubviews() {
            super.viewDidLayoutSubviews()
            previewLayer?.frame = view.bounds
        }

        override func viewWillDisappear(_ animated: Bool) {
            super.viewWillDisappear(animated)
            worker.stop()
        }

        private func checkPermissionAndSetup() {
            switch AVCaptureDevice.authorizationStatus(for: .video) {
            case .authorized:
                startWorker()
            case .notDetermined:
                AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
                    DispatchQueue.main.async {
                        if granted {
                            self?.startWorker()
                        } else {
                            self?.onError?("未开启相机权限，请在系统设置中允许访问相机，或直接粘贴地址")
                        }
                    }
                }
            default:
                onError?("未开启相机权限，请在系统设置中允许访问相机，或直接粘贴地址")
            }
        }

        private func startWorker() {
            worker.configureAndStart(
                attachLayer: { [weak self] layer in
                    guard let self else { return }
                    layer.frame = self.view.bounds
                    self.view.layer.addSublayer(layer)
                    self.previewLayer = layer
                },
                onFailure: { [weak self] msg in
                    self?.onError?(msg)
                }
            )
        }
    }
}
