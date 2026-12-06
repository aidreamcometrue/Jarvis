import Foundation

/// Mirrors `DeviceActivityMode` in `src/types.ts` so iPhone Focus Modes,
/// Workout sessions, and CarPlay/Driving states feed Jarvis's Anti-Disturbance Engine.
public enum DeviceActivityMode: String, Codable, Sendable, CaseIterable {
    case idle
    case deepFocus = "deep_focus"
    case driving
    case workout
    case meeting
    case dating
    case sleeping
    case commuting
}

public struct DeviceContextPayload: Codable, Sendable {
    public let mode: DeviceActivityMode
    public let localHour: Int
    public let batteryLevel: Double?
    public let isFocusModeOn: Bool
    public let inCalendarEvent: Bool
    public let source: String

    public init(
        mode: DeviceActivityMode,
        localHour: Int = Calendar.current.component(.hour, from: Date()),
        batteryLevel: Double? = nil,
        isFocusModeOn: Bool = false,
        inCalendarEvent: Bool = false,
        source: String = "ios_app_intent"
    ) {
        self.mode = mode
        self.localHour = localHour
        self.batteryLevel = batteryLevel
        self.isFocusModeOn = isFocusModeOn
        self.inCalendarEvent = inCalendarEvent
        self.source = source
    }
}

public enum JarvisBridgeError: Error, Sendable {
    case invalidEndpoint
    case httpFailure(statusCode: Int)
}

/// Lightweight native Swift client for syncing iOS device state into Jarvis.
/// Designed to be invoked from iOS App Intents, Focus Filters, or Widget Extensions.
public actor JarvisContextClient {
    private let baseURL: URL
    private let apiToken: String?
    private let session: URLSession

    public init(baseURL: URL, apiToken: String? = nil, session: URLSession = .shared) {
        self.baseURL = baseURL
        self.apiToken = apiToken
        self.session = session
    }

    public func syncContext(_ payload: DeviceContextPayload) async throws {
        guard let url = URL(string: "/api/context", relativeTo: baseURL) else {
            throw JarvisBridgeError.invalidEndpoint
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let token = apiToken, !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        request.httpBody = try JSONEncoder().encode(payload)

        let (_, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            let code = (response as? HTTPURLResponse)?.statusCode ?? -1
            throw JarvisBridgeError.httpFailure(statusCode: code)
        }
    }
}
