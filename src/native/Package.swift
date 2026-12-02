// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "SupervisedComputerUse",
    platforms: [.macOS(.v13)],
    targets: [
        .executableTarget(
            name: "SupervisedComputerUse",
            dependencies: ["DarwinNotify"],
            path: "Sources/SupervisedComputerUse"
        ),
        .systemLibrary(name: "DarwinNotify"),
        .executableTarget(
            name: "ComputerUseLauncher",
            path: "Sources/ComputerUseLauncher"
        )
    ]
)
