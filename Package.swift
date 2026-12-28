// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "ExpoSqliteIcloud",
  platforms: [.macOS(.v13)],
  targets: [
    .target(name: "CloudRecord", path: "ios",
            exclude: ["ExpoSqliteIcloud.podspec", "ICloudModule.swift", "ICloudAppDelegateSubscriber.swift"]),
    .testTarget(name: "CloudRecordTests", dependencies: ["CloudRecord"], path: "tests/swift"),
  ]
)
