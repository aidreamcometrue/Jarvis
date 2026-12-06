// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "JarvisBridge",
    platforms: [
        .iOS(.v17),
        .macOS(.v14)
    ],
    products: [
        .library(
            name: "JarvisBridge",
            targets: ["JarvisBridge"]
        )
    ],
    targets: [
        .target(
            name: "JarvisBridge"
        )
    ]
)
