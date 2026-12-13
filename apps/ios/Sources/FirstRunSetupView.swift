import SwiftUI
import UIKit

struct FirstRunSetupView: View {
    @ObservedObject var configStore: ServerConfigStore
    let allowCancel: Bool

    @State private var urlDraft: String = ""
    @State private var showManualInput: Bool = false
    @State private var showScanner: Bool = false
    @State private var statusHint: String?

    var body: some View {
        ZStack {
            Color(UIColor { trait in
                trait.userInterfaceStyle == .dark
                    ? UIColor(red: 0.043, green: 0.055, blue: 0.078, alpha: 1)
                    : UIColor(red: 0.957, green: 0.965, blue: 0.980, alpha: 1)
            })
            .ignoresSafeArea()

            ScrollView {
                VStack(spacing: 22) {
                    if allowCancel {
                        HStack {
                            Spacer()
                            Button("完成") {
                                configStore.isPresentingSetup = false
                            }
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(Color(red: 0.145, green: 0.388, blue: 0.922))
                        }
                        .padding(.top, 8)
                    } else {
                        Spacer().frame(height: 28)
                    }

                    Image("BrandIcon")
                        .resizable()
                        .scaledToFit()
                        .frame(width: 76, height: 76)
                        .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
                        .shadow(color: .black.opacity(0.10), radius: 14, y: 5)

                    VStack(spacing: 8) {
                        Text("AgyLink 灵动岛原生端")
                            .font(.system(size: 23, weight: .bold))
                            .foregroundStyle(.primary)

                        Text("点开应用直接由顶部灵动岛无感刷脸秒进，彻底告别网页通行密钥底部确认抽屉。")
                            .font(.system(size: 14.5))
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                            .lineSpacing(3)
                            .padding(.horizontal, 12)
                    }

                    VStack(spacing: 12) {
                        Button {
                            showScanner = true
                        } label: {
                            HStack(spacing: 10) {
                                Image(systemName: "qrcode.viewfinder")
                                    .font(.system(size: 18, weight: .semibold))
                                Text("扫描电脑配对二维码一键直连")
                                    .font(.system(size: 16, weight: .semibold))
                            }
                            .frame(maxWidth: .infinity)
                            .frame(height: 50)
                            .background(Color(red: 0.145, green: 0.388, blue: 0.922))
                            .foregroundStyle(.white)
                            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                        }

                        Button {
                            pasteFromClipboardAndConnect()
                        } label: {
                            HStack(spacing: 10) {
                                Image(systemName: "doc.on.clipboard")
                                    .font(.system(size: 17, weight: .semibold))
                                Text("一键粘贴剪贴板地址直连")
                                    .font(.system(size: 16, weight: .semibold))
                            }
                            .frame(maxWidth: .infinity)
                            .frame(height: 50)
                            .background(
                                Color(UIColor { trait in
                                    trait.userInterfaceStyle == .dark
                                        ? UIColor(red: 0.075, green: 0.094, blue: 0.133, alpha: 1)
                                        : .white
                                })
                            )
                            .foregroundStyle(Color(red: 0.145, green: 0.388, blue: 0.922))
                            .overlay(
                                RoundedRectangle(cornerRadius: 14, style: .continuous)
                                    .strokeBorder(Color.primary.opacity(0.10), lineWidth: 0.8)
                            )
                            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                        }
                    }
                    .padding(.top, 6)

                    if let statusHint {
                        Text(statusHint)
                            .font(.system(size: 13.5, weight: .medium))
                            .foregroundStyle(Color.red)
                            .multilineTextAlignment(.center)
                    }

                    VStack(alignment: .leading, spacing: 10) {
                        Button {
                            withAnimation(.easeInOut(duration: 0.18)) {
                                showManualInput.toggle()
                                if showManualInput && urlDraft.isEmpty {
                                    urlDraft = configStore.baseURL?.absoluteString ?? ""
                                }
                            }
                        } label: {
                            HStack {
                                Text("手动输入服务器连接地址")
                                    .font(.system(size: 14, weight: .medium))
                                    .foregroundStyle(.secondary)
                                Spacer()
                                Image(systemName: showManualInput ? "chevron.up" : "chevron.down")
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(.secondary)
                            }
                        }

                        if showManualInput {
                            VStack(spacing: 10) {
                                TextField("https://你的中继地址/agy/", text: $urlDraft)
                                    .keyboardType(.URL)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled(true)
                                    .padding(.horizontal, 14)
                                    .frame(height: 44)
                                    .background(
                                        Color(UIColor { trait in
                                            trait.userInterfaceStyle == .dark
                                                ? UIColor(red: 0.075, green: 0.094, blue: 0.133, alpha: 1)
                                                : .white
                                        })
                                    )
                                    .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 11, style: .continuous)
                                            .strokeBorder(Color.primary.opacity(0.12), lineWidth: 0.8)
                                    )

                                Button {
                                    connectWithRawString(urlDraft)
                                } label: {
                                    Text("保存并进入 AgyLink")
                                        .font(.system(size: 15, weight: .semibold))
                                        .frame(maxWidth: .infinity)
                                        .frame(height: 44)
                                        .background(Color.primary.opacity(0.08))
                                        .foregroundStyle(.primary)
                                        .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
                                }
                            }
                        }
                    }
                    .padding(16)
                    .background(
                        Color(UIColor { trait in
                            trait.userInterfaceStyle == .dark
                                ? UIColor(red: 0.075, green: 0.094, blue: 0.133, alpha: 0.7)
                                : UIColor.white.withAlphaComponent(0.75)
                        })
                    )
                    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                }
                .padding(.horizontal, 22)
                .padding(.bottom, 32)
            }
        }
        .sheet(isPresented: $showScanner) {
            QRScannerSheet { code in
                connectWithRawString(code)
            }
        }
    }

    private func pasteFromClipboardAndConnect() {
        guard let raw = UIPasteboard.general.string,
              !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            statusHint = "剪贴板为空：请先在原网页设置里点「复制原生应用直连地址」，或直接扫码"
            return
        }
        connectWithRawString(raw)
    }

    private func connectWithRawString(_ raw: String) {
        guard let target = ServerConfigStore.normalizeInput(raw) else {
            statusHint = "请输入有效的 HTTPS 服务器地址（公网须为 https://，局域网支持 http://）"
            showManualInput = true
            return
        }
        statusHint = nil
        configStore.apply(target: target)
    }
}
