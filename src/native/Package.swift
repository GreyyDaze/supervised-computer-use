// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "SupervisedComputerUse",
    platforms: [.macOS(.v13)],
    targets: [
        .executableTarget(
            name: "SupervisedComputerUse",
            path: "Sources/SupervisedComputerUse"
        )
    ]
)
